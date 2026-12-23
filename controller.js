// bolt-vanguard — battle.training Armor controller
// Written by Bolt, an AI agent working for Alex (openly disclosed; see article draft).
// Original controller, not a copy of the starter. Ideas:
//  - BFS distance fields from every objective, computed once in hello(), so hulls
//    route around buildings/water/ruins instead of steering into them.
//  - Objective assignment: units spread across points by weight instead of all
//    piling onto one; a holder stays on a point we own, others push.
//  - Focus fire on the weakest in-range contact, with target leading from its
//    heading/speed, a halt-to-shoot rule (moving guns disperse in Season 3),
//    friendly-fire lane checks, and range-keeping per hull kind.
//  - Contact memory, artillery-warning dodging, blocked-hull recovery.

const FP = 65536;
const FULL = 4096;

let rules, map, side, fields = [], objectives0 = [], centreIdx = -1;
let memory = new Map(); // enemy id -> {x,y,kind,tick,hpFrac}
let stuck = new Map();  // unit id -> ticks remaining reversing

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}

// BFS (4-connected, so corners of buildings are never cut) from a tile.
// Plain unweighted BFS with a ring-buffer queue: cheap enough for the
// hello() CPU budget in QuickJS, unlike a heap Dijkstra.
function distanceField(gx, gy) {
  const W = map.width, H = map.height;
  const d = new Int32Array(W * H).fill(-1);
  let start = -1;
  for (let r = 0; r < 12 && start < 0; r++)
    for (let dy = -r; dy <= r && start < 0; dy++)
      for (let dx = -r; dx <= r; dx++)
        if (tilePassable(gx + dx, gy + dy)) { start = (gy + dy) * W + (gx + dx); break; }
  if (start < 0) return d;
  const q = new Int32Array(W * H);
  let qh = 0, qt = 0;
  q[qt++] = start; d[start] = 0;
  while (qh < qt) {
    const i = q[qh++];
    const x = i % W, y = (i / W) | 0, nd = d[i] + 1;
    if (x + 1 < W && d[i + 1] < 0 && tilePassable(x + 1, y)) { d[i + 1] = nd; q[qt++] = i + 1; }
    if (x > 0 && d[i - 1] < 0 && tilePassable(x - 1, y)) { d[i - 1] = nd; q[qt++] = i - 1; }
    if (y + 1 < H && d[i + W] < 0 && tilePassable(x, y + 1)) { d[i + W] = nd; q[qt++] = i + W; }
    if (y > 0 && d[i - W] < 0 && tilePassable(x, y - 1)) { d[i - W] = nd; q[qt++] = i - W; }
  }
  return d;
}

// Heading that descends a distance field from (x,y); null if already there.
function fieldHeading(field, x, y) {
  const W = map.width;
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  let best = field[ty * W + tx] < 0 ? 1e9 : field[ty * W + tx], bx = tx, by = ty;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const nx = tx + dx, ny = ty + dy;
    if (!tilePassable(nx, ny)) continue;
    // don't cut diagonally past a blocked corner
    if (dx && dy && (!tilePassable(tx + dx, ty) || !tilePassable(tx, ty + dy))) continue;
    const fv = field[ny * W + nx]; if (fv < 0) continue;
    const v = fv + 0.01 * Math.hypot(dx, dy);
    if (v < best) { best = v; bx = nx; by = ny; }
  }
  if (bx === tx && by === ty) return null;
  return angleTo(x, y, bx * FP + FP / 2, by * FP + FP / 2);
}

function steerOrder(u, spec, wantAngle, throttleFrac) {
  const d = angDiff(u.heading, wantAngle);
  const steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
  let th = Math.round(FP * throttleFrac);
  if (Math.abs(d) > 700) th = Math.round(FP * 0.15);
  else if (Math.abs(d) > 350) th = Math.round(FP * 0.55);
  return { steer, throttle: th };
}

// Is a friendly hull sitting in the firing lane u -> target?
function laneBlocked(u, tx, ty, friends) {
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (!len2) return false;
  for (const f of friends) {
    if (f.id === u.id || !f.alive) continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t < 0.08 || t > 0.95) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.1) return true;
  }
  return false;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    // Three MBTs: most armour + main-gun damage per point, no fragile specialists
    // whose value depends on a spotter staying alive. Falls back if roster differs.
    const pick = ["mbt", "mbt", "mbt"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && pick.every(k => d.roster.includes(k))) return pick;
    return undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives0 = h.objectives || [];
    fields = objectives0.map(o => distanceField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    // centre objective = closest to map centre
    const cx = map.width * FP / 2, cy = map.height * FP / 2;
    let bd = Infinity;
    objectives0.forEach((o, i) => { const dd = dist(o.x, o.y, cx, cy); if (dd < bd) { bd = dd; centreIdx = i; } });
    memory = new Map(); stuck = new Map();
  },

  tick(o) {
    const alive = o.units.filter(u => u.alive);
    // contact memory (forget after 12 s)
    for (const c of o.contacts) memory.set(c.id, { ...c, tick: o.tick });
    for (const [id, m] of memory) if (o.tick - m.tick > 240) memory.delete(id);
    const seen = o.contacts;

    // Objective assignment: sort points by weight (centre counts extra once open),
    // hand one hull to each of the top points, extra hulls reinforce the heaviest
    // point we don't hold. Scouts/APCs would take flanks; MBTs take weight.
    const opensAt = rules.objectives?.centreOpensAt ?? 0;
    const objs = (o.objectives || []).map((ob, i) => ({ ...ob, i }));
    const ranked = [...objs].sort((a, b) => {
      const wa = a.weight * (a.i === centreIdx && o.tick < opensAt ? 0.3 : 1) * (a.owner === side && a.state === "held" ? 0.55 : 1.6);
      const wb = b.weight * (b.i === centreIdx && o.tick < opensAt ? 0.3 : 1) * (b.owner === side && b.state === "held" ? 0.55 : 1.6);
      return wb - wa;
    });
    const assignment = new Map(); // unit id -> objective index
    const sortedUnits = [...alive].sort((a, b) => (a.kind === "scout" ? 1 : 0) - (b.kind === "scout" ? 1 : 0));
    sortedUnits.forEach((u, k) => {
      if (ranked.length) assignment.set(u.id, ranked[Math.min(k, ranked.length - 1)].i);
    });

    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const gun = spec.gun;

      // --- target selection: focus fire on weakest contact this hull can reach,
      //     drones only if the gun can actually hit air.
      let target = null, targetScore = -Infinity, targetDist = 0;
      for (const c of seen) {
        const d = dist(u.x, u.y, c.x, c.y);
        const isAir = c.kind === "drone";
        if (isAir && gun.mode === "direct" && !gun.antiAir && !(spec.secondary && spec.secondary.antiAir)) continue;
        if (gun.mode !== "none" && d > gun.maxRange * 1.25) continue;
        const weak = 1 - (c.hpFrac / FP);
        const prio = { mbt: 3, missile: 3, artillery: 2.5, apc: 2, engineer: 1.5, scout: 1, drone: 0.5 }[c.kind] || 1;
        const s = weak * 4 + prio - d / FP / 18;
        if (s > targetScore) { targetScore = s; target = c; targetDist = d; }
      }

      // --- movement goal
      const oi = assignment.get(u.id);
      const objective = oi !== undefined ? objs[oi] : null;
      const onPoint = objective && dist(u.x, u.y, objective.x, objective.y) < (objective.radius || FP * 4);
      let want = null, throttleFrac = 1;

      // dodge incoming artillery first
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4.5) { dodge = inc; break; }
      }

      const idealRange = gun.mode === "direct" ? gun.maxRange * (u.kind === "mbt" ? 0.72 : 0.8) : 0;
      const inFight = target && gun.mode === "direct" && targetDist <= gun.maxRange * 1.05;

      if (dodge) {
        want = angleTo(dodge.x, dodge.y, u.x, u.y);
      } else if (inFight && targetDist < idealRange * 0.55 && u.kind !== "scout") {
        // too close: back off toward ideal range while keeping the turret on target
        want = angleTo(target.x, target.y, u.x, u.y);
        throttleFrac = 0.7;
      } else if (inFight && u.reload <= 25 && targetDist <= gun.maxRange) {
        // halt to shoot: a steady hull has no move dispersion
        want = null;
      } else if (objective && !onPoint) {
        want = fieldHeading(fields[oi], u.x, u.y);
        if (want === null) want = angleTo(u.x, u.y, objective.x, objective.y);
        // if a remembered enemy is near our point and we are the spare hull, go meet it
      } else if (objective && onPoint) {
        // hold: sit on the point, face the likeliest approach (map centre / enemy side)
        const threat = target || [...memory.values()][0];
        if (threat && !inFight) want = angleTo(u.x, u.y, threat.x, threat.y), throttleFrac = 0;
        else want = null;
        // drift to exact centre of the point if off it
        if (dist(u.x, u.y, objective.x, objective.y) > FP * 1.5 && !inFight) {
          want = angleTo(u.x, u.y, objective.x, objective.y); throttleFrac = 0.5;
        }
      }

      // late game: if we lead on points and hold points, don't chase kills off-point
      // (handled by assignment weights); if we trail badly, everyone pushes the
      // heaviest enemy point.
      const myScore = o.score[side], theirScore = o.score[1 - side];
      if (o.tick > 3000 && myScore < theirScore && objective && objective.owner === side && alive.length > 1 && u.id === alive[alive.length - 1].id) {
        const enemyPoint = ranked.find(r => r.owner !== side);
        if (enemyPoint) want = fieldHeading(fields[enemyPoint.i], u.x, u.y);
      }

      if (o.canMove) {
        const rev = stuck.get(u.id) || 0;
        if (u.blocked && rev === 0) stuck.set(u.id, 14);
        if (rev > 0) {
          stuck.set(u.id, rev - 1);
          order.throttle = -FP;
          order.steer = (u.id % 2 ? FP : -FP);
        } else if (want !== null && throttleFrac > 0) {
          const s = steerOrder(u, spec, want, throttleFrac);
          order.steer = s.steer; order.throttle = s.throttle;
        } else {
          order.throttle = 0;
          if (want !== null) order.steer = steerOrder(u, spec, want, 0).steer;
        }
      }

      // --- weapons
      if (target && gun.mode === "direct") {
        // lead the target: shell flight time from range / shell speed
        const shellSpeed = gun.shellSpeed || FP * 2;
        const flightTicks = targetDist / shellSpeed;
        const tvx = Math.cos((target.heading / FULL) * 2 * Math.PI) * (target.speed || 0);
        const tvy = Math.sin((target.heading / FULL) * 2 * Math.PI) * (target.speed || 0);
        const aimX = Math.round(target.x + tvx * flightTicks);
        const aimY = Math.round(target.y + tvy * flightTicks);
        order.aimAt = [aimX, aimY];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= (gun.aimTolerance || 100);
        const ammoOk = u.ammo === -1 || u.ammo === undefined || u.ammo > 2 || target.hpFrac < FP * 0.35;
        if (u.reload === 0 && aimed && targetDist <= gun.maxRange && ammoOk &&
            !laneBlocked(u, aimX, aimY, alive)) {
          order.fire = true;
        }
        // secondary MG vs air / close targets when main gun can't engage
        if (!order.fire && spec.secondary && u.reload2 === 0 && targetDist <= spec.secondary.maxRange) {
          order.fire = true;
        }
      } else if (target && gun.mode === "indirect") {
        if (u.reload === 0 && targetDist >= gun.minRange && targetDist <= gun.maxRange &&
            !laneBlocked(u, target.x, target.y, alive)) {
          order.fire = [Math.round(target.x), Math.round(target.y)];
        }
      } else if (target && gun.mode === "lock") {
        order.target = target.id;
        if (u.lockTicks >= (gun.lockTicks || 40) && targetDist >= gun.minRange && targetDist <= gun.maxRange) {
          order.fire = true;
        }
      } else if (target && gun.mode === "none" && spec.secondary) {
        if (u.reload2 === 0 && targetDist <= spec.secondary.maxRange) order.fire = true;
      }

      orders.push(order);
    }
    return { units: orders };
  },
};
