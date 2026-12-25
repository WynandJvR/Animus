'use strict'
// THE LAY OF THE LAND: a walk's coarse way over the ground in view. A long walk went in straight legs at its target, whatever stood between: up a 200-high peak over
// the shore it had landed on and into the bowl behind it, five minutes, with flat ground round the west of it in plain sight, 2026-12-24 09:06. A player looks up, sees
// the mountain and walks round. Asked only where the straight line climbs (dear), so a walk over open country costs a dozen looks a leg.
// PURE: top(x, z) -> { y, water } the ground's height in a column, or null where none is known (not loaded); bad(x, z) -> no way through here (somebody's place).
const G = 8 // (a look every so many blocks: a slope shows, a boulder does not)
const FAR = 1.15 // (country not in view, a block of it: as easy as any, a little dearer than flat ground seen)
const MAX = 1400 // (squares looked at)
// a stretch of d blocks from height a to height b, in blocks of flat walking: a climb is slow, a drop less so, and what is steeper than a stair is dug or bridged
function step (a, b, d, sail = false) {
  const dy = b.y - a.y; const up = Math.max(0, dy)
  return d + up * 1.5 + Math.max(0, -dy) * 0.3 + Math.max(0, Math.abs(dy) - d) * 6 + (b.water && !sail ? d * 3 : 0)
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z)
// (sail: the straight line's water is a boat's, no dearer than flat ground. Priced as swum, a bay 120 wide was walked round, 604 blocks for 380; audit)
// the straight line from p to q as far as it is in view -> { cost of the whole, seen: blocks of it in view, seenCost }
function straight (p, q, top, sail = false) {
  const L = dist(p, q); let last = top(p.x, p.z); if (!last) return null
  let c = 0; let at = 0
  for (let k = G; k <= L; k += G) {
    const t = top(Math.round(p.x + (q.x - p.x) * k / L), Math.round(p.z + (q.z - p.z) * k / L)); if (!t) break
    c += step(last, t, G, sail); last = t; at = k
  }
  return { cost: c + (L - at) * FAR, seen: at, seenCost: c }
}
// -> a promise of null (the straight line is as good) or [{x, z}], the way's points up to the edge of what is in view
async function wayOver (me, aim, { top, bad = () => false, tick = null, sail = false }) {
  const p = { x: Math.round(me.x), z: Math.round(me.z) }
  const s = straight(p, aim, top, sail); if (!s || s.seen < 2 * G || s.seenCost < s.seen * 1.5) return null
  const key = (i, j) => i + ',' + j; const X = i => p.x + i * G; const Z = j => p.z + j * G
  const best = new Map([['0,0', 0]]); const from = new Map(); const done = new Set(); const open = [{ i: 0, j: 0, g: 0, f: dist(p, aim) }]
  const known = (i, j) => { const q = { x: X(i), z: Z(j) }; const t = top(q.x, q.z); return t && !bad(q.x, q.z) ? t : null }
  // (the edge of what is in view is a way out only where the line on from it leads into what is not: let out behind it, the way left the mountain
  //  at its back and went "straight on" through it)
  const out = (i, j) => { const q = { x: X(i), z: Z(j) }; const L = dist(q, aim); for (let k = 2 * G; k < L; k += G) if (top(Math.round(q.x + (aim.x - q.x) * k / L), Math.round(q.z + (aim.z - q.z) * k / L))) return false; return true }
  let end = null; let n = 0
  while (open.length && n < MAX) {
    let b = 0; for (let k = 1; k < open.length; k++) if (open[k].f < open[b].f) b = k
    const c = open[b]; open[b] = open[open.length - 1]; open.pop()
    if (end && c.f >= end.cost) break
    const kc = key(c.i, c.j); if (done.has(kc)) continue
    done.add(kc); n++
    if (tick && n % 6 === 0) await tick() // (a square asks up to eight new columns: never more than a few ms in one piece)
    const here = top(X(c.i), Z(c.j)); if (!here) continue
    const rest = dist({ x: X(c.i), z: Z(c.j) }, aim); let edge = false
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        if (!di && !dj) continue
        const i = c.i + di; const j = c.j + dj; const k = key(i, j); if (done.has(k)) continue
        const t = known(i, j); if (!t) { if (!top(X(i), Z(j))) edge = true; continue }
        if (here.water && t.water) continue // (a stream is waded; open water is the boat's, and a bend out on it is where the boat turns back for the shore it left; audit)
        const g = c.g + step(here, t, G * Math.hypot(di, dj))
        if (g < (best.has(k) ? best.get(k) : Infinity)) { best.set(k, g); from.set(k, kc); open.push({ i, j, g, f: g + dist({ x: X(i), z: Z(j) }, aim) }) }
      }
    }
    const near = rest <= G * 1.5
    if ((near || (edge && out(c.i, c.j))) && (!end || c.g + rest * FAR < end.cost)) end = { k: kc, cost: c.g + rest * FAR }
  }
  if (!end || end.k === '0,0' || end.cost * 1.3 + 16 > s.cost) return null
  const way = []; for (let k = end.k; k; k = from.get(k)) { const [i, j] = k.split(',').map(Number); way.unshift({ x: X(i), z: Z(j) }) }
  return Object.assign(way.slice(1), { cost: Math.round(end.cost), straight: Math.round(s.cost), looked: n })
}
// the point of the way this leg goes for: the last one within `far` that the line there is no dearer to than the way itself (what is behind is dropped)
function legOn (me, way, top, far = 40) {
  let near = 0; for (let k = 1; k < way.length; k++) if (dist(me, way[k]) < dist(me, way[near])) near = k
  if (dist(me, way[near]) < G * 1.5) near++
  way.splice(0, near); if (!way.length) return null
  let pick = way[0]; let c = 0; let last = top(Math.round(me.x), Math.round(me.z)); let p = me
  for (const q of way) {
    const t = top(q.x, q.z); if (!t || !last) break
    c += step(last, t, dist(p, q)); last = t; p = q
    if (dist(me, q) > far) break
    const s = straight({ x: Math.round(me.x), z: Math.round(me.z) }, q, top); if (s && !t.water && s.cost <= c * 1.15 + 4) pick = q // (never a leg that ends in the water)
  }
  return pick
}
module.exports = { wayOver, legOn, straight, step, G }
