'use strict'
// ensure(item, n): get N of an item by whatever route exists - withdraw from the base, craft
// from holdings, or gather/smelt/hunt the shortfall (recursively, tools included). Decisions
// are made per step against the live inventory, never from a stale up-front plan.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const { log } = require('./log')
const hand = require('./hand')

const gather = () => require('./gather')
const smelt = () => require('./smelt')
const food = () => require('./food')
const base = () => require('./base')

const WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak']
const WOODS_ALL = WOODS // (pickWood filters its own copy)

// Items with a direct world source. tier: minimum pickaxe tier (1 wood, 2 stone, 3 iron).
const GATHER = {
  // (natural stone only - it drops the cobblestone: a cobblestone block standing is a wall someone put there, a player's
  //  or our own filler (the tidy's), never a find; audit 2026-09-30)
  cobblestone: { blocks: /^stone$/, tool: 'pickaxe', tier: 1 },
  // granite in veins through the stone: the mine's tunnels cut through it and take what shows in the walls
  granite: { blocks: /^granite$/, tool: 'pickaxe', tier: 1, ore: true },
  andesite: { blocks: /^andesite$/, tool: 'pickaxe', tier: 1, ore: true },
  diorite: { blocks: /^diorite$/, tool: 'pickaxe', tier: 1, ore: true },
  tuff: { blocks: /^tuff$/, tool: 'pickaxe', tier: 1, ore: true },
  // (deepslate lies deep - under y8 here: the mine's stairs go down to it. Gathered as a surface block, a remembered one
  //  112 below home was walked to - the planner dug a shaft straight down, the pick wore out at y28 and the bot fell 20
  //  down its own shaft climbing out; dead, 146 items, 2026-09-29)
  // (the natural block only: cobbled deepslate standing anywhere was put there - our own filler, a player's wall. Counted
  //  as a find, a filler block of ours at y111 by home became "deepslate lies at y112" and a mine went down beside home
  //  to y98 for it, 2026-09-30)
  cobbled_deepslate: { blocks: /^deepslate$/, tool: 'pickaxe', tier: 1, ore: true },
  coal: { blocks: /^(coal_ore|deepslate_coal_ore)$/, tool: 'pickaxe', tier: 1, ore: true },
  raw_iron: { blocks: /^(iron_ore|deepslate_iron_ore)$/, tool: 'pickaxe', tier: 2, ore: true },
  raw_copper: { blocks: /^(copper_ore|deepslate_copper_ore)$/, tool: 'pickaxe', tier: 2, ore: true },
  raw_gold: { blocks: /^(gold_ore|deepslate_gold_ore)$/, tool: 'pickaxe', tier: 3, ore: true },
  diamond: { blocks: /^(diamond_ore|deepslate_diamond_ore)$/, tool: 'pickaxe', tier: 3, ore: true },
  redstone: { blocks: /^(redstone_ore|deepslate_redstone_ore)$/, tool: 'pickaxe', tier: 3, ore: true },
  lapis_lazuli: { blocks: /^(lapis_ore|deepslate_lapis_ore)$/, tool: 'pickaxe', tier: 2, ore: true },
  // STRING from a mineshaft's cobwebs, cut with a sword (shears give the web itself): the ore trip's way - down the mine's
  // stairs, tunnelled from its own level to the webs nearest it. Spiders gave 2 string in three nights - by day they are all
  //  deep in the rock, home's lit ground spawns none - while 30 cobwebs stood in the chunks round home, 2026-10-04
  string: { blocks: /^cobweb$/, tool: 'sword', tier: 0, ore: true, web: true },
  dirt: { blocks: /^(dirt|grass_block|coarse_dirt|rooted_dirt)$/, tool: 'shovel', tier: 0 },
  sand: { blocks: /^sand$/, tool: 'shovel', tier: 0 },
  gravel: { blocks: /^gravel$/, tool: 'shovel', tier: 0 },
  // clay lies under water: its own skill (clay.js) - the surface-block digger never stands in water
  clay_ball: { blocks: /^clay$/, tool: 'shovel', tier: 0, clay: true },
  // red dye's flowers: picked by hand
  poppy: { blocks: /^poppy$/, tool: null, tier: 0, plant: true },
  red_tulip: { blocks: /^red_tulip$/, tool: null, tier: 0, plant: true },
  rose_bush: { blocks: /^rose_bush$/, tool: null, tier: 0, plant: true },
  flint: { blocks: /^gravel$/, tool: 'shovel', tier: 0 },
  // SUGAR CANE CUT A PLAYER'S WAY: a block with cane under it, the stalk's foot left standing - it grows back (a block about
  // every 18 minutes of a loaded day) and its patch is kept for the next trip (pickPlants keeps a spot whose plant is still
  // there). The ground skill's rule - no water beside the block - took nothing: cane grows only at the water's edge, and the
  // castle's 606 cane (63 bookshelves' paper) had never been gathered, 2026-10-07
  sugar_cane: { blocks: /^sugar_cane$/, tool: null, tier: 0, plant: true, filter: (bot, b) => { const dn = bot.blockAt(b.position.offset(0, -1, 0)); return !!dn && dn.name === 'sugar_cane' } },
  apple: { blocks: /^(oak_leaves|dark_oak_leaves)$/, tool: null, tier: 0 },
  // picked where they grow (forage.js keeps the trips and the searched-out memory; every other dye flower is read off
  // the recipe graph there). filter(bot, b): which of them to take. force: a plant act.dig's natural list lacks.
  pumpkin: { blocks: /^pumpkin$/, tool: 'axe', tier: 0, plant: true },
  // a cactus from the top down: a segment broken under another drops that one onto the cactus beside it, which burns it
  cactus: { blocks: /^cactus$/, tool: null, tier: 0, plant: true, filter: (bot, b) => { const up = bot.blockAt(b.position.offset(0, 1, 0)); return !up || up.name !== 'cactus' } },
  // bamboo from the foot: the whole stalk comes down with it
  bamboo: { blocks: /^bamboo$/, tool: null, tier: 0, plant: true, filter: (bot, b) => { const dn = bot.blockAt(b.position.offset(0, -1, 0)); return !dn || dn.name !== 'bamboo' } },
  // a ripe pod (age 2) gives three beans, a green one one
  cocoa_beans: { blocks: /^cocoa$/, block: 'cocoa', tool: 'axe', tier: 0, plant: true, force: true, filter: (bot, b) => { try { return Number(b.getProperties().age) >= 2 } catch { return false } } },
  // warm shallows only: a pickle within a step of the surface (never a dive for decoration)
  sea_pickle: { blocks: /^sea_pickle$/, tool: null, tier: 0, plant: true, force: true, filter: (bot, b) => { const up = bot.blockAt(b.position.offset(0, 2, 0)); return !!up && !/water/.test(up.name) } },
  // (AND THE BIG ONE'S CAP: two blocks in nine give one or two, forty-five to a cap - a dark forest of them was walked through with the castle three mushrooms short and the
  //  next small ones on record 599b off, 2026-12-24 07:02. A cap that grew, taken from the ground (world.capFromGround), nothing a hand made beside it; force, for it is no block the dig's natural list knows)
  red_mushroom: { blocks: /^red_mushroom(_block)?$/, tool: null, tier: 0, plant: true, force: true, filter: (bot, b) => b.name === 'red_mushroom' || (world.capFromGround(bot, b) && !require('./forage').handMadeNear(bot, b.position)) },
  brown_mushroom: { blocks: /^brown_mushroom$/, tool: null, tier: 0, plant: true },
  azalea: { blocks: /^azalea$/, tool: null, tier: 0, plant: true, force: true },
  flowering_azalea: { blocks: /^flowering_azalea$/, tool: null, tier: 0, plant: true, force: true }
}
for (const w of WOODS) GATHER[w + '_log'] = { blocks: new RegExp('^' + w + '_log$'), tool: 'axe', tier: 0, log: true }
GATHER.crimson_stem = { blocks: /^crimson_stem$/, tool: 'axe', tier: 0, log: true }
GATHER.warped_stem = { blocks: /^warped_stem$/, tool: 'axe', tier: 0, log: true }

const SMELT = { stone: 'cobblestone', glass: 'sand', iron_ingot: 'raw_iron', copper_ingot: 'raw_copper', gold_ingot: 'raw_gold', smooth_stone: 'stone', brick: 'clay_ball', cracked_stone_bricks: 'stone_bricks', charcoal: '#log', cooked_beef: 'beef', cooked_porkchop: 'porkchop', cooked_mutton: 'mutton', cooked_chicken: 'chicken', cooked_rabbit: 'rabbit', cooked_cod: 'cod', cooked_salmon: 'salmon', baked_potato: 'potato', green_dye: 'cactus', lime_dye: 'sea_pickle', terracotta: 'clay', dried_kelp: 'kelp' }
const HUNT = { leather: /^(cow|mooshroom)$/, beef: /^(cow|mooshroom)$/, porkchop: /^pig$/, mutton: /^sheep$/, chicken: /^chicken$/, rabbit: /^rabbit$/, feather: /^chicken$/, string: /^(spider|cave_spider)$/, ink_sac: /^squid$/ }
// (white only: the sheep's own colour. Every other wool is DYED - dyeWool - from any wool held: hunted for, purple wool sent
//  the bot for sheep with 11 brown wool in the chest, and the recipe route asked for the one tag member the data lists,
//  black wool, 2026-09-29)
HUNT.white_wool = /^sheep$/

function isLogName (n) { return /_(log|stem)$/.test(n) && !/^stripped_/.test(n) }
function logCount (bot) { return inv.count(bot, isLogName) }
function plankOfLog (n) { return n.replace(/^stripped_/, '').replace(/_(log|stem|wood|hyphae)$/, '_planks') }

// ---- crafting table ---------------------------------------------------------------------
async function tableNear (bot, maxDist = 24) {
  const t = world.findBlocks(bot, /^crafting_table$/, { maxDistance: maxDist, count: 1 })[0]
  return t || null
}

// A table this far off is used (walked to); further, one is made here. One number for the ingredient loop's "will a
// table be made?" and getTable's "is there one?".
const TABLE_WALK = 48
// (A TABLE WORTH THE WALK: one in the pack is put down here in a second and packed up after - so a standing one only where it is a few
//  steps off, on our level; and one high over a body underground never, while a table can be had here - from the pack or four planks: 'to
//  the table' climbs out of the rock first. At y34, a table and 178 cobble in the pack, the spare pickaxe went for a table 40 up on the
//  surface: the old one broke on the way, 48 blocks of rock by hand at 7.5s each, 4 minutes and the night outside, 2026-12-23 02:44)
function worthTheWalk (bot, t) {
  const me = bot.entity.position; const p = t.position; const up = p.y - me.y; const home = mem.get().home
  // (in the rock 'a few steps off' is a tunnel to dig: in arm's reach or not at all; audit)
  if (inv.has(bot, 'crafting_table') && move.isUnderground(bot)) return act.reach(bot, p, 4)
  // (round home the standing one, as ever: one put down there is not packed up again - packUpTable - and tables would pile up)
  if (inv.has(bot, 'crafting_table') && !(home && world.dist3(me, home) <= 24 && !move.isUnderground(bot))) return Math.abs(up) <= 3 && Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z) <= 8
  return !(up > 8 && move.isUnderground(bot) && inv.items(bot).filter(i => /_planks$/.test(i.name)).reduce((n, i) => n + i.count, 0) >= 4)
}
async function getTable (bot, ctx, { placeHere = false } = {}) {
  // an existing table within a short walk beats placing one (and a tunnel has no room for one)
  let t = placeHere ? null : await tableNear(bot, TABLE_WALK)
  if (t && worthTheWalk(bot, t)) return t
  // (passed over, and none to be had or put down here - the castle's own floor takes no table: that one after all, as ever; never
  //  the one high over a body in the rock, unless it is the only way to one; audit)
  const passed = () => t && !(t.position.y - bot.entity.position.y > 8 && move.isUnderground(bot)) ? t : null
  let put = null
  if (!inv.has(bot, 'crafting_table')) {
    if (ctx && ctx.held) return placeHere ? null : t // (craftItem's: nothing made on the way)
    const ok = await ensure(bot, 'crafting_table', 1, ctx)
    if (!ok) return placeHere ? null : t // (none made: the standing one, wherever it is)
  }
  // place it on the ground next to us
  const me = bot.entity.position.floored()
  const home = mem.get().home
  const spots = []
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (Math.abs(dx) + Math.abs(dz) < 1) continue
    for (const dy of [0, -1, 1]) {
      const x = me.x + dx; const y = me.y + dy; const z = me.z + dz
      const cell = world.at(bot, x, y, z); const below = world.at(bot, x, y - 1, z)
      if (cell && world.isAirish(cell) && below && world.isSolid(below) && move.utilitySpotOK({ x, y, z }, { temporary: !home || world.dist3({ x, y, z }, home) > 12 })) spots.push({ x, y, z, d: Math.abs(dx) + Math.abs(dz) + Math.abs(dy) - (move.insideHut({ x, y, z }) ? 20 : 0) })
    }
  }
  spots.sort((a, b) => a.d - b.d)
  for (const s of spots.slice(0, 6)) {
    if (await act.place(bot, s, 'crafting_table')) {
      put = bot.blockAt(new Vec3(s.x, s.y, s.z))
      hand.note(bot, s, 'crafting_table')
      log('craft', `placed a crafting table at ${move.fmt(s)}`)
      return put
    }
  }
  // no open cell beside us (a night's dug-in hole is two cells, both ours): make one, as a player does - dig out the
  // quickest block beside us, on something solid, and put the table in the gap (at dawn the tools failed "nowhere to
  // place a crafting table here" and the bot walked off to dig stone bare-handed, 7.5s a block, 2026-09-27)
  // (BY HAND TOO, with no pickaxe at all: the table is mostly wanted for one. Stone is 7.5s by hand, over the 4s asked of a tool - in a
  //  shaft of it no gap was ever dug, no pickaxe made, and the whole climb went by hand at that price a block; audit 159)
  const slowest = inv.bestTool(bot, 'pickaxe', 1) ? 4000 : 16000
  const carve = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (const dy of [0, 1]) {
      const p = { x: me.x + dx, y: me.y + dy, z: me.z + dz }
      const b = world.at(bot, p.x, p.y, p.z); const below = world.at(bot, p.x, p.y - 1, p.z)
      if (!b || world.isAirish(b) || !below || !world.isSolid(below) || !world.isSolid(b)) continue
      if (!move.utilitySpotOK(p, { temporary: !home || world.dist3(p, home) > 12 })) continue
      if (world.waterNear(bot, p, 1) || world.lavaNear(bot, p, 1)) continue // (a wall of a sealed hole with water behind it: the gap floods it - audit #16)
      const ms = bot.digTime(b)
      if (Number.isFinite(ms) && ms < slowest) carve.push({ p, ms })
    }
  }
  carve.sort((a, b) => a.ms - b.ms)
  // (a carved table stays where it is: packing it up would open the wall again - at night, the hole's own wall. Noted: a climb out of the
  //  rock takes it along - packUpTables' carved)
  for (const { p } of carve.slice(0, 3)) {
    if (!await act.dig(bot, new Vec3(p.x, p.y, p.z)).catch(() => false)) continue
    if (await act.place(bot, p, 'crafting_table')) {
      put = bot.blockAt(new Vec3(p.x, p.y, p.z)); hand.note(bot, p, 'crafting_table', 'c')
      log('craft', `placed a crafting table at ${move.fmt(p)} (dug a gap for it)`)
      return put
    }
    // the table would not go in: the gap is closed again (never a hole left in a shelter's wall) - with the drop picked up
    // first, and any block a wall takes (stone drops cobblestone, grass dirt: guessing from the dug block left it open; #16)
    await act.collectDrops(bot, { radius: 3, maxMs: 1500 }).catch(() => {})
    const fill = inv.shelterBlock ? inv.shelterBlock(bot) : null
    if (!fill || !await act.place(bot, p, fill.name || fill).catch(() => false)) log('craft', `the gap dug for a table at ${move.fmt(p)} is left OPEN - ${fill ? 'the block would not go back in' : 'nothing in the pack to close it with'}`)
  }
  const far = placeHere ? null : passed()
  log('craft', `nowhere to place a crafting table here${far ? ` - to the one at ${move.fmt(far.position)}` : ''}`)
  return far
}

// A table within arm's reach, or null. The nearest table is walked to; when that walk fails (48 blocks is a straight
// line - from a pit the table above had no route, the shovel was never made and the bricks starved, 2026-09-28) one is
// put down here instead, as a player does.
async function reachTable (bot, ctx) {
  let table = await getTable(bot, ctx)
  if (!table) return null
  if (act.reach(bot, table.position, 4)) return table
  const g = await move.goTo(bot, new goals.GoalNear(table.position.x, table.position.y, table.position.z, 2), { timeoutMs: 30000, label: 'to table' })
  if (g.ok) { const t = bot.blockAt(table.position); return t && t.name === 'crafting_table' ? t : null }
  if (!move.isVerdict(g)) return null
  log('craft', `no way to the table at ${move.fmt(table.position)} - putting one down here`)
  table = await getTable(bot, ctx, { placeHere: true })
  // (a stopgap: packed up with the task's other tables even beside home, where the home table stands - a carved one is
  //  not made one and stays in its wall)
  if (table && hand.tables().some(t => !t.kind && at(t, table.position))) hand.note(bot, table.position, 'crafting_table', 's')
  return table && act.reach(bot, table.position, 4) ? table : null
}

// Pick up the tables we placed away from home (saves 4 planks, leaves no litter) - once the task that wanted them is
// over, not after each craft: the dawn's pickaxe, axe and sword put down and picked up three tables in 20s (2026-09-27)
// (WHICH ONES ARE MINE is hand.js's, kept over a restart: known to the running program only, and dropped the first time the look came from too far to see
//  them, every table walked off from stood for good, 2026-12-25. One of a carved kind is left in its wall, but by a climb that moves on: carved)
const at = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z
const tableNot = new Map() // 'x,y,z' -> the day it was not to be had, or is let stand: not asked again that day
async function packUpTables (bot, { carved = false, only = null } = {}) { // (only: 'x,y,z' of the ones asked about)
  for (const t of hand.tables()) {
    if (only && !only.has(`${t.x},${t.y},${t.z}`)) continue
    if (t.kind === 'carved' && !carved) continue
    if (world.dist3(t, bot.entity.position) > 8) continue // (walked off: it stays, till I am by it again)
    const b = bot.blockAt(new Vec3(t.x, t.y, t.z))
    if (b && b.name === 'crafting_table') await packUpTable(bot, b, t.kind, !!only)
  }
}
async function packUpTable (bot, t, kind, midway = false) {
  const p = t.position; const key = `${p.x},${p.y},${p.z}`; const lived = [mem.get(), ...Object.values(mem.get().bases || {})].filter(Boolean)
  // (a home I moved away from is one still, its table with it)
  if (kind !== 'stopgap' && (lived.some(r => r.home && world.dist3(p, r.home) < 12) || move.insideHut(p))) return
  if (lived.some(r => (r.tables || []).some(q => at(q, p)))) return
  const today = require('./day').dayNo(bot); if (tableNot.get(key) === today) return
  // (dug with force: never in what somebody has built round it since)
  const by = move.inForeign(p) ? "someone else's place" : hand.strangerBy(bot, p)
  if (by === '?') return
  if (by) { tableNot.set(key, today); log('craft', `my table at ${key} stays: ${by === "someone else's place" ? 'it stands in ' + by : by + ' is by it and none of mine'}`); return }
  if (!await act.dig(bot, p, { force: true })) { if (!midway) tableNot.set(key, today); return } // (missed in the middle of the work: the task's end asks once more; audit)
  await act.collectDrops(bot, { radius: 5, maxMs: 4000 })
}

// ---- recipe choice ------------------------------------------------------------------------
function recipeIngredients (r) {
  const need = {}
  if (r.inShape) { for (const row of r.inShape) for (const id of row) if (id != null && id !== -1) { const k = typeof id === 'object' ? id.id : id; if (k != null && k !== -1) need[k] = (need[k] || 0) + 1 } } else if (r.ingredients) { for (const id of r.ingredients) { const k = typeof id === 'object' ? id.id : id; need[k] = (need[k] || 0) + 1 } }
  return need
}
function recipeNeedsTable (r) {
  if (r.inShape) return r.inShape.length > 2 || r.inShape.some(row => row.length > 2)
  if (r.ingredients) return r.ingredients.length > 4
  return false
}

// Choose the recipe variant we are closest to affording (wood variants: prefer the wood we hold).
// The recipe whose whole order costs least: what the n items need, less what the pack holds (planks count their logs),
// rare ingredients dear. Scored per ingredient held it picked bamboo sticks for 7 bamboo in the pack - and then 30 sticks
// for the mine's torches meant 60 bamboo and an exploring trip, where 16 planks of any tree would do (2026-09-27).
const RECOLOUR_RE = /(_bed|_wool|_carpet|_banner|_candle|_shulker_box|_concrete_powder|_terracotta|_stained_glass|_stained_glass_pane|_harness)$/
const RARE_ING = /^(bamboo|cobbled_deepslate|blackstone|crimson_planks|warped_planks|bamboo_planks|bamboo_block|pale_oak_planks|mangrove_planks|cherry_planks)$/
// THE BUILD'S OWN WOOD SPENT since its last haul, by species (mem.reservedSpent: { [sp]: { spent, stock } }): small crafts
// ride the build's bulk wood trip only up to RESERVED_RIDE planks in all - a chest at a time, a stick top-up a trip, each
// small, were the 2026-09-28 leak (audit C1). A haul of that wood landing (pack+chests up by more than a ride) clears it.
const RESERVED_RIDE = 16
function woodStock (bot, sp) {
  const c = inv.counts(bot); let n = (c[sp + '_planks'] || 0) + 4 * (c[sp + '_log'] || 0)
  try { n += base().bankCount(sp + '_planks') + 4 * base().bankCount(sp + '_log') } catch {}
  return n
}
// THE WOOD A CRAFT CAN REACH: the pack's, and the chests' only when one is within a withdraw's walk (ensure's withdraw opens
// no chest past WITHDRAW_WALK) and the ensure may withdraw. A species or an item: a _log counts logs, planks or a species
// planks with their logs. Every bank chest wherever the bot stood read as stock 750 blocks from home (audit F78-1);
// woodStock keeps the whole bank - a haul landing is measured there.
function reachableWood (bot, nm0, noBank = false) {
  const c = inv.counts(bot)
  const logOnly = /_log$/.test(nm0)
  const sp = nm0.replace(/_(planks|log)$/, '')
  let n = logOnly ? (c[sp + '_log'] || 0) : (c[sp + '_planks'] || 0) + 4 * (c[sp + '_log'] || 0)
  if (!noBank) { try { if (base().chestWithinWalk(bot)) n += logOnly ? base().bankCount(sp + '_log') : base().bankCount(sp + '_planks') + 4 * base().bankCount(sp + '_log') } catch {} }
  return n
}
function reservedSpent (bot, sp) {
  const m = mem.get().reservedSpent || {}; const e = m[sp]
  if (!e) return 0
  const now = woodStock(bot, sp)
  if (now > e.stock + RESERVED_RIDE) { mem.update(mm => { if (mm.reservedSpent) delete mm.reservedSpent[sp] }); return 0 } // (a haul landed)
  // (a low-water mark: the build itself burns the wood down, and the next haul is measured from the latest low, never from
  //  the stock the tally began at - one haul rarely climbs back over that, and the tally never cleared; audit T1)
  if (now < e.stock - 4) mem.update(mm => { const x = mm.reservedSpent && mm.reservedSpent[sp]; if (x) x.stock = now })
  return e.spent
}
function noteReservedSpent (bot, sp, planks) {
  const stock = woodStock(bot, sp) - planks // (as it will stand after the craft)
  mem.update(mm => { const m = mm.reservedSpent = mm.reservedSpent || {}; const e = m[sp] || { spent: 0, stock }; e.spent += planks; e.stock = Math.min(e.stock, stock); m[sp] = e })
}
// (`noBank`: the ensure that asked may not withdraw - the chests are no stock to it, and a recipe priced on the bank's planks
//  sent a chest's craft after a wild log: 505 spruce planks banked "cost nothing", the noWithdraw ensure then explored 192
//  blocks out for 2 spruce logs, 2026-10-07 09:55)
function chooseRecipe (bot, itemName, n = 1, stack = null, { noBank = false } = {}) {
  const md = world.data(bot)
  const item = md.itemsByName[itemName]
  if (!item) return null
  const rs = md.recipes[item.id]
  if (!rs || !rs.length) return null
  const have = inv.counts(bot)
  // A short ingredient costs what the planner says getting one costs (materials: raw seconds a unit, crafts and smelts on
  // top) - a bed short is a bed's wool and planks, not "1"; a log of a wood that does not grow here is unobtainable. With
  // no planner (offline), the old hand rules: rare woods dear, a re-colouring (a bed of another bed) the last resort -
  // "brown bed of a black bed" asked for a black bed of a blue bed round and round with 4 brown wool in the pack, 2026-09-27.
  let planCost = null
  try { const m = require('./materials'); const pl = m.getPlanner(bot); planCost = nm0 => { const c = pl.cost(m.nodeOf(nm0)); return Number.isFinite(c) ? Math.max(1, c) : 1e6 } } catch {}
  const fam = nm0 => (nm0.match(RECOLOUR_RE) || [])[0]
  let pw = null; try { pw = preferredWoodHeld(bot) } catch {}
  const unitCost = nm0 => {
    if (nm0 !== itemName && fam(nm0) && fam(nm0) === fam(itemName)) return 1e4 // (a re-colouring: never the way to a first one)
    // (every plank ties as "planks": the wood in hand first, explicitly - RARE_ING was dead with a planner; the audit)
    if (planCost) return planCost(nm0) + (/_planks$/.test(nm0) && pw && nm0 !== pw + '_planks' ? 0.01 : 0)
    if (/_log$/.test(nm0) && !GATHER[nm0]) return 50
    return RARE_ING.test(nm0) ? 20 : 1
  }
  // THE BUILD'S OWN WOOD: in exact wood, a species the build places (spruce, for a spruce castle) is spent only on that
  // species' own forms - a chest or a stick takes any planks, and the tie-break went to the wood held most: the 146
  // spruce logs one expedition fetched became 33 chests and 288 sticks, and the castle was 535 logs short again
  // (2026-09-28). Priced out while any other wood will do; still the way when nothing else can.
  let reserved = null
  try { reserved = require('./materials').reservedSpecies(bot, itemName); if (!reserved.size) reserved = null } catch {}
  const reservedWood = nm0 => { if (!reserved || !/_(planks|log)$/.test(nm0)) return false; try { return reserved.has(require('./materials').speciesOf(nm0)) } catch { return false } }
  // A WOOD THAT MUST BE FETCHED costs the walk, not the log: none in the pack or the chests is a trip - to a trunk in the
  // grounds, or out of sight (a species priced at 3s a log beat 2 of the build's spruce planks at 1e3 each: a 143-block
  // boat trip for 4 sticks, 2026-10-03). Once per ingredient, not per plank.
  const tripMemo = {}
  const nearTrip = sp => {
    const near = world.findBlocks(bot, new RegExp('^' + sp + '_log$'), { maxDistance: 48, count: 1 })[0]
    return near ? world.dist3(near.position || near, bot.entity.position) / 2 : 120 // (there and back at a walk; out of sight, a trip's worth)
  }
  // (the chests must cover the WHOLE shortfall: one acacia plank banked read "no trip", and the second plank was the trip)
  // (ANY gathered ingredient, not only wood: bamboo for sticks was priced as if in hand - the shears' iron trip wanted 14
  //  sticks, chose bamboo with planks in the chest, and explored four minutes for none, 2026-10-03. The same rule: not held
  //  or banked, it costs the walk to it)
  // (the chests are stock only within a withdraw's walk - reachableWood's rule: 329 banked logs 750 blocks off priced a
  //  stick's planks at no trip)
  let bankReach = false; if (!noBank) { try { bankReach = base().chestWithinWalk(bot) } catch {} }
  const gatherTrip = (nm0, short) => {
    const g = GATHER[nm0]; if (!g || !g.blocks) return 0
    let banked = 0; try { banked = bankReach ? base().bankCount(nm0) : 0 } catch {}
    if (banked >= short) return 0
    const near = world.findBlocks(bot, g.blocks, { maxDistance: 48, count: 1 })[0]
    return near ? world.dist3(near.position || near, bot.entity.position) / 2 : 120
  }
  const woodTrip = (nm0, short) => {
    const mk = nm0 + ':' + short
    if (mk in tripMemo) return tripMemo[mk]
    if (!/_(planks|log)$/.test(nm0)) return (tripMemo[mk] = short === Infinity ? 0 : gatherTrip(nm0, short))
    const sp = nm0.replace(/_(planks|log)$/, '')
    let t = 0
    try {
      if (short === Infinity) return (tripMemo[mk] = nearTrip(sp))
      const banked = !bankReach ? 0 : /_log$/.test(nm0) ? base().bankCount(sp + '_log') : base().bankCount(sp + '_planks') + 4 * base().bankCount(sp + '_log')
      if (banked < short) t = nearTrip(sp)
    } catch {}
    return (tripMemo[mk] = t)
  }
  // THE BUILD'S STOCK a reserved ingredient would draw on: what this craft can reach (reachableWood). Only that is the
  // build's - a log felled fresh for this craft is new wood, its price the walk (woodTrip) like any wood's. Priced on the whole order, a reserved wood was dear even with none held: away from the
  // site every species the castle places is reserved, and two sticks went looking for bamboo - 170 blocks back toward home
  // and down into a cave - with dark oak all round (2026-11-15 14:11)
  const stockOf = nm0 => /_(planks|log)$/.test(nm0) ? reachableWood(bot, nm0, noBank) : (have[nm0] || 0)
  // THE CHESTS ARE IN HAND for any ingredient but wood (woodTrip prices wood's own way): within a withdraw's walk, a banked
  // ingredient costs the withdraw the ensure makes first, not the getting. Pack only, 27 banked bones priced as a skeleton
  // hunt, and bone meal went by the bone block - a block made only of bone meal: "no recipe and no source for bone_block",
  // the meal never made, 2026-11-16 01:37
  const bankedOf = nm0 => { if (!bankReach || /_(planks|log)$/.test(nm0)) return 0; try { const b0 = require('./build'); const st = b0.cachedStatus ? b0.cachedStatus(bot) : null; const claim = Math.max((st && st.need && st.need[nm0]) || 0, base().buildNeedOf(nm0)); return Math.max(0, base().bankCount(nm0) - claim) } catch { return 0 } } // (the build's own banked stock - the whole build's need, the window's claim at least - stays the build's: priced at its getting, as before; audit F103-1)
  // AN INGREDIENT MADE ONLY OF WHAT IS BEING MADE is no way to it unless held (a storage block un-crafted: bone meal of a
  // bone block of bone meal) - the chain refuses its making as a cycle one step down, after the recipe was chosen
  const onlyOfMe = nm0 => {
    if (GATHER[nm0] || SMELT[nm0] || HUNT[nm0]) return false
    const it = md.itemsByName[nm0]; const rr = it && md.recipes[it.id]
    return !!(rr && rr.length) && rr.every(q => Object.keys(recipeIngredients(q)).some(k => md.items[k] && md.items[k].name === itemName))
  }
  let best = null; let bestCost = Infinity
  for (const r of rs) {
    // (never a recipe of something already being made up the chain: that is the cycle, not a route)
    // (only when that ingredient would have to be MADE: one already in the pack is no cycle - a stone pickaxe for a
    //  cobblestone gather refused the 58 cobblestone held, went to y8 for deepslate, and climbed 55 blocks out by hand when
    //  the old pick broke, 2026-10-03)
    if (stack && Object.entries(recipeIngredients(r)).some(([id, per]) => { const nm = md.items[id] && md.items[id].name; return nm && nm !== itemName && stack.has(nm) && (have[nm] || 0) < per * Math.ceil(n / ((r.result && r.result.count) || 1)) })) continue
    const crafts = Math.ceil(n / ((r.result && r.result.count) || 1))
    let cost = 0
    for (const [id, per] of Object.entries(recipeIngredients(r))) {
      const nm = md.items[id] ? md.items[id].name : null
      if (!nm) { cost += 1e6; continue }
      let h = (have[nm] || 0) + bankedOf(nm)
      if (/_planks$/.test(nm)) h += (have[nm.replace('_planks', '_log')] || 0) * 4
      const short = Math.max(0, per * crafts - h)
      if (short && onlyOfMe(nm)) { cost += 1e6; continue }
      cost += (short ? short * unitCost(nm) + woodTrip(nm, short) : 0) + per * crafts * 0.01 // (ties: the smaller order)
      // (the build's own wood, held or not: spent here, it is fetched again for the build. A handful (sticks, a table, a
      //  tool: <=16 planks) rides the build's own wood trip - three times a plank's price; more than that is a trip of its
      //  own for the build, as dear as a walk to another wood - 146 spruce logs became 33 chests and 288 sticks, 2026-09-28;
      //  was 1e3 a plank, and 4 sticks went 143 blocks by boat for acacia, 2026-10-03; audit C1)
      // (on the part of the order the build's stock covers - none held or banked: nothing of the build's is spent)
      if (reservedWood(nm)) { const fs = Math.min(per * crafts, stockOf(nm)); if (fs > 0) cost += fs * 3 * unitCost(nm) + (reservedSpent(bot, nm.replace(/_(planks|log)$/, '')) + fs > RESERVED_RIDE ? woodTrip(nm, Infinity) : 0) }
    }
    if (cost < bestCost) { bestCost = cost; best = r }
  }
  // (the build's wood this choice spends goes on the tally - the choice is the craft: craftItem makes what it chose)
  if (best && reserved) {
    const crafts = Math.ceil(n / ((best.result && best.result.count) || 1))
    for (const [id, per] of Object.entries(recipeIngredients(best))) { const nm = md.items[id] && md.items[id].name; const fs = nm && reservedWood(nm) ? Math.min(per * crafts, stockOf(nm)) : 0; if (fs > 0) noteReservedSpent(bot, nm.replace(/_(planks|log)$/, ''), fs * (/_log$/.test(nm) ? 4 : 1)) }
  }
  return best
}

// ---- ensure -------------------------------------------------------------------------------
// ctx: { depth, shouldStop, reason, noWithdraw }
// ctx.stack: the items being made further up this chain - a recipe cycle (a brown bed of a black bed of a blue bed..., a
// storage block of its ingots of the block) is refused at once instead of running to "too deep" (audit, 2026-09-27)
// THE CHAIN IN THE ASYNC CONTEXT: every ensure reached through ANY path - a chop's axe, a full pack's chest, a gather's
// tool - sees the items being made above it, with no ctx to thread by hand: two loops of that shape in one day, each
// through a caller that dropped ctx.stack (keepTool's axe, placeChest's chest), 2026-09-29; audit
const chainStore = new (require('async_hooks').AsyncLocalStorage)()
// (A SERVER WAND IS NEVER MADE: it is no tool here (inventory.js isWand), so a made one is never held and the next call
//  made another - every path that asks for one, not just the worn-out tool's; said once a name; audit F107-3)
const wandRefusedSaid = new Set()
async function ensure (bot, name, count, ctx = {}) {
  if (inv.isWand(name)) {
    if (!wandRefusedSaid.has(name)) { wandRefusedSaid.add(name); log('craft', `ensure ${name}: a server wand here - never made (no tool of it); the work goes by hand or a better tool`) }
    return false
  }
  const outer = chainStore.getStore()
  const depth = Math.max(ctx.depth || 0, outer ? outer.depth : 0)
  if (depth > 12) { log('craft', `ensure ${name}: too deep`); return false }
  const stack = new Set([...(ctx.stack || []), ...(outer ? outer.stack : [])])
  if (stack.has(name)) { log('craft', `ensure ${name}: already being made further up this chain (a recipe cycle) - not again`); return false }
  const inner = { depth: depth + 1, stack: new Set([...stack, name]) }
  return chainStore.run(inner, () => ensureInner(bot, name, count, ctx, depth, inner.stack))
}
// OURS, IN THE PACK OR ON THE BODY: the dress reflex puts a new piece of armour on within a tick, out of the pack's count -
// every iron piece "the server did not hand over", ten times since 11-15, the gear task a failure and cooled with it worn
function wornCount (bot, name) { return Object.values(inv.wornArmor(bot)).filter(i => i && i.name === name).length }
async function ensureInner (bot, name, count, ctx, depth, chain) {
  const c2 = Object.assign({}, ctx, { depth: depth + 1, stack: chain })
  let tries = 0
  // (what was worn before is no answer - a second one is asked for by its count; one put on since is the one asked for)
  const worn0 = wornCount(bot, name); const held = () => inv.count(bot, name) + Math.max(0, wornCount(bot, name) - worn0)
  while (held() < count) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (ctx.shouldStop && ctx.shouldStop()) return false
    if (++tries > 6) { log('craft', `ensure ${name}: giving up at ${held()}/${count}`); return false }
    const short = count - held()
    log('craft', `${'  '.repeat(depth)}ensure ${name} x${count} (have ${held()}, try ${tries})`)
    // 1) bank
    // (ctx.fresh: A TRIP FOR IT BRINGS IT IN - the shortfall was reckoned with the chests counted. One diamond short with one in the chest, the trip was that one taken out and put back,
    //  "brought 1", every six seconds of a morning, 2026-12-24. Its tools still come out of them)
    if (!ctx.noWithdraw && ctx.fresh !== name) {
      const got = await base().withdraw(bot, name, short).catch(() => 0)
      if (got > 0) continue
    }
    // 2) route
    let ok = false
    if (/_planks$/.test(name)) ok = await makePlanks(bot, name, short, c2)
    // (a web-gathered raw - string - only for the caller that asked for the trip: a bow or a rod made on the way never sends
    //  the bot down a tunnel to a mineshaft; it hunts as before; audit)
    else if (GATHER[name] && !(GATHER[name].web && !ctx.web) && !craftableCheaper(bot, name)) ok = await gatherItem(bot, name, short, c2)
    else if (SMELT[name]) ok = await smelt().smeltItem(bot, name, short, c2)
    // wool: shorn when there are shears (any colour counts - it is dyed), killed for otherwise
    else if (/_wool$/.test(name) && name !== 'white_wool') ok = await dyeWool(bot, name, short, c2)
    // (A STRIPPED LOG IS AN AXE'S WORK ON A PLAIN ONE, no recipe: "no source for stripped_oak_log" held the wood made of four of them, and 39 of the castle's beams stayed lying the wrong way, 2026-12-24)
    else if (STRIPPED_RE.test(name)) ok = await stripLogs(bot, name, short, c2)
    else if (HUNT[name]) ok = /_wool$/.test(name) ? await food().woolFor(bot, short, c2) : await food().huntFor(bot, name, short, c2)
    else ok = await craftItem(bot, name, short, c2)
    if (!ok) return held() >= count
  }
  return true
}

function craftableCheaper (bot, name) { return false }

async function gatherItem (bot, name, n, ctx) {
  const g = GATHER[name]
  log('craft', `gather ${n} ${name} (pickaxe tier ${inv.toolTier(bot, 'pickaxe')}, needs ${g.tier})`)
  if (g.tool === 'pickaxe' && inv.toolTier(bot, 'pickaxe') < g.tier) {
    const pick = g.tier >= 3 ? 'iron_pickaxe' : g.tier === 2 ? 'stone_pickaxe' : 'wooden_pickaxe'
    // prefer a stone pickaxe whenever a wooden one would do - it pays for itself in 20 blocks
    const want = pick === 'wooden_pickaxe' && inv.count(bot, 'cobblestone') >= 3 ? 'stone_pickaxe' : pick
    if (!await ensure(bot, want, 1, ctx)) { if (want === pick || !await ensure(bot, pick, 1, ctx)) return false }
  }
  if (g.log) return gather().chop(bot, g.blocks, n, ctx)
  if (g.clay) return require('./clay').gather(bot, n, ctx)
  if (g.plant) return gather().pickPlants(bot, g.blocks, name, n, Object.assign({}, ctx, { filter: g.filter ? b => g.filter(bot, b) : null, force: !!g.force }))
  return gather().mine(bot, name, g, n, ctx)
}

const STRIPPED_RE = /^stripped_\w+_log$/
async function stripLogs (bot, name, n, ctx) {
  const plain = name.replace(/^stripped_/, '')
  if (!inv.bestTool(bot, 'axe', 1) && !await keepTool(bot, 'axe', { shouldStop: ctx.shouldStop })) return false // (the axe before the logs: made after them, its sticks were cut from the very log to be stripped)
  if (inv.count(bot, plain) < n && !await ensure(bot, plain, n, ctx) && !inv.count(bot, plain)) return false
  return await require('./forage').strip(bot, Math.min(n, inv.count(bot, plain)), { shouldStop: ctx.shouldStop, node: name, only: true }) > 0
}

async function makePlanks (bot, name, n, ctx) {
  const md = world.data(bot)
  const crafts = Math.ceil(n / 4)
  // which log? the exact one for this plank type
  const logName = name.replace('_planks', name.startsWith('crimson') || name.startsWith('warped') ? '_stem' : '_log')
  if (inv.count(bot, logName) < crafts) {
    if (!await ensure(bot, logName, crafts, ctx)) return false
  }
  const item = md.itemsByName[name]
  // one craft per call (a batched 2x2 craft on Paper consumed the logs and the planks never arrived: "crafted 8
  // birch_planks - have 0" six times over), verified by the inventory
  const before = inv.count(bot, name)
  for (let i = 0; i < crafts; i++) {
    const r = bot.recipesFor(item.id, null, 1, null)[0]
    if (!r) break
    try { await bot.craft(r, 1, null) } catch (e) { log('craft', `planks craft failed: ${e.message}`); await move.sleep(400); break }
    await move.sleep(80)
  }
  for (let i = 0; i < 8 && inv.count(bot, name) <= before; i++) await move.sleep(100)
  const made = inv.count(bot, name) - before
  if (made > 0) log('craft', `crafted ${made} ${name}`)
  return made > 0
}

// Planks from logs already in the pack - never gathers.
async function plankUp (bot, logName, crafts) {
  const md = world.data(bot)
  const name = plankOfLog(logName)
  const item = md.itemsByName[name]
  const k = Math.min(crafts, inv.count(bot, logName))
  if (!item || k <= 0) return false
  // (bark and stripped wood too: the recipe's slot is the species' whole log tag and the data names its one member, the
  //  plain log - the grid gets what we hold, as the dyed wool's does)
  const { Recipe } = require('prismarine-recipe')(bot.registry)
  const r = isLogName(logName) ? bot.recipesFor(item.id, null, 1, null)[0] : new Recipe({ ingredients: [md.itemsByName[logName].id], result: { id: item.id, count: 4 } })
  if (!r) return false
  const before = inv.count(bot, name)
  try { for (let i = 0; i < k; i++) { await bot.craft(r, 1, null); await move.sleep(80) } } catch (e) { log('craft', `planks craft failed: ${e.message}`) }
  if (!isLogName(logName)) {
    // (refused by the server: the wood stays in the 2x2 grid, out of the pack's count, and spoils every 2x2 craft after it -
    //  its correction awaited, then the grid emptied back into the pack; audit 121)
    await move.sleep(500)
    for (let s = 1; s <= 4; s++) if (bot.inventory.slots[s]) { log('craft', `${logName} left in the grid - taken back`); await bot.putAway(s).catch(e => log('craft', `grid not emptied: ${e.message}`)) }
  }
  for (let i = 0; i < 8 && inv.count(bot, name) <= before; i++) await move.sleep(100)
  return inv.count(bot, name) > before
}

// Which plank type to use when a recipe accepts any: the one we can make from held logs, else
// the nearest tree's.
// the wood held most of (planks + logs), no search - a tie-break, not a trip
function preferredWoodHeld (bot) { const c = inv.counts(bot); let best = null; let bn = 0; for (const w of WOODS) { const n = (c[w + '_planks'] || 0) + (c[w + '_log'] || 0) * 4; if (n > bn) { bn = n; best = w } } return best }
// (the build's own species last: a boat or a table of spruce planks right after an expedition spent its haul - a species
//  the build places is taken only when no other wood is held, banked, in sight or remembered; audit 2026-09-28)
function preferredWood (bot, needPlanks = 1, { ride = false } = {}) {
  let res = new Set(); try { res = require('./materials').reservedSpecies(bot) } catch {}
  // (another wood held or banked first - no walk)
  const w0 = pickWood(bot, needPlanks, res, { noWalk: true })
  if (w0) return w0
  // A HANDFUL OF THE BUILD'S OWN WOOD held or banked before any walk - chooseRecipe's rule (RESERVED_RIDE, the tally since the
  // last haul): it rides the build's next wood trip. Two choosers disagreed: chooseRecipe priced the trip, then this one sent
  // 3 acacia planks for a wooden pickaxe after a tree remembered 139 blocks out, past two pillager deaths and the 187-item
  // grave's clock, with spruce planks in the chest (2026-10-03)
  // (opt-in: only craftItem's override, which puts it on the tally - charcoal, boats and doors never ride it; audit A1)
  if (ride && needPlanks <= RESERVED_RIDE) for (const sp of res) if (woodStock(bot, sp) >= needPlanks && reservedSpent(bot, sp) + needPlanks <= RESERVED_RIDE) return sp
  const w = pickWood(bot, needPlanks, res)
  if (w) return w
  // nothing else anywhere: the reserved wood in hand before a walk to find oak (the last resort)
  const c = inv.counts(bot)
  for (const sp of res) if ((c[sp + '_planks'] || 0) + (c[sp + '_log'] || 0) * 4 >= needPlanks) return sp
  return 'oak'
}
function pickWood (bot, needPlanks, avoid, { noWalk = false } = {}) {
  const c = inv.counts(bot)
  const WOODS = WOODS_ALL.filter(w => !avoid.has(w))
  let best = null; let bn = 0
  for (const w of WOODS) { const n = (c[w + '_planks'] || 0) + (c[w + '_log'] || 0) * 4; if (n > bn) { bn = n; best = w } }
  if (best && bn >= needPlanks) return best
  // the bank counts too: a chest of birch beats a walk to find oak - a chest in reach (reachableWood's rule: banked birch
  //  750 blocks off is a walk home, not a craft here)
  let bank = {}; try { bank = base().chestWithinWalk(bot) && base().bankCounts ? base().bankCounts() : {} } catch {}
  let bestB = null; let bnB = 0
  for (const w of WOODS) { const n = (c[w + '_planks'] || 0) + (c[w + '_log'] || 0) * 4 + (bank[w + '_planks'] || 0) + (bank[w + '_log'] || 0) * 4; if (n > bnB) { bnB = n; bestB = w } }
  if (bestB && bnB >= needPlanks) return bestB
  if (noWalk) return null
  // (FROM HERE IT IS A WALK TO A TREE: a fresh log of the build's own species spends none of the build's stock. Avoided
  //  outright, a dark forest had no wood for two sticks and the nearest remembered tree of an unreserved species was the
  //  walk, 2026-11-15. But a reserved species is a tree to fell only while none of it is in reach - the pack, or a chest a
  //  withdraw's walk off: with the castle's chests by, an ensure of it takes the banked logs first, untallied - charcoal's
  //  32 logs, the C1 leak; audit F78-2. Out on a trip none is in reach, and the dark oak beside it is fresh wood)
  const fresh0 = new Map() // (once a species: the filter runs for every log in a forest - body first; audit 78 LOW 1)
  const freshOk = w => { if (!avoid.has(w)) return true; if (!fresh0.has(w)) fresh0.set(w, reachableWood(bot, w) === 0); return fresh0.get(w) }
  const anyWood = WOODS_ALL.filter(freshOk)
  // not quite enough: top up the wood already in hand when it grows in sight or where we saw it - 12 birch planks held,
  // 14 wanted, and the bot dug down through the mountain after a jungle tree below the site (2026-09-27)
  const g0 = require('./gather')
  if (best && (world.findBlocks(bot, new RegExp('^' + best + '_log$'), { maxDistance: 64, count: 1, filter: b => g0.treeOK(b) })[0] || g0.knownResource(best + '_log', bot.entity.position))) return best
  // not enough held: the wood that grows nearest (natural trees, outside protected zones)
  const t = world.findBlocks(bot, /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak)_log$/, { maxDistance: 64, count: 8, filter: b => freshOk(b.name.replace('_log', '')) && require('./gather').treeOK(b) })[0] // (the orchard's trees count as wood that grows here)
  if (t) return t.name.replace('_log', '')
  // none in sight: the nearest forest we remember (seen on a walk, felled before, or pointed out by the operator)
  const g = require('./gather')
  let near = null
  for (const w of anyWood) { const k = g.knownResource(w + '_log', bot.entity.position); if (k && (!near || world.dist2(k, bot.entity.position) < world.dist2(near.p, bot.entity.position))) near = { w, p: k } }
  if (near) return near.w
  return best || null // (the caller's last resort decides)
}

// A slot for the result when the pack is full (base.roomToCraft: the surplus into a chest by home, or with none a cheap stack
// dropped). The keep is every recipe's ingredients for this item AND for everything the ensure chain above it is making - a
// shield's planks were crafted with the shield's and the chestplate's iron in the pack (audit 2026-10-03) - and the white
// a dyed wool is made from (its recipe names another colour). The caller re-reaches its table if the deposit walked it off.
// (also: more of the chain's own to keep - a smelt's input is no recipe's ingredient)
async function slotForResult (bot, name, perCraft, also = []) {
  if (inv.freeSlots(bot) > 0 || inv.items(bot).some(i => i.name === name && i.count + perCraft <= i.stackSize)) return
  const md = world.data(bot); const keep = new Set()
  const chain = chainStore.getStore()
  for (const nm of also) keep.add(nm)
  for (const nm of new Set([name, ...((chain && chain.stack) || [])])) {
    const it = md.itemsByName[nm]
    for (const rr of (it && md.recipes[it.id]) || []) for (const id of Object.keys(recipeIngredients(rr))) if (md.items[id]) keep.add(md.items[id].name)
    if (/_wool$/.test(nm) && nm !== 'white_wool') keep.add('white_wool')
  }
  await base().roomToCraft(bot, keep).catch(() => {})
}

// (the build's own wood is a tree to fell for something else only while none of it is in reach - pickWood's rule)
function freshWood (bot, sp) { let r = null; try { r = require('./materials').reservedSpecies(bot) } catch {} return !r || !r.has(sp) || reachableWood(bot, sp) === 0 }
// A THING MADE OF ONE WOOD, WHICHEVER IT IS (a boat): the wood held or nearest known, and another the search for it comes upon first makes its own. At spawn, bare, the boat was to
// be of dark oak, 2700b off, with every other tree passed by, 2026-12-24 04:02
async function ensureWooden (bot, suffix, ctx = {}) {
  const md = world.data(bot); const has = sp => !!md.itemsByName[sp + suffix]
  const w = preferredWood(bot, 5); const name = (has(w) ? w : 'oak') + suffix; const t0 = Date.now()
  // (five planks of a wood that has come into the pack since: its boat - the build's own only when it was the choice)
  const heldWood = () => { const c = inv.counts(bot); return WOODS_ALL.find(sp => has(sp) && (c[sp + '_planks'] || 0) + 4 * (c[sp + '_log'] || 0) >= 5 && (sp === w || freshWood(bot, sp))) || null }
  if (await ensure(bot, name, inv.count(bot, name) + 1, Object.assign({}, ctx, { orWood: sp => has(sp) && freshWood(bot, sp), heldWood }))) return true
  const o = require('./gather').lastChopOutcome()
  return !!(o && o.outcome === 'other-wood' && o.at >= t0 && has(o.other)) && ensure(bot, o.other + suffix, inv.count(bot, o.other + suffix) + 1, ctx)
}
async function craftItem (bot, name, n, ctx) {
  const md = world.data(bot)
  const item = md.itemsByName[name]
  if (!item) { log('craft', `unknown item ${name}`); return false }
  // (ctx.held: OF WHAT IS IN THE PACK OR NOT AT ALL - the recipe its items make, never a step for another. The camp bed's three planks
  //  were withdrawn, the chooser's tally of the build's wood was full, and it went to fell a birch for others; audit)
  const heldOnly = !!(ctx && ctx.held)
  const r = heldOnly ? bot.recipesFor(item.id, null, 1, true)[0] : chooseRecipe(bot, name, n, ctx && ctx.stack, { noBank: !!(ctx && ctx.noWithdraw) })
  if (!r) { log('craft', `no recipe and no source for ${name}`); return false }
  const perCraft = r.result.count || 1
  const crafts = Math.ceil(n / perCraft)
  const need = recipeIngredients(r)
  // resolve "any planks" variants to the wood we hold. Repeated until every ingredient is present at
  // once: making one ingredient can eat another (sticks are crafted FROM the pickaxe's planks).
  for (let pass = 0; pass < 3; pass++) {
    // a 3x3 recipe needs the table FIRST - making the table after the ingredients spends their planks. Asked on every
    // pass, from where we stand now: getting an ingredient can walk us away from the table we meant to use (the
    // chest's planks came from a tree 60 blocks from home; the table made there ate 4 of the 8, 2026-09-24)
    if (recipeNeedsTable(r) && !heldOnly && !(await tableNear(bot, TABLE_WALK).then(t => t && worthTheWalk(bot, t))) && !inv.has(bot, 'crafting_table')) {
      if (!await ensure(bot, 'crafting_table', 1, ctx)) return false
    }
    let short = false
    for (const [id, per] of Object.entries(need)) {
      let ing = md.items[id].name
      const total = per * crafts + (/_planks$/.test(ing) && Object.keys(need).some(k => md.items[k].name === 'stick') && inv.count(bot, 'stick') < need[md.itemsByName.stick.id] * crafts ? 2 : 0)
      if (/_planks$/.test(ing) && inv.count(bot, ing) < total) {
        const w = preferredWood(bot, total, { ride: true })
        const alt = md.recipes[item.id].find(rr => { const nn = recipeIngredients(rr); return Object.keys(nn).some(k => md.items[k].name === w + '_planks') })
        if (alt) {
          const chosen = ing; ing = w + '_planks'
          // (only when the override changed the wood: chooseRecipe's own choice is on the tally already)
          let res = null; try { res = require('./materials').reservedSpecies(bot) } catch {}
          if (chosen !== ing && res && res.has(w)) { const fs = Math.min(Math.max(0, total - inv.count(bot, ing)), Math.max(0, reachableWood(bot, w, !!(ctx && ctx.noWithdraw)) - inv.count(bot, ing))); if (fs > 0) noteReservedSpent(bot, w, fs) }
        }
      }
      if (inv.count(bot, ing) < per * crafts) {
        short = true
        // (any planks do: said to the search, gather.chop's orWood. The build's own wood only as a fresh tree - none of it in reach to be spent; pickWood's rule)
        const does = sp => md.recipes[item.id].some(rr => Object.keys(recipeIngredients(rr)).some(k => md.items[k] && md.items[k].name === sp + '_planks'))
        let res0 = null; const orWood = sp => { if (!does(sp)) return false; if (!res0) { try { res0 = require('./materials').reservedSpecies(bot) } catch { res0 = new Set() } } return !res0.has(sp) || fresh(sp) }; const orWoodUp = sp => orWood(sp) || !!(ctx && ctx.orWood && ctx.orWood(sp))
        // (once a species for 2s: the filter runs for every log in a forest)
        const freshAt = new Map(); const fresh = sp => { const o = freshAt.get(sp); if (o && Date.now() - o.at < 2000) return o.v; const v = reachableWood(bot, sp) === 0; freshAt.set(sp, { at: Date.now(), v }); return v }
        // (AND WOOD THAT HAS COME INTO THE PACK SINCE: oaks felled on the way for a boat, seven logs and three planks over, and the search for spruce for two sticks
        //  went on past them for seven minutes, till night, 2026-12-24 03:45. The build's own last - in hand, before a walk with nothing in sight: preferredWood's rule)
        const heldWood = () => { const c = inv.counts(bot); const l = WOODS_ALL.filter(sp => (c[sp + '_planks'] || 0) + 4 * (c[sp + '_log'] || 0) >= total && (orWood(sp) || does(sp))); return l.find(sp => !res0.has(sp)) || l[0] || null }
        const t0 = Date.now()
        if (!await ensure(bot, ing, total, /_planks$/.test(ing) ? Object.assign({}, ctx, { orWood: orWoodUp, heldWood: () => heldWood() || (ctx && ctx.heldWood ? ctx.heldWood() : null) }) : ctx)) {
          // a wood that doesn't grow here (chosen for a log or two in the pack): any planks do, so the wood that does
          // grow here - "chop acacia_log: no trees found" with oaks all round, two sticks never made (2026-09-24)
          const alt = /_planks$/.test(ing) && world.findBlocks(bot, /_log$/, { maxDistance: 64, count: 4, filter: b => require('./gather').treeOK(b) })[0]
          const o = require('./gather').lastChopOutcome(); const seen = /_planks$/.test(ing) && o && o.outcome === 'other-wood' && o.at >= t0 ? o.other : null
          if (seen && res0 && res0.has(seen) && !fresh(seen)) noteReservedSpent(bot, seen, total)
          const ing2 = seen ? seen + '_planks' : alt ? alt.name.replace(/_log$/, '_planks') : null
          const takes = ing2 && ing2 !== ing && md.recipes[item.id].some(rr => Object.keys(recipeIngredients(rr)).some(k => md.items[k].name === ing2))
          if (!takes || !await ensure(bot, ing2, total, ctx)) { log('craft', `can't get ${total} ${ing} for ${name}`); return false }
        }
      }
    }
    if (!short) break
  }
  let table = null
  if (recipeNeedsTable(r)) {
    table = await reachTable(bot, ctx)
    if (!table) return false
  }
  const real = bot.recipesFor(item.id, null, 1, table)[0]
  if (!real) { log('craft', `recipe for ${name} not craftable with what I hold`); return false }
  // craft what the pack affords right now (a smelt that returned 3 of 4 charcoal is not a failure):
  // ensure's loop comes back for the rest
  const have = inv.counts(bot)
  let afford = crafts
  for (const [id, per] of Object.entries(recipeIngredients(real))) { const nm = md.items[id] && md.items[id].name; if (nm) afford = Math.min(afford, Math.floor((have[nm] || 0) / per)) }
  const doCrafts = Math.max(1, afford)
  await slotForResult(bot, name, perCraft)
  if (table && !act.reach(bot, table.position, 4)) { table = await reachTable(bot, ctx); if (!table) return false } // (by reach, not by the walk's length; audit)
  const ours = () => inv.count(bot, name) + wornCount(bot, name)
  const before = ours()
  // one craft per call: a batched craft on Paper races the server's slot updates and the client's
  // view of the grid goes stale after the first result ("missing ingredient", results on the cursor
  // dropped when the window closes)
  for (let i = 0; i < doCrafts; i++) {
    const r1 = bot.recipesFor(item.id, null, 1, table)[0]
    if (!r1) break
    try {
      if (table) await require('./act').settleAfterClose(bot) // (bot.craft opens the table itself: a craft right after a chest sweep timed out like an open, 2026-09-28)
      await bot.craft(r1, 1, table)
      await move.sleep(120)
    } catch (e) {
      // the craft may still have happened server-side: let the sync land, close the window (the
      // server resyncs the inventory), pick up anything that fell, and judge by what we hold
      await move.sleep(500)
      try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {}
      await move.sleep(500)
      await act.collectDrops(bot, { radius: 4, maxMs: 2500 })
      if (ours() > before) { log('craft', `craft ${name} reported "${e.message}" after ${ours() - before} made - keeping those`); break }
      log('craft', `craft ${name} failed: ${e.message}`)
      if (inv.freeSlots(bot) === 0) await base().makeRoom(bot, 2).catch(() => {})
      return false
    }
  }
  // the server is the authority on what was crafted: give its inventory sync a moment
  for (let i = 0; i < 10 && ours() <= before; i++) await move.sleep(150)
  await move.sleep(300)
  const made = ours() - before
  if (made > 0) log('craft', `crafted ${made} ${name}`)
  else { log('craft', `craft ${name}: the server did not hand over the result - picking up anything that fell`); await act.collectDrops(bot, { radius: 4, maxMs: 3000 }) }
  return ours() > before
}

// A dyed wool: its dye (ensured - the flowers, the mixes) and WHITE wool, as a player dyes it - never another colour: the
// build wants those as themselves (a cyan wool dyed purple is a cyan cell short again, and a dye spent twice; audit)
async function dyeWool (bot, name, n, ctx) {
  const dye = name.replace(/_wool$/, '_dye')
  // (the base: white, or a spare colour the build places nowhere - materials.spareWool; never the colour being made)
  const sw = require('./materials').spareWool(); const isBase = i => i.name === 'white_wool' || (!!sw && sw.test(i.name) && i.name !== name)
  const bases = () => inv.items(bot).filter(isBase).reduce((a, i) => a + i.count, 0)
  if (bases() < n && !await ensure(bot, 'white_wool', inv.count(bot, 'white_wool') + (n - bases()), ctx)) { if (!bases()) return false }
  const m = Math.min(n, bases())
  if (!await ensure(bot, dye, m, ctx)) return false
  return (await craftTimes(bot, name, Math.min(m, inv.count(bot, dye)), ctx)) > 0
}

// A dyed wool from any other wool: the recipe data lists one member of the wool tag (black_wool), so
// recipesFor never matches the white wool a sheep gives - the server takes any, so the grid gets what we hold.
function dyedRecipe (bot, name, table) {
  const m = name.match(/^(.+)_wool$/)
  if (!m) return null
  const md = world.data(bot)
  const dye = inv.items(bot).find(i => i.name === m[1] + '_dye')
  const sw = require('./materials').spareWool()
  const wool = inv.items(bot).find(i => i.name === 'white_wool') || (sw ? inv.items(bot).find(i => sw.test(i.name) && i.name !== name) : null) // (white, or a spare colour: dyeWool)
  const out = md.itemsByName[name]
  if (!dye || !wool || !out) return null
  const { Recipe } = require('prismarine-recipe')(bot.registry)
  const r = new Recipe({ ingredients: [dye.type, wool.type], result: { id: out.id, count: 1 } })
  return r
}

// Craft `name` up to `crafts` times from what the pack holds - never withdraws or gathers (the caller put the
// ingredients in the pack). One craft per call, the table only when the recipe needs it, verified by the
// inventory. Returns the number of crafts that happened.
async function craftTimes (bot, name, crafts, { shouldStop, spareOf = null } = {}) {
  const md = world.data(bot)
  const item = md.itemsByName[name]
  if (!item || crafts <= 0) return 0
  // (a dyed wool only ever from white: the data's recipe names the tag's one member it lists, and would dye a held black
  //  wool - a colour the build wants as itself; dyeWool)
  const dyed = /_wool$/.test(name) && name !== 'white_wool'
  // (spareOf: how many of an item this craft may take - a dye has a recipe for every plant that gives it)
  const fits = r => !spareOf || (r.delta || []).every(d => d.count >= 0 || spareOf((md.items[d.id] || {}).name) >= -d.count)
  const pick = t => bot.recipesFor(item.id, null, 1, t).find(fits) || dyedRecipe(bot, name, t)
  const any = dyed ? dyedRecipe(bot, name, true) : pick(true)
  if (!any) { log('craft', `can't craft ${name} from what i hold`); return 0 }
  let table = null
  if (any.requiresTable) {
    table = await reachTable(bot, { noWithdraw: true, shouldStop })
    if (!table) return 0
  }
  const perCraft = (any.result && any.result.count) || 1
  await slotForResult(bot, name, perCraft)
  if (table && !act.reach(bot, table.position, 4)) { table = await reachTable(bot, { noWithdraw: true, shouldStop }); if (!table) return 0 }
  const before = inv.count(bot, name)
  let i = 0
  for (; i < crafts; i++) {
    if (shouldStop && shouldStop()) break
    const r1 = dyed ? dyedRecipe(bot, name, table) : pick(table)
    if (!r1) break
    try {
      if (table) await require('./act').settleAfterClose(bot) // (bot.craft opens the table itself: a craft right after a chest sweep timed out like an open, 2026-09-28)
      await bot.craft(r1, 1, table)
      await move.sleep(120)
    } catch (e) {
      // as craftItem: the craft may have landed server-side - resync, pick up what fell, judge by the pack
      await move.sleep(500)
      try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {}
      await move.sleep(500)
      await act.collectDrops(bot, { radius: 4, maxMs: 2500 })
      log('craft', `craft ${name} failed after ${i}: ${e.message}`)
      if (inv.freeSlots(bot) === 0) await base().makeRoom(bot, 2).catch(() => {})
      break
    }
  }
  for (let k = 0; k < 10 && inv.count(bot, name) < before + i * perCraft; k++) await move.sleep(150)
  const made = inv.count(bot, name) - before
  if (made > 0) log('craft', `crafted ${made} ${name} (${Math.ceil(made / perCraft)} craft${made > perCraft ? 's' : ''})`)
  return Math.round(made / perCraft)
}

// A tool of a kind that still works (minUses left), else the best the pack can make of it - iron (three ingots packed),
// stone, wood. ONE rule for every task that wears a tool mid-way: the mine's pickaxe, a chop's axe (a 20-minute chop
// went on by hand at 15s a log, 1400b out with cobble and a table in the pack; 2026-09-28). The worn one still counts
// as "have 1": one more than we hold is asked, and only a usable tool afterwards is success (asking for 1 "succeeded"
// at once and span the mine loop). The chest only when home is near.
// (never re-entered for the same kind: with no tools at all - after a death - the chop asked for an axe, the axe for planks,
//  the planks for a log, the log's chop for an axe again: a loop with no wait in it, 66 lines in seconds and the body
//  starved, 2026-09-29. Nested, it says no: the chop goes on by hand - a log is punched)
const makingTool = new Set()
function packMakes (bot, name) {
  try {
    const it = world.data(bot).itemsByName[name]
    if (!it) return false
    const table = inv.has(bot, 'crafting_table') || !!world.findBlocks(bot, /^crafting_table$/, { maxDistance: 4, count: 1 })[0]
    return !!bot.recipesFor(it.id, null, 1, table || null)[0]
  } catch { return false }
}
async function keepTool (bot, kind, { minUses = 4, noWithdraw = null, shouldStop, stack = null } = {}) {
  if (inv.bestTool(bot, kind, minUses)) return true
  if (makingTool.has(kind)) return false
  const spot = t => `${t.x},${t.y},${t.z}`; const outer = !makingTool.size; const stood = new Set(hand.tables().map(spot)); const cancelled = require('./control').token()
  makingTool.add(kind)
  // (AND ITS TABLE BACK INTO THE PACK BEFORE THE WORK GOES ON: a tool worn out mid-way is made where the body stands and the next step leads off - the next tree, the site. The task's end
  //  takes only what is within 8 of it by then: of the axes and the pickaxe made on the way 2026-12-25 four tables stood in the woods for good, and each cost a new one at home. The
  //  mine did this for its own pick already. One it put down for this alone - never one that stood there before; the carved stay in their wall, as ever)
  try { return await keepToolInner(bot, kind, { minUses, noWithdraw, shouldStop, stack }) } finally {
    makingTool.delete(kind)
    if (outer && !cancelled()) { const mine = new Set(hand.tables().map(spot).filter(k => !stood.has(k))); if (mine.size) await packUpTables(bot, { only: mine }).catch(e => log('craft', `taking the table back threw: ${e.message}`)) }
  }
}
async function keepToolInner (bot, kind, { minUses, noWithdraw, shouldStop, stack }) {
  // (iron only where the tier is the point - the pickaxe, for the ore: three ingots on an axe are a third of a
  //  chestplate, and iron is what runs short. The build plan's wanted set can't answer "spare": the armour's iron is
  //  not in it; audit 2026-09-28)
  const want = kind === 'pickaxe' && inv.count(bot, 'iron_ingot') >= 3 ? `iron_${kind}` : inv.count(bot, 'cobblestone') >= 3 ? `stone_${kind}` : `wooden_${kind}`
  if (inv.isWand(want)) return false // (a server wand is no tool - ensure refuses it; by hand until a better one can be made)
  // (MADE WHERE IT IS NEEDED - the pack holds all of one now, a table with it: a craft of a second or two beats any chest
  //  walk, and that walk is made with the worn-out tool's work undone. At the mine's ore, 20 below the surface with home
  //  "near" (64b), the chest walk for a banked stone pickaxe climbed 11 andesite by hand at 7.5s a block, timed out at
  //  the chest, then made one from the pack's cobble and sticks after all, 2026-11-15 01:28-01:30. The bank only for a
  //  tool the pack can't make - or one that costs iron: near home the bank's tool keeps the armour's ingots; audit F20-1)
  const nw = (!/^iron_/.test(want) && packMakes(bot, want)) || (noWithdraw != null ? noWithdraw : base().distHome(bot) > 64)
  await ensure(bot, want, inv.count(bot, want) + 1, { noWithdraw: nw, shouldStop, stack }).catch(() => false) // (the chain's own stack: a cycle back to this tool is refused by ensure's one rule; audit)
  const ok = !!inv.bestTool(bot, kind, minUses)
  log('craft', ok ? `the ${kind} wore out - made a ${want}` : `the ${kind} wore out and no ${want} could be made${nw ? ' from the pack' : ''}`)
  return ok
}
module.exports = { slotForResult, worthTheWalk, packMakes, keepTool, packUpTables, ensure, craftItem, craftTimes, plankUp, getTable, chooseRecipe, GATHER, SMELT, HUNT, WOODS, isLogName, logCount, plankOfLog, ensureWooden, preferredWood }
