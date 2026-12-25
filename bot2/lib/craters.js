'use strict'
// A BLAST'S HOLE IS PUT BACK. Creepers blew up round the bot again and again on the castle site and the holes stood:
// pits in the yard and the plaza the walks went round or fell into, and the site looked a wreck (the operator,
// 2026-10-02). A player who lets one go off fills the hole. Every explosion near home or the build is remembered by
// what it took - the server says where it went off (the explosion packet: centre, radius), and the block updates
// that follow say which blocks went and what each was - and a day task puts the ground back: bottom up, dirt for
// soil and stone, never into a cell of the build (the builder's own), never in someone else's place.
const world = require('./world')
const mem = require('./memory')
const move = require('./move')
const { log } = require('./log')
const { goals } = require('mineflayer-pathfinder')

// natural ground: soil, sand, gravel, clay, stone and its kinds, ores - never cobble, logs or anything made
const GROUND_RE = /^(dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mycelium|mud|dirt_path|sand|red_sand|gravel|clay|stone|deepslate|andesite|diorite|granite|tuff|calcite|dripstone_block|.*_ore|moss_block|snow_block|terracotta|.*_terracotta|sandstone|red_sandstone)$/
// the safehouse, the pen and the farm keep their own ground (the farm's planter re-hoes its plot)
function notOurs (q) {
  try { if (move.insideHut(q)) return true } catch {}
  const z = move.inZone(q, 1); return !!(z && /^(farm|pen|cowpen|base|cactus|grassway)$/.test(z.label))
}
const NEAR = 64 // from home (or 24 round the build): our ground - a blast in a hillside 84 blocks out walked the bot there to fill it
// (2026-10-02); only blasts under the open sky: a cave's blast hole is no scar on the site
const MAX = 400 // cells remembered

function ourGround (p) {
  const h = mem.get().home
  if (h && Math.hypot(p.x - h.x, p.z - h.z) <= NEAR) return true
  try { const j = require('./build').getJob(); const b = j && j.box; if (b && p.x >= b.x1 - 24 && p.x <= b.x2 + 24 && p.z >= b.z1 - 24 && p.z <= b.z2 + 24) return true } catch {}
  return false
}

// A WALK'S CUT IS A SCAR AS WELL: the planner digs its way through a knoll or a bank and no line says so - 16 blocks of the hill east of the castle went for a stair down to one cobblestone, 2026-12-25. The
// ground it took round home, open to the sky, goes on the same list and is put back in the same gaps. Once a cell: dug through again after that, it is the bot's way, and filling it would only be dug again
// (kept: what was put back so far, the oldest forgotten first)
function noteWalk (bot, b) {
  const q = { x: b.position.x, y: b.position.y, z: b.position.z, was: b.name, walk: true }
  if (!GROUND_RE.test(q.was) || !ourGround(q) || notOurs(q) || move.inForeign(q)) return false
  const h = mem.get().home; if (h && q.y < h.y - 12) return false
  // (in the build's own box the ground is the builder's: its clearing takes it, its finish puts back what is missing. And the mine's mouth stays open)
  { const z = move.inZone(q); if (z && z.label === 'build') { if (require('./build').handedOver()) log('craters', `a walk of mine took ${q.was} at ${k(q)} beside the finished build - its finish fills it`); return false } const e = (mem.get().mine || {}).entrance; if (e && world.dist3(q, e) <= 5) return false }
  if ((mem.get().scarsPut || []).includes(k(q)) || (mem.get().craters || []).some(c => k(c) === k(q))) return false
  if (!world.openSky(bot, { x: q.x, y: q.y + 1, z: q.z }, { throughTrees: true })) return false
  mem.update(m => { m.craters = (m.craters || []).concat(q).slice(-MAX) })
  log('craters', `a way of mine took ${q.was} at ${k(q)} - to be put back`)
  return true
}
// cells told by hand (the op's 'scar'): the same rules, the world's word that they are open now
function add (bot, cells) {
  // (filled already with earth of ours that the tidy still means to take: ground from now on)
  let kept = 0; for (const q of cells) { const b = world.at(bot, q.x, q.y, q.z); if (b && (HEAL_RE.test(b.name) || b.name === 'grass_block') && GROUND_RE.test(q.was) && ourGround(q) && !notOurs(q) && require('./litter').has(q)) { require('./litter').forget(q); kept++ } }
  const have = new Set((mem.get().craters || []).map(k))
  const l = cells.filter(q => { const b = world.at(bot, q.x, q.y, q.z); return b && world.isAirish(b) && GROUND_RE.test(q.was) && ourGround(q) && !notOurs(q) && !move.inForeign(q) && !have.has(k(q)) }).map(q => ({ x: q.x, y: q.y, z: q.z, was: q.was, walk: true }))
  if (l.length) mem.update(m => { m.craters = (m.craters || []).concat(l).slice(-MAX) })
  return l.length + kept
}
// did earth or stone of mine just fill a listed hole: it is put back then, no litter (cobblestone is: it goes again, and the hole stays on the list)
const HEAL_RE = /^(dirt|coarse_dirt|andesite|diorite|granite|tuff)$/
function healed (p, name) {
  if (!HEAL_RE.test(name || '') || !(mem.get().craters || []).some(c => k(c) === k(p))) return false
  mem.update(m => { const q = m.craters.find(c => k(c) === k(p)); m.craters = m.craters.filter(c => c !== q); m.scarsPut = (m.scarsPut || []).concat(k(q)).slice(-MAX) })
  return true
}
function install (bot) {
  botRef = bot
  { const dig0 = bot.dig
    bot.dig = async (block, ...rest) => {
      const walk = !!(block && block.position && bot.pathfinder && bot.pathfinder.isMining()) // (its own flag, up before it asks for the dig; act.dig's are never under it)
      const own = walk && require('./litter').has(block.position) // (a dirt pillar of ours is no ground: asked before the dig, the ledger lets go of it at the block's update)
      const r = await dig0(block, ...rest)
      if (walk && !own) { try { const now = world.at(bot, block.position.x, block.position.y, block.position.z); if (now && world.isAirish(now)) noteWalk(bot, block) } catch (e) { log('craters', `a walk's dig not noted: ${e.message}`) } }
      return r
    } }
  // (AND WHAT I SET DOWN IN A FINISHED BUILD, every way there is to place a block: the packet itself - build.setDown)
  { const w0 = bot._client.write
    bot._client.write = function (name, p, ...rest) {
      if (name === 'block_place' && p && p.location) { try { const h = p.hand === 1 ? bot.inventory.slots[45] : bot.heldItem; if (h) { const l = p.location; const f = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][p.direction] || [0, 0, 0]; const on = world.at(bot, l.x, l.y, l.z); const at = on && on.boundingBox !== 'block' ? l : { x: l.x + f[0], y: l.y + f[1], z: l.z + f[2] }; require('./build').setDown(bot, { x: at.x, y: at.y, z: at.z }, h.name) } } catch (e) { log('craters', `a placed block not noted: ${e.message}`) } }
      return w0.call(this, name, p, ...rest)
    }
    bot.on('blockUpdate', (o, n) => { const p = (n && n.position) || (o && o.position); if (p) require('./build').changed(p, n ? n.name : 'air') }) }
  let blast = null // { at, c, r, cells }
  let timer = null // (ONE clock, the latest blast's: the first blast's 1.5s, left running, closed the second's record early - two creepers a second apart, and the second's holes were never listed)
  bot._client.on('explosion', p => {
    const c = p.center || (p.x != null ? { x: p.x, y: p.y, z: p.z } : null)
    if (!c || !ourGround(c)) return
    try { if (!world.openSky(bot, { x: Math.floor(c.x), y: Math.floor(c.y) + 1, z: Math.floor(c.z) })) return } catch {}
    if (blast) finish()
    blast = { at: Date.now(), c, r: (p.radius || 3) + 1.5, cells: [] }
    clearTimeout(timer); timer = setTimeout(finish, 1500)
  })
  bot.on('blockUpdate', (oldB, newB) => {
    if (!blast || !oldB || !newB || !oldB.position) return
    const q = oldB.position
    if (Math.hypot(q.x + 0.5 - blast.c.x, q.y + 0.5 - blast.c.y, q.z + 0.5 - blast.c.z) > blast.r) return
    if (!world.isSolid(oldB) || !world.isAirish(newB)) return
    // (the GROUND only, at or below the blast: what stood above it - a door, a wall, a chest, a scaffold post - is no hole
    //  in the ground, and dirt in its place would seal the safehouse door or raise a post nobody tracks; audit)
    if (!GROUND_RE.test(oldB.name) || q.y > Math.floor(blast.c.y)) return
    if (notOurs(q)) return
    blast.cells.push({ x: q.x, y: q.y, z: q.z, was: oldB.name })
  })
  function finish () {
    const b = blast; blast = null
    if (!b || !b.cells.length) return
    const cur = mem.get().craters || []
    const have = new Set(cur.map(k))
    const add = b.cells.filter(q => !have.has(k(q))).map(q => Object.assign(q, { at: b.at })) // (when: a fresh crater goes before the build - director)
    mem.set('craters', cur.concat(add).slice(-MAX))
    log('craters', `a blast at ${Math.round(b.c.x)},${Math.round(b.c.y)},${Math.round(b.c.z)} took ${b.cells.length} blocks (${summary(b.cells)}) - to be put back`)
  }
}
const k = q => `${q.x},${q.y},${q.z}`
function summary (cells) { const t = {}; for (const q of cells) t[q.was] = (t[q.was] || 0) + 1; return Object.entries(t).map(([n, v]) => v + ' ' + n).join(', ') }

// WHAT AN ESCAPE OR A CLIMB DUG OUT (move.js cutThrough): read once I am away from it - open by then to the sky it is a scar as a walk's cut is; my own pillar left in it is the ground put back, where it is
//  earth or nobody sees it (four holes at the cave east of the castle were on no list, 2026-12-25)
let cuts = []
function cut (b) { cuts.push({ x: b.position.x, y: b.position.y, z: b.position.z, was: b.name }); if (cuts.length > MAX) cuts.shift() }
function readCuts (bot) {
  const litter = require('./litter'); const me = bot.entity.position
  cuts = cuts.filter(q => {
    const b = world.at(bot, q.x, q.y, q.z); if (!b || world.dist3(q, me) < 6) return true
    if (world.isAirish(b)) { noteWalk(bot, { position: q, name: q.was }); return false }
    if (!litter.has(q) || !GROUND_RE.test(q.was)) return false
    // (cobblestone that shows in the hillside is taken by the tidy: kept here till then, and its hole is a scar as any)
    if (!HEAL_RE.test(b.name) && !SIX.every(([x, y, z]) => { const n = world.at(bot, q.x + x, q.y + y, q.z + z); return !!n && world.isSolid(n) })) return true
    litter.forget(q); return false
  })
}
// The cells still open that are ours to fill: air now, not a cell of the build, not someone else's place
function open (bot) {
  if (cuts.length) readCuts(bot)
  const j = (() => { try { return require('./build').getJob() } catch { return null } })()
  return (mem.get().craters || []).filter(q => {
    const b = world.at(bot, q.x, q.y, q.z)
    if (!b) return false // (not loaded: owed, but not a task from here; audit)
    if (!ourGround(q)) return false // (our ground by today's rule - cells recorded under a wider one are not walked to)
    { const h = mem.get().home; if (h && q.y < h.y - 12) return false } // (a hole under the ground is no scar on it: a y55 cell 64 under home was walked for, 2026-10-02)
    if (gaveUp(q)) return false
    if (!world.isAirish(b) && !world.isLiquidWater(b)) return false
    if (j && j.index.has(k(q))) return false
    return !move.inForeign(q)
  })
}
// a cell that will not take a block (something always standing there, no face): two tries a day, then let go (litter's
// rule; audit)
const TRIES = 2
function gaveUp (q) { const d = require('./day').dayNo(botRef); return q.day === d && (q.tries || 0) >= TRIES }
let botRef = null
// forget what is filled (or the builder's / not ours any more); loaded cells only
function prune (bot) {
  const j = (() => { try { return require('./build').getJob() } catch { return null } })()
  const keep = (mem.get().craters || []).filter(q => { if (!ourGround(q)) return false; const b = world.at(bot, q.x, q.y, q.z); return !b || ((world.isAirish(b) || world.isLiquidWater(b) || require('./litter').has(q)) && !(j && j.index.has(k(q))) && !move.inForeign(q)) })
  // (AND NO GROUND THAT WOULD HANG: a cell whose fill, with the other holes of its cut filled as well, joins no ground was the last of a ledge already gone. Put back, grass hung in the air by home, 2026-12-25)
  const all = new Set(keep.map(k)); const hang = new Set()
  for (const q of keep) if (!hang.has(k(q))) { const g = require('./litter').adrift(bot, q, all); if (g) for (const c of g) if (all.has(k(c))) hang.add(k(c)) }
  if (hang.size) log('craters', `${hang.size} cell${hang.size > 1 ? 's' : ''} let go: the ground put back there would hang in the air (${[...hang].slice(0, 6).join(' ')})`)
  const l = hang.size ? keep.filter(q => !hang.has(k(q))) : keep
  if (l.length !== (mem.get().craters || []).length) mem.set('craters', l)
  return l
}

const FILL_RE = /^(dirt|coarse_dirt|cobblestone|cobbled_deepslate|andesite|diorite|granite|tuff)$/
// WHAT A FILL MAY SPEND: a kind's stock (pack and chests) past what the build still needs of it - never the build's own blocks.
//  The fresh-crater fill put the castle's coarse dirt (58 still to place, none spare) into a blast hole beside the site,
//  and the next cell's coarse dirt was gone by its click, 2026-10-07 20:24
function spareOf (bot, name) {
  let need = 0; try { const st = require('./build').getJob() ? require('./build').cachedStatus(bot) : null; need = (st && st.need && st.need[name]) || 0 } catch {}
  const have = bot.inventory.items().filter(i => i.name === name).reduce((s, i) => s + i.count, 0) + (require('./base').bankCount(name) || 0)
  return Math.max(0, have - need)
}
function filler (bot, was) {
  const its = bot.inventory.items().filter(i => !FILL_RE.test(i.name) || spareOf(bot, i.name) > 0)
  const soil = /dirt|grass|mud|podzol|mycelium|farmland|path|sand|gravel|clay/.test(was || '')
  const pref = soil ? /^(dirt|coarse_dirt)$/ : FILL_RE
  return its.find(i => pref.test(i.name)) || its.find(i => FILL_RE.test(i.name)) || null
}

// a stand to put q in from: on foot ground with a way back once q is in (litter.shutIn: a cut filled from below shut the body in the hollow it led to), the eye within reach of it and nothing between
// (reach: the cells my feet get to from here, footReach - a stand that is not in it was walked for, a minute a time, 2026-12-25. put: a cell taken as filled. brief: is there one at all, the way back not asked)
function standFor (bot, q, { reach = null, put = null, brief = false } = {}) {
  const me = bot.entity.position; const l = []
  const isPut = (x, y, z) => !!put && x === put.x && y === put.y && z === put.z
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -4; dy <= 2; dy++) {
    if (!dx && !dz) continue
    const s = { x: q.x + dx, y: q.y + dy, z: q.z + dz }
    if (Math.hypot(dx, dz, dy + 1.62 - 0.5) > 4.2 || (reach && !reach.has(k(s))) || isPut(s.x, s.y, s.z) || isPut(s.x, s.y + 1, s.z) || !world.standable(bot, s.x, s.y, s.z)) continue
    let clear = true
    for (let i = 1; i < 16 && clear; i++) { const t = i / 16; const x = Math.floor(s.x + 0.5 - dx * t); const y = Math.floor(s.y + 1.62 + (q.y + 0.5 - s.y - 1.62) * t); const z = Math.floor(s.z + 0.5 - dz * t); const b = world.at(bot, x, y, z); if (isPut(x, y, z) || (b && b.boundingBox === 'block')) clear = false }
    if (clear && brief) return s
    if (clear) l.push(Object.assign(s, { d: world.dist3(s, me) }))
  }
  return l.sort((a, b) => a.d - b.d).find(s => !require('./litter').shutIn(bot, s, 150, q)) || null
}
// WHERE MY FEET GET TO from here, a step up or a safe drop at a time, doors and gates of wood as open, within the grounds. In slices: a few thousand cells. null: too many to say, or so few that I stand shut in, and it says nothing of the grounds.
//  AND BACK AGAIN: a trench a drop leads into and no step out of is no stand, however wide it is (the steps are kept both ways: from home, else from where I stand)
const REACH_MAX = 24000; const REACH_MIN = 150
async function footReach (bot) {
  const s0 = world.feetPos(bot); const seen = new Set([k(s0)]); const l = [s0]; let t = Date.now(); const into = new Map()
  const door = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && /_(door|fence_gate)$/.test(b.name) && b.name !== 'iron_door' }
  // (and the step I laid before my own door for the night, as open as the door: the walk out takes it away. Without it nothing was known of the grounds from my bed, and the morning's first walk went 43 blocks to a hole no stand sees, day after day, 2026-12-25)
  const step = new Set(((mem.get().doorSeal || {}).cells || []).map(k))
  for (let i = 0; i < l.length; i++) {
    if (seen.size > REACH_MAX) return null
    if (Date.now() - t > 8) { await move.sleep(0); t = Date.now() }
    const c = l[i]
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (let dy = 1; dy >= -world.SAFE_DROP; dy--) {
      const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
      const kn = k(n); const old = seen.has(kn); if (!old && (!ourGround(n) || !(world.standable(bot, n.x, n.y, n.z) || (dy === 0 && (door(n.x, n.y, n.z) || step.has(kn)))))) continue
      if (dy === 1 && world.isSolid(world.at(bot, c.x, c.y + 2, c.z))) continue
      if (dy < 0 && [0, 1].some(e => world.isSolid(world.at(bot, n.x, c.y + e, n.z)))) continue
      const e = into.get(kn); if (e) e.push(k(c)); else into.set(kn, [k(c)])
      if (!old) { seen.add(kn); l.push(n) }
    }
  }
  if (seen.size < REACH_MIN) return null
  const h = mem.get().home; const root = h && seen.has(k(h)) ? k(h) : k(s0); const back = new Set([root]); const q = [root]
  for (let i = 0; i < q.length; i++) { if (Date.now() - t > 8) { await move.sleep(0); t = Date.now() } for (const c of into.get(q[i]) || []) if (!back.has(c)) { back.add(c); q.push(c) } }
  return back
}
// a hole with ground all round it, no way out through the air: no walk of mine ever sees it, and nobody else does
const SIX = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
function sealed (bot, q) {
  const seen = new Set([k(q)]); const l = [q]
  while (l.length) {
    const c = l.pop(); if (seen.size > 40) return false
    for (const [x, y, z] of SIX) { const n = { x: c.x + x, y: c.y + y, z: c.z + z }; if (seen.has(k(n))) continue; const b = world.at(bot, n.x, n.y, n.z); if (!b) return false; if (b.boundingBox === 'block' && world.isSolid(b)) continue; seen.add(k(n)); l.push(n) }
  }
  return true
}
// WHICH CELL NEXT: the nearest cut's, and of its cells one whose filling leaves every other a stand it has now - the mouth filled first shut in the ones behind, three voids in the hill round the castle, 2026-12-25.
//  None such: the one that costs the fewest. (deepest, then lowest first: the likeliest to pass)
const CUT = 5
async function nextCell (bot, cells, reach) {
  const p = bot.entity.position; const near = cells.slice().sort((a, b) => world.dist3(a, p) - world.dist3(b, p))[0]
  const all = new Map(cells.map(q => [k(q), q])); all.delete(k(near)); const cut = [near]
  for (let i = 0; i < cut.length; i++) for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) { const kq = k({ x: cut[i].x + x, y: cut[i].y + y, z: cut[i].z + z }); const q = all.get(kq); if (q) { all.delete(kq); cut.push(q) } }
  if (cut.length === 1) return near
  // (stands with a way back only, asked once for each pocket round the cut: from the bottom of a trench that has none the cells counted as seen, and at their turn were not)
  const good = new Set(); const shutOnes = new Set(); let t0 = Date.now()
  for (const q of cut) for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -4; dy <= 2; dy++) {
    const s = { x: q.x + dx, y: q.y + dy, z: q.z + dz }; const ks = k(s)
    if (good.has(ks) || shutOnes.has(ks) || (reach && !reach.has(ks)) || !world.standable(bot, s.x, s.y, s.z)) continue
    if (Date.now() - t0 > 8) { await move.sleep(0); t0 = Date.now() }
    if (!reach && require('./litter').shutIn(bot, s)) shutOnes.add(ks); else good.add(ks) // (in reach: a way back is known - footReach)
  }
  await move.sleep(0)
  const has = new Set(); for (const q of cut) { if (Date.now() - t0 > 8) { await move.sleep(0); t0 = Date.now() } if (standFor(bot, q, { reach: good, brief: true })) has.add(q) }
  const far = q => Math.min(...cut.filter(r => has.has(r)).map(r => world.dist3(r, q)).concat(99)); const open = q => SIX.filter(([x, y, z]) => world.isAirish(world.at(bot, q.x + x, q.y + y, q.z + z))).length
  const order = cut.filter(q => has.has(q)).sort((a, b) => open(a) - open(b) || a.y - b.y); if (!order.length) return cut.sort((a, b) => far(a) - far(b))[0]
  let best = null; let cost = Infinity
  for (const q of order) {
    let n = 0; for (const r of cut) { if (n >= cost) break; if (Date.now() - t0 > 8) { await move.sleep(0); t0 = Date.now() } if (r !== q && has.has(r) && Math.max(Math.abs(r.x - q.x), Math.abs(r.y - q.y), Math.abs(r.z - q.z)) <= CUT && !standFor(bot, r, { reach: good, put: q, brief: true })) n++ }
    if (n < cost) { best = q; cost = n } if (!n) break
  }
  return best
}
const FRESH_MS = 30 * 60000 // (a blast's own crater, while it is a hole in the walks: put back before the build - director)
const fresh = q => !!q.at && Date.now() - q.at < FRESH_MS
async function fill (bot, { shouldStop, onlyFresh = false } = {}) {
  const act = require('./act')
  // (the cells the task was chosen for - open(), ONE rule: the fill took prune()'s, which kept a y55 cell 64 under home the
  //  task's own count left out; sorted bottom up it went there first, through a cave, and a creeper killed it, 2026-10-03)
  prune(bot)
  const cells = open(bot).filter(q => !onlyFresh || fresh(q)) // (the fresh task fills the fresh holes only - the old scars wait for the build's gaps; audit)
  if (!cells.length) return 0
  const need = cells.length
  const have = bot.inventory.items().filter(i => FILL_RE.test(i.name)).reduce((s, i) => s + i.count, 0)
  // (from the bank - its dirt, and the mine's andesite, diorite, granite, tuff - never dug from the grounds: a new pit for
  //  each old one; what is in hand fills what it can; audit)
  // (cobblestone last: spareOf keeps the castle's claim, so an open blast hole by the safehouse is never left for want of a
  //  look-alike - safety before looks; audit)
  for (const n of ['dirt', 'coarse_dirt', 'andesite', 'diorite', 'granite', 'tuff', 'cobbled_deepslate', 'cobblestone']) {
    const now = [...new Set(bot.inventory.items().filter(i => FILL_RE.test(i.name)).map(i => i.name))].reduce((s, n0) => s + Math.min(bot.inventory.items().filter(i => i.name === n0).reduce((a, i) => a + i.count, 0), spareOf(bot, n0)), 0) // (the fill's own: spare only)
    if (now >= need) break
    const sp = Math.min(spareOf(bot, n), require('./base').bankCount(n)) // (only what the build does not need)
    if (sp > 0) await require('./base').withdraw(bot, n, Math.min(sp, need - now)).catch(() => 0)
  }
  let done = 0; let closed = 0; let shut = 0; let failed = 0
  let reach = await footReach(bot); const above = []
  const d = require('./day').dayNo(bot)
  while (cells.length) {
    if (shouldStop && shouldStop()) break
    const q = await nextCell(bot, cells, reach); cells.splice(cells.indexOf(q), 1)
    if (require('./litter').adrift(bot, q)) { above.push(q); continue } // (it joins no ground yet: after the ones it is to stand on - prune counted those as filled)
    // (never the cell we stand in or the one over our head: filled from the rim, never into the crater with us in it -
    //  that one waits for the next round, from wherever we stand then; audit)
    const f = world.feetPos(bot)
    if (q.x === f.x && q.z === f.z && q.y >= f.y - 1 && q.y <= f.y + 1) continue
    // (FROM A STAND THAT SEES IT, on ground with a way back - and no digging to get there: the walk of the place itself went for cells closed in the hill and took five blocks out to put one back, 2026-12-25 09:57.
    //  None such: closed in, a scar nobody sees - let be for the day)
    await move.sleep(0)
    const s = standFor(bot, q, { reach })
    if (!s && sealed(bot, q)) { shut++; mem.update(m => { m.craters = (m.craters || []).filter(c => k(c) !== k(q)) }); continue }
    if (!s) { closed++; mem.update(m => { const x = (m.craters || []).find(c => k(c) === k(q)); if (x) { x.day = d; x.tries = TRIES } }); continue }
    const it = filler(bot, q.was)
    if (!it) { log('craters', `out of dirt and stone with ${cells.length + 1} cells still open`); break }
    // (the walk to this cell spares every fill kind in the pack - the next cells' blocks are never its stepping stones)
    const kinds = [...new Set(bot.inventory.items().filter(i => FILL_RE.test(i.name)).map(i => i.name))]
    const r = await move.goTo(bot, new goals.GoalBlock(s.x, s.y, s.z), { timeoutMs: 30000, dig: false, place: false, allowZones: ['base', 'build', 'orchard'], label: 'to a hole of the ground', shouldStop })
    if (!r.ok && !move.isVerdict(r)) continue // (cut short: no word on the cell)
    const knew = !!reach
    if (!r.ok) { if (++failed >= 3) { log('craters', `${failed} walks to the holes failed (${r.why}) - the rest another round`); break } reach = await footReach(bot) } else if (!reach) reach = await footReach(bot)
    if (r.ok && await act.place(bot, q, it.name, { allowZones: ['base', 'build', 'orchard'], sneak: false, spare: kinds, noWalk: true, keepExit: true, tell: true }).catch(e => { log('craters', `the place at ${k(q)} threw: ${e.message}`); return false })) { done++; cells.push(...above.splice(0)); if (reach) { const under = { x: q.x, y: q.y - 1, z: q.z }; if (reach.has(k(q)) || reach.has(k(under))) reach = await footReach(bot); else if (world.standable(bot, q.x, q.y + 1, q.z)) reach.add(k({ x: q.x, y: q.y + 1, z: q.z })) } mem.update(m => { m.scarsPut = (m.scarsPut || []).concat(k(q)).slice(-MAX) }) }
    else {
      log('craters', `${k(q)} (${q.was}) stays open: ${r.ok ? `the ${it.name} would not go in` : `the walk to the stand failed (${r.why})`} - the stand ${k(s)}, me at ${move.fmt(bot.entity.position)}, the ground I can walk to ${knew ? 'known' : 'NOT known'}`)
      mem.update(m => { const x = (m.craters || []).find(c => c.x === q.x && c.y === q.y && c.z === q.z); if (x) { if (x.day !== d) { x.day = d; x.tries = 0 } x.tries = (x.tries || 0) + 1 } })
    }
  }
  // (what it was to stand on was not filled this round: the rest of the day is theirs, or the fill is chosen for them again and again)
  if (above.length && !cells.length) { const w = new Set(above.map(k)); mem.update(m => { for (const x of m.craters || []) if (w.has(k(x))) { x.day = d; x.tries = TRIES } }); log('craters', `${above.length} cells would hang in the air yet, the ground under them is still open - let be today`) }
  prune(bot)
  if (shut) log('craters', `${shut} cells lie shut in the ground, no way of the air to them - off the list`)
  if (closed) log('craters', `${closed} cells closed in the ground, no stand sees them - let be today`)
  if (done) log('craters', `put back ${done} of ${need} cells`)
  return done
}
const inv = () => require('./inventory')

module.exports = { cut, footReach, nextCell, sealed, healed, standFor, add, noteWalk, fresh, install, open, prune, fill }
