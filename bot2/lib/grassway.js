'use strict'
// GRASS FOR THE HIGH GARDENS. Grass takes silk touch to carry, so a cell drawn as grass is laid as dirt and turns by itself where grass stands near. On a roof none does: 16 of the castle's roof garden stayed
// dirt, 2026-12-25. But it climbs: from a block of it to dirt one aside and one up, along, or as much as three down. So a stair of dirt from the meadow to the roof, two abreast (by the game's own ticks two hours,
// one row takes five and a half), lit so it grows at night as well and nothing spawns on it. It grows by itself while the bot does other work; the last cell green, the stair is scaffold and comes down as any.
//   plan(w, ...)  pure: the cells in laying order
//   the ledger    memory.grassWay { job, foot, steps: [{ x, y, z, sup, mates, torch }], links, rest }: ours and wanted - no scaffold, no dig - until every drawn cell is green; then `down`
// The body's part is build.js (layGrass, takeGrass): its steps, its hands, its rules of a fall and a mob near
const mem = require('./memory')
const key = p => `${p.x},${p.y},${p.z}`
const at = k => { const [x, y, z] = k.split(',').map(Number); return { x, y, z } }
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const MAX_NODES = 60000
const DEEP = 8 // (blocks down past the stair's edge: a fall from there takes half the hearts)
const TORCH_EVERY = 4 // (a torch's 14 is 9 five blocks off, what the grass asks for over it)

class Heap {
  constructor () { this.a = [] }
  push (n) { const a = this.a; let i = a.length; a.push(n); while (i) { const p = (i - 1) >> 1; if (a[p].f <= n.f) break; a[i] = a[p]; i = p } a[i] = n }
  pop () { const a = this.a; const r = a[0]; const n = a.pop(); if (a.length) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= a.length) break; if (c + 1 < a.length && a[c + 1].f < a[c].f) c++; if (a[c].f >= n.f) break; a[i] = a[c]; i = c } a[i] = n } return r }
}
// w: { soil(x,y,z): grass or dirt | grass(x,y,z) | open(x,y,z): air | seeThrough(x,y,z): light goes through it, a plant over the grass | solid(x,y,z): a face to click on | barred(x,y,z): no block of ours there }
// from: grass cells to start at; want: the dirt cells to turn. -> null or { foot, steps: [{ x, y, z, sup }], reached: Set }
// (from: { x, y, z, cost } - what the walk to it costs)
// (dirt cells that turn from one another are one PATCH; the search knows a cell by what patches the way to it has fed, so a stair goes on over the garden to the next patch where that is what it takes)
// takes(found): is this end good enough - null: go on looking
const PATCHES = 4; const FURTHER = 40 // (how much dearer than the first end, in the search's cost: about 15 steps)
async function stair (w, { from, want, dirt, tick = null, takes }) {
  const goals = new Map(); let patches = 0
  for (const p of want) if (!goals.has(key(p))) { const all = spreads(w, new Set([key(p)]), dirt); const bit = patches < PATCHES ? 1 << patches++ : 0; for (const q of want) if (all.has(key(q)) && !goals.has(key(q))) goals.set(key(q), bit) }
  if (!goals.size || !from.length) return null
  const full = (1 << patches) - 1
  // (what is left at least: to one aside of the nearest cell of each patch not fed yet, two a step, and one more for what each step up stands on)
  const cellsAt = [...Array(patches).keys()].map(i => want.filter(p => goals.get(key(p)) === 1 << i))
  const h = (p, fed) => { let m = 0; for (let i = 0; i < patches; i++) { if (fed & (1 << i)) continue; let b = Infinity; for (const c of cellsAt[i]) { const up = Math.max(c.y - 1 - p.y, 0); b = Math.min(b, 2 * Math.max(Math.max(Math.abs(c.x - p.x) - 1, 0) + Math.max(Math.abs(c.z - p.z) - 1, 0), up) + up) } m = Math.max(m, b) } return m }
  // (a cell I lay, and stand on: open, and three over it for the body coming up from the step below)
  const lays = p => w.open(p.x, p.y, p.z) && !w.barred(p.x, p.y, p.z) && [1, 2, 3].every(d => w.open(p.x, p.y + d, p.z))
  // (what turns once this one is grass: one aside, corners too, from one up to three down)
  const feeds = p => { let m = 0; for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 1; dy >= -3; dy--) { const q = { x: p.x + dx, y: p.y + dy, z: p.z + dz }; const b = goals.get(key(q)); if (b && w.seeThrough(q.x, q.y + 1, q.z)) m |= b } return m }
  const heap = new Heap(); const best = new Map(); const prev = new Map(); const shut = new Set(); let n = 0; let first = null
  // (NEVER IN ITS OWN WAY: a stair turning back over itself had its 19th step in the head room of the 17th - laid from above, and no way down again but through it, 2026-12-25)
  const inWay = (k, q) => { for (let a = k; a; a = prev.get(a) && prev.get(a).k) { const p = at(a); if (p.x === q.x && p.z === q.z && q.y > p.y && q.y - p.y <= 3) return true } return false }
  for (const p of from) { const k = key(p) + ',0'; best.set(k, p.cost || 0); prev.set(k, null); heap.push({ p, g: p.cost || 0, f: (p.cost || 0) + h(p, 0), dir: null, fed: 0 }) }
  while (heap.a.length && n++ < MAX_NODES) {
    const c = heap.pop(); const k = key(c.p) + ',' + c.fed; if (c.g > best.get(k) || shut.has(k)) continue
    shut.add(k) // (its way here is final: what is laid out from it is asked against that)
    if (first !== null && c.g > first + FURTHER) break
    if (tick && n % 200 === 0) await tick()
    if (prev.get(k) && c.fed && (c.fed !== prev.get(k).fed || c.fed === full)) {
      if (first === null) first = c.g
      const steps = []; for (let q = k; prev.get(q); q = prev.get(q).k) steps.push(Object.assign(at(q), prev.get(q).sup ? { sup: prev.get(q).sup } : {}))
      steps.reverse(); let foot = k; while (prev.get(foot)) foot = prev.get(foot).k
      if (tick) await tick() // (an end is a look of its own at all that would turn)
      const r = takes({ foot: at(foot), steps }, c.fed === full); if (r) return r
    }
    for (const [dx, dz] of SIDES) for (const dy of [1, 0]) {
      const q = { x: c.p.x + dx, y: c.p.y + dy, z: c.p.z + dz }; if (!lays(q) || goals.has(key({ x: q.x, y: q.y - 1, z: q.z }))) continue // (never on what is to turn)
      const fed = c.fed | feeds(q); const kq = key(q) + ',' + fed; if (shut.has(kq)) continue
      let sup = null
      if (dy) { const u = { x: q.x, y: c.p.y, z: q.z }; if (!w.solid(u.x, u.y, u.z)) { if (!w.open(u.x, u.y, u.z) || w.barred(u.x, u.y, u.z)) continue; sup = u } }
      const turn = c.dir && (c.dir[0] !== dx || c.dir[1] !== dz) ? 1 : 0
      // (no room for the second row beside it: one row of the stair is the slow half of it)
      const lone = [[dz, dx], [-dz, -dx]].some(([a, b]) => lays({ x: q.x + a, y: q.y, z: q.z + b })) ? 0 : 3
      const g = c.g + 2 + (sup ? 1 : 0) + turn + lone; if (g >= (best.has(kq) ? best.get(kq) : Infinity) || inWay(k, q) || (sup && inWay(k, sup))) continue
      best.set(kq, g); prev.set(kq, { k, sup, fed: c.fed }); heap.push({ p: q, g, f: g + h(q, fed), dir: [dx, dz], fed })
    }
  }
  return null
}
// what turns green by itself once `green` is grass, through the dirt there is
// (NOT ON THROUGH WHAT IS GRASS ALREADY: that is green and sheds as it is. Followed, the stair's foot led out over the whole meadow in view, once for every end looked at, and the planning held the
//  event loop for 27.8 and 9.8 s, 2026-12-25)
function spreads (w, green, dirt) {
  const out = new Set(green); const q = [...green].map(at)
  while (q.length) { const p = q.pop(); if (!w.seeThrough(p.x, p.y + 1, p.z)) continue; for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 1; dy >= -3; dy--) { const c = { x: p.x + dx, y: p.y + dy, z: p.z + dz }; const k = key(c); if (!out.has(k) && !w.grass(c.x, c.y, c.z) && dirt(c) && w.seeThrough(c.x, c.y + 1, c.z)) { out.add(k); q.push(c) } } }
  return out
}
// the few blocks from what will be green over to a cell that stands apart, any that lies against something; no stair, the body stays on the garden
function link (w, green, want, laid, body) {
  const goals = new Set(want.map(key)); const from = new Map([...green].map(k => [k, null])); let q = [...green]
  for (let d = 0; d < 6 && q.length; d++) {
    const nx = []
    for (const k of q) {
      const p = at(k); if (!w.seeThrough(p.x, p.y + 1, p.z) || laid.has(key({ x: p.x, y: p.y + 1, z: p.z }))) continue
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 1; dy >= -3; dy--) {
        const c = { x: p.x + dx, y: p.y + dy, z: p.z + dz }; const kc = key(c); if (from.has(kc) || body.has(kc)) continue
        if (goals.has(kc) && w.seeThrough(c.x, c.y + 1, c.z)) { const cells = []; for (let s = k; from.get(s) !== null; s = from.get(s)) cells.push(at(s)); return { cells: cells.reverse(), turns: c } }
        if (!w.open(c.x, c.y, c.z) || w.barred(c.x, c.y, c.z) || !w.seeThrough(c.x, c.y + 1, c.z) || goals.has(key({ x: c.x, y: c.y - 1, z: c.z })) || green.has(key({ x: c.x, y: c.y - 1, z: c.z }))) continue // (never on what is to turn: it would keep the light off)
        if (![[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].some(([a, b, e]) => w.solid(c.x + a, c.y + b, c.z + e))) continue
        from.set(kc, k); nx.push(kc)
      }
    }
    q = nx
  }
  return null
}
// THE WHOLE OF IT: the stair, its second row, the links, the torches. rest: cells nothing reaches
// (EVERY LINK FROM A STEP OF IT, by the hand: a stair ending three over the garden's floor has no walk down to it and back, and its one link block was never laid; found in the stand, 2026-12-25. The first
//  that leaves nothing over is taken; none in ENDS that feed all, or in FURTHER: the best there was)
const ENDS = 12; const ARM = 4
async function plan (w, { from, want, dirt, tick = null }) {
  { const o = Object.assign({}, w); const keep = f => { const m = new Map(); return (x, y, z) => { const k = `${x},${y},${z}`; let v = m.get(k); if (v === undefined) { v = o[f](x, y, z); m.set(k, v) } return v } }; w = {}; for (const f of Object.keys(o)) w[f] = keep(f); const d0 = dirt; o.dirt = (x, y, z) => d0({ x, y, z }); const d1 = keep('dirt'); dirt = p => d1(p.x, p.y, p.z) } // (the same few cells are asked for by thousands of ways)
  let best = null; let n = 0; const worth = p => p.rest.length * 100 + p.links.filter(l => l.at == null).length
  const r = await stair(w, { from, want, dirt, tick, takes: (s, all) => { const p = whole(w, s, want, dirt); if (p && (!best || worth(p) < worth(best))) best = p; if (all) n++; return best && (!worth(best) || n >= ENDS) ? best : null } })
  return r || best
}
function whole (w, s, want, dirt) {
  const laid = new Set(s.steps.flatMap(p => [key(p)].concat(p.sup ? [key(p.sup)] : [])))
  const body = new Set([s.foot, ...s.steps].flatMap(p => [1, 2, 3].map(d => key({ x: p.x, y: p.y + d, z: p.z })))) // (where I walk)
  let before = s.foot
  for (const p of s.steps) {
    const dx = p.x - before.x; const dz = p.z - before.z; before = p
    for (const [a, b] of [[dz, dx], [-dz, -dx]]) {
      const q = { x: p.x + a, y: p.y, z: p.z + b }; const k = key(q)
      if (laid.has(k) || body.has(k) || !w.open(q.x, q.y, q.z) || w.barred(q.x, q.y, q.z) || !w.seeThrough(q.x, q.y + 1, q.z) || laid.has(key({ x: q.x, y: q.y + 1, z: q.z })) || laid.has(key({ x: q.x, y: q.y - 1, z: q.z })) || want.some(c => c.x === q.x && c.z === q.z && c.y < q.y)) continue
      // (THE SECOND SIDE TOO WHERE THE FALL BESIDE IT IS A DEEP ONE: the body goes up the middle of three)
      if (p.mates && !(w.fall(q.x, q.y, q.z) > DEEP)) break
      p.mates = (p.mates || []).concat(q); laid.add(k)
    }
  }
  // (a torch on the second row, out of my way)
  let since = TORCH_EVERY; for (const p of s.steps) { since++; const m = p.mates && p.mates[0]; const t = m && { x: m.x, y: m.y + 1, z: m.z }; if (since > TORCH_EVERY && t && !laid.has(key(t)) && !body.has(key(t)) && w.open(t.x, t.y, t.z)) { p.torch = t; since = 1 } }
  // (every step of it sheds grass, and the second row: three down, one aside)
  let green = spreads(w, new Set(s.steps.flatMap(p => [p, ...(p.mates || [])]).map(key)), dirt); const links = []; let rest = want.filter(p => !green.has(key(p)))
  while (rest.length) {
    const l = link(w, green, rest, laid, body); if (!l) break
    for (const c of l.cells) { links.push(c); laid.add(key(c)) }
    green = spreads(w, new Set([...green, ...l.cells.map(key), key(l.turns)]), dirt); rest = want.filter(p => !green.has(key(p)))
  }
  // (the step each link is laid from: the nearest)
  for (const l of links) { const d = s.steps.map(p => Math.max(...[1.27, 1.62].map(e => Math.hypot(p.x - l.x, p.y + 0.5 + e - l.y, p.z - l.z)))); const m = Math.min(...d); if (m <= ARM) l.at = d.indexOf(m) }
  const p = { foot: s.foot, steps: s.steps, links, rest, blocks: laid.size }
  return sound(p) ? p : null
}
// what grass stands near enough to come to by itself, through the dirt there is
function fed (w, c, dirt) {
  const seen = new Set([key(c)]); const q = [c]
  while (q.length && seen.size < 400) { const p = q.pop(); if (!w.seeThrough(p.x, p.y + 1, p.z)) continue; for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 3; dy++) { const s = { x: p.x + dx, y: p.y + dy, z: p.z + dz }; const k = key(s); if (seen.has(k)) continue; if (w.grass(s.x, s.y, s.z) && w.seeThrough(s.x, s.y + 1, s.z)) return true; if (dirt(s)) { seen.add(k); q.push(s) } } }
  return false
}
// ---- the ledger
const cellsOf = g => g.steps.flatMap(s => [...(s.sup ? [s.sup] : []), { x: s.x, y: s.y, z: s.z }, ...(s.mates || [])]).concat(g.links)
// (none of its own blocks where the body walks it)
function sound (g) { const own = new Set(cellsOf(g).map(key)); return ![g.foot, ...g.steps].some(p => [1, 2, 3].some(d => own.has(key({ x: p.x, y: p.y + d, z: p.z })))) }
function state (job) { const g = mem.get().grassWay; return g && g.job === job ? g : null }
let memo = { g: null, set: new Set() }
// (is this block of the stair, a torch on it too, and still wanted)
function holds (k) { const g = mem.get().grassWay; if (!g || g.free) return false; if (memo.g !== g) memo = { g, set: new Set(cellsOf(g).concat(g.steps.filter(s => s.torch).map(s => s.torch)).map(key)) }; return memo.set.has(k) }
function save (g) { mem.set('grassWay', g); memo = { g: null, set: new Set() }; applyZones() }
// (no dig, no planting and no pillar of anybody's near it; a box a few steps, the walk asks each of them of every cell)
function applyZones () {
  const g = mem.get().grassWay; const boxes = []
  if (g && !g.free) for (let i = 0; i < g.steps.length; i += 4) { const l = g.steps.slice(i, i + 4).flatMap(s => [s, ...(s.sup ? [s.sup] : []), ...(s.mates || [])]).concat(i ? [] : [g.foot]); const m = (f, k) => Math[f](...l.map(p => p[k])); boxes.push({ x1: m('min', 'x'), x2: m('max', 'x'), y1: m('min', 'y'), y2: m('max', 'y') + 1, z1: m('min', 'z'), z2: m('max', 'z') }) }
  require('./move').setZones('grassway', boxes)
}
module.exports = { plan, sound, spreads, fed, state, holds, save, cellsOf, applyZones }
