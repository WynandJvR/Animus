'use strict'
// THE STEP UP TO A DOOR. A plan ends at its walls, and where the land lies lower than it was drawn on, a door hangs over the
// ground: a one-way drop out, no walk in. A tower's door hung three over the slope, and once its walls were closed the last
// two cells of its room waited "for a way in" for good, 2026-12-25. What is missing belongs to the build as its footing does.
//   stepsFor(w, door, sides, opts) -> { cells: [{x,y,z}], ok: true } (none: the door can be walked to) or { cells: [], ok: false, why }
//     or null: ground not loaded
// PURE over w.kind(x,y,z), the build read as FINISHED over the live ground:
//   'open' a body passes, 'floor' solid with a full top, 'water', 'shut' (no floor and no way through: lava, a fence, leaves), null not loaded
// and w.mayFill(x,y,z): a cell a block of ours may go into (no cell of the plan, nobody else's place).
// The search goes OUT from the door, four ways, a step of one up or down at most - walked the same in both directions - the fewest
// blocks first, then the fewest steps, until open ground past the box. Doors only: a gate or an open archway is not looked at. A column too low is filled whole, from its ground up: no
// block hangs, and each stands on the one under it. Water before the door is filled as the footing fills it, down to the bed.
const MAX_BLOCKS = 12 // (a door; past it the drop is no doorstep's - a balcony's door, a cliff)
const CAP = 4000 // (columns looked at)
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
function stepsFor (w, door, sides, { box, past = 4, maxBlocks = MAX_BLOCKS, cap = CAP } = {}) {
  const out = p => p.x < box.x1 - past || p.x > box.x2 + past || p.z < box.z1 - past || p.z > box.z2 + past
  let unloaded = false
  const memo = new Map()
  const kind = (x, y, z) => { const k = x + ',' + y + ',' + z; let v = memo.get(k); if (v === undefined) { v = w.kind(x, y, z); memo.set(k, v); if (v === null) unloaded = true } return v }
  const open = (x, y, z) => kind(x, y, z) === 'open'
  // the levels a body can come to in the column x,z from one at height h: [{ h, fill: [y..] }]
  const levels = (x, z, h) => {
    const r = []
    for (const t of [h, h - 1, h + 1]) if (kind(x, t - 1, z) === 'floor' && open(x, t, z) && open(x, t + 1, z)) r.push({ h: t, fill: [] })
    if (r.length) return r
    for (const t of [h - 1, h]) {
      if (!open(x, t, z) || !open(x, t + 1, z)) continue
      const fill = []; let y = t - 1
      for (; fill.length <= maxBlocks; y--) { const k = kind(x, y, z); if ((k !== 'open' && k !== 'water') || !w.mayFill(x, y, z)) break; fill.push(y) }
      if (fill.length && fill.length <= maxBlocks && kind(x, y, z) === 'floor') r.push({ h: t, fill })
    }
    return r
  }
  const start = { x: door.x, y: door.y, z: door.z, cost: 0, blocks: 0, prev: null, fill: [] }
  const best = new Map(); const buckets = []
  const put = n => { const k = n.x + ',' + n.y + ',' + n.z; const b = best.get(k); if (b !== undefined && b <= n.cost) return; best.set(k, n.cost); (buckets[n.cost] || (buckets[n.cost] = [])).push(n) }
  const STEPS = 200 // (a block weighs more than any walk round it here)
  const grow = (p, dirs) => {
    for (const [dx, dz] of dirs) {
      const x = p.x + dx; const z = p.z + dz
      // (a column once a way: filled for a level of it, the same way's other level there is under the fill - 127 of 1716 drawn slopes had a step nobody could walk up)
      let twice = false; for (let q = p; q && !twice; q = q.prev) twice = q.x === x && q.z === z; if (twice) continue
      for (const l of levels(x, z, p.y)) {
        // (a step up asks for head room over the lower of the two)
        if (l.h > p.y && !open(p.x, p.y + 2, p.z)) continue
        if (l.h < p.y && !open(x, l.h + 2, z)) continue
        if (p.blocks + l.fill.length > maxBlocks) continue
        put({ x, y: l.h, z, cost: p.cost + l.fill.length * STEPS + 1, blocks: p.blocks + l.fill.length, prev: p, fill: l.fill })
      }
    }
  }
  grow(start, typeof sides[0] === 'number' ? [sides] : sides)
  let seen = 0
  for (let c = 0; c < buckets.length; c++) {
    const b = buckets[c]; if (!b) continue
    for (let i = 0; i < b.length; i++) {
      const p = b[i]; if (best.get(p.x + ',' + p.y + ',' + p.z) < p.cost) continue
      if (out(p) && !p.fill.length) {
        const cells = []; for (let q = p; q; q = q.prev) for (const y of q.fill) cells.push({ x: q.x, y, z: q.z })
        return { ok: true, cells: cells.sort((a, b2) => a.y - b2.y), seen }
      }
      if (++seen > cap) return { ok: false, cells: [], why: `no end to the search in ${cap} steps`, seen }
      grow(p, DIRS)
    }
    buckets[c] = null
  }
  if (unloaded) return null
  return { ok: false, cells: [], why: `no way of ${maxBlocks} blocks or fewer`, seen }
}
module.exports = { stepsFor, MAX_BLOCKS }
