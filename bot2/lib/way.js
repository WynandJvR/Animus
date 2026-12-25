'use strict'
// THE WAY - a temporary way of our own filler from the walk to a stand that reaches a cell nothing else reaches.
// A pillar (one column up from a walk's floor), a lift (a tower beside a floor) and a ring (a level ledge under a layer) are
// each one SHAPE of it, and each refused every place its own shape did not fit: the castle's upper cells had "no walk stand,
// no pillar foot, no lift, no ring" side by side for days - 171 rounds of a day placed 416 blocks (2026-11-15). A player asks
// one question - which blocks do I lay to stand where I can reach it - and so does this: ONE search over the body's own steps,
// each free (a floor is there) or a block or two of filler (the floor laid): along, a step up, a tower under the feet.
// PURE: the plan only, over ring.js's world interface.
//   w = { at, isAirish, isSolid, usable(b) -> a face a click places against, jobHas(x,y,z), protected(x,y,z), hot(x,y,z),
//         bare(x,y,z) -> nothing at all in the cell (absent: whatever the body passes will do),
//         airDown(x,y,z), floorTop(x,y,z) -> a floor's real top (absent: whole blocks), fills(x,y,z) -> a cell of the build still to be filled, SAFE_DROP }
//   opts: { starts: [{x,y,z,cost}] the walk's stands near the cell; walk(p) -> the walk model's steps from p; goal(s) -> true
//           when a body at the stand s reaches the cell with a face of it to click; target {x,y,z}; refused(r) -> a promise of
//           a reason against a block at r (the room rules: the dear question - asked of a found way's blocks only, the search
//           run again without the refused one); edgeDrop: the deepest fall allowed beside a stand of the way (SAFE_DROP unless
//           the caller says the body may stand over more); keep: cells (keys) no block may go in - a standing way's own, walked
//           back through; maxBlocks, maxNodes; tick() -> a promise; stats }
// -> a promise of null or { from, steps: [{ x, y, z, lay: [{x,y,z}] }], blocks: [{x,y,z}] in laying order, target, deepest }
const key = p => `${p.x},${p.y},${p.z}`
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const ROUND = SIDES.concat([[1, 1], [1, -1], [-1, 1], [-1, -1]])
const NONE = { laid: new Set(), body: new Set() } // (nothing laid yet: nothing of the way's own to run into)
const GUESS = 1.5
const LAY = 4 // (a block laid and taken back, in walked cells)

// a small binary heap on .f
class Heap {
  constructor () { this.a = [] }
  get size () { return this.a.length }
  push (n) { const a = this.a; let i = a.length; a.push(n); while (i > 0) { const p = (i - 1) >> 1; if (a[p].f <= n.f) break; a[i] = a[p]; i = p } a[i] = n }
  pop () { const a = this.a; const top = a[0]; const n = a.pop(); if (a.length) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= a.length) break; if (c + 1 < a.length && a[c + 1].f < a[c].f) c++; if (a[c].f >= n.f) break; a[i] = a[c]; i = c } a[i] = n } return top }
}

function search (w, opts, banned, st) {
  const edgeDrop = opts.edgeDrop != null ? opts.edgeDrop : w.SAFE_DROP
  const maxBlocks = opts.maxBlocks == null ? 24 : opts.maxBlocks; const maxNodes = opts.maxNodes || 6000
  const t = opts.target
  const no = r => { st.why[r] = (st.why[r] || 0) + 1 }
  const open = (x, y, z) => { const b = w.at(x, y, z); return !!b && w.isAirish(b) }
  const solid = (x, y, z) => { const b = w.at(x, y, z); return !!b && w.isSolid(b) }
  // THE BODY'S REAL HEIGHT at a stand - a carpet, a lantern, a slab holds it lower than a whole block: a block up from there is
  // past a jump (1.2 - the walk model's own measure), and a tower's block has no whole cell to go in under the feet
  const RISE = 1.2
  const topOf = (x, y, z, laid) => laid.has(`${x},${y - 1},${z}`) || !w.floorTop ? y : w.floorTop(x, y - 1, z)
  // (what a click hangs a block on: a block of the world with a face, or one of the way's own)
  const face = (x, y, z, laid) => laid.has(`${x},${y},${z}`) || w.usable(w.at(x, y, z))
  // may a block of ours stand at r: open, no cell of the build (it goes in there)
  const mayLay = (x, y, z) => {
    if (!open(x, y, z)) return false
    if (w.jobHas(x, y, z)) { no('a build cell where the block would go'); return false }
    if (banned.has(`${x},${y},${z}`)) return false
    if (w.bare && !w.bare(x, y, z)) { no('a plant where the block would go'); return false }
    return true
  }
  // (the finished build's walking space: a way comes down when its cells are done, so it may stand there - at a price, and said)
  const dear = lay => { let n = 0; if (w.protected) for (const b of lay) if (w.protected(b.x, b.y, b.z)) n += 3; return n }
  // the deepest fall beside a stand, the corners too (a knock goes any way, a corner only past an open side): 0 where a wall or
  // a floor (the way's own too) is
  const fallBeside = (x, y, z, laid) => {
    let d = 0
    const shut = (dx, dz) => laid.has(`${x + dx},${y},${z + dz}`) || !open(x + dx, y, z + dz)
    for (const [dx, dz] of ROUND) {
      if (dx && dz && shut(dx, 0) && shut(0, dz)) continue
      if (laid.has(`${x + dx},${y - 1},${z + dz}`) || laid.has(`${x + dx},${y},${z + dz}`)) continue
      if (!open(x + dx, y, z + dz)) continue
      const a = w.airDown(x + dx, y, z + dz); const f = a == null ? Infinity : a - 1
      if (f > d) d = f
    }
    return d
  }
  // (the search's guess: the rest of the way to the reach of an arm, over-weighed: a way a block or two longer found in a
  //  tenth of the nodes beats the shortest one - body first)
  const guess = p => (Math.max(0, Math.hypot(p.x - t.x, p.z - t.z) - 3) * 2 + Math.max(0, t.y - p.y - 3) * (LAY + 1) + Math.max(0, p.y - t.y - 1) * 2) * GUESS
  const heap = new Heap(); const best = new Map()
  const push = n => { const k = key(n); const b = best.get(k); if (b != null && b <= n.g) return; best.set(k, n.g); n.f = n.g + guess(n); heap.push(n) }
  for (const s of opts.starts) push({ x: s.x, y: s.y, z: s.z, g: s.cost || 0, up: null, lay: [], n: 0, start: true })
  const chainOf = n => { const laid = new Set(); const body = new Set(); for (let q = n; q; q = q.up) { for (const b of q.lay) laid.add(key(b)); body.add(key(q)); body.add(`${q.x},${q.y + 1},${q.z}`) } return { laid, body } }
  let seen = 0
  return {
    // one slice of the search: `count` nodes; the found node, null when it has run out, undefined to go on
    slice (count) {
      for (let i = 0; i < count; i++) {
        if (!heap.size) return null
        const c = heap.pop()
        if (best.get(key(c)) < c.g) continue
        if (++seen > maxNodes) { no('the search ran to its end'); return null }
        st.nodes = seen
        if (!w.jobHas(c.x, c.y, c.z) && !w.jobHas(c.x, c.y + 1, c.z) && opts.goal(c)) return c
        const { laid, body } = c.lay.length || c.n ? chainOf(c) : NONE
        const step = (x, y, z, lay, cost) => {
          // (head room to come back by: a step down is jumped back up, a step up walked back down - never under a cell still to be
          //  built, which would go in there from the way)
          if (w.fills && ((y < c.y && w.fills(x, y + 2, z)) || (y > c.y && w.fills(c.x, c.y + 2, c.z)))) { no('through a cell still to be built'); return }
          // (never a block where the way itself walks: it is walked back the same way)
          if (lay.some(b => body.has(key(b)))) return
          if (laid.has(`${x},${y},${z}`) || laid.has(`${x},${y + 1},${z}`)) return
          if (c.n + lay.length > maxBlocks) { no('more blocks than I have for it'); return }
          if (w.hot(x, y, z)) { no('a fire beside it'); return }
          // (never through a cell still to be filled: built from the way, it would shut the way back)
          if (w.fills && (w.fills(x, y, z) || w.fills(x, y + 1, z))) { no('through a cell still to be built'); return }
          const all = lay.length ? new Set([...laid, ...lay.map(key)]) : laid
          const fall = fallBeside(x, y, z, all)
          if (fall > edgeDrop) { no('a stand over a drop'); return }
          push({ x, y, z, g: c.g + cost + dear(lay) + (fall > w.SAFE_DROP ? 2 : 0), up: c, lay, n: c.n + lay.length, fall: Math.max(c.fall || 0, fall) })
        }
        // the walk's own steps, where it can be walked back (a floor of nothing laid: an island the walk does not reach)
        for (const n of opts.walk(c)) {
          if (!opts.walk(n).some(q => q.x === c.x && q.y === c.y && q.z === c.z)) continue
          step(n.x, n.y, n.z, [], 1)
        }
        const under = laid.has(`${c.x},${c.y - 1},${c.z}`) || solid(c.x, c.y - 1, c.z)
        if (!under) continue // (on a ladder: nothing to lay from)
        // (IN A PLATE'S CELL - an open trapdoor or a door at the feet or the head: the walk's own steps alone, they know its edge.
        //  A block laid beyond an open shutter was a step through its plate)
        if (!open(c.x, c.y, c.z) || !open(c.x, c.y + 1, c.z)) continue
        const top = topOf(c.x, c.y, c.z, laid)
        const headroom = open(c.x, c.y + 2, c.z) && !laid.has(`${c.x},${c.y + 2},${c.z}`)
        for (const [dx, dz] of SIDES) {
          const x = c.x + dx; const z = c.z + dz
          if (!open(x, c.y + 1, z)) continue
          // along: the floor laid beside our own, against its side (or down onto what is under it)
          if (open(x, c.y, z) && !laid.has(`${x},${c.y - 1},${z}`) && !solid(x, c.y - 1, z) && mayLay(x, c.y - 1, z) &&
            (face(c.x, c.y - 1, c.z, laid) || face(x, c.y - 2, z, laid) || SIDES.some(([ax, az]) => face(x + ax, c.y - 1, z + az, laid)))) step(x, c.y, z, [{ x, y: c.y - 1, z }], 1 + LAY)
          // (off a floor of ours onto a floor of the world, or of ours: the walk model does not know our floor is there)
          else if (c.lay.length && open(x, c.y, z) && (laid.has(`${x},${c.y - 1},${z}`) || opts.stand(x, c.y, z))) step(x, c.y, z, [], 1)
          if (!headroom || !open(x, c.y + 2, z)) continue
          // a step up: the block at the feet's height beside us, on a floor there or on one laid for it
          if (open(x, c.y, z)) {
            if (c.y + 1 - top > RISE) { no('a step up from a low floor'); continue }
            if (!mayLay(x, c.y, z)) continue
            if (face(x, c.y - 1, z, laid) || SIDES.some(([ax, az]) => !(ax === -dx && az === -dz) && face(x + ax, c.y, z + az, laid))) step(x, c.y + 1, z, [{ x, y: c.y, z }], 2 + LAY)
            else if (face(c.x, c.y - 1, c.z, laid) && mayLay(x, c.y - 1, z)) step(x, c.y + 1, z, [{ x, y: c.y - 1, z }, { x, y: c.y, z }], 2 + 2 * LAY)
          } else if (c.lay.length && opts.stand(x, c.y + 1, z) && topOf(x, c.y + 1, z, laid) - top <= RISE) step(x, c.y + 1, z, [], 2) // (up from our floor onto the world's)
        }
        // a tower: the block under the feet as we jump
        if (headroom && top === c.y && open(c.x, c.y, c.z) && mayLay(c.x, c.y, c.z) && (laid.has(`${c.x},${c.y - 1},${c.z}`) || w.usable(w.at(c.x, c.y - 1, c.z)))) {
          // (the feet's own cell becomes our floor: walked back by digging it out again - never a cell the way crossed before)
          const x = c.x; const y = c.y + 1; const z = c.z
          if (c.n + 1 > maxBlocks) no('more blocks than I have for it')
          else {
            const all = new Set([...laid, key(c)]); const fall = fallBeside(x, y, z, all)
            if (fall > edgeDrop) no('a stand over a drop')
            else if (w.fills && w.fills(x, y + 1, z)) no('through a cell still to be built')
            else if (!w.hot(x, y, z)) push({ x, y, z, g: c.g + 1 + LAY + dear([c]) + (fall > w.SAFE_DROP ? 2 : 0), up: c, lay: [{ x, y: c.y, z }], n: c.n + 1, tower: true, fall: Math.max(c.fall || 0, fall) })
          }
        }
      }
      return undefined
    }
  }
}

// EACH CELL READ ONCE A PLAN: the search asks of the same few hundred cells from every side, and a live read works out the
// block's light and shapes each time - 1.9s a plan over the castle, most of it re-reading
function memoWorld (w, opts) {
  const memo = f => { const m = new Map(); return (x, y, z) => { const k = (x + 30000000) * 512 + (y + 128) + ',' + z; let v = m.get(k); if (v === undefined) { v = f(x, y, z); m.set(k, v === undefined ? null : v) } return v } }
  const walked = new Map()
  return [Object.assign({}, w, { at: memo(w.at), jobHas: memo(w.jobHas), fills: w.fills ? memo(w.fills) : null, protected: w.protected ? memo(w.protected) : null, hot: memo(w.hot), airDown: memo(w.airDown), floorTop: w.floorTop ? memo(w.floorTop) : null }),
    Object.assign({}, opts, { stand: memo(opts.stand), walk: p => { const k = key(p); let v = walked.get(k); if (!v) walked.set(k, (v = opts.walk(p))); return v } })]
}
async function planWay (w0, opts0) {
  const [w, opts] = memoWorld(w0, opts0)
  const tick = opts.tick || (async () => {}); const st = opts.stats || {}
  st.why = {}; st.nodes = 0; st.refused = 0
  const banned = new Set(opts.keep || [])
  for (let round = 0; round < 6; round++) {
    const s = search(w, opts, banned, st)
    let n
    while ((n = s.slice(24)) === undefined) await tick()
    if (!n) return null
    const steps = []; for (let q = n; q; q = q.up) steps.push(q)
    steps.reverse()
    const blocks = steps.flatMap(q => q.lay)
    let bad = null
    if (opts.refused) for (const b of blocks) { bad = await opts.refused(b); await tick(); if (bad) { banned.add(key(b)); st.refused++; st.lastRefusal = bad; break } }
    if (bad) continue
    return { from: { x: steps[0].x, y: steps[0].y, z: steps[0].z }, steps: steps.map(q => ({ x: q.x, y: q.y, z: q.z, lay: q.lay, tower: !!q.tower })), blocks, target: { x: n.x, y: n.y, z: n.z }, deepest: n.fall || 0, cost: n.g }
  }
  return null
}
// STRAIGHT UP WITH A LEDGE ROUND IT, where no way stands but over too deep a fall: a roof's tip 32 over the ground had none at all - every stand near it over more than the 17 a body
// lives through - and the last five blocks of a build were never laid, 2026-12-25. As a player does: a tower beside it as far as the fall allows, a floor of blocks on all eight
// sides of it for a slip to end on, and on up. Each column within an arm of the cell is asked, from the walk's own stand in it; the steps are a way's like any other - laid from the
// stand they are reached from, walked back and dug in turn. The search above finds none of these: its ways rise as stairs, and a stair has no column to lay a floor round.
// (FOR THE BODY'S OWN SLIP ONLY, crouched as it stands up there: that lands within a block and a half. A knock lands three to four out, past any ledge worth its blocks - what stands
//  between it and a death is the caller's: nothing goes up, and what is up comes down, with a shooter in sight; audit)
//   opts as planWay's (starts, goal, target, edgeDrop, maxBlocks, keep, tick, stats) -> its answer, with `ledges`, or null
// (also(s) -> how many other cells still to come the stand s reaches: each is worth ALSO, the climb to it saved. The cheapest tower to a tip's first log left its third to a second
//  one of 33 - twice up and down where once does; audit)
const ALSO = 5 * LAY
async function planTower (w0, opts0) {
  const [w, opts] = memoWorld(w0, opts0); const tick = opts.tick || (async () => {}); const st = opts.stats || {}
  const why = st.towerWhy = {}; const no = r => { why[r] = (why[r] || 0) + 1 }; const t = opts.target; const drop = opts.edgeDrop != null ? opts.edgeDrop : w.SAFE_DROP; const most = opts.maxBlocks == null ? 24 : opts.maxBlocks
  const keep = new Set(opts.keep || [])
  const open = (x, y, z) => { const b = w.at(x, y, z); return !!b && w.isAirish(b) }
  const mayLay = (x, y, z) => open(x, y, z) && !w.jobHas(x, y, z) && !keep.has(`${x},${y},${z}`) && (!w.bare || w.bare(x, y, z))
  // the deepest fall beside a stand over what is laid by then, the corners too
  const fall = (s, laid) => {
    const shut = (dx, dz) => laid.has(`${s.x + dx},${s.y},${s.z + dz}`) || !open(s.x + dx, s.y, s.z + dz); let d = 0
    for (const [dx, dz] of ROUND) {
      if (shut(dx, dz) || (dx && dz && shut(dx, 0) && shut(0, dz))) continue
      const x = s.x + dx; const z = s.z + dz; const a = w.airDown(x, s.y, z); let f = a == null ? Infinity : a - 1
      for (let y = s.y - 1; y >= s.y - 1 - Math.min(f, 64); y--) if (laid.has(`${x},${y},${z}`)) { f = s.y - 1 - y; break }
      if (f > d) d = f
    }
    return d
  }
  // (every stand of a way, over what is laid when it is stood on: only when a ledge goes in - straight up it is the new stand's alone)
  const deepest = (list, over = Infinity) => { const laid = new Set(); let d = 0; for (const s of list) { for (const b of s.lay) laid.add(key(b)); d = Math.max(d, fall(s, laid)); if (d > over) break } return d }
  let best = null; const also = opts.also || (() => 0); const all = opts.alsoAll || 0
  // (the likely best first: what costs more than one found is dropped on its way up)
  const least = s => (s.cost || 0) + (t.y - s.y) * LAY
  for (const s of opts.starts.filter(s => Math.abs(s.x - t.x) <= 4 && Math.abs(s.z - t.z) <= 4 && s.y <= t.y).sort((a, b) => least(a) - least(b))) {
    await tick()
    const under = w.at(s.x, s.y - 1, s.z); if (!w.usable(under) || (w.floorTop && w.floorTop(s.x, s.y - 1, s.z) !== s.y)) { no('no whole floor at its foot'); continue }
    let list = [{ x: s.x, y: s.y, z: s.z, lay: [], tower: false }]; let n = 0; let ledges = 0; let c = list[0]
    let laid = new Set(); let deep = fall(c, laid); if (deep > drop) { no('a deep fall at its foot already'); continue }
    for (;;) {
      if (!w.jobHas(c.x, c.y, c.z) && !w.jobHas(c.x, c.y + 1, c.z) && opts.goal(c)) {
        const more = also(c); const cost = (s.cost || 0) + n * LAY + list.length - more * ALSO
        if (!best || cost < best.cost) best = { from: { x: s.x, y: s.y, z: s.z }, steps: list, blocks: list.flatMap(q => q.lay), target: { x: c.x, y: c.y, z: c.z }, deepest: deep, ledges, more, cost }
        if (more >= all) break // (else on up: a block higher may reach the rest)
      }
      if (c.y > t.y + 3) { no('no stand of it reaches'); break }
      const up = { x: c.x, y: c.y + 1, z: c.z, lay: [{ x: c.x, y: c.y, z: c.z }], tower: true }
      if (!open(c.x, c.y + 2, c.z) || !mayLay(c.x, c.y, c.z) || (w.fills && w.fills(c.x, c.y + 2, c.z)) || w.hot(up.x, up.y, up.z)) { no('no room straight up'); break }
      let next = list.concat(up); laid.add(key(c)); const f = fall(up, laid)
      if (f <= drop) deep = Math.max(deep, f); else {
        await tick()
        // (the highest of its stands with room for one: the most of the tower above is caught)
        let led = null
        for (let k = list.length - 1; k > 0 && !led; k--) {
          if (!list[k].tower || up.y - list[k].y > drop) continue
          const add = ledgeAt(w, list, list[k], mayLay); if (!add) continue
          const cand = list.slice(0, k + 1).concat(add, list.slice(k + 1), up); const d = deepest(cand, drop); if (d <= drop) { led = cand; deep = d }
        }
        if (!led) { no('no ledge to be laid under the fall'); break }
        next = led; ledges++; laid = new Set(next.flatMap(q => q.lay.map(key)))
      }
      n = laid.size
      if (n > most) { no('more blocks than I have for it'); break }
      if (best && (s.cost || 0) + n * LAY - all * ALSO >= best.cost) { no('another costs less'); break }
      list = next; c = up
    }
  }
  if (best) best.cost += best.more * ALSO // (its price again, for the ways that go on from it)
  return best
}
// the steps that lay a ledge round the stand c of a way: the four sides from the stand itself, each corner from a side beside it (null: no room for a whole one)
function ledgeAt (w, list, c, mayLay) {
  const y = c.y - 1
  const body = new Set(list.flatMap(s => [key(s), `${s.x},${s.y + 1},${s.z}`])); const laid = new Set(list.flatMap(s => s.lay.map(key)))
  const open = (x, yy, z) => { const b = w.at(x, yy, z); return !!b && w.isAirish(b) }
  // (a block to lay there: none where one stands or the way has its own; false where none may)
  const want = (dx, dz) => { const q = { x: c.x + dx, y, z: c.z + dz }; if (laid.has(key(q)) || !open(q.x, y, q.z)) return null; return body.has(key(q)) || !mayLay(q.x, y, q.z) ? false : q }
  const stands = (dx, dz) => { const x = c.x + dx; const z = c.z + dz; return open(x, c.y, z) && open(x, c.y + 1, z) && !laid.has(`${x},${c.y},${z}`) && !laid.has(`${x},${c.y + 1},${z}`) && !w.hot(x, c.y, z) && !(w.fills && (w.fills(x, c.y, z) || w.fills(x, c.y + 1, z))) }
  const sides = []; for (const [dx, dz] of SIDES) { const q = want(dx, dz); if (q === false) return null; if (q) sides.push(q) }
  const from = new Map() // (side -> the corners laid from it)
  for (const [dx, dz] of ROUND.slice(4)) {
    const q = want(dx, dz); if (q === false) return null; if (!q) continue
    const s = [[dx, 0], [0, dz]].filter(a => stands(a[0], a[1])).sort((a, b) => (from.has(b.join()) ? 1 : 0) - (from.has(a.join()) ? 1 : 0))[0]
    if (!s) return null
    if (!from.has(s.join())) from.set(s.join(), []); from.get(s.join()).push(q)
  }
  const out = []; const at = (dx, dz, lay) => out.push({ x: c.x + dx, y: c.y, z: c.z + dz, lay, tower: false })
  let first = sides
  for (const [s, lay] of from) { const [dx, dz] = s.split(',').map(Number); at(dx, dz, first); first = []; at(0, 0, lay) }
  if (first.length) { const s = SIDES.find(a => stands(a[0], a[1])); if (!s) return null; at(s[0], s[1], first); at(0, 0, []) }
  return out.length ? out : null
}
module.exports = { planWay, planTower, LAY }
