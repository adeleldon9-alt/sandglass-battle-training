// sandglass v4 — an Armor controller for battle.training (Season 3, s3.x)
//
// Written from the published controller API. What it does differently from the
// starter: it keeps a short contact memory, focuses every gun on the single
// cheapest kill, keeps its firing lanes clear of its own hulls (friendly fire is
// on), spreads the squad so one artillery splash cannot take two hulls, and
// kites: a hull that is reloading backs off instead of standing still.

const FP = 65536;
const FULL = 4096;
const HALF = FULL / 2;

let rules, map, side, centre;
let seen = new Map();   // enemy id -> { x, y, tick, hp, kind }
let stuck = new Map();  // unit id -> { x, y, since, turn }

const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) =>
  Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > HALF ? d - FULL : d; }

function tileClass(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return -1;
  return map.terrain[ty * map.width + tx];
}
function passable(x, y) {
  const c = tileClass(x, y);
  return c >= 0 && (rules.terrainSpeed[c] ?? 0) > 0;
}
// the heading that actually gets us moving: the wanted one if the next few
// tiles are open, otherwise the closest offset that is open further ahead
function clearHeading(ux, uy, want) {
  for (const off of [0, 256, -256, 512, -512, 768, -768, 1024, -1024, 1365, -1365]) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    const cx = Math.cos(rad), cy = Math.sin(rad);
    if (passable(ux + cx * FP * 2, uy + cy * FP * 2) &&
        passable(ux + cx * FP * 4, uy + cy * FP * 4)) return a;
  }
  return want;
}

// when a hull is wedged against a wall or a building, sweep the compass for the
// direction with the longest open run and take it instead of grinding forward
function escapeHeading(ux, uy) {
  let bestA = null, bestRun = 0;
  for (let a = 0; a < FULL; a += 128) {
    const rad = (a / FULL) * 2 * Math.PI;
    const cx = Math.cos(rad), cy = Math.sin(rad);
    let run = 0;
    for (let k = 1; k <= 8; k++) {
      if (!passable(ux + cx * FP * k, uy + cy * FP * k)) break;
      run = k;
    }
    if (run > bestRun) { bestRun = run; bestA = a; }
  }
  return bestA;
}

// Give each hull its own objective, so two or three circles can be held at once.
// Holding a circle is a>0 && b===0, so one hull on a circle is enough and the
// rest belong on the others.
function assignGoals(o, alive) {
  const all = o.objectives || [];
  let pool = all.filter(ob => !(ob.state === "held" && ob.owner === side));
  if (!pool.length) pool = all;
  const out = new Map(), load = new Map();
  for (const u of alive) {
    let best = null, bestScore = -Infinity;
    for (const ob of pool) {
      const d = dist(u.x, u.y, ob.x, ob.y) / FP;
      const n = load.get(ob) || 0;
      const score = (ob.weight * 10) / (1 + d) - n * 6;
      if (score > bestScore) { bestScore = score; best = ob; }
    }
    if (best) { out.set(u.id, best); load.set(best, (load.get(best) || 0) + 1); }
  }
  return out;
}

// true when a friendly hull sits on the firing line (friendly fire is on)
function laneBlocked(u, tx, ty, friends) {
  const ax = u.x, ay = u.y;
  const dx = tx - ax, dy = ty - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const f of friends) {
    if (f.id === u.id) continue;
    const t = ((f.x - ax) * dx + (f.y - ay) * dy) / len2;
    if (t <= 0.08 || t >= 1) continue;            // behind us, or past the target
    const px = ax + t * dx, py = ay + t * dy;
    if (dist(px, py, f.x, f.y) < FP * 1.2) return true; // a hull-width corridor
  }
  return false;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const tryDrafts = [
      ["mbt", "mbt", "mbt"],              // 12: three heavy hulls
      ["mbt", "mbt", "mbt"],              // 12: three heavy hulls
      ["mbt", "missile", "scout", "scout"] // 12: a lock-on punch
    ];
    for (const pick of tryDrafts) {
      const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
      if (cost <= d.budget && pick.every(k => d.roster.includes(k))) return pick;
    }
    return undefined;
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    side = h.side;
    centre = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    seen = new Map();
    stuck = new Map();
  },

  tick(o) {
    const now = o.tick ?? 0;
    const alive = o.units.filter(u => u.alive);
    const friends = alive.map(u => ({ id: u.id, x: u.x, y: u.y, kind: u.kind, hp: u.hp }));

    // --- contact memory: what we see now, plus what we saw recently
    for (const c of o.contacts || []) {
      seen.set(c.id, { x: c.x, y: c.y, tick: now, hp: c.hpFrac, kind: c.kind });
    }
    for (const [id, s] of seen) if (now - s.tick > 120) seen.delete(id); // 6 s

    // --- one target for the whole squad: the cheapest kill we can reach
    let focus = null, focusScore = Infinity;
    for (const c of o.contacts || []) {
      const reach = alive.some(u => {
        const spec = rules.units[u.kind];
        const g = spec.gun || {};
        if (!g.mode || g.mode === "none") return false;
        const d = dist(u.x, u.y, c.x, c.y);
        return d <= (g.maxRange ?? 0) && d >= (g.minRange ?? 0);
      });
      const hp = Math.round(((c.hpFrac ?? 32768) / 65536) * 100);
      const score = hp - (reach ? 500 : 0); // in reach first, then weakest
      if (score < focusScore) { focusScore = score; focus = c; }
    }

    const goalOf = assignGoals(o, alive);

    const orders = [];
    for (const u of alive) {
      const spec = rules.units[u.kind];
      const gun = spec.gun || {};
      const order = { id: u.id };

      // nearest visible enemy, for the hulls whose gun cannot reach the focus
      let near = null, nearD = Infinity;
      for (const c of o.contacts || []) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
      }
      const tgt = focus || near;
      const tgtD = tgt ? dist(u.x, u.y, tgt.x, tgt.y) : Infinity;

      // --- movement: the score comes from standing inside a circle with no enemy
      // inside it, so the circle decides where a hull goes. Guns fire on the move;
      // the turret aims independently of the hull, so shooting never costs position.
      const ob = goalOf.get(u.id);
      let goal = ob ? [ob.x, ob.y] : centre;
      let hold = false;
      if (ob) {
        const dTo = dist(u.x, u.y, ob.x, ob.y);
        const r = ob.radius || FP * 5;
        hold = dTo < r * 0.6;                         // already inside: sit on it
      }
      if (hold) goal = null;
      if (gun.mode === "indirect" && tgt && tgtD <= gun.minRange * 1.2 && !hold) {
        goal = [u.x * 2 - tgt.x, u.y * 2 - tgt.y];     // back out of the arcing minimum
      }
      if (o.canMove) {
        let want = null;
        if (goal) want = angleTo(u.x, u.y, goal[0], goal[1]);
        // a hull that has not moved for two seconds is wedged: take the most
        // open heading on the compass and commit to it for a moment
        const st = stuck.get(u.id);
        if (!st || dist(st.x, st.y, u.x, u.y) > FP * 0.75) {
          stuck.set(u.id, { x: u.x, y: u.y, since: now, turn: st ? st.turn : 0 });
        } else if (now - st.since > 40) {
          const esc = escapeHeading(u.x, u.y);
          if (esc !== null) { want = esc; st.since = now; st.x = u.x; st.y = u.y; st.turn++; }
        }
        if (want !== null) {
          const clear = clearHeading(u.x, u.y, want);
          want = clear !== null ? clear : want;
          const d = angDiff(u.heading, want);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
          order.throttle = Math.abs(d) > 512 ? Math.round(FP * 0.25) : FP;
          if (u.blocked && Math.abs(d) < 512) order.throttle = -Math.round(FP * 0.7);
        } else if (hold) {
          order.throttle = 0;                         // inside the circle: stop and hold it
          if (u.blocked) order.throttle = -Math.round(FP * 0.5);
        } else if (u.blocked) {
          const esc = escapeHeading(u.x, u.y);
          if (esc !== null) {
            const d = angDiff(u.heading, esc);
            order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
            order.throttle = Math.abs(d) > 512 ? Math.round(FP * 0.2) : FP;
          } else {
            order.throttle = -FP; order.steer = FP;
          }
        }
      }

      // --- weapons
      if (tgt) {
        if (gun.mode === "direct") {
          order.aimAt = [tgt.x, tgt.y];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, tgt.x, tgt.y))) <= gun.aimTolerance;
          if (u.reload === 0 && aimed && tgtD <= gun.maxRange && tgtD >= (gun.minRange || 0) &&
              !laneBlocked(u, tgt.x, tgt.y, friends)) {
            order.fire = true;
          }
        } else if (gun.mode === "indirect") {
          if (u.reload === 0 && u.ammo !== 0 && tgtD >= gun.minRange && tgtD <= gun.maxRange &&
              !laneBlocked(u, tgt.x, tgt.y, friends)) {
            order.fire = [tgt.x, tgt.y];
          }
        } else if (gun.mode === "lock") {
          order.target = tgt.id;
          const need = gun.lockTicks ?? 40;
          if (u.reload === 0 && (u.lockTicks ?? 0) >= need) order.fire = true;
        } else if (gun.mode === "none" && spec.secondary && u.reload2 === 0 && tgtD <= spec.secondary.maxRange) {
          order.fire = true;
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
