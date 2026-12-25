'use strict'
// Survival schematic builder. The world is the progress record: a cell is done when the block there IS
// the schematic block - material AND the state that makes its look (a stair's facing and half, a slab's
// type, a log's axis, a wall torch's facing, a hanging lantern) - so a restart, a death, a creeper or a
// griefer never confuses the count. Nothing about the build is latched: complete() is re-derived from
// the world every time it is asked (a "done" latch left a creeper hole in a finished castle for good).
// Order: clear what doesn't belong (top-down), then place bottom-up, nearest first; attached things
// (torches, lanterns, ladders, carpets, doors) once what they hang on stands.
// Scaffold is a DIFF against the site as it was before any work (a snapshot on disk), not a list of
// remembered placements: the planner's own towers and bridges were never recorded, and 467 filler blocks
// were left round a "finished" castle.
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const rooms = require('./rooms')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const reflex = require('./reflex')
const { log } = require('./log')

const base = () => require('./base')

// FOUR LISTS, four questions - never "unify" them (audit 2026-09-28):
//  SCAFFOLD_RE: is a block standing in the world plausibly scaffold (a scan's guess - no cobblestone: the castle has cobble cells)
//  FILLER_ITEMS: what may we PLACE as a support or pillar (cobblestone yes; granite no - a build course)
//  LEDGER_RE: a spot we recorded placing filler at - still ours to take away (both of the above)
//  STRAY_RE: what counts as leftover round the site after the build (plugs too)
const SCAFFOLD_RE = /^(dirt|andesite|diorite|granite|tuff|cobbled_deepslate|netherrack|coarse_dirt)$/
// (granite is not filler: the basilica's brick course is polished granite, and scaffold spends it by the stack)
// (cobblestone too: "no filler for a temporary support" with 250 of it in the pack, 2026-09-27; what is left of it in
//  the footprint comes down with the site clearing)
const FILLER_ITEMS = /^(dirt|andesite|diorite|tuff|cobbled_deepslate|netherrack|coarse_dirt|cobblestone)$/
const LEDGER_RE = new RegExp('^(?:' + FILLER_ITEMS.source.slice(1, -1) + '|' + SCAFFOLD_RE.source.slice(1, -1) + ')$') // (what we place, plus the old scan's kinds: follows FILLER_ITEMS)
// what the bot leaves standing about: placeSupport/pathfinder filler (+rooted_dirt, the planner's list), and
// the reflexes' plugs (cobblestone, stone, sand, gravel)
// (and GRASS_BLOCK: our dirt in the light grows grass - in a cell the snapshot had open, nothing else puts one there. Not
//  counted, the castle's west yard read "grass_block at <x,y,z> - not ours" on its own way in, and no teardown ever
//  took a grown-over stepping stone down, 2026-10-07)
const STRAY_RE = /^(dirt|grass_block|coarse_dirt|rooted_dirt|cobblestone|andesite|diorite|granite|tuff|cobbled_deepslate|netherrack|stone|sand|gravel)$/
// our furniture and lights are never scaffold, wherever they stand
// a lantern of any metal - never a jack o'lantern (a pumpkin: a full block, glowstone's stand-in - it was taken for a
// hanging lantern, attached and never anchoring; audit #11)
const LANTERN_RE = world.LANTERN_RE // (world.js: the one rule)
const FURNITURE_RE = world.FURNITURE_RE
const SITE_PAD = 6 // the snapshot / scaffold region: the footprint +6 in x/z, y1-2 .. y2+6

let job = null // { name, origin, cells: [cell], box, index: Map key->cell }

// ---- materials ------------------------------------------------------------------------------------
// The operator chose local wood (2026-09-15: a birch forest, oak scarce, no spruce): a wood cell takes the
// same FORM in any species - planks for planks, stairs for stairs - the blueprint's own species first when
// we hold it. Stone forms stay exact (cobblestone_stairs is cobblestone_stairs).
const LOCAL_WOOD = true
const WOODS = 'oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo|crimson|warped'
const LOG_ANY = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak)_log$/
const PLANKS_ANY = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo|crimson|warped)_planks$/
const WOOD_FORM_RE = new RegExp(`^(${WOODS})_(planks|log|stairs|slab|fence|fence_gate|door|trapdoor|pressure_plate|button)$`)
// grass needs silk touch to carry; dirt under open sky turns to grass by itself (and grass under a block
// turns to dirt): either satisfies either
const GROUND_ALT = /^(dirt|grass_block)$/
const woodAlts = {}
// ...unless the job wants the blueprint's own species (the castle, 2026-09-27: "if it needs a certain wood it can go and
// get it") - then a wood cell is its exact block, like stone
let woodExact = true // (set by setJob before its cells are described)
function exactWood () { return woodExact }
function woodForm (name) { const m = LOCAL_WOOD && !exactWood() && WOOD_FORM_RE.exec(name); return m ? m[2] : null }
function woodAlt (form) { return form === 'log' ? LOG_ANY : (woodAlts[form] || (woodAlts[form] = new RegExp(`^(${WOODS})_${form}$`))) }
// (kept for the material side: truthy for every wood form - 'log', 'planks', 'stairs', ...)
function woodClass (name) { return woodForm(name) }
// The items that may stand in for `itemName` when placing (the material side counts stock with it).
// null = only the item itself.
function acceptsFor (itemName) {
  if (itemName === 'dirt' || itemName === 'grass_block') return GROUND_ALT
  const f = woodForm(itemName)
  if (f) return woodAlt(f)
  // aged/waxed copper is placed plain (it ages in place), stripped wood of any species (materials.js makes them so)
  const m = require('./materials')
  return m.copperAlt(itemName) || (exactWood() ? null : m.woodFamilyAlt(itemName)) || null
}

// ---- cells ----------------------------------------------------------------------------------------
// The props that define a block's look and that the PLACING decides - so they are what "done" means. Everything the
// world derives by itself never makes a block wrong: connections (a wall's/fence's/pane's north..up, a stair's shape, a
// rail's), waterlogged, powered, lit (a campfire comes lit), occupied, has_book, note, a composter's level, a door's
// hinge, a leaf's distance, a chest's pairing (type: both halves placed facing the same way pair by themselves - a
// chest dug out over "type=single" would have been dug out for ever). open counts only where the builder opens it by
// hand (trapdoors, gates); level only where a bucket makes it (a filled cauldron, a liquid's source).
const COUNT_PROPS = ['candles', 'pickles', 'layers', 'flower_amount', 'segment_amount']
const KEY_PROPS = ['facing', 'half', 'type', 'axis', 'hanging', 'face', 'rotation', 'part', 'open', 'level', 'persistent'].concat(COUNT_PROPS)
const DIRS = { north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0], up: [0, 1, 0], down: [0, -1, 0] }
const OPP = { north: 'south', south: 'north', east: 'west', west: 'east', up: 'down', down: 'up' }
const CW = { north: 'east', east: 'south', south: 'west', west: 'north' }
const CCW = { east: 'north', south: 'east', west: 'south', north: 'west' }
const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
const ALL_FACES = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]
const dirOf = v => Object.keys(DIRS).find(k => DIRS[k].every((x, i) => x === v[i]))
// mineflayer yaw: 0 looks north (-z), PI/2 west (-x), PI south, -PI/2 east (lookAt: yaw = atan2(-dx, -dz)); pitch > 0 up
function yawOf (facing) { const d = DIRS[facing]; return d && !d[1] ? Math.atan2(-d[0], -d[2]) : null }
function facingOfYaw (yaw) {
  const dx = -Math.sin(yaw); const dz = -Math.cos(yaw)
  return Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west') : (dz > 0 ? 'south' : 'north')
}
// vanilla getNearestLookingDirection: the axis the view vector is longest along, up and down included
function lookingOf (yaw, pitch) {
  const v = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
  const i = [0, 1, 2].reduce((a, b) => (Math.abs(v[b]) > Math.abs(v[a]) ? b : a), 0)
  return dirOf(v.map((x, k) => (k === i ? Math.sign(x) : 0)))
}
// a sign's or banner's rotation 0..15 from the yaw (vanilla: segment of the player's rotation + 180), and back
function rotationOfYaw (yaw) { return String(((Math.round(-yaw * 8 / Math.PI) % 16) + 16) % 16) }
function yawOfRotation (r) { return -Number(r) * Math.PI / 8 }
// a look steep enough that up/down is the nearest looking direction (69 degrees)
const STEEP = 1.2

// HOW A BLOCK TAKES ITS FACING FROM THE PLACING - one family per vanilla getStateForPlacement rule:
// the direction the PLAYER looks (getHorizontalDirection)
const LOOK_FACING_RE = /_stairs$|_door$|_fence_gate$|_bed$|campfire$|^decorated_pot$/
// TOWARD the player, opposite the look (getHorizontalDirection().getOpposite())
const TOWARD_FACING_RE = /^(chest|trapped_chest|ender_chest|furnace|smoker|blast_furnace|loom|lectern|stonecutter|beehive|bee_nest|carved_pumpkin|jack_o_lantern|repeater|comparator|chiseled_bookshelf|big_dripleaf|pink_petals|wildflowers|leaf_litter|end_portal_frame)$|_glazed_terracotta$/
// the look turned clockwise (an anvil's long side faces the player)
const CLOCKWISE_FACING_RE = /(^|_)anvil$/
// the nearest looking direction, up and down included: observers the same way, barrels/dispensers/droppers/pistons
// toward the player (a barrel "facing up" is placed looking down)
const LOOK6_FACING_RE = /^observer$/
const TOWARD6_FACING_RE = /^(barrel|dispenser|dropper|piston|sticky_piston)$/
// the clicked face's normal, all six (a lightning rod on the underside of a beam points down)
const CLICKED_FACING_RE = /(^|_)(end_rod|lightning_rod)$|amethyst_cluster$|_amethyst_bud$|shulker_box$/
// buttons, levers, grindstones: floor/ceiling when the look is steeply down/up (facing = the look), else on the wall
// facing away from where the player looks (face + facing)
const FACE_ATTACHED_RE = /_button$|^lever$|^grindstone$/
// hung on the side of the block behind them (support = cell - facing). Ladders take the clicked face's normal; the wall
// torch/sign/banner and tripwire hook take the LOOK - the item picks the wall form only when the nearest looking
// direction is horizontal (looking down at a wall's face stands a sign on the floor), so they are placed looking
// straight at the wall
const SIDE_ATTACHED_RE = /wall_torch$|^ladder$|_wall_sign$|_wall_banner$|_wall_hanging_sign$|^tripwire_hook$/
const WALL_LOOK_RE = /wall_torch$|_wall_sign$|_wall_banner$|^tripwire_hook$/
// Trapdoors hang on nothing (vanilla lets them float - open shutters beside a sign, a button, a window): clicked on a side
// face they take that face's normal and the click's height (with the nearest neighbour clicked instead, 24 Nordic
// shutters came out facing east/west, taken out and back for ever, 2026-09-23); clicked on the top of the block below
// they are a bottom half, on the underside of the block above a top half, facing toward the player
const TRAPDOOR_RE = /_trapdoor$/
// what the placed state does not depend on the clicked face for - any solid neighbour will do once its support
// stands (a carpet on a standing sign: the sign is nothing to click)
const FACE_FREE_RE = /_carpet$|_pressure_plate$|^flower_pot$|^potted_|rail$|^redstone_wire$|^repeater$|^comparator$|candle$|^sea_pickle$|^snow$|_bed$|_door$|_mushroom$/
// a carpet stands on anything that is not air (vanilla CarpetBlock)
const ANY_SUPPORT_RE = /_carpet$/
// plants: they stand on soil (vanilla BushBlock mayPlaceOn: the dirt family; dry plants take sand and terracotta too)
const SOIL_PLANT_RE = act.SOIL_PLANT_RE // (one list, act's: the place clears them out of a cell too)
const SOIL_RE = /^(dirt|grass_block|podzol|coarse_dirt|mycelium|rooted_dirt|moss_block|pale_moss_block|mud|muddy_mangrove_roots|farmland)$/
const DRY_SOIL_RE = /^(dirt|grass_block|podzol|coarse_dirt|mycelium|rooted_dirt|moss_block|pale_moss_block|mud|muddy_mangrove_roots|farmland|sand|red_sand|suspicious_sand|terracotta|[a-z_]+_terracotta)$/
function soilFor (name) { return /^potted_/.test(name) || !SOIL_PLANT_RE.test(name) ? null : /^(dead_bush|short_dry_grass|tall_dry_grass)$/.test(name) ? DRY_SOIL_RE : SOIL_RE }
// stand on the block below (the standing sign/banner: its rotation form - the wall forms are side-attached above)
const BELOW_ATTACHED_RE = /^(torch|soul_torch|redstone_torch|copper_torch|flower_pot|rail|powered_rail|detector_rail|activator_rail|redstone_wire|repeater|comparator|candle|sea_pickle|snow|brown_mushroom|red_mushroom)$|_carpet$|_pressure_plate$|^potted_|_door$|_candle$|_bed$|_sign$|_banner$/
// TWO-BLOCK blocks: the second half comes with the first (a door's and a tall plant's upper half, a bed's head)
const DOUBLE_PLANT_RE = /^(tall_grass|large_fern|rose_bush|lilac|peony|sunflower|pitcher_plant|tall_dry_grass)$/
// TWO-STEP blocks: the block first, then an item used on it - a flower pot then its plant, a cauldron then a bucket
const CAULDRON_FILL = { water_cauldron: 'water_bucket', lava_cauldron: 'lava_bucket', powder_snow_cauldron: 'powder_snow_bucket' }
// a tall plant no shears give (they cut it to its short one): the short one placed, a bone meal used on it - vanilla grows it to the tall.
// 35 tall grass and 2 large ferns had "no route known" to the castle's last day, 2026-12-23
const GROWN = { tall_grass: 'short_grass', large_fern: 'fern' }
// blocks placed by an item of another name (vanilla: the item's block is this one)
const BLOCK_ITEM = { tripwire: 'string', redstone_wire: 'redstone', water: 'water_bucket', lava: 'lava_bucket', cocoa: 'cocoa_beans', sweet_berry_bush: 'sweet_berries', bamboo_sapling: 'bamboo', kelp_plant: 'kelp', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds', wheat: 'wheat_seeds', pumpkin_stem: 'pumpkin_seeds', melon_stem: 'melon_seeds', powder_snow: 'powder_snow_bucket' }

// Does prop `k` count toward a cell of `name` being done?
function counts (name, k) {
  if (k === 'type') return /_slab$/.test(name)
  // (a FENCE GATE's open is the walk's, as a door's: the planner opens a gate on its way and leaves it so - "lost
  //  spruce_fence_gate ... now open:true", the done count falling under the builder; the finish sets them as drawn: setGates)
  if (k === 'open') return /_trapdoor$/.test(name)
  if (k === 'level') return !!CAULDRON_FILL[name] || /^(water|lava)$/.test(name)
  if (k === 'persistent') return /_leaves$/.test(name)
  return true
}
function wantOf (c) {
  if (c.want !== undefined) return c.want
  if (!c.props) return null
  const w = {}
  for (const k of KEY_PROPS) if (c.props[k] != null && counts(c.name, k)) w[k] = String(c.props[k])
  // a placed leaf is persistent, whatever the blueprint's copy of a tree says: a natural leaf in the cell decays once its
  // log is gone, so it is not the block
  if (/_leaves$/.test(c.name)) w.persistent = 'true'
  // flowing liquid: whatever level the source gives it
  if (/^(water|lava)$/.test(c.name) && w.level !== '0') delete w.level
  return Object.keys(w).length ? w : null
}
function nameOk (c, n) { return n === c.name || !!(c.alt && c.alt.test(n)) }
// the cell holds its block, or its first step (the empty pot of a potted plant, the cauldron of a filled one)
function partOk (c, n) { return nameOk(c, n) || (!!c.base && n === c.base) }
function key (p) { return `${p.x},${p.y},${p.z}` }
// a cell of the build still wanting its block (the planner lays no stepping stone there)
function isOpenCell (p) { return !!job && job.index.has(key(p)) }
function isBuiltCell (p) { const k = key(p); for (const j of extraJobs.values()) { const c = j.index && j.index.get(k); if (c && c.built) return true } return false } // (a cell of a build of before, its footing's and its door steps' too)

// The build's own crafted blocks standing where no cell of it wants them, in and round the site: stepping stones the
// planner laid with whatever was in hand (glass, slabs, stairs round the cathedral walls, 2026-09-26). Torches, fences
// and lanterns aside (the base's lights, old mineshafts). Async, sliced.
// Proof they are ours, not merely the castle's kinds: the snapshot says the cell was open before the work, it is not the
// base's or another job's, and never furniture (the audit: a player's blocks, or the bot's own chest by the site, would
// have been force-dug, 2026-09-27). No snapshot - no proof - nothing taken.
async function strayBuildBlocks (bot) {
  if (!job || !site) return []
  const names = [...new Set(job.cells.map(c => c.name))].filter(n => !world.NATURAL_RE.test(n) && !/(torch|lantern|fence|_door|ladder)$/.test(n))
  if (!names.length) return []
  const re = new RegExp('^(' + names.join('|') + ')$')
  const b = job.box; const pad = 3
  const mid = { x: Math.floor((b.x1 + b.x2) / 2), y: Math.floor((b.y1 + b.y2) / 2), z: Math.floor((b.z1 + b.z2) / 2) }
  const r = Math.ceil(Math.hypot(b.x2 - b.x1, b.y2 - b.y1, b.z2 - b.z1) / 2) + pad
  const found = await world.scanBlocks(bot, re, { maxDistance: r, count: 20000, point: mid })
  globalBot = bot; const rings = ringHolds() // (a serving ring's blocks are no strays)
  return found.filter(x => {
    const p = x.position
    if (p.x < b.x1 - pad || p.x > b.x2 + pad || p.z < b.z1 - pad || p.z > b.z2 + pad || p.y < b.y1 - pad || p.y > b.y2 + pad) return false
    // the one scaffold rule (isStray: snapshot was-open, not a cell, not furniture, not others' work) - no second copy
    // of it here (audit #6); a wrong block in a cell of the build is the placer's to swap, not a stray
    return isStray(bot, p.x, p.y, p.z) && !rings.has(key(p))
  }).map(x => ({ x: x.position.x, y: x.position.y, z: x.position.z, name: x.name }))
}

// ONE STRAY TAKEN UP, by the builder's own walk: onto the site's ground, a stand the walk search reaches, the legs to it, the dig from there. The dig's
// own look-at walk had it from home, where the search has no answer: 2 x 20s of timeouts for two strays, ending in a pocket under the castle that
// took two finished blocks to get out of, 2026-12-24 01:53. { ok, why, miss } - miss: the stray's own verdict, not a stop or a walk not begun
async function takeStray (bot, s, shouldStop) {
  const stopped = () => !!(shouldStop && shouldStop())
  if (!act.reach(bot, s, 4.3)) {
    const on = await ontoSite(bot, shouldStop)
    if (stopped()) return { ok: false, why: 'stopped', miss: false }
    if (!on) return { ok: false, why: "no way onto the site's ground", miss: false }
    await walkReach(bot).catch(() => null)
    const st = reachStandFor(bot, s)
    if (st === false) return { ok: false, why: 'no stand the walk search reaches - no walk', miss: true }
    // (no answer is the search's, a walk broken off - by a reflex, a stop, a body shut in - the body's: neither says a word about the stray; audit)
    if (!st) return { ok: false, why: `the walk search has no answer from here (${reachWhyNone(bot)}) - no walk`, miss: false }
    const r = await goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'stray', { place: false, dig: false, shouldStop })
    if (stopped()) return { ok: false, why: 'stopped', miss: false }
    if (!act.reach(bot, s, 4.8)) return { ok: false, why: `its stand ${move.fmt(st)} not reached (${r ? r.why || 'arrived, out of reach' : 'no answer'})`, miss: !!r && (r.ok || move.isVerdict(r)) }
  }
  const ok = await act.dig(bot, s, { force: true, allowZones: ['build', 'base'], timeoutMs: 30000, noWalk: true, reachMax: 4.8 })
  const why = ok ? '' : act.lastDigWhy() || 'unknown'
  return { ok, why, miss: !ok && why !== 'stopped' }
}

// The item that places this block (null: it is never placed on its own - a door's or tall plant's upper half, a bed's
// head, flowing water all come with another cell). Grass cells are keyed as dirt: dirt is what a player without silk
// touch can carry. A two-step cell's item is its first step (the pot, the cauldron); thenItem() is the second.
function itemOf (c, md) {
  if (c.item !== undefined) return c.item
  return itemForBlock(c.name, c.props, md)
}
function itemForBlock (name, props, md) {
  if ((/_door$/.test(name) || DOUBLE_PLANT_RE.test(name)) && props && props.half === 'upper') return null
  if (/_bed$/.test(name) && props && props.part === 'head') return null
  if (/^(water|lava)$/.test(name) && props && props.level != null && String(props.level) !== '0') return null
  if (name === 'grass_block') return 'dirt'
  if (BLOCK_ITEM[name]) return BLOCK_ITEM[name]
  if (CAULDRON_FILL[name]) return 'cauldron'
  if (GROWN[name]) return GROWN[name]
  if (/^potted_/.test(name)) return 'flower_pot'
  if (!md) return name
  if (md.itemsByName[name]) return name
  const unwall = name.replace(/(^|_)wall_/, '$1') // wall_torch -> torch, soul_wall_torch -> soul_torch, oak_wall_sign -> oak_sign
  if (md.itemsByName[unwall]) return unwall
  return null
}
// The second item of a two-step cell: the plant for a pot (potted_flowering_azalea_bush -> flowering_azalea), the
// bucket for a filled cauldron. null for everything else.
function thenItem (name, md) {
  if (CAULDRON_FILL[name]) return CAULDRON_FILL[name]
  if (GROWN[name]) return 'bone_meal'
  const m = /^potted_(.+)$/.exec(name)
  if (!m) return null
  if (!md || md.itemsByName[m[1]]) return m[1]
  const b = m[1].replace(/_bush$/, '')
  return md.itemsByName[b] ? b : null
}
// the block the first step of a two-step cell leaves
function baseOf (name) { return CAULDRON_FILL[name] ? 'cauldron' : GROWN[name] ? GROWN[name] : /^potted_/.test(name) ? 'flower_pot' : null }

// Everything the builder needs to know about one blueprint cell, decided once when the job is set.
//   item/then: the item placed, and the item then used on it (two-step cells; base = the block the first step leaves)
//   count:     {prop, n} - the same item placed n times into the cell (candles, sea pickles, snow layers, petals)
//   follows:   comes with another cell (sup = that cell): door/tall-plant upper halves, bed heads, flowing liquid
//   twin:      the offset of the cell that comes with this one (it must be clear, and not where we stand)
//   pour:      a liquid source, poured from a bucket rather than placed
//   attach/sup/soil: what it stands or hangs on, and (plants) what that must be
function describe (cell, md) {
  const n = cell.name
  const w = wantOf(Object.assign({}, cell, { want: undefined }))
  cell.want = w
  cell.item = itemForBlock(n, cell.props, md)
  const then = thenItem(n, md)
  if (then) { cell.then = then; cell.base = baseOf(n) }
  const f = woodForm(n)
  if (f) { cell.alt = woodAlt(f); cell.prefer = [n] }
  if (n === 'grass_block' || n === 'dirt') { cell.alt = GROUND_ALT; cell.prefer = n === 'grass_block' ? ['grass_block', 'dirt'] : ['dirt'] }
  // aged/waxed copper stands in any stage (it ages in place), stripped wood in any species: done as it stands
  if (!cell.alt && !f) { const m = require('./materials'); const alt = m.copperAlt(n) || (exactWood() ? null : m.woodFamilyAlt(n)); if (alt) { cell.alt = alt; cell.prefer = [n] } }
  cell.itemAlt = cell.item ? acceptsFor(cell.item) : null
  for (const k of COUNT_PROPS) if (w && w[k] != null) cell.count = { prop: k, n: Number(w[k]) }
  if (/^(water|lava)$/.test(n)) { if (cell.item) cell.pour = true; else cell.follows = true }
  const d = w && DIRS[w.facing]
  if (/_door$/.test(n) || DOUBLE_PLANT_RE.test(n)) {
    if (w && w.half === 'upper') { cell.follows = true; cell.sup = { x: cell.x, y: cell.y - 1, z: cell.z } } else cell.twin = [0, 1, 0]
  }
  if (/_bed$/.test(n) && d) {
    if (w.part === 'head') { cell.follows = true; cell.sup = { x: cell.x - d[0], y: cell.y, z: cell.z - d[2] } } else cell.twin = d
  }
  cell.soil = soilFor(n)
  if (ANY_SUPPORT_RE.test(n)) cell.anySupport = true
  // a double slab: a slab, then a second slab onto it
  if (/_slab$/.test(n) && w && w.type === 'double') cell.count = { prop: 'type', n: 2 }
  if (!cell.follows) {
    const on = attachmentOf(n, w)
    if (on) { cell.attach = on[0]; cell.sup = { x: cell.x + on[1][0], y: cell.y + on[1][1], z: cell.z + on[1][2] } }
  }
  return cell
}

// What a cell stands or hangs on: ['side'|'above'|'below', offset of the support], or null.
function attachmentOf (n, w) {
  const d = w && DIRS[w.facing]
  if (SIDE_ATTACHED_RE.test(n) && d) return ['side', [-d[0], 0, -d[2]]]
  if (LANTERN_RE.test(n)) return w && w.hanging === 'true' ? ['above', [0, 1, 0]] : ['below', [0, -1, 0]]
  // (a grindstone needs nothing to hang on - vanilla lets it float - and takes its state from the look alone)
  if (FACE_ATTACHED_RE.test(n) && n !== 'grindstone' && w) {
    if (w.face === 'wall') return d ? ['side', [-d[0], 0, -d[2]]] : null
    return w.face === 'ceiling' ? ['above', [0, 1, 0]] : ['below', [0, -1, 0]]
  }
  if (/_hanging_sign$/.test(n)) return ['above', [0, 1, 0]]
  if (BELOW_ATTACHED_RE.test(n) || soilFor(n) || DOUBLE_PLANT_RE.test(n)) return ['below', [0, -1, 0]]
  return null
}

// The look a cell is placed with - {yaw, pitch} (either may be missing: then the cursor decides it) - by its family.
function lookFor (c, w) {
  const f = w.facing
  if (w.rotation != null) return { yaw: yawOfRotation(w.rotation), pitch: /_hanging_sign$/.test(c.name) ? STEEP : -STEEP }
  if (!f) return LANTERN_RE.test(c.name) && w.hanging ? { pitch: w.hanging === 'true' ? STEEP : -STEEP } : null
  const flat = DIRS[f] && !DIRS[f][1]
  if (FACE_ATTACHED_RE.test(c.name)) {
    if (w.face === 'floor') return { yaw: yawOf(f), pitch: -STEEP }
    if (w.face === 'ceiling') return { yaw: yawOf(f), pitch: STEEP }
    return { yaw: yawOf(OPP[f]), pitch: 0 }
  }
  if (WALL_LOOK_RE.test(c.name) && flat) return { yaw: yawOf(OPP[f]), pitch: 0 }
  if (TRAPDOOR_RE.test(c.name) && flat) return { yaw: yawOf(OPP[f]) }
  if (LOOK_FACING_RE.test(c.name) && flat) return { yaw: yawOf(f) }
  if (TOWARD_FACING_RE.test(c.name) && flat) return { yaw: yawOf(OPP[f]) }
  if (CLOCKWISE_FACING_RE.test(c.name) && flat) return { yaw: yawOf(CCW[f]) }
  if (LOOK6_FACING_RE.test(c.name) || TOWARD6_FACING_RE.test(c.name)) {
    const look = LOOK6_FACING_RE.test(c.name) ? f : OPP[f]
    return flat ? { yaw: yawOf(look), pitch: 0 } : { pitch: look === 'up' ? STEEP : -STEEP }
  }
  return null
}

// How a cell can be placed, best first: which neighbour to click (off), how high up a side face (cy), and
// the look while clicking (yaw, pitch). Pure: the world decides later which of these are possible.
//   stairs/slabs: top half = click the underside of the block above, or high on a side face; bottom half =
//     the top of the block below, or low on a side face.
//   attached things: the block they hang on / stand on. Rods: the block behind (facing = the clicked face).
//   hoppers: the block they point into. Logs, chains: a face on their own axis.
const CHEST_RE = /(^|_)chest$/
function chestHalf (c) { const t = CHEST_RE.test(c.name) && c.props && c.props.type; const f = c.props && c.props.facing; return (t === 'left' || t === 'right') && DIRS[f] ? DIRS[(t === 'left' ? CW : CCW)[f]] : null } // (where its other half stands)
function plansFor (c) {
  if (c.follows) return []
  const w = wantOf(c) || {}
  const look = lookFor(c, w)
  const withYaw = p => (look ? Object.assign(p, look) : p)
  if (TRAPDOOR_RE.test(c.name) && DIRS[w.facing] && w.half) {
    const d = DIRS[w.facing]
    return [{ off: [-d[0], 0, -d[2]], cy: w.half === 'top' ? 0.75 : 0.25 }, withYaw({ off: w.half === 'top' ? [0, 1, 0] : [0, -1, 0] })]
  }
  // A DOOR'S HINGE is the side of its cell the floor is clicked on, where no wall or twin door beside it decides (vanilla DoorBlock.getHinge)
  if (/_door$/.test(c.name) && DIRS[w.facing] && c.props && c.props.hinge) { const d = DIRS[(c.props.hinge === 'right' ? CW : CCW)[w.facing]]; return [withYaw({ off: [0, -1, 0], cx: 0.5 + 0.3 * d[0], cz: 0.5 + 0.3 * d[2] })] }
  if (c.attach && c.sup) {
    const first = withYaw({ off: [c.sup.x - c.x, c.sup.y - c.y, c.sup.z - c.z] })
    return [first].concat(FACE_FREE_RE.test(c.name) ? ALL_FACES.filter(o => !o.every((v, i) => v === first.off[i])).map(off => withYaw({ off })) : [])
  }
  if (CLICKED_FACING_RE.test(c.name) && DIRS[w.facing]) return [withYaw({ off: DIRS[w.facing].map(v => -v) })]
  // a grindstone hangs on nothing, but its state comes from the face clicked all the same: vanilla puts the clicked face's
  // opposite FIRST among the looking directions (BlockPlaceContext), so a side face gave a wall grindstone whatever
  // the pitch - "came out face=wall" three times, the stone dug out and crafted again each time (2026-09-28)
  if (FACE_ATTACHED_RE.test(c.name) && !c.attach && w.face) {
    if (w.face === 'floor') return [withYaw({ off: [0, -1, 0] })]
    if (w.face === 'ceiling') return [withYaw({ off: [0, 1, 0] })]
    return DIRS[w.facing] ? [withYaw({ off: DIRS[w.facing].map(v => -v) })] : []
  }
  if (c.name === 'hopper' && DIRS[w.facing]) return w.facing === 'down' ? [{ off: [0, -1, 0] }, { off: [0, 1, 0] }] : [{ off: DIRS[w.facing].slice() }]
  if (w.axis && !axisRelaxed(c)) { // (its misses alone let no other axis in: relaxAxis' callers ask why it missed)
    if (w.axis === 'x') return [{ off: [1, 0, 0] }, { off: [-1, 0, 0] }]
    if (w.axis === 'z') return [{ off: [0, 0, 1] }, { off: [0, 0, -1] }]
    if (w.axis === 'y') return [{ off: [0, -1, 0] }, { off: [0, 1, 0] }]
  }
  // (any axis let in is its own FIRST, where that side has a block by now: a refill went in across again beside a side that would have held it, 2026-12-24)
  if (w.axis) { const i = 'xyz'.indexOf(w.axis); return ALL_FACES.map(off => ({ off })).sort((p, q) => (q.off[i] !== 0) - (p.off[i] !== 0)) }
  const half = w.half === 'top' || w.half === 'bottom' ? w.half : (w.type === 'top' || w.type === 'bottom' ? w.type : null)
  if (half === 'top') return [withYaw({ off: [0, 1, 0] })].concat(SIDES.map(s => withYaw({ off: s, cy: 0.75 })))
  if (half === 'bottom') return [withYaw({ off: [0, -1, 0] })].concat(SIDES.map(s => withYaw({ off: s, cy: 0.25 })))
  return ALL_FACES.map(off => withYaw({ off }))
}
// What placing along `plan` makes, by the vanilla rules - the cell as the builder leaves it (every step done: a
// potted plant's plant in its pot, all of a cell's candles) - for checking the rules offline, and for the log.
function predict (c, plan, playerYaw, playerPitch) {
  const face = plan.off.map(v => -v) // the clicked face's normal
  const faceDir = dirOf(face)
  const out = {}
  const w = wantOf(c) || {}
  const n = c.name
  const clickY = face[1] === 1 ? 1 : face[1] === -1 ? 0 : (plan.cy != null ? plan.cy : 0.5)
  if (/_stairs$|_slab$|_trapdoor$/.test(n)) {
    const top = face[1] === -1 || (face[1] === 0 && clickY > 0.5)
    if (/_slab$/.test(n)) out.type = w.type === 'double' ? 'double' : top ? 'top' : 'bottom'; else out.half = top ? 'top' : 'bottom'
  }
  if (w.open != null) out.open = w.open // (opened by hand after the placing - placeCell)
  const yaw = plan.yaw != null ? plan.yaw : playerYaw
  const pitch = plan.pitch != null ? plan.pitch : (playerPitch != null ? playerPitch : null)
  const look = yaw != null ? facingOfYaw(yaw) : null
  const look6 = yaw != null || pitch != null ? lookingOf(yaw != null ? yaw : 0, pitch != null ? pitch : 0) : null
  if (LOOK_FACING_RE.test(n) && look) out.facing = look
  if (TOWARD_FACING_RE.test(n) && look) out.facing = OPP[look]
  if (CLOCKWISE_FACING_RE.test(n) && look) out.facing = CW[look]
  if (LOOK6_FACING_RE.test(n) && look6) out.facing = look6
  if (TOWARD6_FACING_RE.test(n) && look6) out.facing = OPP[look6]
  if (CLICKED_FACING_RE.test(n)) out.facing = faceDir
  if (n === 'hopper') out.facing = face[1] ? 'down' : OPP[faceDir]
  if (TRAPDOOR_RE.test(n)) out.facing = face[1] ? (look ? OPP[look] : undefined) : faceDir
  if (SIDE_ATTACHED_RE.test(n)) out.facing = WALL_LOOK_RE.test(n) ? (look6 && !DIRS[look6][1] ? OPP[look6] : undefined) : faceDir
  // (the clicked face's opposite is the first looking direction - BlockPlaceContext - and every face-attached thing
  //  survives on what was clicked, so it decides: the look gives only a floor/ceiling one's facing)
  if (FACE_ATTACHED_RE.test(n)) {
    const first = OPP[faceDir]
    if (DIRS[first][1]) { out.face = first === 'up' ? 'ceiling' : 'floor'; if (look) out.facing = look } else { out.face = 'wall'; out.facing = faceDir }
  }
  if (w.rotation != null && yaw != null) out.rotation = rotationOfYaw(yaw)
  if (LANTERN_RE.test(n)) out.hanging = pitch != null ? String(pitch > 0) : (face[1] === -1 ? 'true' : 'false')
  if (w.axis) out.axis = face[0] ? 'x' : face[1] ? 'y' : 'z'
  if (/_door$/.test(n) || DOUBLE_PLANT_RE.test(n)) out.half = 'lower'
  if (/_bed$/.test(n)) out.part = 'foot'
  for (const k of COUNT_PROPS) if (w[k] != null) out[k] = w[k] // (one more per use on it, up to the blueprint's - placeCell)
  if (CAULDRON_FILL[n]) out.level = '3' // (a bucket fills it)
  if (/^(water|lava)$/.test(n)) out.level = '0' // (a bucket pours a source)
  if (/_leaves$/.test(n)) out.persistent = 'true'
  return out
}
// The state (props compared) of a block as it stands.
function propsOf (b) { try { return b.getProperties() || {} } catch { return {} } }
// How many of a multi-count cell's items stand in block `b` (a double slab is two slabs)
function amountOf (c, b) { const v = propsOf(b)[c.count.prop]; return c.count.prop === 'type' ? (v === 'double' ? 2 : 1) : Number(v) }
function turnable (c, p, w) {
  if (!/_trapdoor$/.test(c.name) || /^iron_/.test(c.name) || w.open == null || p.open == null || String(p.open) === w.open || String(p.waterlogged) === 'true') return false
  return Object.keys(w).every(k => k === 'open' || p[k] == null || String(p[k]) === w[k])
}
// Where a cell with more than one step stands: 'then' = its pot/cauldron is in, the plant/bucket goes on it; 'more' = the
// right block, rightly set, with fewer candles/pickles/layers than the blueprint's. null = a first placing (or a wrong block).
function stepOf (c, b) {
  if (!b) return null
  if (c.base && b.name === c.base) return 'then'
  const p = propsOf(b); const w = wantOf(c) || {}
  // ('turn' = the right block, right in all but open or shut: A CLICK puts it right, no item. Dug out and set again it wanted a spare of its kind - none in stock, two of the castle's stayed
  //  open for good - and took down the sea pickles standing on it, 2026-12-24)
  if (nameOk(c, b.name) && turnable(c, p, w)) return 'turn'
  if (!c.count || !nameOk(c, b.name)) return null
  if (!(amountOf(c, b) < c.count.n)) return null
  for (const k in w) if (k !== c.count.prop && p[k] != null && String(p[k]) !== w[k]) return null
  return 'more'
}
// The item the cell's next step takes, as the world stands.
// (AND THE SECOND ITEM WHILE NONE OF IT IS IN STOCK: the step does no such cell without both (its `has`), so that is what the cell waits for. By its first alone a
//  cauldron made in the morning, no water for it, read "in stock" and anchored the band at y119 with 120 cells in the chests from y145 up: "nothing doable", rounds
//  of 33 and 21s with 0 and 1 placed, 2026-12-23 14:03. thenNone: worked out with the detached items)
const thenNone = new Set()
function stepItem (bot, c) { const b = world.at(bot, c.x, c.y, c.z); return stepOf(c, b) === 'then' || (c.then && thenNone.has(c.then)) ? c.then : itemOf(c, world.data(bot)) }
// A chest that pairs with its neighbour: placed without sneaking (a sneaking placement never pairs)
function pairs (c) { return /chest$/.test(c.name) && c.props && c.props.type != null && String(c.props.type) !== 'single' }

// any blueprint format, with the never-obtainable blocks swapped or skipped (blueprint.js)
async function loadSchematic (name, version, prefs = null) {
  return require('./blueprint').load(name, version, { log, prefs })
}

// prefs: the operator's skip/swap choices (blueprint.load) - given by a new build; otherwise the job's own, kept with it in
// memory (a restart, the wood rule, a base moved and back keep them)
async function setJob (bot, name, origin, { exactWood: exact = true, prefs } = {}) {
  missingAnchorItems = []
  const kept = mem.get().build
  const pr = prefs !== undefined ? (prefs || null) : (kept && kept.name === name && kept.prefs) || null
  // (loaded first: a load that throws leaves the running job and its wood rule as they were - audit #35)
  const s = await loadSchematic(name, bot.version, pr)
  globalBot = bot // (the protector asks the world from the first walk on)
  woodExact = exact !== false
  try { require('./materials').resetPlanner() } catch {}
  // a different job (or the same one somewhere else) starts with no memory of the old one's hard cells: the castle on
  // the cathedral's ground inherited its rest counts and relaxed log axes by coordinate (audit #9, 2026-09-27)
  const prev = mem.get().build
  if (!prev || prev.name !== name || !prev.origin || prev.origin.x !== origin.x || prev.origin.y !== origin.y || prev.origin.z !== origin.z) {
    cellFails.clear(); mem.update(m => { m.cellFails = {}; m.axisRelaxed = []; m.floorNow = {} }); statusGen++
  }
  detached.clear() // (the stockless verdicts are the old job's: this one's own stock decides them afresh)
  const md = world.data(bot)
  const st = s.start(); const en = s.end()
  const cells = []
  for (let y = st.y; y <= en.y; y++) {
    await new Promise(r => setImmediate(r)) // (a layer at a time: the body's ticks go on between them)
    for (let z = st.z; z <= en.z; z++) for (let x = st.x; x <= en.x; x++) {
    const b = s.getBlock(new Vec3(x, y, z))
    if (!b || b.name === 'air') continue
    cells.push(describe({ x: origin.x + x - st.x, y: origin.y + y - st.y, z: origin.z + z - st.z, name: b.name, props: b.getProperties() }, md))
    }
  }
  const box = boxAt(origin, st, en)
  job = { name, origin, cells, box, index: new Map(cells.map(c => [key(c), c])), exactWood: exact }
  // THE SHAFT'S HATCH - a wooden trapdoor of the build right over a ladder of the build. Shut, as drawn, it is a floor to every
  // walker: the castle's shaft from the ground to its upper rooms and roof has two, and once they were placed shut the rooms
  // over them had no way down but our pillars - taken back down, the bot was shut in the room at y125 with the door onto the
  // shaft and the hatch under it, "the only way out is through a FINISHED cell", 2026-11-14 23:32. A player leaves it open
  // while the work goes on and climbs through it (an open one over a ladder is a ladder: world.climbableTrapdoor). Its open
  // state is no part of done, as a gate's (counts); the builder opens it (openHatches), the finish sets it as drawn (setGates)
  job.hatches = []
  for (const c of cells) {
    if (!/_trapdoor$/.test(c.name) || /^iron_/.test(c.name)) continue
    const u = job.index.get(key({ x: c.x, y: c.y - 1, z: c.z }))
    if (!u || u.name !== 'ladder') continue
    c.hatch = true; job.hatches.push(c)
    if (c.want && c.want.open != null) { const w = Object.assign({}, c.want); delete w.open; c.want = Object.keys(w).length ? w : null }
  }
  surveyCache = null
  mem.set('build', Object.assign({ name, origin, exactWood: woodExact }, pr ? { prefs: pr } : {}))
  // (WHERE EVERY BUILD STANDS, kept when the next one is begun: job knows one build, and a finished one is as much ours - litter.ours)
  // (A PLACE THIS BUILD WAS MOVED FROM IS NO BUILD OF BEFORE: set a block lower or higher, the first place stayed on record though nothing ever stood there, and the strip round it was "somebody else's" -
  //  18 blocks of hillside dug beside a tower were no holes to anybody, 2026-12-25. The same build, its box meeting this one, and never whole: oddCells is written the day every cell stands)
  const movedFrom = b => b.name === name && !!b.origin && meets(b, box) && !(mem.get().oddCells || {})[placeKey(b)] && placeKey(b) !== placeKey({ name, origin })
  { const gone = (mem.get().buildPlaces || []).filter(movedFrom); if (gone.length) log('build', `${name} was moved here from ${gone.map(b => move.fmt(b.origin)).join(' and ')} before it ever stood there - no build of before`) }
  mem.update(m => { m.buildPlaces = (m.buildPlaces || []).filter(b => !(b.name === name && b.x1 === box.x1 && b.y1 === box.y1 && b.z1 === box.z1) && !movedFrom(b)).concat({ name, origin: { x: origin.x, y: origin.y, z: origin.z }, x1: box.x1, y1: box.y1, z1: box.z1, x2: box.x2, y2: box.y2, z2: box.z2 }) })
  move.setZone('build', { x1: box.x1 - 1, y1: box.y1 - 1, z1: box.z1 - 1, x2: box.x2 + 1, y2: box.y2 + 3, z2: box.z2 + 1 })
  noteBuilt(job); registerBuilt()
  log('build', `job "${name}" at ${move.fmt(origin)}: ${cells.length} blocks, box ${box.x1}..${box.x2} ${box.y1}..${box.y2} ${box.z1}..${box.z2}`)
  site = loadSite(job)
  if (!site) ensureSnapshot(bot) // at once when the chunks are here; else before any work starts
  design = null; designBot = bot; designFor(bot) // (the finished build's walking space: in the background, yielding)
  return job
}

// WATER THAT STAYS IN ITS BLOCK (a trough's trapdoor, a tub's stair, drawn wet): out of a wet block it runs down and to the four sides, wherever neither its own face there is whole nor what stands there
// keeps it out (vanilla: a block that can be wet itself, else a solid one; a door, a carpet, air do not). Read from the world as it stands, so a well's rim with the plaza beside it is the leak it was
const canWet = p => !!p && Object.prototype.hasOwnProperty.call(p, 'waterlogged')
// (the two blocks' faces together cover the side: a stair's back is two boxes)
function sideShut (a, b, f) {
  const i = f.findIndex(v => v); const up = f[i] > 0; const [u, w] = [0, 1, 2].filter(k => k !== i)
  const on = (a.shapes || []).filter(s => up ? s[i + 3] >= 1 : s[i] <= 0).concat((b.shapes || []).filter(s => up ? s[i] <= 0 : s[i + 3] >= 1)); if (!on.length) return false
  for (let p = 1 / 32; p < 1; p += 1 / 16) for (let q = 1 / 32; q < 1; q += 1 / 16) if (!on.some(s => s[u] <= p && s[u + 3] >= p && s[w] <= q && s[w + 3] >= q)) return false
  return true
}
function keepsWaterOut (b) {
  if (canWet(propsOf(b)) || (b.name === 'water' && String(propsOf(b).level) === '0')) return true // (still water beside it: nothing to run into)
  const ss = b.shapes || []; if (!ss.length || b.boundingBox !== 'block' || /_door$/.test(b.name)) return false
  const size = [0, 1, 2].map(i => Math.max(...ss.map(s => s[i + 3])) - Math.min(...ss.map(s => s[i]))); return size[1] >= 1 || (size[0] + size[1] + size[2]) / 3 >= 0.73
}
function staysWet (bot, c) { // (drawn wet and none of it runs out; null: not all of it is loaded)
  if (!c.props || String(c.props.waterlogged) !== 'true') return false
  const b = world.at(bot, c.x, c.y, c.z); if (!b) return null
  for (const f of [[0, -1, 0], ...SIDES]) {
    const n = world.at(bot, c.x + f[0], c.y + f[1], c.z + f[2]); if (!n) return null
    if (!keepsWaterOut(n) && !sideShut(b, n, f)) return false
  }
  return true
}
function cellDone (bot, c) {
  const b = world.at(bot, c.x, c.y, c.z)
  if (!b) return null // unloaded = unknown
  if (c.clear) return world.isAirish(b) || /(_bed|^chest|^furnace|^crafting_table|^barrel|torch|lantern|_carpet)$/.test(b.name)
  if (!nameOk(c, b.name)) return false
  let p
  try { p = b.getProperties() } catch { return true }
  // (WATERLOGGED IS A LEAK: a waterlogged wall or fence is a water source of its own, and the plaza round the hub's well ran
  //  with water from two the bot set into the well's water - the blueprint's own waterlogged rim floods any real world.
  //  No build wants one: the cell is done dry, 2026-10-04)
  if (p && String(p.waterlogged) === 'true' && !/water|coral|sea_pickle|seagrass|kelp|conduit/.test(c.name) && staysWet(bot, c) === false) return false // (what lives in water stays wet; audit)
  const w = wantOf(c)
  if (!w) return true
  for (const k in w) {
    if (k === 'axis' && axisRelaxed(c)) continue
    if (k === 'facing' && gateTurned(c, p)) continue
    if (p[k] != null && String(p[k]) !== w[k]) return false
  }
  return true
}
// (A FENCE GATE TURNS TO WHO OPENS IT from its front - the walk's doing, as its being open is (counts): two stood right and read "lost", wanted the other way round, 2026-12-24. The finish
//  sets them as drawn: setGates. One set across the way it is drawn is wrong)
const TURNED = { north: 'south', south: 'north', east: 'west', west: 'east' }
function gateTurned (c, p) { return /_fence_gate$/.test(c.name) && !!p && !!c.props && TURNED[c.props.facing] === String(p.facing) }
// Logs that could not be placed with the blueprint's axis (no block on that side to click, too high for a
// support pillar from the ground) go in with whatever axis works - remembered, so they count as done.
// (BEING TURNED - turning: its own axis is asked for again while the turn runs. In this process only: whatever ends it, the memory's word stands and the cell reads as before)
const turning = new Set()
function axisRelaxed (c) { const k = key(c); return !turning.has(k) && (mem.get().axisRelaxed || []).includes(k) }
function relaxAxis (c) { turning.delete(key(c)); mem.update(m => { m.axisRelaxed = m.axisRelaxed || []; if (!m.axisRelaxed.includes(key(c))) m.axisRelaxed.push(key(c)) }); statusGen++ } // (a relaxed cell is judged anew: the cached status too)

// The block a cell hangs on / stands on is there (and, when that is a cell of the build, finished - a torch
// on the filler a wrong cell holds pops off when the builder replaces it).
function supportThere (bot, c) {
  if (!c.sup) return true
  const s = world.at(bot, c.sup.x, c.sup.y, c.sup.z)
  if (!s || !(c.anySupport ? !/^(air|cave_air|void_air)$/.test(s.name) && !world.isLiquidWater(s) : world.isSolid(s))) return false
  // (a plant takes only its soil: a poppy clicked onto stone never stands - it would be tried for ever)
  if (c.soil && !c.soil.test(s.name)) return false
  const sc = job && job.index.get(key(c.sup))
  return !sc || cellDone(bot, sc) === true
}

// The unfinished cells that hold the band up: attached cells (torches, lanterns...) and door upper halves
// never count as "the lowest unfinished" - they go in when what they hang on stands.
// INFILL: blocks that hold nothing up - window glass, bars, lanterns, fences, trapdoors, chains. They never hold the
// layers: the walls, floors and roof rise past an unglazed window and it is glazed when the glass comes (50 glass
// cells at y124 held the whole 42k cathedral for a day while the sand for them was still being found, 2026-09-26).
// (and LEAVES: a castle's hedges and bushes carry no wall - placed when ready, never the band's anchor. Anchoring, 33 of
//  them in the south courtyard's hedges held the band at y119-125 under 2,900 structural cells in hand: 6 of 19 step ends
//  "anchored by acacia_leaves (in hand)", the steps walking 16s a block to scattered leaves, the walls a layer up placed
//  at 3s a block when the band reached them, 2026-10-07. A leaf cell's hole is kept open as any: belowWaits holds the cell
//  over one with no open side)
const INFILL_RE = /glass|_pane$|iron_bars|(?<!jack_o_|sea_)lantern$|_fence$|_trapdoor$|(^|_)chain$|_leaves$/
// ...and a cell of a material the bot has no route to yet (the castle's leaves, moss, honeycomb candles, 2026-09-27):
// the structure rises past it and it goes in once a skill for it exists - never the band's anchor, never the chase
function unsourced (item) { try { return !!item && require('./materials').unsourced(item) } catch { return false } }
function infillItem (item) { return !!item && (INFILL_RE.test(item) || unsourced(item)) }
// a cell's materials, both steps (a pot AND its plant): one predicate everywhere (audit #37)
function cellUnsourced (c) { return unsourced(c.item) || (!!c.then && unsourced(c.then)) }
function infillCell (c) { return INFILL_RE.test(c.name) || cellUnsourced(c) }
// (and a cell that has failed at all does not hold the layers either: eight pillar tops at y127 the planner could
//  not reach held the whole cathedral for hours, 2026-09-27 - after its FIRST miss now (n >= 1): the walls rise past it and it is tried again later,
//  from the new structure beside them)
// The layer the builder's band rises from - and the director's "next layers" window: ONE anchor for both.
// A cell whose item is nowhere - not in the pack, not in the bank - holds nothing down: its trip is wanted all the same
// (nextNeeds counts every cell below the window), but the walls rise past it and it goes in when the item comes. Forty
// bricks of the base layer, the clay a day away, kept a 13,888-block castle to its lowest four layers - 14 blocks in an
// hour, "waiting on bricks" every step (2026-09-28).
// DETACHED until there is enough to go back for: an item out of stock stays out of the band - of the anchor AND of the
// cells in hand - until its stock covers its lowest layers' cells (a stack at most). Re-anchored by the first four bricks
// out of a furnace, the band would walk down for four, run dry and jump back up every batch (audit 2026-09-28).
const detached = new Set()
// A WAIT WITH NOTHING TO WAIT FOR: an anchor NOT in hand at a step's end, though the plan says the stock covers it - nothing
// to gather, the round's crafts made none. No trip will ever bring it (the planner sees no shortfall), so the band would
// hold for good: one purple wool cell held the castle from noon to dusk, the planner counting brown wool as purple
// (2026-09-29). Whatever the disagreement, it anchors no band for the rest of the day - the rest of the build goes on -
// but it is NOT detached: detached cells are covered over and left to the endgame's swap, and a cell the plan merely
// miscounted is never buried for that (operator: "i dont want this to ruin a build"). Its own column waits over it
// (sealsBelow), open, for the item. (item -> the day)
const coverMiss = mem.persistedMap('coverMiss') // (item -> day: kept across restarts - mem.persistedMap)
const waitCols = new Map() // (x,z -> [{ lo, hi }]: the waiting hole at lo and the stack of unbuilt cells on it up to hi - refreshHolds)
// (a cell IN a waiting hole's stack - over the hole, under the stack's top: the one reading of waitCols)
function overWaitingHole (c) { const sp = waitCols.get(c.x + ',' + c.z); return !!sp && sp.some(w => c.y > w.lo && c.y <= w.hi) }
// NEVER THE LAST FACE: a cell whose placing would close a waiting hole's last open face - from ANY side, not only above
// (sealsBelow guarded the cell over a hole; the wall beside it closed it a side at a time: 46 holes "placeable from
// beside while it lasts", 2026-09-29; audit). Held, and anchoring no band. (cell keys: detachedItems)
const holdAround = new Set()
const doorwaySaid = new Set() // (doorways said once to be kept open: the room rule's line)
const compartmentSaid = new Set() // (cells said once to wait on a closed compartment: the step's skip)
// (and the cells the last probe found waiting on one, across steps: they are no floor for the window. Tryable to the floor,
//  nine of them at y120 held it there all evening, the band never came up to the y123 stone_bricks it waited on - "nothing
//  ready", 875 in the chest, 2026-09-30. They stay in the doable set below the floor and are probed again each step)
const compHeld = new Set()
// (and those with no way of our own to them either: not searched for again, 3-4s each, until a block near them is placed or
//  the bot starts afresh - what stood in the way is the build's own cells to come)
const compNoWay = new Set()
// (a step two ways could not make, left out of the next plans till a block goes in near it: each cell of the castle's top had its own way planned through the
//  one step that was never made, eight in a row, 2026-12-23 12:48)
const wayMissed = new Map() // cell -> times
const stepBad = q => (wayMissed.get(key(q)) || 0) >= 2
const wayWalk = bot => { const n = walkModel(bot).next; return p => n(p).filter(q => !stepBad(q)) }
// (sound only with ONE placement between rebuilds - the step loop's pass places one cell (placeCell) and every pass begins
//  with detachedItems. A pass that placed several would have to rebuild this inside its own loop; audit)
// ...and a hole's last open face that is NO cell of the build - terrain air at the site's edge, a courtyard gap: the
// protector refuses a fill there (planner filler, a tower block, a support), the same burial by another hand (audit)
const holeFaces = new Set()
const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
function noteCoverMiss (bot, anchor, holding) {
  if (!anchor) return
  const it = stepItem(bot, anchor)
  if (holding) { coverMiss.delete(it); return } // (in hand: the disagreement is over)
  if (coverMiss.get(it) === today(bot)) return
  if (inv.count(bot, it) + base().bankCount(it) > 0) return // (some held: the supply's wait, as before - the clear's own k; audit)
  // (the STOCK alone covers it: a batch still in a furnace is a wait with something to wait for - bricks smelting would
  //  have gone detached for the day, the band walking down and up with each batch; audit)
  let ok = false
  try { const r = require('./materials').planFor(bot, { [it]: 1 }, { noInFlight: true }); ok = !Object.keys(r.raw || {}).some(x => r.raw[x] > 0) && !(r.unknown || []).length } catch {}
  if (!ok) return
  coverMiss.set(it, today(bot))
  // (the plan for it ALONE: its ingredients may be the window's for other cells - a contention, not a miscount - and the
  //  band goes on either way; a band then holds only on a real raw shortfall. Its column and faces stay open, and the
  //  builder's wait still steers the trip; audit)
  log('build', `${it} anchors the band at ${move.fmt(anchor)} and none is to hand; the stock covers it alone, but the window's crafts made none (its ingredients are wanted elsewhere, or the plan disagrees) - building past it today, its cell kept open`)
}
// THE SWAP LIST: a cell covered while it holds the wrong block (the terrain's grass in a leaf or coarse-dirt cell) - the
// endgame's worklist, swapped from a side if one is open, else through the reopen (audit 2026-09-29). Once each.
const toSwapSaid = new Set()
function noteToSwap (c, has) {
  const k = key(c); if (toSwapSaid.has(k)) return; toSwapSaid.add(k)
  if (((mem.get().toSwap || {})[k])) return
  mem.update(m => { m.toSwap = m.toSwap || {}; m.toSwap[k] = { want: c.name, has } })
  log('build', `${c.name} at ${move.fmt(c)} holds ${has} and is covered over - on the swap list for the end (${Object.keys(mem.get().toSwap || {}).length} there)`)
}
// THE BAND'S PIECE LEFT AT HOME: an anchor's item in the chests and not in the pack held the band for the rest of the step - a loom at y129 with 125 cells in
// hand from y138, a scaffolding at y128 with 87 - and the step went home for one piece a time, 13 of 30 step ends, 2026-12-23. For the rest of that step
// alone it waits like one out of stock: its cell and column kept open, the band past it. All of them named to the round, which brings them first
const aside = new Set()
function detachedItems (todo, bot) {
  const have = Object.assign({}, base().bankCounts())
  for (const [n, k] of Object.entries(inv.counts(bot))) have[n] = (have[n] || 0) + k
  thenNone.clear(); for (const c of todo) if (c.then && (!(have[c.then] > 0) || aside.has(c.then))) thenNone.add(c.then) // (before any stepItem: its second items, and one left at home for this step - setAside; audit)
  const low = {} // item -> {y: its lowest cell, n: its cells in that layer and the next}
  // (INFILL out of stock is a waiting hole like any: left out here, a glass pane with no sand was never a hole - no waiting
  //  column over it, no held last face - so the stair over two empty pane cells in a wall shaft anchored the band for two
  //  steps, and the wall block over the shaft was laid and sealed it, 2026-10-06. Infill still anchors nothing (anchorable);
  //  only a cell no route can source stays out - sealsBelow covers it)
  const band = todo.filter(c => !c.attach && !c.follows && !cellUnsourced(c) && !((cellFails.get(key(c)) || {}).n >= 1)).map(c => [c, stepItem(bot, c)])
  for (const [c, it] of band) if (!low[it] || c.y < low[it].y) low[it] = { y: c.y, n: 0 }
  for (const [c, it] of band) if (c.y <= low[it].y + 1) low[it].n++
  // NONE IN STOCK IS DETACHED, made or gathered alike: a waiting hole, kept open, its column over it waiting, the band rising
  // past it - and back down to it once the window's crafts or a trip bring its two layers' count. (The "unless craftable from
  // stock" exception dates from when a detached cell was COVERED - a trapdoor six planks away was sealed over, audit
  // 2026-09-29; holes are kept open since. Left in, a craftable anchor nobody crafted held the band: stripped spruce logs,
  // their 41 spruce logs crafted into planks by the window, anchored y126-127 with 1606 structural cells in hand, 2026-10-06)
  // (IN STOCK = what the placing takes for it: the exact item or a stand-in pickItem holds (acceptsFor - an aged copper for
  //  copper, any ground for dirt). Read by the exact name, three aged lightning rods in the chests were "out of stock": the
  //  window drew them out each round (its pool takes the stand-ins) and the haul put them back, 34-92 withdrawals an hour,
  //  "keeping lightning_rod at x,y,z open - out of stock", 2026-11-15 01:00-01:35)
  const stockOf = it => { let k = have[it] || 0; const re = acceptsFor(it); if (re) for (const [n, v] of Object.entries(have)) if (n !== it && re.test(n)) k += v; return k }
  for (const it of Object.keys(low)) {
    const k = stockOf(it)
    if (k > 0) coverMiss.delete(it) // (it turned up: a hold on "none, and the plan thinks otherwise", never a day's ban; audit)
    if (k <= 0) detached.add(it)
    // (in the ENDGAME any stock re-attaches: no band left to hold - 2 string in the pack against 4 cells kept them all detached, and
    //  the 4 carpets over them waited, the hub at 7834/7845, 2026-10-05)
    // (infill holds no band: any of it in stock re-attaches - held for its two layers' count, panes in hand sat unplaced; audit)
    else if (detached.has(it) && (infillItem(it) || k >= Math.min(low[it].n, 64) || (job && todo.length < Math.min(200, job.cells.length * 0.03)))) detached.delete(it)
  }
  for (const it of aside) detached.add(it)
  for (const it of [...detached]) if (!low[it]) detached.delete(it) // (none of it left to place)
  return detached
}
// THE HOLDS round the waiting holes - the columns over them, the last faces, the pockets' last openings: once a build
// pass (buildStepInner), never in nextNeeds - folded into detachedItems it ran on every call, a second and more of the
// body's event loop a placement (lag: "slow build.nextNeeds 1064ms", "stalled in detachedItems", 2026-09-29; audit)
// THE POCKETS' VERDICTS KEPT between passes: a placement changes only the components within a block of it, and every pass
// re-searching them all was 250ms of the body's loop before each placement (2026-09-29; audit). A verdict goes when a
// block changes near one of its cells, or anywhere up one of its sky columns - the world's own blockUpdate says so
const pocketCache = new Map() // hole key -> { members, skyCols: Map 'x,z' -> lowest y, holds: [keys], faces: [keys] }
let pocketJob = null; let pocketDirty = []; let pocketHookBot = null
function pocketHook (bot) {
  if (pocketHookBot === bot) return
  pocketHookBot = bot
  bot.on('blockUpdate', (o, n) => { const b = n || o; if (!b || !b.position || !job) return; const p = b.position; const bx = job.box; if (p.x < bx.x1 - 2 || p.x > bx.x2 + 2 || p.z < bx.z1 - 2 || p.z > bx.z2 + 2) return; if (pocketDirty.length < 5000) pocketDirty.push({ x: p.x, y: p.y, z: p.z }); else pocketCache.clear() })
}
let pocketSig = null
function pocketInvalidate (bot) {
  if (pocketJob !== job) { pocketCache.clear(); pocketJob = job }
  // (the hole SET changes with no block changing: an item arriving, going out of stock, a coverMiss clearing, the day
  //  rolling - a kept verdict would hold a closer for a hole nothing waits on any more; audit)
  { const td = today(bot); const sig = [...detached].sort().join(',') + '|' + [...coverMiss].filter(([, d]) => d === td).map(([k]) => k).sort().join(','); if (sig !== pocketSig) { pocketCache.clear(); pocketSig = sig } }
  if (!pocketDirty.length) return
  const entries = new Set(pocketCache.values())
  for (const e of entries) {
    const hit = pocketDirty.some(d => e.skyCols.has(d.x + ',' + d.z) && d.y > e.skyCols.get(d.x + ',' + d.z)) || e.members.some(m => pocketDirty.some(d => Math.abs(d.x - m.x) <= 1 && Math.abs(d.y - m.y) <= 1 && Math.abs(d.z - m.z) <= 1))
    if (hit) for (const [k, v] of pocketCache) if (v === e) pocketCache.delete(k)
  }
  pocketDirty = []
}
let holdsMs = 0; let holdsPasses = 0 // (its own time, for the step profile: body first - it runs before every placement)
let holdsFor = null // (the job the holds were last worked out for: nextNeeds works them out once when none are - holdsFor)
function refreshHolds (todo, bot) {
  const t0h = Date.now()
  try { refreshHoldsInner(todo, bot); holdsFor = job } finally { holdsMs += Date.now() - t0h; holdsPasses++ }
}
function refreshHoldsInner (todo, bot) {
  // THE WAITING COLUMNS: x,z -> the lowest hole kept open for its item (out of stock, or the wait above) with nothing placed
  // over it yet. Every cell above it in that column anchors no band - it cannot go in until the hole does (one step-end
  // miss a level was the old drip); one lookup a cell in anchorable (audit)
  waitCols.clear(); holdAround.clear(); holeFaces.clear()
  const holes = []
  const td = today(bot)
  const openAt = (x, y, z) => { const w = world.at(bot, x, y, z); return !!w && !world.isSolid(w) }
  for (const c of todo) {
    if (c.clear || c.attach) continue
    const it = stepItem(bot, c)
    if (!detached.has(it) && coverMiss.get(it) !== td) continue
    // (the hole's faces open now; the one that would close the last is held - placed later, when the hole is filled)
    if (cellDone(bot, c) !== true) {
      holes.push(c)
      const open = FACES.map(([dx, dy, dz]) => ({ x: c.x + dx, y: c.y + dy, z: c.z + dz })).filter(f => openAt(f.x, f.y, f.z))
      if (open.length === 1) { const f = open[0]; const fc = job && job.index.get(key(f)); if (fc && !fc.clear) holdAround.add(key(f)); else holeFaces.add(key(f)) }
    }
    // (THE STACK ON THE HOLE, not its whole column: the unbuilt cells of the build straight over it, up to the first cell that
    //  is no cell of the build (open in the design - a room, a stairwell), a clear cell, or one built. A cell past that gap
    //  closes nothing of the hole - its way in is the open cell between, and a pocket that open space makes is the pocket
    //  search's below. Held to the box's top, a green_wool cell at y121 under a stairwell kept the y128 floor plank over the
    //  stairwell out of every step - the plank "makes the way" for 370 upper cells (access first), polished andesite,
    //  bookshelves and 20 more out-of-stock items each holding their columns to the roof, 380 of 395 stand plans "none",
    //  2026-11-15 18:55-21:42)
    let hi = c.y
    for (let y = c.y + 1; job && y <= job.box.y2; y++) { const q = job.index.get(key({ x: c.x, y, z: c.z })); if (!q || q.clear || cellDone(bot, q) === true) break; hi = y }
    if (hi === c.y) continue // (covered already, or open over it: the column is not waiting on it)
    const k = c.x + ',' + c.z; const sp = waitCols.get(k)
    if (sp) sp.push({ lo: c.y, hi }); else waitCols.set(k, [{ lo: c.y, hi }])
  }
  // NO POCKETS: a hole's "open face" must be a way OUT, not the next unbuilt cell of the same layer. The connected air of
  // the waiting holes and the unbuilt cells round them, in their layer, is open only where it meets air outside the build
  // with head room, or sky; a pocket's cells above are held - capped, the layer between two built ones was a one-high
  // void, and the bot walked in at its one open column and gave up eleven times (2026-09-29; audit). Bounded, once a pass
  // (openings COUNTED, as holdAround counts faces: a yes/no "out" stayed true while the build capped the pocket's columns
  //  one a pass, and read false only once the last was capped - too late; audit. An opening is 2-high for the body: a
  //  member with open sky (its cap is air, and the air over it), or a side exit outside the build with head room. One
  //  the build can never close - no cell of it there - counts as always open. One closable opening left: the cell that
  //  would close it is held. None: already sealed - the escape's case. Two or more: one placement a pass closes one)
  pocketHook(bot); pocketInvalidate(bot)
  const applied = new Set()
  const apply = e => { if (applied.has(e)) return; applied.add(e); for (const k of e.holds) holdAround.add(k); for (const k of e.faces) holeFaces.add(k) }
  const seenP = new Set()
  const skyMemo = new Map(); const skyAt = p => { const k = key(p); let v = skyMemo.get(k); if (v === undefined) { v = world.openSky(bot, p); skyMemo.set(k, v) } return v }
  for (const h of holes) {
    { const e = pocketCache.get(key(h)); if (e) { apply(e); continue } }
    if (seenP.has(key(h))) continue
    const comp = []; const q = [h]; seenP.add(key(h))
    const opens = new Map() // opening -> { cells: the build's cells that would close it, faces: fills' cells to refuse }
    const unbuilt = pos => { const c = job && job.index.get(key(pos)); return c && !c.clear && cellDone(bot, c) !== true ? c : null }
    while (q.length && comp.length < 64 && opens.size < 2) { // (two openings: safe this pass - stop looking; the whole search is only for the LAST one)
      const p = q.shift(); comp.push(p)
      // (the design's open cell over it, not searched yet: walked into below - its column's sky is read from there)
      let pUp = null
      { const u = { x: p.x, y: p.y + 1, z: p.z }; const ku = key(u); const ju = job && job.index.get(ku); if (!seenP.has(ku) && (!ju || ju.clear) && openAt(u.x, u.y, u.z)) pUp = u }
      // (a sky opening is closed by ANY block in its column, not only the cap: the next storey's floor over a held cap sealed
      //  it all the same - every unbuilt cell of the build up the column is a closer; audit)
      // (ONE OPENING A COLUMN, read at its top member - the cell over it open now, then the sky: with the walk up into the
      //  design's open space, a walled shaft over a hole had a member a cell, each "an opening" with the same closers - two,
      //  "safe", and the shaft's cap went in over the hole; audit F88-1. And openSky reads from two over: a member under a
      //  block placed on it is no sky - the cell over it is read first)
      if (!pUp && openAt(p.x, p.y + 1, p.z) && skyAt(p)) { const cells = []; for (let y = p.y + 1; y <= (job ? job.box.y2 : p.y + 1); y++) { const u = unbuilt({ x: p.x, y, z: p.z }); if (u) cells.push(u) } opens.set('sky' + p.x + ',' + p.z, { cells, faces: [] }) }
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const n = { x: p.x + dx, y: p.y, z: p.z + dz }; const k = key(n)
        if (!openAt(n.x, n.y, n.z)) continue
        const jc = job && job.index.get(k)
        if (!jc || jc.clear) {
          if (!openAt(n.x, n.y + 1, n.z)) continue // (a one-high slit is no way in or out)
          // (closed by the exit's head cell placed - one-high then - or by a fill into the exit itself: planner filler, a tower,
          //  a support; the protector's holeFaces refuse those; audit)
          const hc = unbuilt({ x: n.x, y: n.y + 1, z: n.z })
          opens.set('side' + k, { cells: hc ? [hc] : [], faces: [n, { x: n.x, y: n.y + 1, z: n.z }] })
          continue
        }
        if (cellDone(bot, jc) === true || seenP.has(k)) continue
        seenP.add(k); q.push(jc)
      }
      // (AND UP into the design's own open space over it - a room, a stairwell: no cell of the build there, so nothing closes
      //  it; walked into, its sides and its sky are the pocket's openings as the layer's are. Read in its layer alone, the
      //  green_wool hole under a stairwell had one opening - the sky through the floor gap 7 over it - and that floor's plank
      //  was held as its last way in, while the stairwell's room beside it stood open, 2026-11-15)
      if (pUp) { seenP.add(key(pUp)); q.push(pUp) }
    }
    // (the verdict, kept: what it holds - nothing when big, sealed or safe - and what would change it: its cells and the
    //  sky columns over them)
    const e = { members: comp.map(p => ({ x: p.x, y: p.y, z: p.z })), skyCols: new Map(), holds: [], faces: [] }
    for (const p of comp) { const ck = p.x + ',' + p.z; if (!e.skyCols.has(ck) || p.y < e.skyCols.get(ck)) e.skyCols.set(ck, p.y) }
    if (comp.length < 64 && opens.size === 1) { // (big: no pocket; none: sealed already; two or more: safe a pass)
      const only = [...opens.values()][0]
      for (const c of only.cells) e.holds.push(key(c)) // (the last way in or out: never the one that closes it)
      for (const f of only.faces) { e.faces.push(key(f)); e.members.push({ x: f.x, y: f.y, z: f.z }) }
    }
    for (const p of comp) pocketCache.set(key(p), e)
    apply(e)
  }
}

// A cell the band may anchor on: THE one predicate - lowestStructural's minimum, the step's anchor and whether a waited-on
// item holds the band all read it (audit 2026-09-29: three spelled-out copies)
// (a foundation cell anchors nothing: the rim's cells on the trench are slow and many rest, and anchored they held the
//  whole castle to its lowest layers - 3 blocks an hour, the builder placing one and "waiting", 2026-09-28. They go in
//  whenever they can - the doable set takes them outside the band - from their stands outside)
// (and a falling block over a cell still waiting - powder over a brick gap - can't go in either: it anchoring would pin
//  the band a layer up instead of at the gap; audit 2026-09-28)
// A ground cell of the build already full of natural ground (coarse dirt wanted, grass there): the swap list's, never band work
const GROUND_CELL_RE = /^(coarse_dirt|dirt|grass_block|podzol|rooted_dirt|mud|mycelium)$/
function groundHeldBy (bot, c) { if (!GROUND_CELL_RE.test(c.name)) return null; const b = world.at(bot, c.x, c.y, c.z); return b && b.name !== c.name && world.isSolid(b) && GROUND_CELL_RE.test(b.name) ? b.name : null }
// NOTHING WAITS FOR WHAT HANGS FROM IT: b, the cell under c, that has no way in but against c - a lantern hung from it, a chain held on its own
// axis with only its lantern under it. The plank waited for the lantern and the lantern for the plank: 7 lanterns, a chain and the 27 blocks over
// them stood in the pack and the chests while the castle read out of blocks, 2026-12-24
function hangsFrom (bot, b, c, deep = 0) {
  if (b.sup) return b.sup.x === c.x && b.sup.y === c.y && b.sup.z === c.z
  if (b.attach || deep > 12) return false
  const ps = plansFor(b); if (!ps.length || ps.some(p => p.off[0] || p.off[2]) || !ps.some(p => p.off[1] === 1) || readyNow(bot, b)) return false
  const u = job.index.get(key({ x: b.x, y: b.y - 1, z: b.z }))
  return !u || u.clear || (cellDone(bot, u) !== true && hangsFrom(bot, u, b, deep + 1))
}
// THE CELL UNDER IT WAITS - and placing this one would close its last way in: an unfinished cell of the build under it, no
// ground in it, a route to its item, no own miss (an own miss is the licence to cover it), and no open side of its own. The
// step's sealsBelow (which adds its notes) and anchorable read this one rule. Pure: no logs, no swap list
function belowWaits (bot, c) {
  const b = job && job.index.get(key({ x: c.x, y: c.y - 1, z: c.z }))
  if (!b || b.clear || cellDone(bot, b) === true) return null
  const wb = world.at(bot, b.x, b.y, b.z); if (wb && world.isSolid(wb)) return null
  if (cellUnsourced(b)) return null
  { const f = cellFails.get(key(b)); if (f && f.n >= 1 && !f.shared) return null }
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const x = b.x + dx; const z = b.z + dz
    const nb = job.index.get(key({ x, y: b.y, z }))
    if (nb && !nb.clear) continue // (a cell of the build: it will be solid)
    const w = world.at(bot, x, b.y, z)
    if (w && !world.isSolid(w)) return null // (an open side stays: reachable from there)
  }
  return hangsFrom(bot, b, c) ? null : b
}
function anchorable (bot, c, det) {
  if (bot && groundHeldBy(bot, c)) return false // (it anchors no band - the swap list's: groundHeldBy)
  if (c.attach || c.follows || c.foundation || infillCell(c) || (cellFails.get(key(c)) || {}).n >= 1) return false
  if (coverMiss.get(stepItem(bot, c)) === today(bot)) return false // (a wait with nothing to wait for: it holds no band - coverMiss)
  // (nor a cell standing on a hole kept open for its item - out of stock, or the wait above: it cannot go in until that
  //  does, and freed one step-end miss at a time, a layer of them was "4,156 in hand, nothing doable"; 2026-09-29)
  if (overWaitingHole(c)) return false // (the stack over a waiting hole: refreshHolds)
  if (holdAround.has(key(c))) return false // (it would close a waiting hole's last face: holdAround)
  if (compHeld.has(key(c))) return false // (held for a way in: it anchors no band - a held layer pinned the band with nothing doable; audit)
  if (det && (det.has(stepItem(bot, c)) || fallsIn(bot, c, stepItem(bot, c)))) return false
  // (nor a cell that cannot go in before the cell under it - it waits on THAT one, which anchors in its stead if it can: as
  //  an anchor it held the band until the step's end gave it a shared miss, one layer a step - oak leaves over an unplanted
  //  tulip, then the leaves over those, "the cell under it waits" ending step after step at the castle's base, 2026-10-06)
  if (bot && belowWaits(bot, c)) return false
  if (bot && c.twin && !supportThere(bot, c)) return false // (a door waits for its floor: the step's own twin rule)
  // (NOR A CELL WITH NO FACE NOW AND NOWHERE FOR A SUPPORT - the step's own readiness (readyNow): every face it could be
  //  clicked on is a neighbour of the build not placed yet, so it waits on THEM, and they anchor in its stead if they can,
  //  as the cell under does above. As anchors, 12 stairs at a time held the band with nothing doable until the step's end
  //  gave each a shared miss - 39 step ends today, 371 cells, 20 of those steps placed nothing, 2026-10-07. Not resting,
  //  not missed: still in the build's work, so the room rules (closesRoom, closesPocket) keep their way in open)
  return !bot || readyNow(bot, c)
}
// CAN IT GO IN WHEN THE BODY GETS THERE - the step's ready test, one copy: a face to click now (a plan's neighbour solid and
// clickable, refOk), or a plan whose neighbour is no cell of the build - a temporary support can go there (never for an
// attached cell or a two-cell one)
function clickableNow (bot, c) { return plansFor(c).some(p => refOk(bot, c, p)) || (/_trapdoor$/.test(c.name) && stepOf(c, world.at(bot, c.x, c.y, c.z)) === 'turn') } // (one that only wants turning is clicked itself: no face beside it)
// A TEMPORARY SUPPORT WOULD GO IN for c - by the placing's own rules (placeCell's faces, placeSupport's refusals and its
// pillar): a face of the cell that is no cell of the build, no walking space of the finished build, open (air or water),
// not refused as a fill - and there a block to hang the support on, or a column to stand it on from solid ground with no
// cell of the build in it. Read as "any face that is no cell of the build", the roof's planks over the open rooms were
// ready every pick - nothing beside the prop, a floor of the build under it - and each was walked to, tried and left:
// "nothing to click and no temporary support would go in" 27 times in a round, 84s of it, 41 placed, 2026-11-14 21:54.
// Not ready is not tried: the band reads past it and a block placed beside it makes it clickable. (Remembered half a
// minute a cell - the world is read face by face - and forgotten round every block the builder places: supForget)
// (WHAT HANGS FROM c GOES IN AFTER IT: its empty cell takes the prop like any that is no cell of the build. Two trapdoors stood open with only their
// signs' cells to be clicked from - and the signs hang on the trapdoors, 2026-12-24. Never c's own other half - a door's top, a bed's head, a tall
//  plant's: it `hangs` from c by its sup and goes in with it, a prop there keeps both out; audit)
const propCell = (sp, c) => { const q = job && job.index.get(key(sp)); return !q || (!q.clear && !q.follows && !!q.sup && q.sup.x === c.x && q.sup.y === c.y && q.sup.z === c.z) }
const supMemo = new Map()
function supportableNow (bot, c) {
  if (c.attach || c.twin || !bot) return false
  const k = key(c); const m = supMemo.get(k); if (m && Date.now() - m.t < 30000) return m.v
  let v = false
  // (A POUR OVER A POUR is placeCell's third way in - a filler into the lower pour cell, the upper poured against it: the
  //  face under it is a cell of the build and the one over it no pour's, so by the faces alone the upper water of a
  //  two-deep well walled by the build read not ready and that branch never ran; audit S2-b)
  if (c.pour) { const uc = job.index.get(key({ x: c.x, y: c.y - 1, z: c.z })); const ub = uc && uc.pour && world.at(bot, c.x, c.y - 1, c.z); if (ub && (world.isAirish(ub) || world.isLiquidWater(ub))) v = true }
  if (!v) for (const p of plansFor(c)) {
    const sp = { x: c.x + p.off[0], y: c.y + p.off[1], z: c.z + p.off[2] }
    if (!propCell(sp, c) || walkProtected(sp)) continue
    if ((c.pour && p.off[1] === 1) || (c.hole && p.off[1] === -1)) continue
    const spb = world.at(bot, sp.x, sp.y, sp.z)
    if (!spb || !(world.isAirish(spb) || world.isLiquidWater(spb)) || supportRefused(bot, sp, job.index.has(key(sp)))) continue
    if (supportHangs(bot, sp) || (!c.hole && supportColumn(bot, sp, job))) { v = true; break }
  }
  if (supMemo.size > 20000) supMemo.clear()
  supMemo.set(k, { v, t: Date.now() }); return v
}
function supForget (c) { for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) { const k = key({ x: c.x + dx, y: c.y + dy, z: c.z + dz }); supMemo.delete(k); axisMemo.delete(k) } }
// S2-a) AN AXIS WITH NO WAY IN OF ITS OWN, EVER: a log (a pillar, a chain) not clickable and with no support to be had on
// either face of its own axis, and nothing still to come that would change it - no cell of the build on those faces still
// to place (its click), none beside a support's cell or under it (the support's hold) - while another face of it can be
// clicked now. It goes in with any axis at once. That was reached only through three failed tries (placeCell), and a
// cell never ready is never tried: by the placing's own rules (supportableNow) it would wait for ever, and hold no band
// to say so; audit S2-a. One that only WAITS - a wall's cell on its axis not placed yet - keeps its axis and waits
const axisMemo = new Map() // (key -> when it was last read "not hopeless": asked again after half a minute, or a block placed by it)
function axisHopeless (bot, c) {
  const w = c.want
  if (!w || !w.axis || c.attach || c.twin || axisRelaxed(c)) return false
  const k = key(c); const t = axisMemo.get(k); if (t && Date.now() - t < 30000) return false
  const wait = () => { if (axisMemo.size > 20000) axisMemo.clear(); axisMemo.set(k, Date.now()); return false }
  const toCome = p => { const q = job.index.get(key(p)); return !!q && cellDone(bot, q) !== true }
  for (const p of plansFor(c)) { // (not relaxed, under three misses: the two faces of its axis)
    const sp = { x: c.x + p.off[0], y: c.y + p.off[1], z: c.z + p.off[2] }
    if (toCome(sp)) return wait() // (its own click, still to place)
    if (job.index.has(key(sp))) continue // (a cell of the build that stands and is no face for it: nothing to come there)
    for (const [dx, dy, dz] of ALL_FACES) { const n = { x: sp.x + dx, y: sp.y + dy, z: sp.z + dz }; if ((n.x !== c.x || n.y !== c.y || n.z !== c.z) && toCome(n)) return wait() } // (a hold for a support there, to come)
    for (let y = sp.y - 1; y > sp.y - 30; y--) { const b = world.at(bot, sp.x, y, sp.z); if (!b) return wait(); if (world.isSolid(b)) break; if (toCome({ x: sp.x, y, z: sp.z })) return wait() } // (a pillar's ground, to come)
  }
  return ALL_FACES.some(off => refOk(bot, c, { off: off.slice() })) || wait()
}
// ITS OWN SIDE HOLDS IT, NOW OR SOON: a face on its own axis to click, or in the row along that axis a cell of the build that can go in now and is the next one's face. Three misses for
// want of a place to STAND let the three logs of a roof's bent tip in with any axis - "nothing to place it against on its own side", a plank there, and the row lying across
// would have been the end of it, 2026-12-25. Only a miss for want of a face says anything about the axis
const AXIS_ROW = 16
function axisWaits (bot, c) {
  const i = c.want ? 'xyz'.indexOf(c.want.axis) : -1; if (i < 0) return false
  for (const s of [1, -1]) {
    const off = [0, 0, 0]; off[i] = s
    for (let n = 0, q = c; n < AXIS_ROW; n++) {
      if (refOk(bot, q, { off: off.slice() }) || (q !== c && readyNow(bot, q))) return true
      q = job.index.get(key({ x: q.x + off[0], y: q.y + off[1], z: q.z + off[2] })); if (!q || q.clear || cellDone(bot, q) === true) break
    }
  }
  return !axisRelaxed(c) && supportableNow(bot, c)
}
// (or a prop was to go in on its own side, and three times none did: a miss of the face, whatever the plan says of it)
const faceMisses = new Map()
const axisGivenUp = (bot, c) => !!c.want && !!c.want.axis && !axisRelaxed(c) && ownFails(key(c)) >= 3 && !(cellFails.get(key(c)) || {}).shared && (faceMisses.get(key(c)) >= 3 || !axisWaits(bot, c))
// (let in with any axis and not placed yet, and its own side holds it by now: its own way is asked for again)
function axisBack (bot, cells) {
  const l = cells.filter(c => c.want && c.want.axis && axisRelaxed(c) && world.isAirish(world.at(bot, c.x, c.y, c.z)) && !(faceMisses.get(key(c)) >= 3) && axisWaits(bot, c)); if (!l.length) return
  const ks = new Set(l.map(key)); mem.update(m => { m.axisRelaxed = (m.axisRelaxed || []).filter(k => !ks.has(k)) }); for (const c of l) { supMemo.delete(key(c)); axisMemo.delete(key(c)) } statusGen++; surveyCache = null
  log('build', `${l.length} cells go in their own way after all, their own side holds them (${l.slice(0, 4).map(c => `${c.name} at ${move.fmt(c)}`).join(', ')})`)
}
function readyNow (bot, c) { return clickableNow(bot, c) || supportableNow(bot, c) }
function lowestStructural (todo, bot, det = bot ? detachedItems(todo, bot) : null) {
  let m = Infinity
  for (const c of todo) {
    if (c.y < m && anchorable(bot, c, det)) m = c.y
  }
  return m
}
// A block that falls (sand, gravel, concrete powder, an anvil) goes in only onto something solid NOW: over a cell still
// waiting - a brick gap the band rose past - it drops into the gap. Scaffolding stands on scaffolding beside it too.
const GRAVITY_RE = /^(chipped_|damaged_)?anvil$|^scaffolding$/ // (with world.FALLING_RE: sand, gravel, concrete powder)
function fallsIn (bot, c, item) {
  if (!world.FALLING_RE.test(item) && !GRAVITY_RE.test(item)) return false
  if (world.isSolid(world.at(bot, c.x, c.y - 1, c.z))) return false
  if (item === 'scaffolding') return ![[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => { const b = world.at(bot, c.x + dx, c.y, c.z + dz); return b && b.name === 'scaffolding' })
  return true
}

// The items a cell still takes, as the world stands, into `add(item, n)`: a two-step cell its first item AND its
// second (a pot and a poppy; a cauldron and a water bucket) - or only the second once the first stands; a multi-count
// cell as many as are still missing (three candles, one more once two stand). The right block the wrong way round
// takes nothing new (digging it out hands the item back).
function needsOf (bot, c, md, add) {
  const b = world.at(bot, c.x, c.y, c.z)
  const st = stepOf(c, b)
  if (st === 'turn') return
  if (st === 'then') return add(c.then, 1)
  if (st === 'more') return add(itemOf(c, md), c.count.n - amountOf(c, b))
  const it = itemOf(c, md)
  // (water that is there but not still - runoff, level 1-8 - is no source: a bucket is still wanted. Named "water", it read
  //  as placed, nothing gathered a bucket, and the hub's well waited with flowing water in it, 2026-10-04)
  // (and a WATERLOGGED block where no water is wanted: it reads as placed by name, so its item was never wanted, never drawn
  //  into the pack - and the step only tries a cell whose block is in hand: the well's leaking fence waited for ever, its
  //  spill running down into the gravel path's holes, 2026-10-04. One is wanted to set it again dry)
  const leaks = !!b && (() => { try { return String(b.getProperties().waterlogged) === 'true' } catch { return false } })() && !/water|coral|sea_pickle|seagrass|kelp|conduit/.test(c.name) && staysWet(bot, c) === false
  if (!it || (b && nameOk(c, b.name) && !leaks && !(/^(water|lava)$/.test(c.name) && cellDone(bot, c) === false))) return
  add(it, c.count ? c.count.n : 1)
  if (c.then) add(c.then, 1)
}

// Remaining work, from the world. Counts unknown (unloaded) cells as remaining. `need` is ITEMS still to
// place, keyed by the blueprint's own item (wall_torch -> torch, grass -> dirt, a door once).
// THE CASTLE STATUS, CACHED: a pass over every cell (14k here), recomputed only when a block changes in the build's box
// or a chunk over it loads - read by the api's /state and by every "what does the build place" question (the reserved
// wood asked it per recipe choice, a whole pass each time: the fuel stall's shape again; audit 2026-09-28). A caller that
// must see this tick's world (the builder itself) calls status().
let statusGen = 1; let statusCache = { key: null }; const statusWatched = new WeakSet()
function watchStatus (bot) {
  if (statusWatched.has(bot)) return; statusWatched.add(bot)
  const inBox = (x, z) => job && job.box && x >= job.box.x1 - 2 && x <= job.box.x2 + 2 && z >= job.box.z1 - 2 && z <= job.box.z2 + 2
  bot.on('blockUpdate', (o, n) => { const q = (n && n.position) || (o && o.position); if (q && inBox(q.x, q.z)) statusGen++ })
  bot.on('chunkColumnLoad', c => { if (c && job && job.box && c.x <= job.box.x2 + 2 && c.x + 15 >= job.box.x1 - 2 && c.z <= job.box.z2 + 2 && c.z + 15 >= job.box.z1 - 2) statusGen++ })
}
function cachedStatus (bot) {
  if (!job) return null
  watchStatus(bot)
  const key = `${statusGen}|${job.name}@${job.origin.x},${job.origin.z}|${exactWood() ? 'exact' : 'any'}` // (the wood rule decides a wood cell's item)
  if (statusCache.key !== key) statusCache = { key, st: status(bot), at: Date.now() }
  return statusCache.st
}
// LOST CELLS: a cell read done on the last pass and not done now - what took it, said where it happened. The done count
// fell 6065 -> 5974 over 14 minutes of building with no dig logged, 2026-10-07: each cell carries the last pass's verdict
// (c._done - no strings, no sets: this runs on every block change in the box), and the losses are said, a few a pass
// (and each cell once in 10 minutes); one that only went UNKNOWN (its section unloaded) is counted apart - no loss
const lostSaid = new Map() // key -> when said
// THE SITE AS LAST SEEN, a bit a cell in the job's own order, kept over a restart: a cell out of sight is what it was. Read as still to place, the finished castle was 13849 cells short to a body
// started again 600 blocks off - it stopped on the way home for 35 grass and 12 roses that had stood for weeks, and every sum of what a trip is worth was done on that, 2026-12-24 08:14
// (of the BLUEPRINT's cells: the foundation's are found on the loaded site and come and go - counted in, the record of 14223 was no record to a start far off with 13849, and that
// start wrote its own empty one over it; audit 328)
function seenN () { let n = 0; for (const c of job.cells) if (!c.foundation) n++; return n }
function seenBits () { const s = mem.get().siteSeen; return s && s.job === `${job.name}@${job.origin.x},${job.origin.y},${job.origin.z}` && s.n === seenN() ? Buffer.from(s.bits, 'base64') : null }
function keepSeen (bits, was) { if (was ? was.equals(bits) : !bits.some(x => x)) return; // (nothing seen: nothing to keep)
  mem.set('siteSeen', { job: `${job.name}@${job.origin.x},${job.origin.y},${job.origin.z}`, n: seenN(), bits: bits.toString('base64') }) }
function status (bot) {
  if (!job) return null
  let done = 0; let unknown = 0; let total = 0
  let lostN = 0; let lostUnknown = 0; const lostEx = []
  const md = world.data(bot)
  const need = {}
  // (the foundation is no part of the blueprint: out of total/done - the watchdog's blocks an hour, the brain's "how
  //  far", the percent - and said on its own; its cobblestone is in the need all the same)
  const fd = { placed: 0, left: 0 }
  const was = seenBits(); const bits = Buffer.alloc(Math.ceil(seenN() / 8)); let i = -1
  for (const c of job.cells) {
    let d = cellDone(bot, c); if (!c.foundation) i++
    if (d === false && turning.size && turning.has(key(c)) && (key(c) === turnOpen || liesWrong(bot, c))) d = true // (its block stands, or is in the hand between out and in: a turn under way is no loss)
    const stood = d === null && !!was && (c.foundation || (was[i >> 3] >> (i & 7) & 1) === 1) // (out of sight and in place when last seen: not known, and nothing to fetch for)
    if (!c.foundation && (d === true || stood)) bits[i >> 3] |= 1 << (i & 7)
    if (c._done && d !== true && c._job === job) {
      if (d === null) lostUnknown++
      else { lostN++; if (lostEx.length < 5) { const k = key(c); if (Date.now() - (lostSaid.get(k) || 0) > 600000) { lostSaid.set(k, Date.now()); const b = world.at(bot, c.x, c.y, c.z); let pr = ''; try { pr = b ? JSON.stringify(b.getProperties()) : '' } catch {} lostEx.push(`lost ${c.name}${c.want ? JSON.stringify(c.want) : ''} at ${move.fmt(c)}: now ${b ? b.name + (pr && pr !== '{}' ? pr : '') : '?'}`) } } }
    }
    c._done = d === true; c._job = job
    if (c.foundation) { if (d === true) fd.placed++; else { fd.left++; if (!stood) needsOf(bot, c, md, (it, n) => { need[it] = (need[it] || 0) + n }) } continue }
    total++
    if (d === true) { done++; continue }
    if (d === null) unknown++
    if (!stood) needsOf(bot, c, md, (it, n) => { need[it] = (need[it] || 0) + n })
  }
  keepSeen(bits, was)
  const out = { name: job.name, total, done, unknown, need }
  if (job.foundation && (fd.placed || fd.left)) out.foundation = Object.assign(fd, { dropped: job.foundation.dropped || 0 })
  { const n = gatesLeft(bot, true).length; if (n) out.doorsAndGatesToSet = n }
  { const l = detailsOff(bot); if (l.length) { out.detailsOff = {}; for (const c of l) { const k = detailOf(bot, c).say; out.detailsOff[k] = (out.detailsOff[k] || 0) + 1 } } }
  { const n = wrongWay(bot).length; if (n) out.wrongWayRound = n } // (in the count by their block, not by the way they lie: said beside it)
  if (lostN || lostUnknown > 50) { log('build', `status: ${lostN} done cell${lostN === 1 ? '' : 's'} not done any more${lostUnknown ? `, ${lostUnknown} unloaded (no loss)` : ''}, ${done}/${total} - near ${move.fmt(bot.entity.position)}`); for (const e of lostEx) log('build', e) }
  if (lostSaid.size > 2000) lostSaid.clear()
  return out
}
// CAN THIS CELL TAKE ITS BLOCK AS THE WALLS STAND: a face or a place for a temporary support, nothing waiting under it (the step's own ready test)
function takesNow (bot, c) { return (!c.attach || supportThere(bot, c)) && readyNow(bot, c) && !belowWaits(bot, c) && !(c.twin && !supportThere(bot, c)) }
// THE WINDOW IS A STEP'S WORK, NOT FOUR LAYERS: up from the lowest unfinished one `layers`, and on up while the cells in it that can go in now with a block in stock
// are fewer than a step places. Near the end the layers hold a few cells each, the step leaves the missing pieces at home and goes on above - and nothing was
// packed or crafted for there: the window y133 to 137, the step at y145 to 149 on leftovers of earlier rounds, 6 slots free, home again for stairs with 34 and 38
// cells of y145 and y146 in the chests, 2026-12-23 14:30. (STEP_WORK: 97 of 100 steps in three days placed 99 or fewer. AS A PACK CARRIES IT: the cells of its best
// PACK_KINDS kinds - 90 cells of 47 kinds are no step's work for 14 free slots, and the window stopped at y138 under them)
const STEP_WORK = 96
const PACK_KINDS = 12 // (the kinds the window's withdraw makes room for)
function windowTop (bot, todo, minY, layers) {
  let top = minY + layers
  if (!Number.isFinite(minY) || !todo.some(c => c.y > top && !c.attach)) return top
  const st = wayStock(bot); const by = new Map(); let n = 0
  const full = () => n >= STEP_WORK && [...by.values()].sort((a, b) => b - a).slice(0, PACK_KINDS).reduce((a, k) => a + k, 0) >= STEP_WORK
  const goes = c => {
    const it = stepItem(bot, c); if (!(st[it] > 0) || (c.then && it !== c.then && !(st[c.then] > 0))) return
    if (restLeft(key(c)) >= 180000 || groundHeldBy(bot, c) || !takesNow(bot, c)) return
    st[it]--; n++; by.set(it, (by.get(it) || 0) + 1)
  }
  const above = new Map()
  for (const c of todo) { if (n >= STEP_WORK && n % 16 === 0 && full()) return top; if (c.y <= top || (c.attach && supportThere(bot, c))) goes(c); else { const l = above.get(c.y); if (l) l.push(c); else above.set(c.y, [c]) } }
  // (no higher than the last layer that had one: with nothing in stock for any of them the top was the build's own, and the window the whole castle; audit)
  for (const y of [...above.keys()].sort((a, b) => a - b)) { if (full()) break; const n0 = n; for (const c of above.get(y)) goes(c); if (n > n0) top = y }
  return top
}
// Items for the cells from the lowest unfinished layer up to `layers` above it (the window the builder
// works in), plus attached cells whose support already stands. Same keying as status().need.
// (how long a cell's rest still runs, ms - 3 min after its first miss, then 6, 12... up to 2h; 0: not resting. The step's
//  own rule, read by the window's withdraw too)
function restLeft (k) { const f = cellFails.get(k); if (!f || f.n < 1) return 0; return Math.max(0, Math.min(2 * 3600000, 3 * 60000 * Math.pow(2, f.n - 1)) - (Date.now() - f.at)) }
// WHAT IS LEFT WHEN A STEP SET NOTHING AND NOTHING IS SHORT: the cells, each with its last miss, and which of them rest. A round after it can only do what this one did until
// a rest runs out or a cell is done or lost - wokeSince
const cellWhy = new Map() // key -> why its last try missed
function leftNow (bot) {
  const st = cachedStatus(bot); if (!st) return null
  const cells = job.cells.filter(c => !c.follows && cellDone(bot, c) !== true).map(c => { const k = key(c); return { k, name: c.name || 'a block in the way', rests: restLeft(k) > 0, open: !(restLeft(k) > 0) && takesNow(bot, c), why: cellWhy.get(k) || (c.attach && !supportThere(bot, c) ? 'what it hangs on is not there yet' : restLeft(k) > 0 ? 'missed before a restart, the reason was not kept' : 'it waits for the block beside it') } })
  return { job, done: st.done, cells }
}
function wokeSince (bot, l) { const st = cachedStatus(bot); return !st || l.job !== job || st.done !== l.done || l.cells.some(c => c.rests && !(restLeft(c.k) > 0)) }
function restsFor (l) { const t = l.cells.filter(c => c.rests).map(c => restLeft(c.k)); return t.length ? Math.min(...t) : null }
// (readyOf: { item: n } - the window's cells that can take their block NOW: a face to click, the cell under them not
//  waiting, not resting past the step's first minutes; a cell of the band's own floor counts a thousand - the band's layer
//  first. A cell awake with no face yet - the next layer over cells still to place - counts a millionth (a thousandth on
//  the band's floor): under 1 a kind is not placeable yet, 0 and every cell of it rests. The pack's order: withdrawWindow)
// (pairs: [[item, then, cells]] - the two-step cells that can take their FIRST item now, by the two items they want: tall grass its grass and
//  its bone meal, a filled pot its pot and its plant. One without the other opens none of them: director.withdrawWindow)
// (work: up to a step's work - windowTop, for what is packed, kept and crafted. Without it the `layers` alone: what is SHORT there sends the trips, and a stand
//  far up with nothing for its neighbours made theirs the next layers' want; audit)
function nextNeeds (bot, layers = 4, lowY = null, readyOf = null, pairs = null, { work = false } = {}) {
  if (!job) return {}
  const md = world.data(bot)
  const todo = job.cells.filter(c => !c.follows && cellDone(bot, c) !== true)
  // (THE HOLDS ONCE, when none are worked out for this job yet - after a restart, before the first build pass: with no waiting
  //  columns every cell over a hole kept open for an out-of-stock item anchored, the band read y120 where the step's was
  //  y131-132, and the round's first withdraw took the floor's decor - "88 kinds wanted" where the next round's was 143,
  //  pack 0 bank 0 at its head - so the step ran out of its own blocks and went home: a round lost after every restart,
  //  2026-11-14 22:11, 22:51, 23:04. The pass's own reading (refreshHolds), not a copy; once a job - never on every call)
  // (only with the site loaded - its middle column read: unloaded, every cell reads not done, every column a hole, and the
  //  verdict would stand for the job; tried again on the next call. A throw sets it as worked out - the window then reads as
  //  before, never broken for the session by a pass that will throw again; audit)
  if (holdsFor !== job && world.at(bot, Math.floor((job.box.x1 + job.box.x2) / 2), job.box.y1, Math.floor((job.box.z1 + job.box.z2) / 2))) {
    try { detachedItems(todo, bot); refreshHolds(todo, bot) } catch (e) { holdsFor = job; log('build', `the holds before the first window threw: ${e.message} - the window reads without them`) }
  }
  const minY = lowestStructural(todo, bot); const topY = work ? windowTop(bot, todo, minY, layers) : minY + layers
  const out = {}
  for (const c of todo) {
    if (c.attach ? !(c.y <= topY || supportThere(bot, c)) : c.y > topY) continue
    if (groundHeldBy(bot, c)) continue // (the swap list's: no trip for its dirt while the band has other work; audit)
    // (an item's layer for the withdraw's order is where the BAND can place it: a cell below the band's floor waits - a hole
    //  kept open, a rest, a closed room - and ranked by its own low y the decor under the band (trapdoors, leaves, chests)
    //  filled the pack first; the band's own stone brick stairs found no slot, the step ran 1s of a 95s round and ended
    //  "waiting on stone_brick_stairs" with 14 in the chest, 2026-10-07. Those rank as the window's top layer)
    // (a cell that makes the way to the window's stand-less cells ranks with the band's floor: its item first - accessFor)
    const ly = Number.isFinite(minY) && accessHas(c) ? Math.min(c.y, minY) : Number.isFinite(minY) && c.y < minY ? topY : c.y
    needsOf(bot, c, md, (it, n) => { out[it] = (out[it] || 0) + n; if (lowY && !(lowY[it] <= ly)) lowY[it] = ly })
    if (readyOf && restLeft(key(c)) < 180000) {
      // (the step's OWN ready test - readyNow: a face, or a place for a temporary support. By the face alone, a floor's next
      //  course over air - every cell support-first - read "not placeable", and its planks were the put-back's; audit)
      const now = takesNow(bot, c)
      const floor = !c.attach && Number.isFinite(minY) && c.y <= minY
      const wants = []
      needsOf(bot, c, md, (it, n) => { wants.push(it); readyOf[it] = (readyOf[it] || 0) + (now ? n + (floor ? 1000 : 0) : n * (floor ? 1e-3 : 1e-6)) })
      if (pairs && now && c.then && wants.length === 2) { const p = pairs.find(q => q[0] === wants[0] && q[1] === wants[1]); if (p) p[2]++; else pairs.push([wants[0], wants[1], 1]) }
    }
  }
  return out
}
function cellsDone (bot) { if (!job) return false; for (const c of job.cells) if (cellDone(bot, c) !== true) return false; return true }

// SEALED BY THE BUILD: ground the build closes in - a pocket of dirt in the crawl space under a raised floor - is reached
// only by breaking a finished block, and nothing will ever see it. Counted as an obstruction, the clearing walked at it
// from above the floor, stalled "2.0 from the goal" round after round and placed nothing for a whole day (113 dirt under
// the hub market's raised plaza, 2026-10-04). The rule: a flood from outside the box through everything but the DESIGN's
// walls, ground included (a hill's core is reached by digging its face), over the box's own heights only (under the base
// the earth would lead everywhere). An obstruction it never touches is sealed in once the build stands. By the design and
// not by what is finished yet: the plaza's rim still unbuilt, a flood through the finished cells went in round its gaps
// (audit asked for the live check: 97 of 113 still counted). Static for the job and its cell list: computed once.
// THE WALLS by half-block, as a player moves and sees: each cell is a lower and an upper half. A full opaque cube closes
// both; a bottom slab or stair the lower, a top one the upper; a door, gate or trapdoor neither (walked through; audit).
// The flood goes sideways half to half, up a cell's own halves, and from an upper half to the lower half of the cell
// above. Through the plaza floor's slabs taken whole as open it reached the crawl space from above (15 of 728 sealed).
// GLASS closes the flood like a wall but what stands right behind it is in sight: the cells round a pane the flood
// reached count as reached. Through the beacon's glass column the flood ran the whole crawl space; a 1x1 window shows
// the blocks round it, not dirt four cells off under the floor (2026-10-04)
let sealedMemo = null
function reachableFromOutside (bot) {
  // (kept while the job and its cell list stand: foundation cells added or dropped change the walls; audit)
  if (sealedMemo && sealedMemo.job === job && sealedMemo.n === job.cells.length) return sealedMemo.has
  const t0 = Date.now()
  const { box } = job; const ya = box.y1 + 1; const yb = box.y2 + 2
  const x1 = box.x1 - 1; const x2 = box.x2 + 1; const z1 = box.z1 - 1; const z2 = box.z2 + 1
  const X = x2 - x1 + 1; const Z = z2 - z1 + 1; const Y = yb - ya + 1; const N = X * Y * Z
  // (typed grids, not a Set of strings: 135k cells in ~130ms of string keys was a body-loop freeze; body first)
  const idx = (x, y, z) => ((y - ya) * Z + (z - z1)) * X + (x - x1)
  const md = world.data(bot); const wallAt = new Uint8Array(N); const glass = []; const glassAt = new Uint8Array(N); let walls = 0 // (bit 1 the lower half, bit 2 the upper)
  for (const c of job.cells) {
    if (c.y < ya || c.y > yb) continue
    const d = md.blocksByName[c.name]
    // (never a cell nothing can source: never placed, it closes nothing in; audit)
    if (!d || d.boundingBox !== 'block' || unsourced(c.name) || /_door$|_fence_gate$|_trapdoor$|leaves$/.test(c.name)) continue
    // (and what is seen through but not walked through as glass is: a fence, a wall, a pane, bars - a roofed cage; audit)
    if (d.transparent || /glass|_fence$|_wall$|_pane$|_bars$/.test(c.name)) { wallAt[idx(c.x, c.y, c.z)] = 3; glassAt[idx(c.x, c.y, c.z)] = 1; glass.push(c); walls++; continue }
    const half = /_slab$/.test(c.name) ? (c.props && c.props.type) : /_stairs$/.test(c.name) ? (c.props && c.props.half) : 'full'
    const k = half === 'full' || half === 'double' ? 3 : half === 'bottom' ? 1 : half === 'top' ? 2 : 0
    if (k) { wallAt[idx(c.x, c.y, c.z)] = k; walls++ }
  }
  const seen = new Uint8Array(2 * N); const q = new Int32Array(2 * N); let qn = 0
  const visit = (x, y, z, h) => { if (x < x1 || x > x2 || z < z1 || z > z2 || y < ya || y > yb) return; const i = idx(x, y, z); if (wallAt[i] & (h ? 2 : 1)) return; const j = 2 * i + h; if (seen[j]) return; seen[j] = 1; q[qn++] = j }
  for (let y = ya; y <= yb; y++) for (const h of [0, 1]) { for (let x = x1; x <= x2; x++) { visit(x, y, z1, h); visit(x, y, z2, h) } for (let z = z1; z <= z2; z++) { visit(x1, y, z, h); visit(x2, y, z, h) } }
  for (let z = z1; z <= z2; z++) for (let x = x1; x <= x2; x++) visit(x, yb, z, 1) // (the sky over the box)
  for (let n = 0; n < qn; n++) {
    const j = q[n]; const i = j >> 1; const h = j & 1
    const x = x1 + (i % X); const z = z1 + (Math.floor(i / X) % Z); const y = ya + Math.floor(i / (X * Z))
    visit(x + 1, y, z, h); visit(x - 1, y, z, h); visit(x, y, z + 1, h); visit(x, y, z - 1, h); visit(x, y, z, 1 - h)
    if (h) visit(x, y + 1, z, 0); else visit(x, y - 1, z, 1)
  }
  const reached = new Uint8Array(N); for (let i = 0; i < N; i++) if (seen[2 * i] || seen[2 * i + 1]) reached[i] = 1
  const near = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
  const inG = (x, y, z) => x >= x1 && x <= x2 && z >= z1 && z <= z2 && y >= ya && y <= yb
  for (const c of glass) {
    if (!near.some(([dx, dy, dz]) => inG(c.x + dx, c.y + dy, c.z + dz) && (seen[2 * idx(c.x + dx, c.y + dy, c.z + dz)] || seen[2 * idx(c.x + dx, c.y + dy, c.z + dz) + 1]))) continue
    // (in sight along each axis out to 4, up to the first full wall - a glasshouse's leftovers are seen from outside; the
    //  beacon's column sees the cell under it, not past the opaque floor beside it; audit)
    for (const [dx, dy, dz] of near) {
      for (let s2 = 1; s2 <= 4; s2++) {
        const x = c.x + dx * s2; const y = c.y + dy * s2; const z = c.z + dz * s2
        if (!inG(x, y, z)) break
        const i = idx(x, y, z); if (wallAt[i] === 3 && !glassAt[i]) break
        reached[i] = 1
      }
    }
  }
  let sealed = 0; for (let i = 0; i < N; i++) if (!reached[i] && wallAt[i] !== 3) sealed++
  const has = (x, y, z) => !inG(x, y, z) || reached[idx(x, y, z)] === 1
  sealedMemo = { job, has, n: job.cells.length }
  log('build', `sealed by the design: ${sealed} cells closed in by ${walls} wall cells (${Date.now() - t0}ms)`)
  return has
}

// Blocks inside the footprint (above the base layer) that are not part of the schematic.
function obstructions (bot, { maxY = Infinity } = {}) {
  const open = reachableFromOutside(bot)
  const out = []
  const { box } = job
  // (the base layer too, where a room or a court of the build has nothing in it and nothing of the build rests there: the land standing in it, a block up from its floor; ensureFoundation)
  const court = (job.foundation && job.foundation.court) || new Set()
  for (let y = Math.min(box.y2 + 2, maxY); y >= box.y1; y--) for (let z = box.z1; z <= box.z2; z++) for (let x = box.x1; x <= box.x2; x++) {
    if (job.index.has(key({ x, y, z }))) { // a schematic cell holding the wrong block
      if (y === box.y1) continue
      const c = job.index.get(key({ x, y, z }))
      const b = world.at(bot, x, y, z)
      if (b && !world.isAirish(b) && !world.isLiquidWater(b) && !partOk(c, b.name) && !floorNowAt(c, b.name)) out.push(b) // (a floor for now stays: placeCell takes it out with the real block in hand)
      continue
    }
    const b = world.at(bot, x, y, z)
    if (!b || world.isAirish(b) || world.isLiquidWater(b) || world.isLavaBlock(b)) continue
    // (the garden's grass stair while it grows: gone green it is no scaffold by its name any more, nor a stray by the ledger - and the clearing digs with force, past any zone; audit)
    if (grassway.holds(key({ x, y, z }))) continue
    if (y === box.y1 && (!court.has(`${x},${z}`) || !GROUND_RE.test(b.name))) continue
    // above the ground layers a dirt/granite block outside the castle's cells is our own scaffold or a
    // pathfinder pillar - not an obstruction (each castle cycle tore down the supports the build then put back);
    // removeScaffold takes them away when the castle is done
    if (y >= box.y1 + 3 && SCAFFOLD_RE.test(b.name)) continue
    // and at any height, a block the snapshot says went where the site was open is our own scaffold (a pathfinder
    // foothold): the finish takes it down. Counted as an obstruction, the clearing dug it and the next walk put it
    // back - "clearing 3 blocks (321 obstructions)" round after round for 10 minutes (2026-09-23)
    if (site && isStray(bot, x, y, z)) continue
    if (!open(x, y, z)) continue // (sealed in by the finished build: reachableFromOutside)
    out.push(b)
  }
  return out
}

function inBox (p, pad = 0) { const b = job.box; return p.x >= b.x1 - pad && p.x <= b.x2 + pad && p.z >= b.z1 - pad && p.z <= b.z2 + pad && p.y >= b.y1 - pad && p.y <= b.y2 + pad + 3 }

// Movements for work inside the site: may dig terrain and scaffold there, but never a block that
// already matches the schematic.
const GROUND_RE = /^(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|clay|gravel|sand|red_sand|sandstone|stone|granite|diorite|andesite|tuff|deepslate|calcite|dripstone_block|moss_block)$/
function siteMovements (bot, { place = true, dig = true } = {}) {
  // finished blocks of every build are protected by move's registered protector (one rule, all walks)
  // (never sprinting on the site: a sprint-jump up onto a one-wide wall top carried the body over its far edge - six falls of
  //  4-6 blocks off the walls in a morning, each a jump at y121-123 with the drop on the outer side, 2026-09-29. The walks
  //  here are a few dozen blocks; a player walks a wall top)
  const m = move.movementsFor(bot, { dig: !!dig, place, allowZones: ['build', 'base'], placeCost: 12, sprint: false, edgeCost: 6 }) // (the site's scaffold is ledgered and torn down: a step placed here is no litter - but no bargain either: at 3 the walks laid 21 blocks in a step, the builder's supports then had no filler (5 misses), and each such block is ~15s of teardown later against ~0.45s a step walked round; 12 = a detour of a dozen steps, 2026-09-29)
  // dig 'noGround' (a finished site): leaves and the like may still be cut (with no digging at all the bot was
  // trapped in the canopy beside the transept), but never the earth and rock the building stands on
  if (dig === 'noGround') { const md = world.data(bot); for (const b of Object.values(md.blocksByName)) if (GROUND_RE.test(b.name)) m.blocksCantBreak.add(b.id) }
  return m
}

// dig: false once every block stands - the finish walks tunnelled through the ground UNDER the nave floor to reach
// scaffold (the bot was found at y69 beneath its own church, 2026-09-23): a finished site is walked, not dug
// Standing inside the footprint under finished build (a floor over our head within 12 blocks)?
function underTheBuild (bot) {
  const f = bot.entity.position.floored(); const b = job.box
  if (f.x < b.x1 || f.x > b.x2 || f.z < b.z1 || f.z > b.z2 || f.y >= b.y1) return false
  for (let y = f.y + 2; y <= Math.min(b.y1 + 1, f.y + 12); y++) { const c = job.index.get(key({ x: f.x, y, z: f.z })); if (c && cellDone(bot, c) === true) return true }
  return false
}
// (shouldStop: the caller's day - the running step's by default. The legs never heard it: a step's walk of three re-planned
//  attempts ran past dusk, the round ended at night on the site and the bot walled itself in there, 2026-10-06)
const NO_ROUTE = 'no walking route in the search'
// every cell of the blueprint stands, or all but n
function standsBut (bot, n) { if (!job) return false; for (const c of job.cells) if (!c.foundation && cellDone(bot, c) !== true && --n < 0) return false; return true }
async function goSite (bot, goal, label, opts0 = {}) {
  const { place = true, dig = standsBut(bot, 20) ? 'noGround' : true, // (the BLUEPRINT's cells, and all but a few: 15 foundation blocks still out read the finished castle as a building site, a walk to a hole dug through the garden, and with the rose bush gone every walk after it dug freely, 2026-12-24 16:59)
     doors = true, shouldStop = stepStop } = opts0
  // leaving the safehouse first: the planner never routes through its door
  if (move.insideHut(bot.entity.position.floored())) await move.crossDoor(bot, goal).catch(e => log('build', `door crossing threw: ${e.message}`))
  // UNDER THE BUILD: the plaza overhangs the mountainside, and the bot, come up the slope from a grave run or a flee,
  // stood in the hollow under the finished floor at y112 trying to reach cells above it - the floor between, every
  // walk "stuck", a day of cells written off (2026-09-26). Out onto open ground first, then the site from the top.
  // (NOT FOR A GOAL DOWN HERE, NOR ONE THE WALK FROM HERE REACHES, AND ONLY AS FAR AS OUT: the rule is for cells over the
  //  floor that nothing under it gets to. It ran for every goal - the day's teardown took a scaffold block in the hollow at
  //  y117 and the next walk, to another block of the same hollow, went "out onto open ground first": all the way home, 46
  //  blocks, two legs timed out at 45s and 53s, two minutes of a day for nothing, 2026-11-14 21:18. The walk search starts
  //  under the floor as well as anywhere (startUnder): a goal in its set is walked from here. And out is out - the walk
  //  home ends where no finished floor is overhead any more)
  let underOut = !!job && underTheBuild(bot) && !(goal && goal.y != null && goal.y < job.box.y1)
  if (underOut && goal && goal.x != null && goal.constructor && goal.constructor.name === 'GoalBlock') {
    await walkReach(bot).catch(() => null)
    if (reachCurrent(bot) && !reach.capped && reach.cells.has(key({ x: goal.x, y: goal.y, z: goal.z }))) underOut = false
  }
  if (underOut) {
    const h = mem.get().home
    log('build', `under the build's floor at ${move.fmt(bot.entity.position)} - out onto open ground first`)
    const out = await move.travel(bot, h || { x: job.origin.x - 8, y: job.origin.y, z: job.origin.z - 8 }, { range: 6, label: 'out from under the build', shouldStop: () => !underTheBuild(bot) || !!(shouldStop && shouldStop()) }).catch(() => null)
    // (no walk out - the rim closed round the hollow as its foundation went in: the climb straight up, which takes our own
    //  floor block over the head and the builder puts it back. Leg after leg "stuck" from a cell a step off the last one
    //  never tripped the same-cell climb, 2026-09-29)
    void out // (a leg failed below the floor climbs out inside move.travel itself - one rule for every walk; audit)
  }
  // THE ROUTE THE REACH SEARCH FOUND, walked in short legs (no dig, no place): "can I get there" and "how" one answer. The
  // planner's own long walks to stands the search called reachable timed out at 30s with no door involved - 27s a try in
  // reach, 2 of 13 placed, 2026-10-02 analysis. From where I stand (the search redone if it started elsewhere); a leg that
  // fails hands the rest to the walker below
  let walkerWhy = opts0.why || 'no stand goal' // (why the walker walks: said with its outcome below)
  if (job && goal && goal.x != null && goal.constructor && goal.constructor.name === 'GoalBlock') {
    const tgt = { x: goal.x, y: goal.y, z: goal.z }
    const f0 = world.feetPos(bot)
    // (the search from HERE for the route; the set it replaces is kept when the new one says nothing - perched, shut in: audit)
    // (and once more, afresh, when the set I have holds NO route: a block laid since - a way's step, a pillar - is not in it. Not on an island: its none sends the walker)
    const tCall = Date.now(); const noneYet = () => reachCurrent(bot) && !reach.capped && !reach.island && !reachRoute(bot, tgt)
    if (!reach || !reach.start || Math.abs(reach.start.x - f0.x) + Math.abs(reach.start.z - f0.z) > 1 || Math.abs(reach.start.y - f0.y) > 1 || Date.now() - reach.at > 30000 || noneYet()) { const prev = reach; reach = null; await walkReach(bot); if (!reach) reach = prev }
    // (a failed leg is re-planned FROM WHERE IT LEFT US - the search's own answer from here, twice at most - before the walker
    //  takes the rest; and a climb gets its own short leg: the legs that failed climbed 3-5 a leg, 2026-10-03)
    let said = ''; const tLegs = Date.now()
    const missedLegs = [] // (each attempt's failed leg, said with the walk's line: "re-planned 2x" hid why a 50-cell walk took 95s, 2026-10-06)
    for (let attempt = 0; attempt < 3 && Date.now() - tLegs < 90000; attempt++) { // (a minute and a half of legs at most - the long way round a courtyard)
      if (shouldStop && shouldStop()) return { ok: false, why: 'stopped' }
      if (attempt > 0) { const prev = reach; reach = null; await walkReach(bot); if (!reach) { reach = prev; break } }
      const route = reachRoute(bot, tgt)
      if (!route) walkerWhy = reachCurrent(bot) && !reach.capped ? NO_ROUTE : `the search has no answer from here (${reachWhyNone(bot)})`
      else if (route.length <= 2) walkerWhy = 'a step away'
      if (!route || route.length <= 2) break
      // (only a route near the straight line: legs never dig or place, and round the whole castle to an upper floor - 118-158
      //  cells, 94s a try - lost to the walker's one scaffold step up, 2026-10-03)
      // (only for a stand ABOVE us - the scaffold step's case; a walled-in courtyard at our level has the long way round as its
      //  only way, and the walker's 30s ran out on it, 0 of 8, 2026-10-03)
      // (THE LONG WAY ROUND IS A WAY - the legs walk it, whatever its length against the straight line. The detour rule
      //  (detourTooLong: a stand 3+ up, its route over 30 cells and three times the straight line) handed such routes to the
      //  walker - dig and place allowed, 30s - for "its one scaffold step up", 2026-10-03. The castle's stairs and ladder are
      //  the way up now, and every way up from the ground is that long: today the walker got 3 of 8 such hand-offs (148s on
      //  the other 5) and pillar feet 113 cells round "couldn't reach", while the legs finished 26 of 26 routes of 60 cells
      //  and more (115 cells in 37s on average), 2026-11-14. The cost of a long walk is the pick's to weigh - the order and
      //  the stand both go by the route's length (reachFromHere) - never a refusal here. The legs' own failure still hands
      //  the rest to the walker, below)
      const plain = q => { const fl = world.at(bot, q.x, q.y - 1, q.z); const ft = world.at(bot, q.x, q.y, q.z); const hd = world.at(bot, q.x, q.y + 1, q.z); return !!fl && fl.boundingBox === 'block' && world.isSolid(fl) && !!ft && world.isAirish(ft) && !!hd && world.isAirish(hd) && holdsStill(bot, q) } // (a leg never stops on a ladder: the body slides off it between legs - holdsStill; audit H14-1)
      const isDoorCell = q => { const b = world.at(bot, q.x, q.y, q.z); return !!b && /_door$|_fence_gate$/.test(b.name) }
      // (ONE WALK, HELD TO THE ROUTE - a stop only behind a door. A leg ended each 5 cells or 2 of height, because the planner left
      //  alone went its own ways; every end was a full stop and a new plan, ~0.5s each: 85 long walks went 2.9 cells a second
      //  against a walk's 4.3, and walking was 36% of the build time, 2026-12-23. Now the planner may not leave the route by more
      //  than a cell (inTube), and the way left is counted along the route: round a courtyard the straight line does not shrink,
      //  and a good walk read as "stuck". Real plugin and physics over the site: 48 routes, 2.9 -> 3.6 cells a second, never
      //  more than 1.8 off the route (9.5 before))
      const stops = []
      // (doors put back behind me - shutBehind: the first stand within three cells of the door is a stop too)
      const mine = gatesDone() ? gatesOn(route).filter(c => settingGates || !gateIsOff(bot, c)) : []; const mineAt = new Set(mine.map(key))
      const behind = i => { for (let j = i - 1; j >= Math.max(0, i - 3); j--) { if (mineAt.has(key(route[j]))) return true; if (plain(route[j])) return false } return false }
      for (let i = 1; i < route.length - 1; i++) if ((isDoorCell(route[i - 1]) || behind(i)) && plain(route[i])) stops.push(i)
      // (asked on the way too: on any ground the body keeps - a stair is one, a long flight of them no reason to walk on into the dusk -
      //  never on a rung, in the air or in a doorway; audit)
      const legStop = () => { if (!(shouldStop && shouldStop()) || !bot.entity.onGround) return false; const c = world.standCell(bot); const b = world.at(bot, c.x, c.y, c.z); return holdsStill(bot, c) && !isDoorCell(c) && !(b && (/^(ladder|vine)$|scaffolding/.test(b.name) || world.climbableTrapdoor(b, world.at(bot, c.x, c.y - 1, c.z)))) }
      const legWalk = (a, b) => { const cells = route.slice(a, b + 1); return move.goTo(bot, routeGoal(cells), { timeoutMs: 15000 + 600 * cells.length, stuckMs: 6000, label: 'site leg', movements: () => inTube(move.movementsFor(bot, { dig: false, place: false, sprint: false }), cells, world.feetPos(bot)), shouldStop: legStop, stopOnWay: true }) }
      let done = 0; let why = ''; let from = 0
      for (const i of stops) {
        const w = route[i]
        if (shouldStop && shouldStop()) return { ok: false, why: 'stopped' }
        const r = await legWalk(from, i)
        // (and the route cell the body could not step into - the one after the nearest it got to: only the leg's END marked, the
        //  re-plan took the cell beside it through the same step, two timeouts of the same leg, 100s a try, 2026-10-06. Marked
        //  only on the walk's own verdict (never an interrupt or a stop), with the body really at the cell before it, and never
        //  a door or gate: a doorway marked bad makes every stand behind it unreachable for ten minutes; audit)
        if (!r || !r.ok) { if (move.isVerdict(r)) legBad(bot, route, from, i); if (badLegCells.size > 500) badLegCells.clear(); why = `${r ? r.why : 'no answer'} on the leg to ${move.fmt(w)} from ${move.fmt(world.feetPos(bot))}, ${world.dist3(w, bot.entity.position).toFixed(1)}b short`; break }
        done++; from = i
        if (mine.length) await shutBehind(bot, mine)
      }
      if (done === stops.length) { const r = await legWalk(from, route.length - 1); if (move.isVerdict(r)) legBad(bot, route, from, route.length - 1); if (mine.length) await shutBehind(bot, mine); if (r && r.ok) { legSaid(`legs ${stops.length + 1}/${stops.length + 1} to ${move.fmt(tgt)} (${route.length} cells${attempt ? ', re-planned ' + attempt + 'x: ' + missedLegs.join('; ') : ''}) in ${Math.round((Date.now() - tLegs) / 1000)}s`); return r } why = r ? r.why : 'no answer' }
      if (why === 'stopped') return { ok: false, why: 'stopped' }
      said = `legs ${done}/${stops.length + 1} to ${move.fmt(tgt)} (${route.length} cells, try ${attempt + 1}) - ${why}`
      missedLegs.push(`${done}/${stops.length + 1} legs of ${route.length} cells, ${why}`)
    }
    if (said) { walkerWhy = said; legSaid(said + ' - handed to the walker') }
    // (NO ROUTE IS AN ANSWER: a search made for this walk, not capped, with none to this very cell. The walker went all the same, 30s each, and got there once in
    //  8 since 2026-11-15 (a pillar's foot, three blocks laid) - outside stands in pits under the rim, a cluster's stand. The caller's next way at once.
    //  Only from ground that leads off the site (reach.open): a floor no walk leaves (island), or a trench under the rim with a cell or two past the box and no
    //  way on, is left by the walker's own dig and step, and its give-ups there are what calls the escape. A route whose legs failed stays the walker's; audit)
    else if (walkerWhy === NO_ROUTE && reachCurrent(bot) && !reach.island && reach.open && reach.at >= tCall) {
      const shy = [...badLegCells.values()].filter(t => Date.now() - t < 600000).length // (cells routed round after a failed leg: a "none" of theirs ends with their ten minutes)
      log('build', `no walk to ${move.fmt(tgt)} (${label || '-'}): ${NO_ROUTE} of ${reach.cells.size} cells from ${move.fmt(world.standCell(bot))}${shy ? `, ${shy} cells routed round after failed legs` : ''}`)
      return { ok: false, why: NO_ROUTE }
    }
  }
  // ONE WALKER: the site's walk goes through move.goTo with the site's own movements - its door crossing on a stall, its
  // waits for the reflexes, its give-up verdicts. The old runGoal + viaDoor fallback walked to a door chosen by distance
  // after every failure, whatever it was: 88 walks "to the door" in four days, 74 failed, 3227s; 58 of 83 crossings still
  // missed the goal (2026-10-02 analysis). The planner routes through doors itself now (movementsFor)
  void doors
  // SHUT IN OR PERCHED, BY THE WALK SEARCH'S OWN VERDICT, and the goal served by none of its cells: no walk gets there - the
  // place is the problem, not the goal. The walker's 30s went first, three of them, before the give-ups called the escape
  // (2026-10-07 11:33-11:35: enclosed in a cell of the site and perched ten up, four walker timeouts in a row, "the search has
  // no answer from here"). The escape at once - its own order, its finished-wall rule - and the walk again from wherever it
  // leaves us. An escape that could not act (waiting out the finished-wall rule) is asked again only when the place changes:
  // another stand, a block of the build changed, or survival turning urgent (move.escapeUrgent)
  // (ONLY A PROVEN PLACE: shut in - or perched on a pillar of OUR OWN (the descent's case); perched on a wall top or a walkway
  //  is the builder's own work stand, a handful of cells by design, and its pillar foot never "served": the escape tunnelled
  //  from a real work stand; audit. And one real walk from THIS stand failed first - noPath or stuck, never a timeout (progress
  //  was made): the walk model is stricter than the planner in places (the plate and fire rules), its "shut in" alone no
  //  proof the planner has no way; audit)
  const sk0 = key(world.standCell(bot))
  if (!opts0.afterEscape) {
    const sh = await shutHere(bot)
    if (sh && !shutServes(sh, goal) && (sh.kind === 'shut in' || onOurPillar(bot)) && (walkerFailed.get(sk0) === statusGen || (sh.fast && onOurPillar(bot)))) { // (`fast`: one cell, and the planner's own moves have no step off it either - no walk to try first)
      watchStatus(bot)
      const sk = sk0; const urgent = move.escapeUrgent(bot)
      if (shutEsc && shutEsc.k === sk && shutEsc.gen === statusGen && (shutEsc.urgent || !urgent)) return { ok: false, why: 'shut in' }
      log('build', `${sh.kind} at ${move.fmt(world.standCell(bot))} (${sh.kind === 'perched' ? `only ${sh.cells.size} cells I can walk` : `${sh.cells.size} cells I can walk, none outside the build`}) - the goal ${goal && goal.x != null ? move.fmt(goal) : goal && goal.pos ? move.fmt(goal.pos) : ''} is none of theirs: the escape, not the walker`)
      const out = await move.escapeUp(bot, { proven: `${sh.kind} by the walk search (${sh.cells.size} cells) and a walk from here failed` }).catch(() => false)
      if (out) { shutEsc = null; shutIn = null; reach = null; return goSite(bot, goal, label, Object.assign({}, opts0, { afterEscape: true })) }
      watchStatus(bot); shutEsc = { k: key(world.standCell(bot)), gen: statusGen, urgent: move.escapeUrgent(bot) }
      return { ok: false, why: 'shut in' }
    }
  }
  // (the walker's own towers are this step's pillar as much as pillarTo's: the step's descent takes the body back down
  //  them. Forgotten, a walk that towered 7 up on the castle's rim and then failed left the bot on the top, a drop all
  //  round, every walk after it stuck for 25 minutes, 2026-10-03 - the chop's own rule, gather.js tFell)
  const tWalk = Date.now()
  const rc = reach && reach.job === job && !reach.capped ? reach : null // (the search as it stood when the walk began: the outcome line's)
  if (shouldStop && shouldStop()) return { ok: false, why: 'stopped' }
  const r = await move.goTo(bot, goal, { timeoutMs: 30000, stuckMs: 8000, label: 'site ' + (label || ''), movements: () => siteMovements(bot, { place, dig }), shouldStop })
  // (THE WALKER'S OUTCOME, with why it walked: its failures were 43% of a day's build-step time (130 timeouts, 51 give-ups,
  //  2026-10-07) and its successes said nothing - no rate to judge it by. One line a walk; a step away is no walk to judge)
  if (r && !r.ok && /noPath|stuck/.test(r.why || '')) { watchStatus(bot); walkerFailed.set(sk0, statusGen); if (walkerFailed.size > 50) walkerFailed.delete(walkerFailed.keys().next().value) }
  // (and where a walk that ARRIVED ended, with the blocks it laid to get there: a cell the search called "none" and the
  //  walker reached is the search's model wrong - or the walker building its own way; the line tells the two apart)
  const laid = reflex.plannerPlacedSince(tWalk)
  if (walkerWhy !== 'a step away' && !(r && r.why === 'stopped')) { const g = goal && goal.x != null ? goal : null; log('build', `site walker (${label || '-'}): ${r && r.ok ? 'reached' : (r ? r.why : 'no answer')} in ${((Date.now() - tWalk) / 1000).toFixed(1)}s${g ? ` to ${move.fmt(g)} (${world.dist3(g, bot.entity.position).toFixed(1)}b off now, dy ${Math.floor(g.y != null ? g.y : bot.entity.position.y) - Math.floor(bot.entity.position.y)})` : ''}${r && r.ok ? ` [ended at ${move.fmt(world.standCell(bot))}, ${laid.length} laid, ${rc ? `${rc.cells.has(key(world.standCell(bot))) || rc.cells.has(key(world.feetPos(bot))) ? 'a cell of my walk' : 'no cell of my walk'} (the search ${Math.round((tWalk - rc.at) / 1000)}s old at the start)` : 'no search'}]` : ''} - walked because: ${walkerWhy}`) }
  for (const q of laid) if (!(job && job.index.has(key(q))) && !myPillar.some(c => c.x === q.x && c.y === q.y && c.z === q.z)) myPillar.push({ x: q.x, y: q.y, z: q.z })
  return r
}

// Obstructions we could not reach twice are left for the end (scaffold cleanup reaches from the
// finished walls) instead of stalling the whole site on a leaf 12 blocks up.
// (kept across restarts: each restart wiped it and the same two leaves were walked for twelve times in an evening, 410s, none
//  cleared, 2026-10-02 analysis)
const clearFails = mem.persistedMap('clearFails')
// (a REST, not for good: from the second miss 30 min, doubling to 12h, then tried again - the acacia logs holding a canopy
//  over the hub's own oak missed twice on 2026-10-04 under older code and were skipped for good; their 67 leaves never
//  decayed and the finish walked at them, 10 up, round after round, 2026-10-05. A bare number is an old entry: rested out)
const clearMiss = k => { const v = clearFails.get(k); return typeof v === 'number' ? { n: v, at: 0 } : (v || { n: 0, at: 0 }) }
function skippedObstruction (b) { const f = clearMiss(key(b.position)); return f.n >= 2 && Date.now() - f.at < Math.min(12 * 3600000, 30 * 60000 * Math.pow(2, f.n - 2)) }
function missedClear (p) { const k = key(p); clearFails.set(k, { n: clearMiss(k).n + 1, at: Date.now() }) }
// A TREE TOP LEFT FLOATING: a log whose trunk stands on nothing - its foot cut away with the band's clearing below - holds its
// canopy up for good (leaves decay only with no log within 6). Cleared whatever the band: the hub's acacias were cut to the
// floor's height and their tops hung over the market, operator 2026-10-04 ("random floating tree tops")
function floatingLog (bot, b) {
  let y = b.position.y - 1
  for (let i = 0; i < 24; i++, y--) { const u = world.at(bot, b.position.x, y, b.position.z); if (!u) return false; if (world.LOG_RE.test(u.name)) continue; return !world.isSolid(u) || world.LEAF_RE.test(u.name) }
  return false
}
// A FLOATING TOP JUST OUTSIDE THE BOX holds the site's leaves up as surely as one inside it: leaves decay only with no log
// within 6, and the acacia log at the box's edge kept 60 leaves over the hub's oak after the one inside came down,
// 2026-10-05. Looked for only within 6 of a natural leaf still on the site by its edge (never a whole ring: body first): a
// floating log outside the box with a natural leaf (never a placed one - persistent) against it - a tree's cut top, nobody's
// beam; someone else's place stays refused by the dig itself
function floatingTopsRound (bot, obs) {
  const { box } = job; const M = 6; const out = []; const seen = new Set()
  const natLeaf = b => !!b && world.LEAF_RE.test(b.name) && !(propsOf(b).persistent === true || propsOf(b).persistent === 'true')
  const inBox = (x, z) => x >= box.x1 && x <= box.x2 && z >= box.z1 && z <= box.z2
  // (a LIVING tree's branch stands on nothing too - an acacia's side limb: the whole piece of log, corner joins and all, has
  //  no log on the ground, or it is a tree and its leaves stay anyway; audit)
  const liveTree = b => {
    const q = [b.position]; const seen2 = new Set([key(b.position)])
    while (q.length && seen2.size < 64) {
      const lp = q.pop(); const under = world.at(bot, lp.x, lp.y - 1, lp.z)
      if (under && world.isSolid(under) && !world.LEAF_RE.test(under.name) && !world.LOG_RE.test(under.name)) return true
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const n = lp.offset(dx, dy, dz); const k2 = key(n); if (seen2.has(k2)) continue
        const nb = world.at(bot, n.x, n.y, n.z); if (nb && world.LOG_RE.test(nb.name)) { seen2.add(k2); q.push(n) }
      }
    }
    return seen2.size >= 64 // (a piece too big to walk: a tree)
  }
  const edge = obs.filter(b => natLeaf(b) && (b.position.x - box.x1 < M || box.x2 - b.position.x < M || b.position.z - box.z1 < M || box.z2 - b.position.z < M))
  for (const l of edge) {
    for (let y = l.position.y - M; y <= l.position.y + M; y++) for (let z = l.position.z - M; z <= l.position.z + M; z++) for (let x = l.position.x - M; x <= l.position.x + M; x++) {
      if (inBox(x, z)) continue
      const k = x + ',' + y + ',' + z; if (seen.has(k)) continue; seen.add(k)
      const b = world.at(bot, x, y, z)
      if (!b || !world.LOG_RE.test(b.name) || !floatingLog(bot, b)) continue
      if (ALL_FACES.some(([dx, dy, dz]) => natLeaf(world.at(bot, x + dx, y + dy, z + dz))) && !liveTree(b)) out.push(b)
    }
  }
  return out
}
function unskippedObstructions (bot, opts = {}) {
  // (one pass over the box, split: the band's and the floating tops above it - two passes doubled the body's cost; audit)
  const lim = opts.floatingLogs && Number.isFinite(opts.maxY)
  let o = obstructions(bot, lim ? {} : opts)
  if (lim) o = o.filter(b => b.position.y <= opts.maxY || (world.LOG_RE.test(b.name) && floatingLog(bot, b)))
  if (opts.floatingLogs && opts.finishing) o = o.concat(floatingTopsRound(bot, o)) // (the finish only: round a box ringed by forest the cubes add up; audit)
  return o.filter(b => !skippedObstruction(b))
}

// ONE TREE AFTER ANOTHER, the nearest next, each from its foot up: sorted by height alone, every layer went once round all the trees - six of them ten blocks apart, a walk and a tower a log,
// 19 logs in 187 s and the towers left standing, 2026-12-24. A tree: logs that touch, corners too
function treeByTree (logs, from) {
  const left = new Map(logs.map(b => [key(b.position), b])); const trees = []
  while (left.size) {
    const [k0, b0] = left.entries().next().value; left.delete(k0); const t = [b0]
    for (let i = 0; i < t.length; i++) { const p = t[i].position; for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) { const k = key({ x: p.x + dx, y: p.y + dy, z: p.z + dz }); const n = left.get(k); if (n) { left.delete(k); t.push(n) } } }
    trees.push(t.sort((a, b) => a.position.y - b.position.y))
  }
  const out = []; let at = from
  while (trees.length) { let bi = 0; let bd = Infinity; trees.forEach((t, i) => { const d = world.dist2(t[0].position, at); if (d < bd) { bd = d; bi = i } }); const t = trees.splice(bi, 1)[0]; const id = key(t[0].position); for (const b of t) { b.tree = id; out.push(b) } at = t[0].position }
  return out
}

async function clearSite (bot, { shouldStop, maxBlocks = 400, maxY = Infinity, finishing = false, leaves: takeLeaves = true } = {}) {
  // the snapshot of the untouched site comes first: after the first dig it can't be had any more
  if (!ensureSnapshot(bot)) return 0
  let cleared = 0
  for (let pass = 0; pass < 3; pass++) {
    const all = unskippedObstructions(bot, { maxY, floatingLogs: true, finishing })
    if (!all.length) break
    // trees first: cut the trunks and the leaves decay by themselves; leaves are dug by hand only
    // when they are still there well after the last trunk came down
    const logs = all.filter(b => world.LOG_RE.test(b.name))
    // a leaf only matters where a block goes (walking cuts through the rest; stragglers are tidied
    // when the build is finished)
    const leaves = all.filter(b => world.LEAF_RE.test(b.name) && (finishing || job.index.has(key(b.position))))
    const rest = all.filter(b => !world.LOG_RE.test(b.name) && !world.LEAF_RE.test(b.name))
    let obs
    if (logs.length) { obs = treeByTree(logs, bot.entity.position); mem.set('siteLogsAt', Date.now()) } else if (rest.length) obs = rest
    else if (!takeLeaves) return cleared
    else if (Date.now() - (mem.get().siteLogsAt || 0) > 4 * 60000) obs = leaves
    else { log('build', `${leaves.length} leaves left on the site - letting them decay`); return cleared }
    if (!obs.length) break
    log('build', `clearing ${obs.length} ${logs.length ? 'logs' : (rest.length ? 'blocks' : 'leftover leaves')} from the site (${all.length} obstructions in all): ${obs.slice(0, 6).map(b => `${b.name}@${key(b.position)}`).join(' ')}${obs.length > 6 ? ' ...' : ''}`)
    let tree = null
    for (const b of obs) {
      if (shouldStop && shouldStop()) return cleared
      if (cleared >= maxBlocks) return cleared
      await reflex.waitClear()
      if (b.tree !== tree) { if (tree != null && myPillar.length) await descendPillar(bot).catch(() => {}); tree = b.tree } // (the tree is through: down the tower it took, as a player comes down)
      const cur = world.at(bot, b.position.x, b.position.y, b.position.z)
      if (!cur || world.isAirish(cur) || world.isLiquidWater(cur)) continue
      if (!act.reach(bot, cur.position, 4.3)) {
        // (THE WALK MODEL FIRST: a stand within reach of it that the walk search reaches is walked to in legs (a GoalBlock);
        //  none there and it missed before, it is a miss with no walk - "site clear: timeout after 30s" three times a round,
        //  round after round, at targets no walk got to, 2026-10-06. Its first try still walks the planner's way (a tower may
        //  do it); the model no answer (capped, from home), the old walk)
        await walkReach(bot).catch(() => null)
        const st = reachStandFor(bot, cur.position)
        // (a leaf only: a log or block the walk search misses may still be towered to at its rest's end; audit)
        if (st === false && clearMiss(key(cur.position)).n >= 1 && world.LEAF_RE.test(cur.name)) { missedClear(cur.position); continue }
        // a leaf is taken only from where a walk gets us: towering up into a canopy for leaves put up more dirt
        // than the finish could take down (scaffold 148 -> 172 while "clearing 331 leftover leaves", 2026-09-23)
        const r = st ? await goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'clear', { place: false, shouldStop }) : await goSite(bot, new goals.GoalLookAtBlock(cur.position, bot.world, { reach: 4 }), 'clear', { place: !world.LEAF_RE.test(cur.name), shouldStop })
        if (r.why === 'stopped') return cleared
        if (!r.ok && !act.reach(bot, cur.position, 5)) { missedClear(cur.position); continue }
      }
      // (a wrong block in one of our cells is ours to take out; `own` lets it past the finished-block guard
      //  when it is the right material the wrong way round)
      if (await act.dig(bot, cur.position, { force: true, own: job.index.has(key(cur.position)), allowZones: ['build', 'base'], timeoutMs: 15000 })) { cleared++; clearFails.delete(key(cur.position)) } // (a cleared cell starts its count afresh; audit)
      else missedClear(cur.position)
      if (inv.freeSlots(bot) <= 1) await base().tossJunk(bot)
    }
    if (tree != null && myPillar.length) await descendPillar(bot).catch(() => {})
    await act.collectDrops(bot, { radius: 10, maxMs: 8000 })
  }
  if (cleared) surveyCache = null
  return cleared
}

// Other build jobs (the hut) register here so site movement never breaks their finished blocks.
const extraJobs = new Map()
function registerJob (name, j) { if (j) extraJobs.set(name, j); else extraJobs.delete(name) }
// THE BUILDS OF BEFORE, block for block as protected as the one in hand: with the next one begun, or none loaded, no rule knew the finished castle - 3360 cells of stone, logs, leaves and earth stood
// open to every gather, felling and walk (audit 405, 2026-12-25). Its cells are written down when its job is set, its footing's stand in memory; whatever stands in one is the build's, by whatever name
// (grass turns, copper ages). No list to read: every block over its floor
const within = (b, p) => p.x >= b.x1 && p.x <= b.x2 && p.y >= b.y1 && p.y <= b.y2 && p.z >= b.z1 && p.z <= b.z2
const meets = (a, b) => a.x1 <= b.x2 && a.x2 >= b.x1 && a.z1 <= b.z2 && a.z2 >= b.z1 && a.y1 <= b.y2 && a.y2 >= b.y1
const placeKey = p => `${p.name}@${p.origin.x},${p.origin.y},${p.origin.z}`
const builtFile = p => path.join(path.dirname(mem.FILE), `built-${String(p.name).replace(/[^A-Za-z0-9_-]/g, '_')}-${p.origin.x}_${p.origin.y}_${p.origin.z}.json`)
function noteBuilt (j) {
  // (and the ground a plant or a torch of it stands on, no cell itself: dug, it takes the plant along - the protector's own rule for the build in hand)
  const cells = [...new Set(j.cells.filter(c => !c.clear && !c.foundation).flatMap(c => c.sup ? [key(c), key(c.sup)] : [key(c)]))]
  try { fs.writeFileSync(builtFile(j) + '.tmp', JSON.stringify(cells)); fs.renameSync(builtFile(j) + '.tmp', builtFile(j)) } catch (e) { log('build', `the cells of ${j.name} not written down: ${e.message}`) }
}
function registerBuilt () {
  for (const k of [...extraJobs.keys()]) if (/^built /.test(k)) extraJobs.delete(k)
  const now = job ? placeKey(job) : null; const boxes = []
  for (const p of mem.get().buildPlaces || []) {
    if (!p.origin || placeKey(p) === now) continue
    // (built over: the ground of the next one, its box and all under it, is that one's to clear. The rest stays kept, cell by cell: one shared column had opened the whole castle to a tower set against it)
    const over = !!job && meets(p, job.box); const taken = q => over && q.x >= job.box.x1 && q.x <= job.box.x2 && q.z >= job.box.z1 && q.z <= job.box.z2 && q.y <= job.box.y2
    const index = new Map(); let all = false
    try { for (const k of JSON.parse(fs.readFileSync(builtFile(p), 'utf8'))) { const [x, y, z] = k.split(',').map(Number); if (!taken({ x, y, z })) index.set(k, { built: true }) } } catch (e) { all = true; log('build', `no list of the cells of ${p.name} (${e.message}) - all of it is kept`) }
    for (const c of (mem.get().foundationCells || {})[placeKey(p)] || []) if (!taken(c)) index.set(key(c), { built: true })
    const box = { x1: p.x1, y1: p.y1, z1: p.z1, x2: p.x2, y2: p.y2, z2: p.z2 }
    extraJobs.set('built ' + placeKey(p), { name: p.name, box, index, all, built: true, taken })
    if (!over) boxes.push({ x1: p.x1 - 1, y1: p.y1 - 1, z1: p.z1 - 1, x2: p.x2 + 1, y2: p.y2 + 3, z2: p.z2 + 1 }) // (the last of the zones: where the box in hand touches it, that one's zone rules)
  }
  move.setZones('built', boxes)
}
function allJobs () { const out = [...extraJobs.values()]; if (job) out.push(job); return out }
// A finished block of any build (the right material in its cell) is never broken: not by a walk, not by
// any dig (act.dig asks this). One exception for digs: the safehouse's door cell is opened and sealed
// every day (its seal block, a rehung door) - it stays protected from walks only.
function holeFaceAt (p) { return holeFaces.has(key(p)) } // (a waiting hole's last open face - the protector's own 'fill' rule; gather's survival tower asks it)
// WHAT A FOOTING STANDS ON: cobblestone on cobblestone up to a cell of it, whoever laid it. The scan took it for the ground and ends the footing on it; one such block was dug out from under the castle's
// north wall by a dig no log line names, the wall over it left hanging (2026-12-25). Cobblestone alone: earth and stone down there are the hill, and a body shut in under the build has to get out through them
function underFooting (j, p) {
  if (!j.box || p.y >= j.box.y1 || p.x < j.box.x1 - 1 || p.x > j.box.x2 + 1 || p.z < j.box.z1 - 1 || p.z > j.box.z2 + 1) return false
  for (let y = p.y + 1; y <= j.box.y1; y++) { const c = j.index.get(`${p.x},${y},${p.z}`); if (c && !c.clear) return true; const b = world.at(globalBot, p.x, y, p.z); if (!b || b.name !== 'cobblestone') return false }
  return false
}
move.setProtector((block, purpose) => {
  if (purpose === 'fill' && holeFaces.has(key(block.position))) return true // (a waiting hole's last open face: holeFaces)
  // (the garden's grass stair while it grows, as a finished block: its zone lies in the build's, and a walk that begins in there may dig in there - home from the roof straight through three of its steps, 2026-12-25)
  if (purpose !== 'fill' && grassway.holds(key(block.position))) return true
  for (const j of allJobs()) {
    const c = j.index.get(key(block.position))
    // (no list: the air in it is no block of it, and a climb out from inside puts its blocks there - a walk's are the zone's to refuse)
    if ((c && c.built) || (j.all && purpose !== 'fill' && within(j.box, block.position) && !j.taken(block.position))) return true
    // (THE GROUND A STANDING CELL RESTS ON, no cell itself: a plant, a carpet, a torch goes with it - the garden's grass under a rose bush was dug by a walk, 2026-12-24)
    if (!c && purpose !== 'fill' && j === job && globalBot) { const p = block.position; const u = p.y >= j.box.y1 - 1 && p.y <= j.box.y2 ? j.index.get(`${p.x},${p.y + 1},${p.z}`) : null; if (u && !u.clear && u.sup && u.sup.y === p.y && u.sup.x === p.x && u.sup.z === p.z) { const b = world.at(globalBot, u.x, u.y, u.z); if (b && partOk(u, b.name)) return true } }
    if (!c && purpose !== 'fill' && globalBot && block.name === 'cobblestone' && underFooting(j, block.position) && !(j === job && strayAt(globalBot, block.position))) return true // (my own scaffold up to a floor of the build in hand stays mine to take: refused, no teardown under a floor would end)
    if (!c || c.clear) continue
    // (a FILL never goes into a cell of the build, placed or not: the fill's target is air, and "finished" was never the
    //  question - dirt in a cell still waiting for its block is a block in the castle's way; audit 2026-09-28)
    // (but a FOUNDATION cell of filler - the rim wall, a hole's column - takes a filler block as its own: a tower up it is
    //  the fill itself. Refused, the climb out of a hole column under an open trapdoor found "no tower - a cell of the
    //  build" and the bot sat in the hollow, 2026-09-29. Not a soil top under a plant: that one wants dirt only)
    if (purpose === 'fill') { if (c.foundation && c.name === 'cobblestone') continue; return true }
    if (purpose === 'dig' && c.door && j !== job) continue
    if (partOk(c, block.name)) return true
    if (j === job && floorNowAt(c, block.name)) return true // (a floor for now: no walk's to dig, as a finished one; placeCell digs it as its own)
  }
  return false
})

// The item to place for a cell: its exact item, the preferred species, or any held stand-in.
function pickItem (bot, c, items = inv.items(bot)) {
  const want = c.item !== undefined ? c.item : c.name
  if (!want) return null
  const exact = items.find(i => i.name === want)
  if (exact) return exact
  if (c.prefer) for (const n of c.prefer) { const it = items.find(i => i.name === n); if (it) return it }
  const alt = c.item !== undefined ? c.itemAlt : c.alt
  return alt ? (items.find(i => alt.test(i.name)) || null) : null
}

// WHAT ONE BLOCK OF AN ITEM OPENS: item -> how many unfinished cells, itself and those stacked straight on it, wait on each of its cells on average
// (13 note blocks stood under 29 more cells: a trip for their redstone was weighed as 13, 2026-12-24). Asked once a round, one walk over the open cells
function cellsOpened (bot) {
  const out = {}; if (!job) return out
  const n = {}
  for (const c of job.cells) {
    if (c.clear || cellDone(bot, c) !== false) continue
    const it = stepItem(bot, c); if (!it) continue
    let k = 1; let p = c; for (let y = c.y + 1; y <= job.box.y2; y++) { const q = job.index.get(key({ x: c.x, y, z: c.z })); if (!q || q.clear || cellDone(bot, q) !== false || hangsFrom(bot, p, q)) break; k++; p = q } // (what hangs from the cell over it opens nothing: that one goes in first; audit)
    out[it] = (out[it] || 0) + k; n[it] = (n[it] || 0) + 1
  }
  for (const it in out) out[it] /= n[it]
  return out
}
// A support block for a cell that has nothing to be clicked against. In mid-air a single filler has
// nothing to attach to either (an x-axis log in a wall needs a neighbour on its x side, where there is
// only air): stand a thin pillar up from the ground to it. Every block is scaffold: the snapshot diff
// finds it at the end (mem.scaffold is only a hint).
// (placeSupport's refusal and its pillar's column, each ONE reading - the placing's and supportableNow's)
// (hung: the cell of what hangs from the cell being placed - propCell: refused as a waiting hole's last face still, not as a cell of the build)
function supportRefused (bot, p, hung = false) { const b = world.at(bot, p.x, p.y, p.z); return (!!b && (hung ? holeFaces.has(key(p)) || holdAround.has(key(p)) || move.inForeign(p) : move.isProtected(b, 'fill'))) || walkProtected(p) }
// A BLOCK TO HANG THE SUPPORT ON - a neighbour act.place clicks for it (act.refUsable: solid, a face, not a block that is used
// when clicked - placeSupport's click goes out without useRefs). Read as "any solid neighbour", a trapdoor beside the support's
// cell (closed or open: solid by the data) made the cell ready every pick; walked to, then "nothing solid to place against" -
// three cells in a minute at the castle's upper floors, 2026-11-14 23:17. ONE reading: supportableNow's and placeSupport's
function supportHangs (bot, sp) { return ALL_FACES.some(([dx, dy, dz]) => act.refUsable(world.at(bot, sp.x + dx, sp.y + dy, sp.z + dz))) }
// the column a support at sp stands on - sp and the open cells under it down to solid ground; null with no ground within
// 30, an unloaded cell, a cell of the build in it (that goes in first) or a refused one (all or none: never half a pillar)
function supportColumn (bot, sp, j) {
  const column = [sp]
  let grounded = false
  for (let y = sp.y - 1; y > sp.y - 30; y--) {
    const b = world.at(bot, sp.x, y, sp.z)
    if (!b) return null
    // (ground the column's first block is clicked onto - supportHangs' reading: a trapdoor, a chest is solid and no ground)
    if (world.isSolid(b)) { if (!act.refUsable(b)) return null; grounded = true; break }
    if (j.index.has(key({ x: sp.x, y, z: sp.z }))) return null
    column.unshift({ x: sp.x, y, z: sp.z })
  }
  if (!grounded) return null
  if (column.some(p => supportRefused(bot, p))) return null
  return column
}
let propLaid = [] // (the blocks the last placeSupport put in, bottom first: placeCell takes them back - takeProps)
// THE FILLER FOR ONE BLOCK OF OURS: what the build does not claim first, the most of it (ringFiller - the ways' and rings' rule); all of it claimed, any - but never the
// last block of `not`, the cell's own. The first in the pack it was: the one coarse_dirt fetched for a cell went in as a cobblestone's stand-in, the cell had "no block for
// it in hand", and the next round fetched one more - 9 of the 29 such misses, coarse dirt standing round the castle's top with its cells still open, 2026-12-23; audit
function fillerFor (bot, not = null) {
  const free = ringFiller(bot)[0]; const all = inv.items(bot).filter(i => FILLER_ITEMS.test(i.name))
  return (free && all.find(i => i.name === free.n)) || all.find(i => i.name !== not || inv.count(bot, i.name) > 1) || null
}
async function placeSupport (bot, sp, j, { noPillar = false, not = null, hung = false } = {}) {
  propLaid = []
  const fillerName = () => { const f = fillerFor(bot, not); return f && f.name }
  if (!fillerName()) return false
  // (wet: the cell held water when the block went in - it holds that water back now, and is never taken out again: takeProps)
  const wetAt = p => { const b = world.at(bot, p.x, p.y, p.z); return !!b && world.isWaterBlock(b) }
  const record = (p, wet) => { supportsLaid++; propLaid.push({ x: p.x, y: p.y, z: p.z, wet: !!wet }); mem.update(m => { m.scaffold = m.scaffold || []; m.scaffold.push({ x: p.x, y: p.y, z: p.z }) }) }
  // (a support is a fill: never into a cell of the build nor a waiting hole's last open face - the protector's one
  //  question; act.place does not ask it, it places the build's own cells; audit)
  // (and never in the finished build's walking space - the support itself nor any block of its pillar: a support pillar stood
  //  on the castle's ladder top - cobblestone in its three cells, three ledger entries in a row, the ladder to the upper
  //  floor capped for a day, 2026-10-07; only the support cell was asked, by its caller)
  if (supportRefused(bot, sp, hung)) return false
  // 1) straight on: any solid neighbour of the support cell will do (usually the wall we are building)
  if (supportHangs(bot, sp)) {
    const wet = wetAt(sp); wayHeld = null
    if (await act.place(bot, sp, fillerName(), { allowZones: ['build', 'base'], mayWalk: offWayWalk })) { record(sp, wet); return true }
    if (wayHeld) return false // (refused for my way: no pillar from below either - its foot is a walk off the way; audit 128)
  }
  // (never for a HOLE's cell: over a cave a side support has nothing under it either, and the pillar would be built from the
  //  cave floor 20+ down, walked to in the dark and torn down there after; audit 2026-10-04)
  if (noPillar) return false
  // 2) nothing to hang it on: a thin pillar up from whatever is below, however far that is (a fixed cap left
  //    the upper logs with no support at all). 30 is only a guard against building into open void.
  const column = supportColumn(bot, sp, j) // (a build cell below goes in first; all or none: never half a pillar)
  if (!column) return false
  for (const p of column) {
    const cur = world.at(bot, p.x, p.y, p.z)
    if (cur && world.isSolid(cur)) continue
    const n = fillerName()
    if (!n) return false
    const wet = wetAt(p)
    if (!await act.place(bot, p, n, { allowZones: ['build', 'base'], mayWalk: offWayWalk, faceHint: [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] })) return false
    record(p, wet)
  }
  return true
}

// Can this plan be clicked now (a solid, clickable block where it says)?
// (an attached thing may click a block that does something when clicked - sneaking: a candle on a fence gate, a pot on a
//  trapdoor have no other face)
// (a face of a block that is USED when clicked - a chest, a furnace, a door - is a face to place against whenever the click
//  goes out sneaking, as a player sneak-clicks it: every cell but a door and a chest's pair. Only attached cells had it:
//  31 floor trapdoors beside the castle's chests were "none clickable" for days, the band held at y119, 2026-09-29)
function sneaksFor (c) { return !/_door$/.test(c.name) && !pairs(c) }
function refOk (bot, c, p) {
  const nb = world.at(bot, c.x + p.off[0], c.y + p.off[1], c.z + p.off[2])
  // (a pour never against a waterloggable block - the bucket fills that block, not the cell (act.pour): unusable here too, so
  //  the temporary support goes in where none is - the well's top water cell, walls on all four sides, poured from the
  //  underside of a block set over it; 2026-10-04)
  if (c.pour && nb) { try { if (Object.prototype.hasOwnProperty.call(nb.getProperties() || {}, 'waterlogged')) return false } catch {} }
  if (act.carpetBed(c.name, p.off, nb)) return true // (over its string or a sign, no solid face: that is clicked; 2026-10-04)
  return act.refUsable(nb, !!c.attach || sneaksFor(c), p.off[1] === 0 ? c.name : '') && !slabMerges(c, nb, p)
}
// A click that the server spends on the CLICKED slab: a slab of the same kind takes a second half when its open half is
// clicked (vanilla SlabBlock.canBeReplaced: a bottom slab clicked on its top, or high on a side; a top slab on its
// underside, or low) - the neighbour turned double and our own cell stayed air: the smooth stone slab at the stalls,
// dug and "failed" for an hour, 2026-10-03 (audit)
function slabMerges (c, nb, p) {
  if (!nb || nb.name !== c.name || !/_slab$/.test(c.name)) return false
  let t = null; try { t = nb.getProperties().type } catch {}
  const side = p.off[1] === 0; const cy = p.cy != null ? p.cy : 0.5
  if (t === 'bottom') return p.off[1] === -1 || (side && cy > 0.5)
  if (t === 'top') return p.off[1] === 1 || (side && cy <= 0.5) // (vanilla: clickY - y > 0.5 is the top half; 0.5 itself is low)
  return false
}
function stateOf (b) { try { const p = b.getProperties(); const s = KEY_PROPS.filter(k => p[k] != null).map(k => `${k}=${p[k]}`).join(','); return b.name + (s ? `[${s}]` : '') } catch { return b.name } }

// UP TO A HIGH CELL THE WAY A BUILDER DOES: stand on the floor beside it and pillar straight up by jump-placing, no
// search. The planner, asked to get near a nave pillar top 8 over the floor, climbed the side wall 15 blocks off, might
// not bridge back over the drop, and timed out - every y127-128 cell of the arcade "unreachable" (2026-09-27). The
// pillar is scaffold: the site clearing and the scaffold teardown take it down.
// Standing columns to pillar up from, nearest first: clear air (no build cell) from the ground up past the cell's height,
// within 3 of the cell so its top reaches it (only the eight beside it: the rose window's ring filled all eight with
// its own cells, "no pillar up to it", 2026-09-27).
// (rej: { reason: count } - why each column round the cell was no foot, for the stand-plan line; never changes the answer)
// THE TALLEST TOWER OF OURS THE BODY CLIMBS - a pillar's (here) and a lift's (ring.js towerFoot): one bound
const TOWER_MAX = 16
// (off: a list - the feet refused for being off my walk alone go in it, each with its station: the lift's targets, liftTargets)
function feetFor (bot, c, rej = null, off = null) {
  // (no build set - the hut's cells come through placeCell too, hut.buildHut: read off a job that is not there, every hut
  //  cell out of reach threw "reading 'box' of null" and the safehouse was never built on a start with no build given)
  if (!job) return []
  const me = bot.entity.position; const byRoute = reachFromHere(bot)
  const out = []
  const no = r => { if (rej) rej[r] = (rej[r] || 0) + 1 }
  // THE STATION, NOT THE CELL'S HEIGHT (S1, 2026-11-15): the tower rose to c.y - 1 whatever it was for, so its column had to
  // be free of the build from the ground to over the cell - and a castle's upper cells have their own walls, floors and
  // vaults in every column round them: 324 "stand plan ... none" in two hours for cells at y127-145, 2079 columns refused
  // for "a build cell at the cell's height" and 4035 for "a build cell below" (2026-11-15 10:00-12:00). A builder stops the
  // tower where the cell is in arm's reach with a face of it to click toward him: the LOWEST such top. Only the tower's own
  // blocks and the body's two cells must be no cell of the build (a body in an unbuilt cell is picked as that cell's place
  // and refused - its own miss, the licence to cover; audit F70-1); the jump's headroom over the head need only be open now
  // (each usable face - the normal out of the clicked block into the cell - and its centre; none usable now (a cell that
  //  takes a temporary support) keeps the old top: the support's own face is not known yet)
  const faces = plansFor(c).filter(pl => refOk(bot, c, pl)).map(pl => ({ n: pl.off.map(v => -v), f: [c.x + 0.5 + pl.off[0] * 0.5, c.y + 0.5 + pl.off[1] * 0.5, c.z + 0.5 + pl.off[2] * 0.5] }))
  const station = (x, z, lo) => {
    if (!faces.length) return c.y - 1
    for (let t = lo; t <= c.y - 1; t++) {
      const e = [x + 0.5, t + EYE, z + 0.5]
      if ((e[0] - c.x - 0.5) ** 2 + (e[1] - c.y - 0.5) ** 2 + (e[2] - c.z - 0.5) ** 2 > REACH * REACH) continue
      if (faces.some(q => (e[0] - q.f[0]) * q.n[0] + (e[1] - q.f[1]) * q.n[1] + (e[2] - q.f[2]) * q.n[2] > 0.05)) return t
    }
    return null
  }
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    if ((!dx && !dz) || Math.hypot(dx, dz) > 3.2) continue
    const x = c.x + dx; const z = c.z + dz
    const gy = world.groundY(bot, x, z, c.y - 1)
    if (gy == null) { no('no ground within 16'); continue }
    // (never under the plaza's floor - a gap in it showed the slope 4 below; nor on top of an old scaffold pillar a
    //  walk can't get up onto - the columns tried before were full of their own dirt, 2026-09-27)
    // (the hollow - move.underFloorAt, the foot's feet cell: the open slope inside the box below the base is open ground)
    if (move.underFloorAt({ x, y: gy + 1, z })) { no('under the floor'); continue }
    const g = world.at(bot, x, gy, z)
    // (and never on a floor lower than a whole block - a bottom slab, a carpet, farmland (a stair's top step is whole): the feet stand in its own cell and the tower aims there; the jump from a slab peaks under the
    //  top of the block the tower needs - feet at 119.5 reach 120.75, the block wants 121 - so the first block never goes in;
    //  "towered ... to y119 (cell y119 cobblestone_slab)", 2026-10-03)
    if (g && g.shapes && g.shapes.length && Math.max(...g.shapes.map(sh => sh[4])) < 0.99) { no('a low floor'); continue }
    if (g && gy > job.box.y1 && !job.index.has(key({ x, y: gy, z })) && /^(dirt|cobblestone|andesite|diorite|tuff|coarse_dirt)$/.test(g.name)) { no('an old filler pillar'); continue }
    const top = station(x, z, gy + 1)
    if (top == null) { no('no station there sees a face of it'); continue }
    if (top - 1 - gy > TOWER_MAX) { no('no ground within 16'); continue }
    let clear = true; let why = ''
    for (let y = gy + 1; y <= top + 2 && clear; y++) { const b = world.at(bot, x, y, z); if (y < top + 2 && job.index.has(key({ x, y, z }))) { clear = false; why = y < top ? 'a build cell under the station' : 'a build cell where I would stand' } else if (!b || !world.isAirish(b)) { clear = false; why = 'a block in the column' } }
    if (!clear) { no(why); continue }
    // (the tower's own blocks - the foot's column up to under the station - never in the finished build's walking space:
    //  designwalk.js)
    { let prot = false; for (let y = gy + 1; y <= top - 1 && !prot; y++) if (walkProtected({ x, y, z })) prot = true; if (prot) { no('the castle\'s own walking space'); continue } }
    // (on the floor or the ground, not up on a ledge of the build: the walk to a window ledge at y128 stuck every time)
    const raised = gy > job.box.y1 ? 25 : 0
    // (and below the build's floor, off its rim, last: the slope under the south rim - feet at y112-115 for a y125 cell -
    //  is a drop the walker refuses and a climb back the walk model misjudges; three 30s walks a cell, the tower 11 high
    //  if it ever got there, 2026-10-03. A foot at the floor's level wins when there is one)
    const sunk = gy < job.box.y1 - 1 ? (job.box.y1 - 1 - gy) * 6 : 0
    // (and a foot no walk gets to - an upper floor nothing climbs to yet: 24 pillar feet so, each a stuck walk; walkReach)
    if (!canWalkTo(bot, { x, y: gy + 1, z })) { no('off my walk'); if (off) off.push({ x, y: gy + 1, z, top }); continue }
    // (the way there BY THE ROUTE when the search began where I stand - reachFromHere, as reachStandFor and clusterStand: by the
    //  straight line a raised foot 200 route cells round beat one 10 cells along my floor once the long way was walked; audit)
    const dr = byRoute ? reach.depth.get(x + ',' + (gy + 1) + ',' + z) : null
    // (a block of tower is a jump and a dig back down: the shorter of two feet at the same walk, by half a cell a block)
    out.push({ x, y: gy + 1, z, top, d: (dr != null ? dr : Math.hypot(x + 0.5 - me.x, gy + 1 - me.y, z + 0.5 - me.z)) + Math.hypot(dx, dz) + raised + sunk + (top - gy - 1) * 0.5 })
  }
  return out.sort((a, b) => a.d - b.d)
}
// THE CELLS I CAN WALK TO from where I stand (no dig, no place - the walk model, ladders climbed), over the site and a margin
// round it: ONE search, sliced (the event loop back every 8ms - a search per candidate stand froze the body 5-9s at a time,
// 2026-10-02), kept while I stand inside it and for 30s. A stand, a pillar's foot, is reachable when it is in the set - the
// way IN from where I am, never the way out (a stand on an upper floor dropped through a stairwell and read "out": 39 of 83
// cluster-stand misses; 24 pillar feet on floors nothing climbs to - 2026-10-02 analysis). Capped: unknown, as before
let reach = null
// The end of a leg along `cells`: how far is the way LEFT along them (from the nearest of them), not the straight line
function routeGoal (cells) {
  const e = cells[cells.length - 1]; const g = new goals.GoalBlock(e.x, e.y, e.z)
  // (from the NEAREST cell, not the least sum over all: under a floor the route comes back over, the sum took the cell overhead, sixty
  //  steps on - no progress for 20 cells and more on 17,221 of 47,146 long routes of the site, "stuck" on a good walk; audit)
  g.heuristic = n => { let near = Infinity; let j = 0; for (let i = 0; i < cells.length; i++) { const c = cells[i]; const d = Math.abs(c.x - n.x) + Math.abs(c.z - n.z) + Math.abs(c.y - n.y); if (d < near) { near = d; j = i } } return near + cells.length - 1 - j }
  return g
}
// ... and the planner kept beside them: a cell round the route, two up and down (a stair, a ladder); past it no step at all
// (me: the body's cell - knocked off the route by a fight, the cells between it and the route are open too, or every step costs 101
//  and the walk is "noPath" where it stands; audit)
function inTube (m, cells, me) {
  const near = new Set(); for (const c of cells) for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = -2; dy <= 2; dy++) near.add(key({ x: c.x + dx, y: c.y + dy, z: c.z + dz }))
  let off = Infinity; for (const c of cells) off = Math.min(off, Math.max(Math.abs(c.x - me.x), Math.abs(c.y - me.y), Math.abs(c.z - me.z)))
  if (off > 1 && off <= 12) { const r = off + 1; for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) for (let dy = -r; dy <= r + 1; dy++) near.add(key({ x: me.x + dx, y: me.y + dy, z: me.z + dz })) }
  m.exclusionAreasStep.push(b => !b || !b.position || near.has(key(b.position)) ? 0 : 101)
  return m
}
// WHAT A FAILED LEG MARKS (route[from..to]): the step the body could not make - the route cell after the nearest it got to, the body
// really there, never a door's - and the leg's end when it stood close by. An end sixty cells on is no worse for it
function legBad (bot, route, from, to) {
  const fp = world.feetPos(bot); let j = from; for (let k = from; k <= to; k++) if (world.dist3(route[k], fp) < world.dist3(route[j], fp)) j = k
  const n = j < to ? route[j + 1] : null; const b = n && world.at(bot, n.x, n.y, n.z)
  if (world.dist3(route[j], fp) > 1.5) return // (off the route: a fight's doing, no word on any of its cells; audit)
  if (n && !(b && /_door$|_fence_gate$/.test(b.name))) badLegCells.set(key(n), Date.now())
  if (to < route.length - 1 && world.dist3(route[to], fp) <= 5) badLegCells.set(key(route[to]), Date.now())
}
const badLegCells = new Map() // cell key -> when a site leg to it failed: the walk model's mismatch with the body (walkReach routes round)
const REACH_MARGIN = 10; const REACH_CAP = 15000
// (THE SITE'S GROUND - the walk search's area, the box and REACH_MARGIN round it: one test, walkReach's and the step's own walk onto it)
function onSiteGround (q) { const b = job && job.box; return !!b && q.x >= b.x1 - REACH_MARGIN && q.x <= b.x2 + REACH_MARGIN && q.z >= b.z1 - REACH_MARGIN && q.z <= b.z2 + REACH_MARGIN }
const DEAR_STEP = 50 // (a step the planner takes only with no other way: a trap's 50, under the build's 60; a campfire's side 30 is a cost)
// ONTO THE SITE'S GROUND: a plain walk to the nearest of it - the walk search starts nowhere else, and home lies past it. One rule for all who ask
// the search: the step, the strays' round
// (THE SITE'S GROUND IS GROUND WITH A WALK TO THE BUILD: up from the cactus the body stopped in a dip of the hillside, inside the margin and open only to the side it had come from.
//  The search there found a handful of cells and gave no answer, and the day's teardown took 87 of 870, 2026-12-24 10:49. Asked of the walk model: on from `c` inside the margin
//  till a column of the box. 'build', 'out' (only past the margin), 'shut' (neither: a pillar's top, a closed room - the walker's and the escape's), null: no stand there)
async function groundLeads (W, c, seen) {
  const b = job.box; if (!W.st(c.x, c.y, c.z)) return null
  const q = [c]; seen.add(key(c)); let out = false; let slice = Date.now()
  for (let i = 0; i < q.length; i++) {
    const p = q[i]; if (p.x >= b.x1 && p.x <= b.x2 && p.z >= b.z1 && p.z <= b.z2) return 'build'
    if (!onSiteGround(p)) { out = true; continue }
    if (Date.now() - slice > 8) { await new Promise(r => setImmediate(r)); slice = Date.now() }
    for (const n of W.next(p)) { const k = key(n); if (!seen.has(k)) { seen.add(k); q.push(n) } }
  }
  return out ? 'out' : 'shut'
}
// THE WALK ITSELF, from where I stand to a column of the box: its first cells inside the margin for good are where to go. A stand that leads to the build is not one I can get to:
// a treetop and a ledge step down to it, and one start in ten round home was sent up to such a one; audit
const WAY_CAP = 8000 // (cells)
async function siteWay (W, f) {
  const b = job.box; if (!W.st(f.x, f.y, f.z)) return null
  const q = [f]; const from = new Map([[key(f), null]]); let slice = Date.now()
  for (let i = 0; i < q.length && q.length < WAY_CAP; i++) {
    const p = q[i]
    if (p.x >= b.x1 && p.x <= b.x2 && p.z >= b.z1 && p.z <= b.z2) {
      let e = p; let e1 = p; let e2 = p // (two steps in from the edge: the walk may end one short)
      for (let c = p; c && onSiteGround(c); c = from.get(key(c))) { e2 = e1; e1 = e; e = c }
      return e2
    }
    if (Date.now() - slice > 8) { await new Promise(r => setImmediate(r)); slice = Date.now() }
    for (const n of W.next(p)) { const k = key(n); if (!from.has(k)) { from.set(k, p); q.push(n) } }
  }
  return null
}
// the nearest stand inside the margin with a walk to the build, where no walk from here was found; null: none
// (NEVER ONE INSIDE THE ROCK, move.buried's rule, travel goes to none: from the lake 56 under the site the heights nearest mine were the caves below it, and the walk was refused at its start,
//  2026-12-25. What lies under a buried stand is buried too)
async function siteEdge (bot, W, f, seen) {
  const b = job.box; const cols = []; let slice = Date.now()
  for (let x = b.x1 - REACH_MARGIN + 1; x < b.x2 + REACH_MARGIN; x++) for (let z = b.z1 - REACH_MARGIN + 1; z < b.z2 + REACH_MARGIN; z++) if (x < b.x1 || x > b.x2 || z < b.z1 || z > b.z2) cols.push({ x, z, d: Math.abs(x - f.x) + Math.abs(z - f.z) })
  cols.sort((p, q) => p.d - q.d)
  for (const c of cols) {
    if (Date.now() - slice > 8) { await new Promise(r => setImmediate(r)); slice = Date.now() }
    // (the height nearest mine first: from the top down it was the tree over the ground)
    let rock = -Infinity
    for (let i = 0; i < 24; i++) {
      const y = f.y + (i % 2 ? (i + 1) / 2 : -i / 2)
      if (y <= rock || !W.st(c.x, y, c.z) || seen.has(key({ x: c.x, y, z: c.z }))) continue
      if (move.buried(bot, { x: c.x, y, z: c.z })) { rock = y; continue }
      if (await groundLeads(W, { x: c.x, y, z: c.z }, seen) === 'build') return { x: c.x, y, z: c.z }
    }
  }
  return null
}
const siteWalk = bot => rooms.walkModel(roomWorld(bot), () => false, { opens: true, avoid: (x, y, z) => move.underFloorAt({ x, y, z }) })
async function ontoSite (bot, shouldStop) {
  if (!job || reachCurrent(bot)) return true
  // (MY OWN DOOR STEP FIRST, blocked for the night: with it shut no walk leads anywhere from indoors, and the nearest stand "with a walk to the build" was the house's own roof - the walk's first act
  //  opened the step, and then it went up there all the same: 48 to 74 s of most finishing rounds, 2026-12-25)
  if (world.phase(bot) === 'day' && move.insideHut(world.feetPos(bot)) && !(shouldStop && shouldStop())) await require('./hut').unsealDoor(bot).catch(e => log('build', `the door step: ${e.message}`))
  const f = world.standCell(bot)
  const b = job.box; if (f.x >= b.x1 && f.x <= b.x2 && f.z >= b.z1 && f.z <= b.z2) return true
  const W = siteWalk(bot); const seen = new Set()
  if (onSiteGround(f) && await groundLeads(W, f, seen) !== 'out') return true
  return toSiteEdge(bot, W, f, seen, shouldStop)
}
async function toSiteEdge (bot, W, f, seen, shouldStop) {
  const b = job.box; const edge = await siteWay(W, f) || await siteEdge(bot, W, f, seen); const m = REACH_MARGIN - 2
  const tgt = edge || { x: Math.min(b.x2 + m, Math.max(b.x1 - m, f.x)), y: f.y, z: Math.min(b.z2 + m, Math.max(b.z1 - m, f.z)) }
  const r = await move.travel(bot, tgt, { range: edge ? 1 : 2, anyY: !edge, label: 'onto the site', maxMs: 60000, shouldStop: shouldStop || undefined }).catch(() => null)
  log('build', `off the site's ground at ${move.fmt(f)} (the walk search starts only on it): ${r && r.ok ? 'walked onto it, at ' + move.fmt(world.standCell(bot)) : `could not walk onto it (${r ? r.why : 'no answer'}) - the walker from here, as before`}`)
  return onSiteGround(world.standCell(bot))
}
async function walkReach (bot) {
  if (!job || !bot.entity) return null
  // (from THE PLANNER'S START - world.standCell: on a lantern, a slab, a carpet the feet are inside the floor's own cell and
  //  the planner starts a cell up; the walk model's stands are the planner's nodes, so its search starts where the planner's)
  const f = world.standCell(bot)
  const here = r => [0, -1, 1].some(dy => r.cells.has(key({ x: f.x, y: f.y + dy, z: f.z }))) || key(r.from) === key(f)
  if (reach && reach.job === job && Date.now() - reach.at < 30000 && here(reach)) return reach
  // (every block read once a search: blockAt works out the light each call, and each cell is read from four sides)
  const rw = roomWorld(bot); const atM = new Map(); const stM = new Map()
  const at0 = rw.at; const st0 = rw.standable
  rw.at = (x, y, z) => { const k = x + ',' + y + ',' + z; let v = atM.get(k); if (v === undefined) { v = at0(x, y, z) || null; atM.set(k, v) } return v }
  rw.standable = (x, y, z) => { const k = x + ',' + y + ',' + z; let v = stM.get(k); if (v === undefined) { v = st0(x, y, z); stM.set(k, v) } return v }
  // (a cell a leg could not reach, lately: the model says walkable, the body did not get there - routed round for 10 min)
  // (and a cell THE LEGS' OWN PLANNER prices out - the steps it takes only with no other way: under the build's floor (60), a
  //  remembered trap or fall (50-60), a refused door, the pen, a head under water. Walked by the search at one step a cell, a
  //  leg's end went under the castle's floor at its west rim, the planner would not go in: a 213-cell route and a timeout
  //  2.3b short, 2026-10-06. Asked of the legs' movements themselves - one set of rules, the walker's)
  const mv = move.movementsFor(bot, { dig: false, place: false, sprint: false }); const dearM = new Map()
  const stepCost = (x, y, z) => { const k = x + ',' + y + ',' + z; let v = dearM.get(k); if (v === undefined) { v = 0; try { const bk = mv.getBlock({ x, y, z }, 0, 0, 0); if (bk && bk.position) v = mv.exclusionStep(bk) } catch {} dearM.set(k, v) } return v }
  // (dear: the planner's last resort - 50 to 99; 100 and over it never enters at all - mineflayer-pathfinder drops a move
  //  costing over 100 (a refused node, a head under water, a sum of rules): impassable here as for it; audit)
  const dear = (x, y, z) => { const c0 = stepCost(x, y, z); return c0 >= DEAR_STEP && c0 < 100 }
  // (a move of the legs' planner out of p - walked, never dug nor placed: a dead end's other half, rooms.deadEnd)
  const plannerExits = p => { try { return mv.getNeighbors({ x: p.x, y: p.y, z: p.z, remainingBlocks: 0 }).some(m => (m.x !== p.x || m.y !== p.y || m.z !== p.z) && m.cost <= 100 && !(m.toBreak && m.toBreak.length) && !(m.toPlace && m.toPlace.length)) } catch { return true } }
  // (a cell a leg could not reach, lately: the model says walkable, the body did not get there - routed round for 10 min.
  //  AVOIDED, never solid: passed as a closed cell it was a floor for the cell over it - a search standing on air)
  // (DEAR IS NOT SHUT: the planner walks a dear cell when there is no other way - so the search reaches it too, in a second
  //  tier after every cheap cell (the route to a cheap cell never runs through one). Avoided outright, a trap remembered in the
  //  south courtyard's way in read the whole courtyard as a closed compartment: 35 acacia leaves, two fence gates, a stone and
  //  a trapdoor "wait for a way in", the band anchored round them at y119-126, 2026-10-07. Only a leg the body really failed
  //  is avoided)
  // (and UNDER THE BUILD - the footprint below its base - is never a way IN: the planner's "under the build" price is a cost
  //  so a walk that starts down there can leave, never a road. In the dear tier it was one: the south strip's pocket behind a
  //  door, closed but for a 2-deep pit into the hollow under the floor, read as reachable through the hollow; the bot went in
  //  that way and stuck walk after walk, broke out, a trap, twice an hour, 2026-10-07. From under the floor: the way out)
  // (ONE READING OF "THE HOLLOW" - move.underFloorAt: this search's start, its avoid, the planner's price and the
  //  escape's rule. The planner's prices read the whole footprint below the base and were a ban where they met (100) -
  //  this search's own rule below was not the only one shutting the open ground; 2026-11-14 22:15. One price since
  //  2026-11-15, a cost and never a ban: this search still keeps the hollow as no way IN)
  const fb = world.feetPos(bot)
  const startUnder = move.underFloorAt(fb)
  // (UNDER THE FLOOR, NOT UNDER THE BOX: the hollow is where the build's base floor goes over the ground - a cell of the
  //  blueprint at the base layer or the one over it in that column. Read as the whole footprint below the base, the open
  //  ground beside the walls inside the box's corners - the terrain a block lower than the base along the north face, the way
  //  round to the west door - was "the hollow" too: from home the search stopped at the castle's own doorstep, 2438 cells
  //  none over y125, and every cell of the upper floors read "no stand in my walk" - pillars, rings, strays and the walker
  //  for stands the castle's stairs and ladder lead to (4326 cells and all three floors with the open ground walked, the site
  //  as it stood 2026-11-14 20:38; five minutes of a round with nothing placed, 20:33-20:38). The real hollow stays shut)
  const avoid = (x, y, z) => { const t = badLegCells.get(x + ',' + y + ',' + z); return (!!t && Date.now() - t < 600000) || stepCost(x, y, z) >= 100 || (!startUnder && move.underFloorAt({ x, y, z })) }
  const W = rooms.walkModel(rw, () => false, { opens: true, avoid }); const b = job.box
  // THE WATER THE LEGS' PLANNER WADES IS A WAY: the walk model stands on floors only - a pond a block deep across the short
  // way is a wall to it, and the search went round: from home to the upper floor 203 cells where the planner that walks the
  // legs takes 70 moves through the pond west of the castle (99 by this search with the wade), a teardown stand 7 blocks off
  // 195 cells round and 61 across - legs of 214, 218 and 228 cells, 67-73s each, the first walk of every round, 2026-11-14.
  // A WET cell - water at the feet, room for the head - is a cell of the walk, by THE PLANNER'S OWN MOVES and nothing else:
  // into one from a floor beside it, on through the water, out onto a stand of the model (straight steps and the column, no
  // dig, no place, cost <= 100 - deadEnd's and plannerNext's rule; a head under water it prices out, the avoid as for every
  // cell). A WAY, NEVER A STAND: the set answers "a stand I can walk to" to its readers by membership alone (reachStandFor,
  // standWalk, the ring's stand) - and by the least depth, which a wet cell on the short way has - so the wet cells are
  // walked by the search and its one-way test (cells, parent, depth, back) and taken out of the set after them: the routes
  // run through the water, no stand, no leg's end (goSite stops its legs on plain floor) and no "here" is ever in it; audit
  const wetSet = new Set()
  const wet = (x, y, z) => { const fw = rw.at(x, y, z); if (!fw || fw.name !== 'water') return false; const hd = rw.at(x, y + 1, z); return !!hd && world.bodyPassable(hd) }
  const waterBy = c => { for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (let dy = 1; dy >= -world.SAFE_DROP; dy--) { const bw = rw.at(c.x + dx, c.y + dy, c.z + dz); if (bw && bw.name === 'water') return true } return false }
  // (AND BY A PLATE THE SAME MOVES ARE THE WAY - an open trapdoor's or door's, by c or a cell beside it: the model passes a plate cell
  //  along its plate alone, never away from the plate behind the body, and a row of open shutters before a stair's foot was a wall to it.
  //  The castle's own stair from the y130 hall up to the attic begins behind one: from the attic 41 cells - "perched" - from the ground
  //  the site without them, and every stand "unknown" to a body up there: walks of 30s to stands on the roof, 2026-12-23 19:36. The
  //  planner that walks the legs turns there, its own edge rule keeps it off the plate; and a step of the model's it does not make there -
  //  a drop past a plate under the edge - is no step: a route over one is a leg's noPath)
  const plateBy = c => { for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) for (let dy = 2; dy >= -world.SAFE_DROP; dy--) { const bp = rw.at(c.x + dx, c.y + dy, c.z + dz); if (bp && world.plateEdge(bp)) return true } return false }
  const waysFrom = (c, cw) => {
    const model = cw ? [] : W.next(c); const byPlate = !cw && plateBy(c) // (in the water: the planner's moves alone)
    if (!cw && !byPlate && !waterBy(c)) return model
    let ms = []; try { ms = mv.getNeighbors({ x: c.x, y: c.y, z: c.z, remainingBlocks: 0 }) } catch { return model }
    ms = ms.filter(m => !(m.cost > 100 || (m.toBreak && m.toBreak.length) || (m.toPlace && m.toPlace.length) || Math.abs(m.x - c.x) + Math.abs(m.z - c.z) > 1 || (m.x === c.x && m.y === c.y && m.z === c.z)))
    // (a carpet's two cells are one place: the model's name for it within one of the planner's; the column - a ladder - is the model's)
    const out = byPlate ? model.filter(n => (n.x === c.x && n.z === c.z) || ms.some(m => m.x === n.x && m.z === n.z && Math.abs(m.y - n.y) <= 1)) : model
    for (const m of ms) {
      if (!(wet(m.x, m.y, m.z) || ((cw || byPlate) && W.st(m.x, m.y, m.z))) || avoid(m.x, m.y, m.z)) continue
      if (!out.some(n => n.x === m.x && n.y === m.y && n.z === m.z)) out.push({ x: m.x, y: m.y, z: m.z })
    }
    return out
  }
  // (any step of the planner's own off c, no dig, no place)
  const plainStep = c => { try { return mv.getNeighbors({ x: c.x, y: c.y, z: c.z, remainingBlocks: 0 }).some(m => m.cost <= 100 && !(m.toBreak && m.toBreak.length) && !(m.toPlace && m.toPlace.length) && !(m.x === c.x && m.y === c.y && m.z === c.z)) } catch { return true } }
  const inArea = onSiteGround
  // (where I stand is a start whatever it costs - under the floor, the way out is the walk's: the model without the avoid)
  const W0 = rooms.walkModel(rw, () => false, { opens: true })
  // (AND WITH NO STAND UNDER MY CENTRE THE ONE A PLAIN STEP AWAY - over a block's edge the centre is above the hole beside it, on a chair's
  //  back above a plate: the body keeps there, and the planner that walks the legs starts from it. With no search every foot and stand
  //  read as one I could walk to, and the walker had 30s for each, 2026-12-23 19:36. The planner's own cheapest move onto a stand -
  //  no dig, no place; reach.from is my cell, which is in no set)
  const stepOff = () => { if (!bot.entity.onGround || world.feetInWater(bot)) return undefined; try { return mv.getNeighbors({ x: f.x, y: f.y, z: f.z, remainingBlocks: 0 }).filter(m => m.cost <= 100 && !(m.toBreak && m.toBreak.length) && !(m.toPlace && m.toPlace.length) && W0.st(m.x, m.y, m.z)).sort((a, b) => a.cost - b.cost).map(m => ({ x: m.x, y: m.y, z: m.z }))[0] } catch { return undefined } }
  const start = [0, -1, 1].map(dy => ({ x: f.x, y: f.y + dy, z: f.z })).find(q => W0.st(q.x, q.y, q.z)) || stepOff()
  // (none, and no step to one: no search from here; read as a set of one, 20 cells were held at once, 2026-10-02)
  if (!start) { reach = null; shutIn = null; reachNone = { why: 'no stand of the walk model under me', at: Date.now() }; return null }
  // (standing outside the site's ground - at the chests by home: no question to ask from here, every stand is unknown; read
  //  as a set of one, every cell was held and nothing walked; audit)
  if (!inArea(start)) { reach = null; shutIn = null; reachNone = { why: 'I stand off the site', at: Date.now() }; return null }
  const cells = new Set([key(start)]); const q = [start]; let i = 0; let capped = false
  const parent = new Map() // (the way each cell was reached: the route to a stand is read back from it - reachRoute)
  const depth = new Map([[key(start), 0]]) // (its route's length: detourTooLong)
  const t0 = Date.now(); let slice = t0; let longest = 0
  const dearQ = [] // (the dear tier: walked on from once the cheap cells are spent)
  const back = new Map() // key -> [keys of the cells with a step into it]: the way back, for the one-way pockets below
  const leaves = [] // (cells reached but not walked on from - past the site's area: open ground, a way out by itself)
  while (i < q.length || dearQ.length) {
    if (i >= q.length) { q.push(...dearQ.splice(0)) }
    if (cells.size > REACH_CAP) { capped = true; break }
    if (Date.now() - slice > 8) { longest = Math.max(longest, Date.now() - slice); await new Promise(r => setImmediate(r)); slice = Date.now() }
    const c = q[i++]
    if (!inArea(c)) { leaves.push(key(c)); continue } // (reached, not walked on from: the site's own ground is the question)
    const cw = wet(c.x, c.y, c.z)
    const ns = waysFrom(c, cw)
    // (A DEAD END IS NO STAND: a cell the walk drops into with no step out of it, nor any move of the legs' own planner (no
    //  dig, no place) - rooms.deadEnd. A 1x1 shaft over a lantern was a leg's end: dropped in, every walk an instant noPath
    //  for 20 minutes, 2026-10-07. Asked without the avoid - a leg failed lately is no wall to the body - and only when the
    //  model has no step: the planner is asked of those few cells alone)
    if (!ns.length && c !== start && rooms.deadEnd(W0, c, plannerExits)) { cells.delete(key(c)); continue }
    for (const n of ns) { const k = key(n); { const bl = back.get(k); if (bl) bl.push(key(c)); else back.set(k, [key(c)]) } if (!cells.has(k)) { cells.add(k); if (wet(n.x, n.y, n.z)) wetSet.add(k); parent.set(k, c); depth.set(k, (depth.get(key(c)) || 0) + 1); if (dear(n.x, n.y, n.z)) dearQ.push(n); else q.push(n) } }
  }
  // ONE-WAY POCKETS ARE NO STANDS: cells the walk gets down into and never back out of - no way from them to where I stand or
  //  past the site's area (rooms.deadEnd's rule for a region, not a cell). The walk dropped into the chimney nest round
  //  one cell on its way to a stand, every walk out of it noPath, and the night came in there, 2026-10-07 18:47. Left out
  //  of the set - no stand, no leg's end, no route through (a route to a cell that gets back never runs through one) - and
  //  kept as reach.sinks: the legs' planner is refused them (move.movementsFor), the walker's towers out of one too
  let sinks = null
  if (!capped) {
    // (the legs' planner asked too - no dig, no place, cost <= 100: deadEnd's rule, plannerExits' moves)
    const plannerNext = k => { const [x, y, z] = k.split(',').map(Number); try { return mv.getNeighbors({ x, y, z, remainingBlocks: 0 }).filter(m => (m.x !== x || m.y !== y || m.z !== z) && m.cost <= 100 && !(m.toBreak && m.toBreak.length) && !(m.toPlace && m.toPlace.length)).map(m => m.x + ',' + m.y + ',' + m.z) } catch { return [x + ',' + (y + 999) + ',' + z] } } // (a throw: read as a way out - never a cell dropped on an error)
    sinks = await rooms.oneWay(cells, back, [key(start), ...leaves], async () => { if (Date.now() - slice > 8) { longest = Math.max(longest, Date.now() - slice); await new Promise(r => setImmediate(r)); slice = Date.now() } }, plannerNext)
    if (!sinks.size) sinks = null
    if (sinks) { for (const k of sinks) cells.delete(k); if (Date.now() - sinkSaid > 120000) { sinkSaid = Date.now(); log('build', `walk reach: ${sinks.size} cells one way only (no walk back out) left out - e.g. ${[...sinks][0]}`) } }
  }
  // THE START'S OWN GROUND - reach.twoWay: the cells with a walk BACK to where the search began (its steps read the other
  // way, from the start; through the water too). The set alone says "I can get there" - and a perch, a floor a pillar took
  // me up to, the top of a drop are left by a step the walk does not take back: the stand for a trapdoor was a step down
  // off a 5-cell perch, the body took it, the cells whose stands were on the perch were then "walk stands" of a search it
  // had no way back to - a walker's 30s, the ground, a 197-cell climb back up: 134s of a 480s round for one cell,
  // 2026-11-14 21:29. Read by the order (the cells I can do and come back from first) and by the pick (a search whose
  // start I cannot walk back to is no answer for where I stand). Unknown (null) when the search was capped
  let twoWay = null
  if (!capped) { twoWay = new Set([key(start)]); const tq = [key(start)]; for (let j = 0; j < tq.length; j++) for (const pk of back.get(tq[j]) || []) if (!twoWay.has(pk) && cells.has(pk)) { twoWay.add(pk); tq.push(pk) } }
  for (const k of wetSet) cells.delete(k) // (ways, never stands - above)
  // (SHUT IN - no cell of the set outside the build: every stand reads out of reach, no walk is made, and the walker's own
  //  escapes never run. Unknown, said once: the walks go and the escape gets its chance; audit)
  // (and PERCHED - a handful of cells: the top of a scaffold pillar on the rim, every side a drop; the site walk climbs down
  //  on its own blocks, which a walk-only search cannot see - a set of one held 11 cells, 2026-10-02: unknown too)
  if (!capped && cells.size < 50) { reach = null; watchStatus(bot); shutIn = { job, kind: 'perched', fast: cells.size === 1 && !plainStep(start), cells, at: Date.now(), gen: statusGen, from: f }; reachNone = { why: `perched (${cells.size} cells)`, at: Date.now() }; return null }
  if (!capped && ![...cells].some(k => { const [x, , z] = k.split(',').map(Number); return x < b.x1 || x > b.x2 || z < b.z1 || z > b.z2 })) {
    // THE SET IS STILL WHERE I CAN STAND - an island: up on a floor by a pillar of ours, the walk-only search has no way off it
    // and read the whole floor "shut in, stands unknown"; every stand on it went to the walker (dig and place, 30s, "the
    // search has no answer from here"), and a stand 7 blocks along the same floor ended on the ground at y120 - twice in a
    // quarter of an hour, 2026-11-14 20:15 and 20:25: 75 blocks placed in 37s up there, then the floor was lost, 83 a ten-minute
    // round. The verdict stays (shutIn: goSite's escape, the planner's pocket rule - as before, read by nobody else); the set
    // is kept beside it and answers for the stands ON the island alone: the legs walk to those, the pick takes their cells
    // first (the step's onWalk), and a cell none of them reaches goes to the walker at once, as it did - reach.island: no
    // "none" of this set holds a walk back (getInReach), no design way or access plan is read from it (as before: they
    // had no set here). The way home, the bed and the flee never read this set (move.js reads sinkAt and pocketHere only)
    if (Date.now() - shutSaid > 60000) { shutSaid = Date.now(); log('build', `walk reach: no walk off the build from ${move.fmt(f)} (${cells.size} cells, none outside it) - its own stands known, off it the walker's way`) }
    watchStatus(bot); shutIn = { job, kind: 'shut in', cells, at: Date.now(), gen: statusGen, from: f }
    // (WITHOUT its one-way pockets - sinks: null. Kept, sinkAt priced every planner walk out of them for a minute, and an
    //  island's way down IS such a drop - the ledge outside the rim: the walker, the escape and the walk home would dig down
    //  through our own blocks or time out instead. As before, when the island had no set and so no sinks; audit)
    reach = { job, at: Date.now(), cells, capped, ms: Date.now() - t0, longest, from: f, start, parent, depth, sinks: null, island: true, twoWay }
    return reach
  }
  shutIn = null
  reach = { job, at: Date.now(), cells, capped, ms: Date.now() - t0, longest, from: f, start, parent, depth, sinks, wet: wetSet, twoWay, open: leaves.length > 0 } // (open: the walk goes on past the site's area - goSite's no route)
  if (Date.now() - reachLast > 120000) { reachLast = Date.now(); log('build', `walk reach: ${cells.size} cells from ${move.fmt(f)}${wetSet.size ? ` (and ${wetSet.size} of water waded on the way)` : ''}${capped ? ' (capped - unknown past it)' : ''} in ${reach.ms}ms (longest slice ${longest}ms)`) }
  return reach
}
let reachLast = 0; let shutSaid = 0; let sinkSaid = 0
// A ONE-WAY POCKET'S CELL (the last walk search's sinks, this job, under a minute old) - the planner's refusal (movementsFor)
function sinkAt (p) { return !!reach && reach.job === job && !!reach.sinks && Date.now() - reach.at < 60000 && reach.sinks.has(`${p.x},${p.y},${p.z}`) }
// IN A POCKET INSIDE THE FOOTPRINT: where I stand is a one-way pocket's cell, or the search's verdict here is shut in/perched -
//  no tower of the planner's out of it inside the footprint (the nest's walks towered diorite up into the trapdoor column,
//  2026-10-07 18:48): the escape's way, not a tower into the build's cells
function pocketHere (bot) {
  if (!job || !bot || !bot.entity) return false
  const f = world.standCell(bot); const b = job.box
  if (f.x < b.x1 || f.x > b.x2 || f.z < b.z1 || f.z > b.z2) return false
  if (sinkAt(f)) return true
  return !!shutIn && shutIn.job === job && Date.now() - shutIn.at < 60000 && shutIn.cells.has(key(f))
}
// THE SEARCH'S VERDICT WHEN IT HAS NO SET: shut in (no cell of the walk outside the build) or perched (a handful of cells) -
// { job, kind, cells, at, from }. Read by goSite: a goal none of those cells serves goes to the escape, not to the walker.
// Any other null (no stand under me, outside the site, capped) is no verdict - null here
let shutIn = null
let shutEsc = null // (the escape's last answer from a shut place: { k, gen, urgent } - asked again when the place changes)
const walkerFailed = new Map() // stand key -> statusGen: a walker walk from it failed (noPath/stuck) with the world as it was
// standing on a pillar of our own - this step's (myPillar) or the litter ledger's: the perched case the escape's descent is for
// (WHY THE SEARCH HAS NO ANSWER, said with the stand plan's "no answer": 64 of 104 of those since 2026-11-14 12:00 began
//  12+ up on a column with a drop all round, a 27s walker "stuck" each, the step's own descent not taken - which null it
//  was (no start, off the site, perched) and whose column it is decide the fix. Evidence only)
let reachNone = null
function reachWhyNone (bot) {
  const parts = []
  if (!reach) parts.push(reachNone && Date.now() - reachNone.at < 60000 ? reachNone.why : 'no search yet')
  else if (reach.job !== job) parts.push('a search of another job')
  else if (reach.capped) parts.push('capped')
  else if (Date.now() - reach.at > 30000) parts.push(`a search ${Math.round((Date.now() - reach.at) / 1000)}s old`)
  else parts.push(`I am off the search begun at ${move.fmt(reach.start)}`)
  parts.push(`on our pillar ${onOurPillar(bot) ? 'yes' : 'no'}, ${myPillar.length} pillar blocks this step`)
  return parts.join('; ')
}
// A BLOCK THAT IS OURS TO COME DOWN THROUGH: this step's pillar, the litter, the site's stray scaffold - and nothing of the build stands by it. One word for the
// walker and the escape: the walker's own knew no stray of an earlier step, so on an old pillar it ran 30s walks, four in a row, before the escape - whose word
// did - took the body down it in two seconds, 2026-12-23 20:25-20:27
function ourScaffold (bot, u) { return (myPillar.some(q => q.x === u.x && q.y === u.y && q.z === u.z) || require('./litter').has(u) || strayAt(bot, u)) && !keepsBuild(bot, u) }
function onOurPillar (bot) { const on = require('./gather').standingOn(bot); return on.length > 0 && on.every(u => ourScaffold(bot, u)) }
// the verdict for where I stand now (the search redone when it is stale): null when none
async function shutHere (bot) {
  watchStatus(bot)
  const cur = () => shutIn && shutIn.job === job && shutIn.gen === statusGen && Date.now() - shutIn.at < 30000 && shutIn.cells.has(key(world.standCell(bot))) ? shutIn : null
  if (cur() || reachCurrent(bot)) return cur()
  await walkReach(bot).catch(() => null)
  return cur()
}
// does any cell of the set serve the goal: the goal's own cell, a cell within its range, a stand in reach of its block
function shutServes (sh, goal) {
  const p = goal && goal.x != null ? goal : goal && goal.pos ? goal.pos : null
  if (!p) return true // (a goal of no place: no verdict on it)
  const r = goal.pos ? 4.5 : Math.max(0, Math.sqrt(goal.rangeSq || 0))
  const cx = Math.floor(p.x); const cy = Math.floor(p.y); const cz = Math.floor(p.z)
  if (sh.cells.has(`${cx},${cy},${cz}`)) return true
  for (const kk of sh.cells) { const [x, y, z] = kk.split(',').map(Number); const ey = goal.pos ? y + 1.62 : y; if ((x - cx) ** 2 + (ey - cy - (goal.pos ? 0.5 : 0)) ** 2 + (z - cz) ** 2 <= r * r) return true }
  return false
}
// (only a set that is current: this job, under 30s, and me still in it - from another place or step it is no answer; audit)
function reachCurrent (bot) {
  if (!reach || reach.job !== job || Date.now() - reach.at > 30000 || !bot || !bot.entity) return false
  const f = world.feetPos(bot); return [0, -1, 1].some(dy => reach.cells.has(key({ x: f.x, y: f.y + dy, z: f.z }))) || key(reach.from) === key(world.standCell(bot)) // (or where it began beside a stand - walkReach's stepOff)
}
// THE ROUTE the search found to p, from its start: [start .. p], or null (not in the set, capped, stale)
function reachRoute (bot, p) {
  if (!reachCurrent(bot) || reach.capped || !reach.cells.has(key(p))) return null
  const out = [{ x: p.x, y: p.y, z: p.z }]; let k = key(p); let guard = 0
  while (k !== key(reach.start) && guard++ < 20000) { const c = reach.parent.get(k); if (!c) return null; out.push(c); k = key(c) }
  return out.reverse()
}
let legLast = 0; let legN = 0
function legSaid (s) { legN++; if (Date.now() - legLast > 30000) { legLast = Date.now(); log('build', `${s}${legN > 1 ? ` [${legN} walks since the last line]` : ''}`); legN = 0 } } // (one line in 30s: the evidence)
// (a cell the walk search reaches is one the legs walk to - the long way round too: goSite)
function canWalkTo (bot, p) { return !reachCurrent(bot) || reach.capped || reach.cells.has(key(p)) }
// THE EYE AT STAND s0 IS WITHIN r OF CELL p's CENTRE - from every height the eye can be at on that floor (world.eyesAt: a
// stair's low step as well as its high one): one test for every "a stand that reaches it"
// A STAND THE BODY STAYS ON - no ladder under the feet. A ladder is a plate on the wall behind it, its box a whole block in
// the data: every walker reads it as a floor, and the walk search's stands ran up every ladder shaft - each cell a "stand",
// the cell over the top one too. The body on one with no key held slides down it (3 blocks a second; a player holds sneak),
// and over the top one there is nothing under the body at all: the stand x,y,z over the shaft's last ladder,
// walked to three times - climbed to y128.9, slid back to y124, "stuck three times here", rounds of 1 and 0 placed,
// 2026-11-14 23:50-23:53. A way THROUGH the shaft is the walk's; a stand to place from is never on a ladder. ONE reading:
// the pickers' (reachStandFor, standWalk's order, clusterStand and its room rule's standsOf)
// (nor over the shaft's HATCH left open: open over its ladder it is the ladder's top rung (world.climbableTrapdoor), and nothing is
//  under the body there either - the stand x,y,z for one carpet: up, slid back down, up again, 90s of a day's first
//  two rounds with 1 block placed, 2026-12-22)
// (nor IN one with nothing under its foot: the three of the castle hang over two blocks of air - a body stopped there slides out below, into a hollow three deep; audit 320)
function holdsStill (bot, s) { const f = world.at(bot, s.x, s.y - 1, s.z); const b = world.at(bot, s.x, s.y, s.z); if (b && (b.name === 'ladder' || world.climbableTrapdoor(b, f)) && !(f && world.isSolid(f))) return false; return !(f && (f.name === 'ladder' || world.climbableTrapdoor(f, world.at(bot, s.x, s.y - 2, s.z)))) }
function eyeReaches (bot, s0, p, r) {
  const ex = p.x - s0.x; const ez = p.z - s0.z; const h = ex * ex + ez * ez
  for (const e of world.eyesAt(bot, s0)) { const ey = p.y + 0.5 - e; if (h + ey * ey > r * r) return false }
  return true
}
// A STAND THE WALK SEARCH REACHES within a player's reach of p (the eye within 4.3 of its centre), the nearest to me: the
// stand; false when the search is current and has none; null when it is no answer (stale, capped, none from here)
function reachStandFor (bot, p, ok = null) {
  if (!reachCurrent(bot) || reach.capped) return null
  // (the nearest BY THE ROUTE when the search began where I stand - reachFromHere: by the straight line a stand a floor down,
  //  under the cell, beat the one six cells along my own floor, and the legs walked 104 cells round to it, 2026-11-14 20:45)
  // (and a stand WITH A WALK BACK before one without - reach.twoWay, read only when I can walk back to the search's start
  //  myself (backToStart): the nearest of those first, a one-way stand only when the cell has no other)
  const me = bot.entity.position; let best = null; let bd = Infinity; const byRoute = reachFromHere(bot)
  const tw = reach.twoWay && backToStart(bot) ? reach.twoWay : null; let best2 = null; let bd2 = Infinity
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -5; dy <= 2; dy++) {
    const s0 = { x: p.x + dx, y: p.y + dy, z: p.z + dz }
    if (!reach.cells.has(key(s0)) || (ok && !ok(s0))) continue
    if (!eyeReaches(bot, s0, p, 4.3) || !holdsStill(bot, s0)) continue // (the eye from the floor's real top - every height it can be at: eyeReaches; never on a ladder: holdsStill)
    const dr = byRoute ? reach.depth.get(key(s0)) : null
    const d = dr != null ? dr : world.dist3(s0, me); if (d < bd) { bd = d; best = s0 }
    if (tw && tw.has(key(s0)) && d < bd2) { bd2 = d; best2 = s0 }
  }
  return best2 || best || false
}
// DOES THE WALK I HAVE REACH A STAND FOR c (the long way round counts: goSite's legs walk it) - one answer a search: the
// step's order asks it of every ready cell at every pick
let walkMemo = null
// (and HOW FAR BY THE WALK: the shortest route of the search to a stand for c, in cells from the search's start - dep; null
//  with no stand. A route's length, not the straight line: two cells 7 blocks apart through a floor were 104 cells by the
//  stairs - standWalk)
function standWalk (bot, c) {
  if (!reachCurrent(bot) || reach.capped) return null
  if (!walkMemo || walkMemo.reach !== reach) walkMemo = { reach, m: new Map() }
  const k = key(c); let v = walkMemo.m.get(k)
  if (v === undefined) {
    // (two: a stand of it has a walk back to the search's start - reach.twoWay; its dep is then the nearest SUCH stand's,
    //  the one reachStandFor takes. Unknown two-way ground (a capped search): every stand counts as one, as before)
    let dep = Infinity; let ok = false; let two = false; let dep2 = Infinity; const tw = reach.twoWay
    for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -5; dy <= 2; dy++) {
      const s0 = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; const sk = key(s0)
      if (!reach.cells.has(sk)) continue
      if (!eyeReaches(bot, s0, c, 4.3) || !holdsStill(bot, s0)) continue // (reachStandFor's own reach test and stand rule)
      ok = true; const d = reach.depth ? reach.depth.get(sk) : null; if (d != null && d < dep) dep = d
      if (!tw || tw.has(sk)) { two = true; if (d != null && d < dep2) dep2 = d }
    }
    v = { ok, two, dep: !ok ? null : two ? (dep2 < Infinity ? dep2 : null) : (dep < Infinity ? dep : null) }; walkMemo.m.set(k, v)
  }
  return v
}
function standOnWalk (bot, c) { const v = standWalk(bot, c); return !!v && v.ok }
// THE SEARCH BEGAN WHERE I STAND: its depths are routes from its start - read as lengths only then (a set kept from another
// stand of the same floor is still "can I get there", never "how far")
function reachFromHere (bot) {
  if (!reachCurrent(bot) || reach.capped || !reach.start || !reach.depth) return false
  const f = world.standCell(bot); return key(reach.from) === key(f) || (Math.abs(reach.start.x - f.x) + Math.abs(reach.start.z - f.z) <= 1 && Math.abs(reach.start.y - f.y) <= 1)
}
// I CAN WALK BACK TO WHERE THE SEARCH BEGAN (reach.twoWay holds my cell): the set is then mine as well - what its start
// walks to, I walk to through it. Not so: the set is somebody else's - the body stepped down off the search's ground
function backToStart (bot) {
  if (!reachCurrent(bot) || reach.capped || !reach.twoWay) return false
  const f = world.standCell(bot); return [0, -1, 1].some(dy => reach.twoWay.has(key({ x: f.x, y: f.y + dy, z: f.z })))
}
function footFor (bot, c) { return feetFor(bot, c)[0] || null }
// Pillar feet the walk could not get to, skipped for half an hour by every cell (the south end's floor inside the facade:
// three feet per cell, each tried twice, eight seconds a try, a dozen cells - a whole day, 2026-09-27)
const badFeet = new Map()
const footBad = f => { const t = badFeet.get(key(f)); return !!t && Date.now() - t < 30 * 60000 }
// THE LADDER DOWN WHEN DONE WITH: the pillar pillarTo raised to reach a high cell comes down from on top - dig the block
// under the feet, drop one, again - before the builder walks to a cell the pillar top does not reach, and at the step's
// end. Left standing till the whole build was done, 391 blocks of pillars stood round the castle for days: the operator
// asked what they were, and they blocked the stands the rim's foundation needed (2026-09-28).
let missingAnchorItems = [] // (the last step's anchors' missing items - missingItem; the director's window takes them first)
let myPillar = []
// WHAT KEEPS A SCAFFOLD BLOCK OF OURS STANDING at q, or null: one reading for the pillar's and the way's take-back
function keepsBuild (bot, q) {
  if (!job) return null
  // (standing in a cell of the build that wants just that, it is the build now - never dug)
  { const bc = job.index.get(key(q)); if (bc && !bc.clear && cellDone(bot, bc) === true) return `${move.fmt(q)} is a finished build cell` }
  // (nor one a finished attached cell hangs on - a torch or lantern put on the pillar's side when it was the only
  //  neighbour; audit)
  if (job.cells.some(c => c.sup && c.sup.x === q.x && c.sup.y === q.y && c.sup.z === q.z && cellDone(bot, c) === true)) return `${move.fmt(q)} holds a finished attached cell`
  return null
}
async function descendPillar (bot) {
  const gather = require('./gather')
  const n0 = myPillar.length; const d0 = pillarDug; const at0 = world.standCell(bot)
  let keptWhy = null // (the last block of the pillar under me the build's guards kept)
  const ours = q => {
    if (!myPillar.some(p => p.x === q.x && p.y === q.y && p.z === q.z)) return false
    const k = keepsBuild(bot, q); if (k) keptWhy = k
    return !k
  }
  // THE ONE DESCENT - gather.climbDownPillar: the block the hitbox stands on (a body half over the pillar's edge stands on it
  // while the cell under its centre is a neighbour's), landed first, each drop waited for BY HEIGHT, each fall checked. This
  // copy read the cell under the centre and waited on the ground flag, true still the tick after the dig: "1 of 4 dug ...
  // under me is no block of this pillar (air)" - the next read a cell over the hole, the rest left standing, 2026-11-15 07:01
  if (myPillar.length) {
    await gather.climbDownPillar(bot, ours, { allowZones: ['build', 'base'], force: true, own: true, max: 20, onDug: c => { keptWhy = null; myPillar = myPillar.filter(p => !(p.x === c.x && p.y === c.y && p.z === c.z)); pillarDug++ } }).catch(() => 0)
  }
  let stopWhy = gather.downWhy() || keptWhy
  if (!stopWhy && myPillar.length) { const on = gather.standingOn(bot); stopWhy = on.length ? `under me is no block of this pillar (${on.map(c => `${(world.at(bot, c.x, c.y, c.z) || {}).name || '?'} at ${move.fmt(c)}`).join(', ')})` : 'under me is no solid block (in the air)' }
  // (what could not come down - walked off it, a block that would not dig - is the site's scaffold still: the site diff
  //  and the finish take it; forgotten here so no later walk digs under someone else's feet)
  // (said when blocks of it stay: the bot was left 12+ up on a column "on our pillar no, 0 pillar blocks this step" and the
  //  walker ran 27s stuck there, 2026-11-15 06:02 - which guard stopped the descent decides the fix. Evidence only)
  if (myPillar.length && n0) { try { log('build', `pillar down from ${move.fmt(at0)}: ${pillarDug - d0} of ${n0} dug, ${myPillar.length} left standing (${myPillar.slice(0, 6).map(p => `${move.fmt(p)} ${(world.at(bot, p.x, p.y, p.z) || {}).name || '?'}`).join(', ')}), me at ${move.fmt(world.standCell(bot))} - stopped: ${stopWhy || 'its 20 tries'}`) } catch {} } // (its blocks named: "under me cobblestone, no block of this pillar" three times - an off-by-one record, or walked off it; evidence)
  myPillar = []
}
async function pillarTo (bot, c, first, stop = cellStop) {
  // (feetFor keeps only the feet the walk search reaches - from a CURRENT search: after the cluster stand's walk the set
  //  was another place's, canWalkTo read every foot reachable, and six pillar feet up on the castle's east side were walked
  //  at - "couldn't reach its foot … (timeout/stuck)", 30-48s each, two break-outs and two traps, 2026-10-06)
  await walkReach(bot).catch(() => null)
  const feet = feetFor(bot, c).filter(f => !footBad(f)).slice(0, 3)
  if (first && !feet.some(f => f.x === first.x && f.z === first.z)) feet.unshift(first)
  let tried = 0
  const stuckAt = [] // (feet that could not be reached this time: the others near them lie in the same ground)
  for (const f of feet.slice(0, 3)) {
    if (stop()) break // (the cell's budget: cellStop)
    if (stuckAt.some(q => Math.abs(q.x - f.x) <= 3 && Math.abs(q.z - f.z) <= 3)) continue
    // (the last foot's tower failed: down it before the walk to the next - left standing, descendPillar forgot it; audit)
    if (tried++ && myPillar.length) await descendPillar(bot)
    // (the site walker: it goes in through the build's doors - the nave is walled round)
    const r = await goSite(bot, new goals.GoalBlock(f.x, f.y, f.z), 'to the foot of a pillar', { shouldStop: stop })
    // (a foot that could not be reached rules out the feet NEAR it - same ground - never the rest: a wall cell has feet on
    //  both sides, and the inside one on the wall walk is the one that works. Three stuck walks of 8s in one patch cost
    //  the south wall's high cells 24-32s each, more than half the step; audit 2026-09-28)
    if (!r.ok) { if (move.isVerdict(r)) badFeet.set(key(f), Date.now()); log('build', `pillar for ${c.name} at ${move.fmt(c)}: couldn't reach its foot ${move.fmt(f)} (${r.why})`); if (/stuck|noPath/.test(r.why || '')) stuckAt.push(f); continue }
    // (the TOWER's own blocks, not a fixed 16: the tower rises to c.y - 1 from the foot - with 24 filler in the pack a 4-high
    //  pillar walked 42b to the chest and back for "1 andesite", 2026-10-06. Two over it: the walk back to the foot may spend
    //  some; audit. Short is a tower stopped, a miss like any)
    const top = f.top != null ? f.top : c.y - 1 // (the station feetFor found; a foot handed in without one, the old top)
    const r2 = await topUpAt(bot, Math.max(4, top - f.y + 2), f, () => goSite(bot, new goals.GoalBlock(f.x, f.y, f.z), 'back to the foot of a pillar', { shouldStop: stop }), { shouldStop: stepStop }, 1)
    if (r2.why === 'stopped') return false
    if (!r2.ok) { log('build', `pillar for ${c.name} at ${move.fmt(c)}: not back at its foot ${move.fmt(f)} after the scaffold top-up (${r2.why})`); continue }
    // (the planner let go of first: its goal left standing, it set the controls every tick and the tower's jump never
    //  held - "towered to y120" 24 times in an hour on the nave floor, where the same tower rose in the yard, 2026-09-27)
    try { bot.pathfinder.setGoal(null) } catch {}
    bot.clearControlStates()
    await act.sleep(100)
    for (let i = 0; i < 16 && Math.floor(bot.entity.position.y) < top; i++) {
      if (!await require('./gather').towerUp(bot, { allowZones: ['build', 'base'], builder: true, onPlaced: q => { myPillar.push(q); pillarLaid++ } })) break
    }
    if (act.reach(bot, new Vec3(c.x, c.y, c.z), 4.8)) return true
    log('build', `pillar for ${c.name} at ${move.fmt(c)}: towered from ${move.fmt(f)} to y${Math.floor(bot.entity.position.y)}, still out of reach (${require('./gather').towerWhy() || 'rose to the cell'}) - at ${move.fmt(bot.entity.position)}, ${bot.entity.position.offset(0, 1.62, 0).distanceTo(new Vec3(c.x + 0.5, c.y + 0.5, c.z + 0.5)).toFixed(1)}b from the eye`)
  }
  return false
}
let lastPlaceFail = ''
// ---- THE DESIGN'S OWN WALKING SPACE (designwalk.js) ------------------------------------------------------------------
// The finished build's walk graph over the site as it was: its stands' feet and head cells (none of the build's own) are
// never a block of ours - no stepping stone, tower, temporary support or ring block - and a stray of ours found in one is
// taken out before any ring is planned for the floor it cuts off. Computed once a job (yielding slices), kept on disk by the
// blueprint's hash. null until ready: until then nothing is protected (as before)
const designwalk = require('./designwalk')
let design = null; let designBusy = false; let designBot = null
function designFile (j) { return path.join(path.dirname(mem.FILE), `design-${String(j.name).replace(/[^A-Za-z0-9_-]/g, '_')}-${j.origin.x}_${j.origin.y}_${j.origin.z}.json`) }
function walkProtected (p) {
  if ((!design || design.job !== job) && !designBusy && job && site && designBot) designFor(designBot)
  return !!design && design.job === job && design.protected.has(`${p.x},${p.y},${p.z}`)
}
// the build as its blueprint draws it, finished, over the site as it was (designwalk.designWorld)
function designWorld (bot) { return designwalk.designWorld(bot.registry, (x, y, z) => { const c = job.index.get(`${x},${y},${z}`); return c && !c.clear ? c : null }, job.box, snapName) }
async function designFor (bot) {
  if (designBusy || !job || !site) return design
  designBusy = true; const j = job; const t0 = Date.now()
  try {
    const tick = ringTicker()
    // (the blueprint's hash, in slices: the cells and the box)
    const h = require('crypto').createHash('sha1'); h.update(designwalk.DESIGN_RULES); h.update(JSON.stringify(j.box)) // (the rules too: a rule changed is a design to walk again)
    for (let i = 0; i < j.cells.length; i += 2000) { h.update(j.cells.slice(i, i + 2000).map(c => `${c.x},${c.y},${c.z},${c.name},${JSON.stringify(c.props || {})};`).join('')); await tick() }
    const hash = h.digest('hex')
    let cached = null; try { cached = JSON.parse(fs.readFileSync(designFile(j), 'utf8')) } catch {}
    if (cached && cached.hash === hash) {
      if (job !== j) return null // (another job meanwhile)
      design ={ job: j, hash, protected: new Set(cached.protected), parent: new Map(cached.parent) }
      log('build', `design walk: ${design.parent.size} stands, ${design.protected.size} protected cells (from disk) in ${Date.now() - t0}ms`)
      return design
    }
    const r = site.region
    const g = await designwalk.designGraph(designWorld(bot), j.box, { x1: r.x1, x2: r.x2, z1: r.z1, z2: r.z2, y1: r.y1, y2: r.y2 }, { tick })
    const prot = designwalk.protectedOf(g, j.box, (x, y, z) => { const c = j.index.get(`${x},${y},${z}`); return !!c && !c.clear })
    if (job !== j) return null // (another job meanwhile)
    design = { job: j, hash, protected: prot, parent: g.parent }
    try { fs.writeFileSync(designFile(j), JSON.stringify({ hash, protected: [...prot], parent: [...g.parent] })) } catch {}
    log('build', `design walk: ${g.stands} stands of the finished build, ${prot.size} protected cells - ${Date.now() - t0}ms, longest slice ${tick.longest()}ms`)
    return design
  } catch (e) { log('build', `design walk failed: ${e.message}`); return null } finally { designBusy = false }
}
// THE CASTLE'S OWN WAY UP, BLOCKED ONLY BY OUR STRAYS: a stand of the finished build in reach of c, its route in the design
// graph walked back from it to where the walk already reaches; on that stretch every floor stands (as the world is now)
// and every feet and head cell is open or one of OUR strays (the snapshot diff: open before the work, no cell of the
// build, nobody else's) - those are taken out, from the reachable end. Anything else in the way (an unbuilt floor, a block
// not ours): not this route. Returns the strays taken out (0: none, or no such route)
const designTried = new Set()
async function clearDesignWay (bot, c) {
  if (!design || design.job !== job || !reachCurrent(bot) || reach.capped || reach.island) return 0 // (an island's set: no way read from it - walkReach)
  // the design's stands in reach of c, the nearest first
  const ds = []
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -5; dy <= 1; dy++) {
    const s = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; const k = key(s)
    if (!design.parent.has(k) || [0, -1, 1].some(dy => reach.cells.has(`${s.x},${s.y + dy},${s.z}`))) continue // (met one up or down: designwalk.routeBlockers)
    if (!ring.eyeReaches({ x: s.x + 0.5, y: s.y, z: s.z + 0.5 }, { x: c.x + 0.5, y: c.y, z: c.z + 0.5 })) continue
    ds.push(s)
  }
  ds.sort((a, b) => world.dist3(a, c) - world.dist3(b, c))
  // (said ONCE a call - what was considered and why each was declined, counted; a call a cluster: ringFor marks the cluster)
  const declined = {}; const declinedAt = {}; let dwWorld = null // (and one cell a reason: the evidence - 'X' alone hid which)
  for (const d of ds.slice(0, 6)) {
    if (designTried.has(key(d) + '@' + planBand)) continue
    designTried.add(key(d) + '@' + planBand)
    // (the design's way in from where my walk already goes: designwalk.routeFrom; none - the outside route's walk-back)
    if (!dwWorld) dwWorld = designWorld(bot)
    const rt = await designwalk.routeFrom(dwWorld, design, k => reach.cells.has(k), d, { tick: ringTicker() })
    if (!rt) { declined['no way to it in the finished build from my walk'] = (declined['no way to it in the finished build from my walk'] || 0) + 1; continue }
    const { strays, blocked } = designwalk.routeBlockers(design, d, { route: rt, reachHas: k => reach.cells.has(k), at: (x, y, z) => world.at(bot, x, y, z), isOurs: q => isStray(bot, q.x, q.y, q.z), isProtected: q => walkProtected(q) })
    if (blocked || !strays.length) { const r = blocked ? blocked.replace(/-?\d+,-?\d+,-?\d+/g, 'X') : 'open already'; declined[r] = (declined[r] || 0) + 1; if (blocked && !declinedAt[r]) declinedAt[r] = (blocked.match(/-?\d+,-?\d+,-?\d+/) || [])[0]; continue }
    log('build', `the castle's own way up to ${key(d)} (for ${c.name} at ${move.fmt(c)}) is blocked only by our own strays: ${strays.map(q => (world.at(bot, q.x, q.y, q.z) || {}).name + '@' + key(q)).join(' ')} - taking them out`)
    let n = 0; const t0 = Date.now()
    for (const q of strays.slice(0, 12)) {
      if ((stepStop && stepStop()) || Date.now() - t0 > 90000) break
      if (!isStray(bot, q.x, q.y, q.z)) continue // (asked again at the dig: never a block not ours)
      // (from the route's own stand before it - designwalk.routeBlockers: the ladder under the cap, the body held on it by
      //  act.dig; a GoalNear 3 of the cap stopped four below it and the cobblestone over it was never in reach, 2026-10-07.
      //  That stand not reached and the stray out of reach: act.dig's own walk to it, as before)
      if (!act.reach(bot, new Vec3(q.x, q.y, q.z), 4.3)) await goSite(bot, q.stand ? new goals.GoalBlock(q.stand.x, q.stand.y, q.stand.z) : new goals.GoalNear(q.x, q.y, q.z, 3), 'clear our stray', { place: false, shouldStop: stepStop }).catch(() => null)
      if (await act.dig(bot, new Vec3(q.x, q.y, q.z), { force: true, own: true, allowZones: ['build', 'base'], timeoutMs: 10000 }).catch(() => false)) n++
      else log('build', `our stray at ${key(q)} on the castle's own way would not come out (${act.lastDigWhy() || '?'})`)
    }
    log('build', `the castle's own way up to ${key(d)}: ${n} of ${strays.length} strays taken out`)
    reach = null; await walkReach(bot).catch(() => null)
    return n
  }
  log('build', `the castle's own way for ${c.name} at ${move.fmt(c)}: ${ds.length} of its stands in reach out of my walk${ds.length ? ` - declined: ${Object.entries(declined).map(([r, k]) => k + ' ' + r + (declinedAt[r] ? ` (e.g. ${declinedAt[r]})` : '')).join(', ') || 'all tried this band'}` : ''}`)
  return 0
}

// ACCESS FIRST (designwalk.accessPlan): the window's cells with no stand of my walk in reach, the finished build's own routes
//  to stands that would reach them, and the build's cells that make those routes - a stair, a ladder, an upper floor's floor
//  cell - go in before the window's other ready cells (the pick), and their items rank with the band's floor (nextNeeds): a
//  floor's way up built before its walls, the cells above it a short walk instead of a ring plan or a pillar each. The upper
//  story read "no stand" cell after cell with its floors unlaid, 2026-10-07. Worked out once a walk search (reach.at), at most
//  every 30s, yielding; a hint to the order only - every rule of the window (belowWaits, the anchor, the doorway) still decides
let accessMemo = null; let accessBusy = false
let wayHoldSaid = null; const topChainSaid = new Set()
// (an item none of which is to hand - the pack and the chests, a stand-in pickItem would take counting (acceptsFor) - or one
//  the band's own reading already calls out of stock (det): the castle's way's "held" test, the chain's and its probe's)
// (stock: the pack's and the bank's counts, read once a pass by the caller - wayStock - never a chest-memory rebuild a call; audit F40-1)
function wayStock (bot) { const st = Object.assign({}, base().bankCounts()); for (const [n, k] of Object.entries(inv.counts(bot))) st[n] = (st[n] || 0) + k; return st }
function wayItemOut (it, det, stock) {
  if (!it || det.has(it)) return !!it
  if ((stock[it] || 0) > 0) return false
  const re = acceptsFor(it); if (re) for (const [n, v] of Object.entries(stock)) if (v > 0 && re.test(n)) return false
  return true
} // (the access cell held by a waiting hole, last said: once a hole)
// THE ITEM THAT HOLDS A CELL'S NEXT STEP, or null: its step's item out of stock - or, on a TWO-STEP cell's first step (a pot
// and its plant), the second's: the step tries one only with both in hand (buildStepInner's `has`). The chain read "holds on
// no out-of-stock item" over potted_allium@x,y,z - its flower_pot in stock, its allium (11 short) not, never tried -
// and the castle's own stairs for 233 cells waited with no trip for the flower, 2026-11-15 07:50-08:34
function wayHoldItem (bot, q, det, stock) {
  const it = stepItem(bot, q)
  if (wayItemOut(it, det, stock)) return it
  if (q.then && it !== q.then && wayItemOut(q.then, det, stock)) return q.then
  return null
}
function accessHas (c) { return !!accessMemo && accessMemo.job === job && accessMemo.cells.has(key(c)) }
async function accessFor (bot, cells) {
  if (!design || design.job !== job || !reachCurrent(bot) || reach.capped || reach.island || accessBusy) return // (an island's set: as with none - walkReach)
  if (accessMemo && accessMemo.job === job && (accessMemo.reachAt === reach.at || Date.now() - accessMemo.at < 30000)) return
  accessBusy = true; const t0 = Date.now(); const tick = ringTicker()
  try {
    const r = await designwalk.accessPlan(designWorld(bot), design, { reachHas: k => reach.cells.has(k), cells, isTodo: (x, y, z) => { const q = job.index.get(`${x},${y},${z}`); return !!q && !q.clear && cellDone(bot, q) !== true }, eyeReaches: ring.eyeReaches, at: (x, y, z) => world.at(bot, x, y, z), isOurs: q => isStray(bot, q.x, q.y, q.z), isProtected: q => walkProtected(q), tick })
    const prev = accessMemo && accessMemo.job === job ? accessMemo.cells.size : -1
    accessMemo = { job, cells: r.cells, at: Date.now(), reachAt: reach.at }
    if (r.cells.size !== prev) log('build', `access first: ${r.needy} cells of the window with no stand in my walk, ${r.targets} stands of the finished build would reach them (${r.routed} with a way from my walk) - ${r.cells.size} cells make those ways${r.cells.size ? ' (e.g. ' + [...r.cells].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => (job.index.get(k) || {}).name + '@' + k + ' for ' + n).join(', ') + ')' : ''}${Object.keys(r.why || {}).length ? '; routed but not walked: ' + Object.entries(r.why).map(([w, e]) => `${e.n} ${w} (e.g. ${e.eg})`).join(', ') : ''} - ${Date.now() - t0}ms, longest slice ${tick.longest()}ms`)
  } catch (e) { log('build', `access plan failed: ${e.message}`) } finally { accessBusy = false }
}

// A FLOOR FOR NOW: a floor cell of the finished build's own way (accessFor) whose item is out of stock gets one of our filler blocks,
// as a player steps over a hole he has no block for yet - the way over it opens today, not when the wool comes. No scaffold: it
// stands in a cell of the build, which reads undone (cellDone) until its own block goes in - placeCell digs the filler for it. Only
// a cell the walk reaches a stand for, open in the design over it, and never one that would close a waiting hole's way in.
// One green wool before the first step of the castle's stairs shut 904 cells' stands off, 2026-12-23. A miss rests, longer each time
// (AND IT STAYS: remembered with the block laid - mem.floorNow - until its own goes in. A wrong block in a cell of the build is the
//  site clearing's to dig (obstructions, every castle round up to the band's top) and the walker's to dig through (the protector knew
//  only finished cells): the floor laid this round came out the next, laid and dug by turns; audit)
function floorNowAt (p, name) { const f = mem.get().floorNow; return !!f && f[key(p)] === name }
const floorMiss = new Map(); const FLOOR_MIN_CELLS = 8 // (placed now and dug out later: for fewer cells it costs what it saves)
const FLOOR_NOT_RE = /_slab$|_carpet$|_pressure_plate$|^snow$|^ladder$|vine|_door$|_trapdoor$|^scaffolding$|^water$|^lava$/
function floorsForNow (bot) {
  if (!accessMemo || accessMemo.job !== job || !reachCurrent(bot) || reach.capped || reach.island) return []
  const stock = wayStock(bot); const out = []
  for (const [k, n] of accessMemo.cells) {
    if (n < FLOOR_MIN_CELLS) continue
    const c = job.index.get(k); if (!c || c.clear || c.attach || c.follows || c.pour || c.foundation || FLOOR_NOT_RE.test(c.name)) continue
    const m = floorMiss.get(k); if (m && Date.now() - m.at < Math.min(2 * 3600000, 5 * 60000 * Math.pow(2, m.n - 1))) continue
    const b = world.at(bot, c.x, c.y, c.z); if (!b || !world.isAirish(b)) continue
    const up = job.index.get(key({ x: c.x, y: c.y + 1, z: c.z })); if (up && !up.clear) continue // (a cell over it: laid on the filler it would seal the cell in)
    if (!wayHoldItem(bot, c, detached, stock)) continue // (its own block is to hand: the pick's)
    if (holeFaces.has(k) || holdAround.has(k) || overWaitingHole(c) || belowWaits(bot, c)) continue
    out.push({ c, n })
  }
  return out.sort((a, b) => b.n - a.n)
}
async function layFloorForNow (bot) {
  if (myWay || myPillar.length || myLifts.length) return false
  for (const { c, n } of floorsForNow(bot).slice(0, 3)) {
    if (stepStop && stepStop()) return false
    const fil = fillerFor(bot); if (!fil) return false
    const pos = new Vec3(c.x, c.y, c.z); const miss = why => { const m = floorMiss.get(key(c)); floorMiss.set(key(c), { n: (m ? m.n : 0) + 1, at: Date.now() }); log('build', `no ${fil.name} for now into ${c.name} at ${move.fmt(c)} (the way for ${n} cells): ${why}`) }
    const f = world.feetPos(bot); const inIt = f.x === c.x && f.z === c.z && Math.abs(f.y - c.y) <= 1
    if (inIt || !act.reach(bot, pos, 4.3)) {
      const st = reachStandFor(bot, c)
      if (!st || (st.x === c.x && st.z === c.z)) { miss('no stand in my walk'); continue }
      const r = await goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'place', { place: false, shouldStop: stepStop || undefined }).catch(() => null)
      if (stepStop && stepStop()) return false
      if (!act.reach(bot, pos, 4.3)) { miss(`its stand not reached${r && r.why ? ' (' + r.why + ')' : ''}`); continue }
    }
    // (never the last opening of a room with work left in it - buildStep's own rule for every block it lays: the floor over a room
    //  reached from above only; audit)
    { const work = job.cells.filter(q => !q.clear && Math.abs(q.x - c.x) <= 12 && Math.abs(q.z - c.z) <= 12 && Math.abs(q.y - c.y) <= 4 && q !== c && cellDone(bot, q) !== true && !cellUnsourced(q) && !(ownFails(key(q)) >= 3 && !(cellFails.get(key(q)) || {}).shared))
      const jobUnbuilt = (x, y, z) => { const q = job.index.get(`${x},${y},${z}`); return !!q && !q.clear && cellDone(bot, q) !== true }
      const held = rooms.closesRoom(roomWorld(bot), c, { box: job.box, jobUnbuilt, work, standsOf: q => standsOf(bot, q) })
      if (held) { miss(`it would shut the room of ${held.cell.name} at ${move.fmt(held.cell)}`); continue } }
    if (!await act.place(bot, pos, fil.name, { allowZones: ['build', 'base'], noWalk: true }).catch(() => false)) { miss('would not go in'); continue }
    mem.update(m => { m.floorNow = m.floorNow || {}; m.floorNow[key(c)] = fil.name })
    log('build', `${fil.name} for now into ${c.name} at ${move.fmt(c)} - out of stock, and the castle's own way for ${n} cells goes over it`)
    floorMiss.delete(key(c)); reach = null; accessMemo = null
    return true
  }
  return false
}

// ---- THE SCAFFOLD RING (ring.js plans it; laid here, ledgered, kept while it serves) --------------------------------
// The castle's y129 band: every stand plan "none", led by "a build cell at the cell's height" - the columns beside a wall
// cell high up are the wall and the room's other build cells - and 1 placed in 15 minutes, 2026-10-07 16:34. A ledge of our
// own two under the layer, along the inside of the wall, walked like any floor and taken down when its cells are done.
const ring = require('./ring')
const way = require('./way')
const grassway = require('./grassway')
const ringTried = new Set() // cell@band: one ring try a cell a band
const RING_MS = 120000; const RING_MIN_CELLS = 3
// the cells a ring serves are done -> its blocks are ordinary site scaffold (the daily teardown's); until then kept
function ringHolds () {
  const rings = mem.get().rings || []; if (!rings.length || !job) return new Set()
  const keep = []; const hold = new Set()
  for (const r of rings) {
    // (a served cell holds it only while it is still to be built from it: never one no route can source, nor one its own
    //  misses gave up on (three and more) - kept for those, a ring would stand like the old filler pillars; audit)
    const open = (r.serves || []).some(k => { const c = job.index.get(k); if (!c || cellDone(globalBot, c) === true || cellUnsourced(c)) return false; const f = cellFails.get(k); return !(f && !f.shared && ownOf(f) >= 3) })
    if (open) { keep.push(r); for (const b of r.blocks || []) hold.add(key(b)) }
  }
  if (keep.length !== rings.length) mem.set('rings', keep) // (done serving: off the ledger - never a ring that lingers)
  return hold
}
let globalBot = null
function ringWorld (bot) {
  return {
    at: (x, y, z) => world.at(bot, x, y, z),
    isAirish: world.isAirish,
    isSolid: world.holdsBody,
    jobHas: (x, y, z) => !!job && job.index.has(`${x},${y},${z}`),
    airDown: (x, y, z) => { for (let k = 0; k <= 32; k++) { const b = world.at(bot, x, y - k, z); if (!b || world.isLavaBlock(b)) return null; if (!world.isAirish(b)) return k } return null },
    hot: (x, y, z) => { const b = world.at(bot, x, y, z); const u = world.at(bot, x, y - 1, z); return (!!b && world.HOT_RE.test(b.name)) || (!!u && world.HOT_RE.test(u.name)) },
    protected: (x, y, z) => walkProtected({ x, y, z }),
    SAFE_DROP: world.SAFE_DROP
  }
}
// what the room rules refuse a ring block at r: a doorway's foot or lintel, the last opening of a room or pocket with work
// inside, the last stand of a cell still to place, and our own way out (the same rules a build cell answers to)
// (BODY FIRST: asked only of the blocks the walkway takes (ring.js), the event loop back between them (ringTick); the stands
//  of the work cells read once a plan (standsMemo), and the last-stand question only of the cells within a stand's reach of
//  the block - a stand of q lies within 3 across and 4 under to 1 over it (standsOf's window); audit)
async function ringRefusal (bot, r, work, standsMemo = new Map(), tick = async () => {}) {
  const rw = roomWorld(bot)
  const stOf = q => { const k = key(q); let v = standsMemo.get(k); if (!v) { v = standsOf(bot, q); standsMemo.set(k, v) } return v }
  const jobUnbuilt = (x, y, z) => { const q = job.index.get(`${x},${y},${z}`); return !!q && !q.clear && cellDone(bot, q) !== true }
  if (rooms.doorwayAxis(rw, jobUnbuilt, r) || rooms.doorwayAxis(rw, jobUnbuilt, { x: r.x, y: r.y - 1, z: r.z })) return 'a doorway'
  const c = { x: r.x, y: r.y, z: r.z, name: 'cobblestone' }
  const near = work.filter(q => Math.abs(q.x - r.x) <= 6 && Math.abs(q.z - r.z) <= 6 && Math.abs(q.y - r.y) <= 4)
  if (rooms.closesRoom(rw, c, { box: job.box, jobUnbuilt, work: near, standsOf: stOf })) return 'closes a room'
  if (near.length && await rooms.closesPocketAsync(rw, c, { box: job.box, work: near, standsOf: stOf }, tick)) return 'closes a pocket'
  for (const q of near) { if (Math.abs(q.x - r.x) > 3 || Math.abs(q.z - r.z) > 3 || r.y - q.y > 2 || q.y - r.y > 5) continue; const st = stOf(q); if (st.length && st.every(p => p.x === r.x && p.z === r.z && (p.y === r.y || p.y + 1 === r.y))) return 'the last stand of ' + q.name; await tick() }
  if (wallsMeIn(bot, c)) return 'walls me in'
  return null
}
// the filler a ring may spend: a scaffold kind the pack holds more of than the build claims (move.movementsFor's rule)
// (and RING_RESERVE of it never: the step's own temporary supports - a ring that spent the last filler left the band's cells
//  "no filler for a temporary support"; audit)
const RING_RESERVE = 8
function ringSpare (bot) { return ringFiller(bot).reduce((s, e) => s + e.spare, 0) - RING_RESERVE }
// the slice helper: the event loop back once 8ms have run (walkReach's own measure)
function ringTicker () { let slice = Date.now(); let longest = 0; const tick = async () => { const d = Date.now() - slice; if (d > longest) longest = d; if (d > 8) { await new Promise(r => setImmediate(r)); slice = Date.now() } }; tick.longest = () => longest; return tick }
function ringFiller (bot) {
  const base = require('./base')
  return inv.items(bot).filter(i => FILLER_ITEMS.test(i.name) || i.name === 'cobblestone').map(i => i.name).filter((n, i, a) => a.indexOf(n) === i)
    .map(n => ({ n, spare: inv.count(bot, n) - base.buildNeedOf(n) })).filter(e => e.spare > 0).sort((a, b) => b.spare - a.spare)
}
async function ringFor (bot, c) {
  globalBot = bot
  // the cells round it with no stand and no pillar foot, the layer and the two over it (a cluster: one walkway serves them)
  const near = job.cells.filter(q => !q.attach && !q.follows && Math.abs(q.x - c.x) <= 4 && Math.abs(q.z - c.z) <= 4 && q.y >= c.y && q.y <= c.y + 2 && cellDone(bot, q) !== true)
  const needy = []; const tick = ringTicker(); const tp = Date.now()
  for (const q of near.slice(0, 40)) { if (reachStandFor(bot, q) === false && !feetFor(bot, q).some(f => !footBad(f))) needy.push(q); await tick() }
  if (!needy.some(q => key(q) === key(c))) needy.push(c)
  if (needy.length < RING_MIN_CELLS) { log('build', `no ring for ${c.name} at ${move.fmt(c)}: ${needy.length} cell${needy.length > 1 ? 's' : ''} round it without a stand (${RING_MIN_CELLS} wanted)`); return 0 }
  const work = job.cells.filter(q => !q.clear && Math.abs(q.x - c.x) <= 12 && Math.abs(q.z - c.z) <= 12 && Math.abs(q.y - c.y) <= 6 && cellDone(bot, q) !== true)
  const stand = (x, y, z) => reachCurrent(bot) && !reach.capped && reach.cells.has(`${x},${y},${z}`)
  const have = ringSpare(bot)
  if (have < RING_MIN_CELLS) { log('build', `ring waits: ${RING_MIN_CELLS - have} filler short (${RING_RESERVE} kept for the step's supports) for ${needy.length} cells at y${c.y} by ${move.fmt(c)}`); return 0 }
  const w = ringWorld(bot); const memo = new Map()
  const stats = []
  const opts = { stand, refused: r => ringRefusal(bot, r, work, memo, tick), tick, maxBlocks: Math.min(40, have), stats }
  // a ring at the height its edges hold (ring.js: two under the layer, then three, then four)
  const plan = await ring.planRing(w, needy, opts)
  // (the planner's own account: why none - the columns tried, free of the build and with head room, after the edge rule,
  //  the access found, the room rules' refusals)
  const why = stats.map(st => `ring y${st.y}: ${st.columns || 0} columns, ${st.free || 0} free, ${st.edges != null ? st.edges : '-'} edges hold, access ${st.access || '-'}${st.refused ? ', ' + st.refused + ' refused' : ''}${st.walkway != null ? ', walkway ' + st.walkway : ''}${st.serves != null ? ', serves ' + st.serves : ''}`).join('; ')
  log('build', `ring plan by ${move.fmt(c)}: ${needy.length} cells without a stand, ${plan ? plan.blocks.length + ' blocks at y' + plan.y : 'none'} - ${Date.now() - tp}ms, longest slice ${tick.longest()}ms (${why})`)
  if (!plan) {
    // (the cluster's answer for the band: its cells do not each plan again - one "none" a cluster; audit)
    for (const q of needy) ringTried.add(key(q) + '@' + planBand)
    log('build', `no ring for ${needy.length} cells at y${c.y}..${c.y + 2} by ${move.fmt(c)}: no walkway the rules allow, or no way up to one`); return 0
  }
  for (const q of needy) ringTried.add(key(q) + '@' + planBand) // (planned once for all of them)
  const tower = plan.access.kind === 'tower' ? plan.access.tower.length : 0
  if (have < tower + RING_MIN_CELLS) { log('build', `ring waits: ${tower + plan.blocks.length - have} filler short for ${needy.length} cells at y${c.y} by ${move.fmt(c)}`); return 0 }
  return layRing(bot, plan, needy, c)
}
async function layRing (bot, plan, needy, c) {
  const t0 = Date.now(); const stop = () => (stepStop && stepStop()) || Date.now() - t0 > RING_MS
  const laid = []; const serves = plan.serves.map(key)
  const ledger = p => { laid.push({ x: p.x, y: p.y, z: p.z }); mem.update(m => { m.scaffold = m.scaffold || []; m.scaffold.push({ x: p.x, y: p.y, z: p.z }); m.rings = m.rings || []; let r = m.rings.find(q => q.id === ringId); if (!r) { r = { id: ringId, y: plan.y, serves, blocks: [], at: Date.now() }; m.rings.push(r) } r.blocks.push({ x: p.x, y: p.y, z: p.z }) }) }
  const ringId = `${plan.y}:${plan.access.from.x},${plan.access.from.z}:${Date.now()}`
  const memo = new Map()
  log('build', `ring for ${needy.length} cells at y${c.y}..${c.y + 2} by ${move.fmt(c)}: ${plan.blocks.length} blocks at y${plan.y} from ${plan.access.kind === 'tower' ? 'a tower at ' + move.fmt(plan.access.from) : 'the stand ' + move.fmt(plan.access.from)}`)
  // the way up: to the access stand by the walk, then (a tower) up its column to the walkway's top
  const ar = await goSite(bot, new goals.GoalBlock(plan.access.from.x, plan.access.from.y, plan.access.from.z), 'ring', { place: false, shouldStop: stop })
  if (!ar || !ar.ok) { log('build', `ring by ${move.fmt(c)}: its access ${move.fmt(plan.access.from)} not reached (${ar ? ar.why : '?'})`); return 0 }
  if (plan.access.kind === 'tower') {
    for (let i = 0; i < 8 && Math.floor(bot.entity.position.y + 0.01) < plan.y + 1 && !stop(); i++) {
      const fill = ringFiller(bot)[0]; if (!fill || ringSpare(bot) < 1) break
      if (!await require('./gather').towerUp(bot, { allowZones: ['build', 'base'], builder: true, item: fill.n, onPlaced: q => ledger(q) })) break
    }
    if (Math.floor(bot.entity.position.y + 0.01) < plan.y + 1) {
      // (a tower short of its walkway serves nothing: it is this step's pillar - descendPillar takes it down - and no ring)
      for (const q of laid) myPillar.push(q)
      mem.update(m => { m.rings = (m.rings || []).filter(r => r.id !== ringId) })
      log('build', `ring by ${move.fmt(c)}: the tower stopped at y${Math.floor(bot.entity.position.y)} (${require('./gather').towerWhy() || '?'}) - its ${laid.length} blocks come down as a pillar`)
      return 0
    }
  }
  const w = ringWorld(bot)
  const work = job.cells.filter(q => !q.clear && Math.abs(q.x - c.x) <= 12 && Math.abs(q.z - c.z) <= 12 && Math.abs(q.y - c.y) <= 6 && cellDone(bot, q) !== true)
  let placed = 0; let prev = null; const ringLaid = [] // (the walkway's own blocks laid, in order - the take-back's list)
  for (const b of plan.blocks) {
    if (stop()) break
    // (each block asked again as the world stands now - the walkway's own rules, the room rules, our own way out)
    if (!ring.blockOk(w, b) || await ringRefusal(bot, b, work, memo, ringTicker())) { const bb = world.at(bot, b.x, b.y, b.z); if (bb && !world.isAirish(bb)) { prev = b; continue } break }
    await new Promise(r => setImmediate(r)) // (the event loop back after each block's room rules: body first)
    if (!act.reach(bot, new Vec3(b.x, b.y, b.z), 4.3) && prev) await move.goTo(bot, new goals.GoalBlock(prev.x, plan.y + 1, prev.z), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'along the ring', shouldStop: stop }).catch(() => null)
    const fill = ringFiller(bot)[0]; if (!fill || ringSpare(bot) < 1) { log('build', `ring by ${move.fmt(c)}: out of spare filler after ${placed} (${RING_RESERVE} kept for the step's supports)`); break }
    const ok = await act.place(bot, b, fill.n, { faceHint: [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]], allowZones: ['build', 'base'], keepExit: true }).catch(() => false)
    if (!ok) { log('build', `ring by ${move.fmt(c)}: the block at ${move.fmt(b)} would not go in - ${placed} of ${plan.blocks.length} laid`); break }
    ledger(b); placed++; prev = b; ringLaid.push(b)
    // (the cells round the new block: their stands as cached may list it - read again when asked; audit)
    for (const k0 of [...memo.keys()]) { const [x, y, z] = k0.split(',').map(Number); if (Math.abs(x - b.x) <= 3 && Math.abs(z - b.z) <= 3 && y - b.y <= 5 && b.y - y <= 2) memo.delete(k0) }
  }
  // STOPPED SHORT - a refusal, the filler, a place that failed, the time: the walkway as laid must hold its edges on its own
  // (ring.edgeClosure); the last blocks whose open side faces an unlaid candidate over a drop past SAFE_DROP are taken back,
  // from the one before them; what cannot be taken back is said (audit)
  if (ringLaid.length < plan.blocks.length) {
    const towerTop = plan.access.kind === 'tower' ? [plan.access.tower[plan.access.tower.length - 1]] : []
    const holds = () => ring.walkwayHolds(w, ringLaid, plan.y, towerTop) // (the tower's top's own edges as well: audit)
    while (ringLaid.length && !holds()) {
      const last = ringLaid[ringLaid.length - 1]; const back = ringLaid[ringLaid.length - 2] || towerTop[0] || null
      if (back) await move.goTo(bot, new goals.GoalBlock(back.x, plan.y + 1, back.z), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'back along the ring' }).catch(() => null)
      const dug = await act.dig(bot, new Vec3(last.x, last.y, last.z), { force: true, own: true, allowZones: ['build', 'base'], timeoutMs: 8000 }).catch(() => false)
      if (!dug) { log('build', `ring by ${move.fmt(c)}: the block at ${move.fmt(last)} has an open edge over a drop and would not come back (${act.lastDigWhy() || '?'}) - left, on the ledger`); break }
      ringLaid.pop(); placed--
      mem.update(m => { const r = (m.rings || []).find(q => q.id === ringId); if (r) r.blocks = r.blocks.filter(q => key(q) !== key(last)) })
      log('build', `ring by ${move.fmt(c)}: took back ${move.fmt(last)} - its edge faced an unlaid block over a drop`)
    }
    // (none of the walkway left: the tower alone is our pillar - descendPillar's, and no ring)
    if (!ringLaid.length && towerTop.length) { for (const q of laid) if (!plan.blocks.some(b => key(b) === key(q))) myPillar.push(q); mem.update(m => { m.rings = (m.rings || []).filter(r => r.id !== ringId) }) }
  }
  log('build', `ring by ${move.fmt(c)}: ${placed} of ${plan.blocks.length} laid at y${plan.y}${laid.length > placed ? ` (and ${laid.length - placed} in its tower)` : ''} in ${Math.round((Date.now() - t0) / 1000)}s - serves ${serves.length} cells`)
  reach = null; await walkReach(bot).catch(() => null)
  return laid.length
}

// ---- THE LIFT (ring.js planLift): up to a floor my walk does not reach, beside a cell with no stand -----------------
// A tower of our filler up beside a stand off my walk, its top level with that stand's floor: the body steps across and the
// floor is walked like any from then on - a roof's and upper story's cells had stands and pillar feet on floors no walk
// climbed to, and none from the floors it did (2026-11-15). THIS STEP'S SCAFFOLD: a tower is no way back up once left, so the
// lifts come down when the body is done up there - the next cell no stand of this floor's walk reaches, or the step's end
// (liftDown) - never left as a perch nobody reaches, each block of it "an old filler pillar"
let myLifts = [] // (the lifts up this step, the last on top: { top, tower: [..] as laid } - liftDown's)
// the stands off my walk a lift might go to for c: stands of the world as it is in an eye's reach of c (reachStandFor's
// window and rule), then the pillar feet feetFor refused for being off my walk alone - nearest the cell first
function liftTargets (bot, c) {
  if (!reachCurrent(bot) || reach.capped || reach.island) return []
  const ok = s => !reach.cells.has(key(s)) && world.standable(bot, s.x, s.y, s.z) && holdsStill(bot, s) && !move.underFloorAt(s) && !job.index.has(key(s)) && !job.index.has(key({ x: s.x, y: s.y + 1, z: s.z }))
  const out = []
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -5; dy <= 2; dy++) {
    const s = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
    if (eyeReaches(bot, s, c, 4.3) && ok(s)) out.push(s)
  }
  out.sort((a, b) => world.dist3(a, c) - world.dist3(b, c))
  const off = []; feetFor(bot, c, null, off)
  for (const f of off) { const s = { x: f.x, y: f.y, z: f.z }; if (ok(s) && !out.some(q => key(q) === key(s))) out.push(s) }
  return out
}
async function liftFor (bot, c, targets) {
  if (!targets.length) return false
  const tick = ringTicker(); const memo = new Map(); const stats = {}; const tp = Date.now()
  const work = job.cells.filter(q => !q.clear && Math.abs(q.x - c.x) <= 12 && Math.abs(q.z - c.z) <= 12 && Math.abs(q.y - c.y) <= 6 && cellDone(bot, q) !== true)
  const stand = (x, y, z) => reachCurrent(bot) && !reach.capped && reach.cells.has(`${x},${y},${z}`) && holdsStill(bot, { x, y, z })
  const plan = await ring.planLift(ringWorld(bot), targets.slice(0, 12), { stand, refused: r => ringRefusal(bot, r, work, memo, tick), tick, towerMax: TOWER_MAX, stats })
  log('build', `lift plan for ${c.name} at ${move.fmt(c)}: ${targets.length} stand${targets.length > 1 ? 's' : ''} off my walk for it, ${plan ? `a tower of ${plan.tower.length} from ${move.fmt(plan.from)} across to ${move.fmt(plan.target)}` : 'none'} (${Date.now() - tp}ms, ${stats.tried} columns${Object.keys(stats.why).length ? ': ' + Object.entries(stats.why).sort((a, b) => b[1] - a[1]).map(([r, n]) => n + ' ' + r).join(', ') : ''})`)
  if (!plan) return false
  if (ringSpare(bot) < plan.tower.length) { log('build', `lift waits: ${plan.tower.length - ringSpare(bot)} filler short (${RING_RESERVE} kept for the step's supports) for ${c.name} at ${move.fmt(c)}`); return false }
  const t0 = Date.now(); const stop = () => (stepStop && stepStop()) || Date.now() - t0 > RING_MS
  const ar = await goSite(bot, new goals.GoalBlock(plan.from.x, plan.from.y, plan.from.z), 'lift', { place: false, dig: false, shouldStop: stop }) // (the walk model's own route: no dug shortcut beside the build; audit F73-1)
  if (!ar || !ar.ok) { log('build', `lift for ${c.name} at ${move.fmt(c)}: its foot ${move.fmt(plan.from)} not reached (${ar ? ar.why : '?'})`); return false }
  const lift = { top: plan.tower[plan.tower.length - 1], tower: [] }; myLifts.push(lift)
  const gather = require('./gather')
  for (let i = 0; i < plan.tower.length && Math.floor(bot.entity.position.y + 0.01) < plan.target.y && !stop(); i++) {
    const fill = ringFiller(bot)[0]; if (!fill || ringSpare(bot) < 1) break
    if (!await gather.towerUp(bot, { allowZones: ['build', 'base'], builder: true, item: fill.n, onPlaced: q => { lift.tower.push({ x: q.x, y: q.y, z: q.z }); mem.update(m => { m.scaffold = m.scaffold || []; m.scaffold.push({ x: q.x, y: q.y, z: q.z }) }) } })) break
  }
  if (Math.floor(bot.entity.position.y + 0.01) < plan.target.y) { log('build', `lift for ${c.name} at ${move.fmt(c)}: the tower stopped at y${Math.floor(bot.entity.position.y)} (${gather.towerWhy() || '?'}) - it comes down`); await liftDown(bot); return false }
  const r = await move.goTo(bot, new goals.GoalBlock(plan.target.x, plan.target.y, plan.target.z), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'off the lift', shouldStop: stop }).catch(() => null)
  const sc = world.standCell(bot); const across = sc.x === plan.target.x && sc.z === plan.target.z && Math.abs(sc.y - plan.target.y) <= 1
  reach = null; await walkReach(bot).catch(() => null)
  log('build', `lift for ${c.name} at ${move.fmt(c)}: ${lift.tower.length} up from ${move.fmt(plan.from)}, ${across ? `across onto ${move.fmt(plan.target)} - ${reach ? reach.cells.size : '?'} stands in my walk from here` : `not across (${r ? r.why : '?'}) - it comes down`}`)
  if (!across) { await liftDown(bot); return false }
  return true
}
// DOWN THE LIFTS, THE LAST FIRST: this floor's own pillar (descendPillar), back onto the lift's top by the walk, its tower dug
// from under the feet (gather.climbDownPillar - each drop waited for, each fall checked); what will not come down is said and
// left on the ledger (the site's teardown)
async function liftDown (bot) {
  const gather = require('./gather')
  if (myPillar.length) await descendPillar(bot)
  const stands = p => { const b = world.at(bot, p.x, p.y, p.z); return !!b && !world.isAirish(b) }
  while (myLifts.length) {
    const lift = myLifts.pop(); const left = lift.tower.filter(stands)
    if (!left.length) continue
    const sc = world.standCell(bot)
    if (sc.x !== lift.top.x || sc.z !== lift.top.z) await move.goTo(bot, new goals.GoalBlock(lift.top.x, lift.top.y + 1, lift.top.z), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'back onto the lift' }).catch(() => null)
    const ours = q => left.some(p => p.x === q.x && p.y === q.y && p.z === q.z)
    const n = await gather.climbDownPillar(bot, ours, { allowZones: ['build', 'base'], force: true, own: true, max: left.length + 2 }).catch(() => 0)
    const still = lift.tower.filter(stands)
    log('build', `lift down from ${move.fmt(lift.top)}: ${n} of ${left.length} dug${still.length ? `, ${still.length} left standing (${still.slice(0, 4).map(p => move.fmt(p)).join(', ')}) - stopped: ${gather.downWhy() || 'not on its top'}` : ''}, me at ${move.fmt(world.standCell(bot))}`)
  }
  reach = null
}

// ---- THE WAY (way.js) - up to a stand for a cell my walk has none for, and back -------------------------------------
// Blocks of our own filler laid a step at a time from a stand of my walk, each stepped onto before the next, to a stand that
// reaches the cell with a face of it to click. Of the castle's 1034 cells placeable but out of reach on 2026-12-22 (a sample
// of 42), such a way led to 41, six blocks each. THIS TRY'S SCAFFOLD: it comes down as it went up, the last step first, before
// the builder goes on to a cell none of its stands reaches, and at the step's end - so it may stand in the castle's walking
// space and closes no room for good.
let myWay = null // { steps: [{x,y,z,lay,tower}] as walked, the walk's stand first }
const WAY_MAX = 24 // (blocks a way may take)
// (AND GROWN FROM ITS TOP, cell after cell: twice that. The roof is 17 to 24 blocks up from any stand of my walk, so up there the first cell had spent all a way
//  might take: it came down, and the next cell - 5 from its top - had one of 24 of its own, three times in three minutes on one foot, 2026-12-23 12:46. A way of
//  11 grown by ten more took six cells in 25s the same morning. What it still needs is the filler and the pickaxe's digs for all of it: wayOn's own bounds)
const WAY_GROWN = 48
// (and with the dusk near no more than is down again by night: the step stops at tod 12000, night is 12900, and a block comes down in 1.1 to 1.4s. Past it already:
//  down at the next cell that asks; audit)
const WAY_DUSK = 32
// how deep a fall the body may stand beside on it: crouched and a step at a time, and still a fall that leaves 12 hp
// (AND WHERE NO SUCH WAY LEADS TO A CELL, one that leaves 6: the tower's 15 cells at y141-147 stand 14 to 17 over any floor, no way with 11 at most reaches one of
//  them however long it is searched for - 60000 nodes - and each asked 6s of every step, 331s of a day's 84 plans that found none, 2026-12-23. Asked second, never
//  instead: the deep one is for what has no other. Below full health both are less, and wayUnsafe asks again before every step up)
const wayDrop = (bot, deep = false) => Math.max(world.SAFE_DROP, Math.floor(bot.health - (deep ? 6 : 12)) + 3)
// (strip: a way to a piece of our scaffold, to take it - no block of it goes where anything grows or lies: the finished build's ground, and a plant put out of its cell
//  is not put back)
function wayWorld (bot, strip = false) {
  return Object.assign(ringWorld(bot), strip ? { bare: (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && /(^|_)air$/.test(b.name) } } : {}, {
    usable: b => act.refUsable(b, true),
    floorTop: (x, y, z) => y + world.floorTop(world.at(bot, x, y, z)),
    fills: (x, y, z) => { const q = job && job.index.get(`${x},${y},${z}`); return !!q && !q.clear && cellDone(bot, q) !== true }
  })
}
// the faces of c a click can go on now, as points and the way each looks (none: its support goes in from beside it)
function wayFaces (bot, c) {
  if (c.strip) return [] // (dug, not placed: any side of it)
  return plansFor(c).filter(p => refOk(bot, c, p)).map(p => ({ n: p.off.map(v => -v), at: [c.x + 0.5 + p.off[0] * 0.5, c.y + 0.5 + p.off[1] * 0.5, c.z + 0.5 + p.off[2] * 0.5] }))
}
// (the eye over the floor as it is: on a carpet the stand's name is a block over the feet - "in reach" by it, walked to and
//  short every time, its cell and the five round it rested, 2026-12-23. A block of the way not laid yet is a whole one)
function wayReaches (bot, s, c, faces) {
  // (never from the cell itself: the block goes where the body stands)
  // (nor on top of the piece it is to dig: the way goes back over its own stands)
  if (s.x === c.x && s.z === c.z && c.y >= s.y - (c.strip ? 1 : 0) && c.y <= s.y + 1) return false
  const eyes = world.isSolid(world.at(bot, s.x, s.y - 1, s.z)) ? world.eyesAt(bot, s) : [s.y + 1.62]
  return eyes.every(ey => {
    const e = [s.x + 0.5, ey, s.z + 0.5]
    if (Math.hypot(e[0] - c.x - 0.5, e[1] - c.y - 0.5, e[2] - c.z - 0.5) > 4.2) return false
    return !faces.length || faces.some(f => (e[0] - f.at[0]) * f.n[0] + (e[1] - f.at[1]) * f.n[1] + (e[2] - f.at[2]) * f.n[2] > 0.05)
  })
}
// the stands of the way I can walk between up here (past its last tower: a tower is only dug down)
function wayTop () { if (!myWay) return []; let i = myWay.steps.length - 1; while (i > 0 && !myWay.steps[i].tower) i--; return myWay.steps.slice(i) }
// NO WALK BUT THE WAY'S OWN WHILE I STAND ON IT: act.place steps aside, out of a pocket or into reach by a walk that knows
// nothing of the way - its "anywhere but here" is a jump off a top three over a tower's floor, among the way's own blocks,
// and two finished cells were broken to get out of there, 2026-12-22 22:13. Asked before each such walk (act.place mayWalk)
let wayHeld = null // (the walk last refused, for placeCell: another stand of the way may do)
function offWayWalk (label) {
  if (!myWay) return true
  wayHeld = label
  log('build', `not off my way for a walk of the hand's own ("${label}")`)
  return false
}
function wayStandFor (bot, c) { if (!myWay) return null; const fs = wayFaces(bot, c); return wayTop().filter(s => wayReaches(bot, s, c, fs)).pop() || null }
// THE WAY'S OWN LEDGER (memory wayLaid, with the site's m.scaffold): a block on it as it is laid, off both as it is dug. What
// is on it with no way up is a way's leftovers - a fall, a flee, a death, a restart - for takeWayLeft
function wayLaidAdd (q) { const p = { x: q.x, y: q.y, z: q.z }; mem.update(m => { m.scaffold = m.scaffold || []; m.scaffold.push(p); m.wayLaid = m.wayLaid || []; m.wayLaid.push(p) }) }
function wayLaidGone (q) { const k = key(q); mem.update(m => { m.scaffold = (m.scaffold || []).filter(p => key(p) !== k); m.wayLaid = (m.wayLaid || []).filter(p => key(p) !== k) }) }
async function wayDig (bot, b) {
  if (keepsBuild(bot, b)) return false
  if (!await act.dig(bot, new Vec3(b.x, b.y, b.z), { noWalk: true, force: true, own: true, allowZones: ['build', 'base'], timeoutMs: 6000 }).catch(() => false)) return false
  wayLaidGone(b); return true
}
// WHY NOT TO STAND ON ONE NOW, or null: asked before it is begun and before every step up it
function wayUnsafe (bot, plan) {
  // (each by the bound it was planned with: an ordinary way read against the deep one went on up, hurt, where it had come down before; audit)
  if (plan.deepest > wayDrop(bot, plan.deep)) return `a ${plan.deepest}-block fall beside it at hp ${Math.round(bot.health)}`
  // (ON A DEEP ONE ANYTHING HOSTILE NEAR, not the shooters only: its 17 is the fall right beside it. Two and three blocks out it is 18 to 25 for all but a few of the castle's, dead at
  //  full health from 23 - a slip lands beside, a knock lands out there; audit)
  const s = reflex.hostiles(24).find(h => ((plan.deep && h.d <= 10) || reflex.shoots(h.e)) && reflex.canSee(h.e))
  return s ? `a ${s.e.name} in sight ${s.d.toFixed(0)}b off` : null
}
// A WAY'S LEFTOVERS DOWN FIRST, at a step's start before any cell: they stand where the room rules were never asked - it was to
// come down - and may stand in the castle's walking space. The site teardown's own hands, pillar and all, on those blocks alone;
// what it cannot take is the daily teardown's, said
async function takeWayLeft (bot, shouldStop) {
  if (myWay || !job || !site) return
  const all = mem.get().wayLaid || []; if (!all.length) return
  const at = p => world.at(bot, p.x, p.y, p.z)
  const left = all.filter(p => { const b = at(p); return !b || (FILLER_ITEMS.test(b.name) && !job.index.has(key(p))) })
  if (left.some(p => !at(p))) return // (not loaded: the next step's)
  let t0 = Date.now(); const ks = new Set(left.map(key))
  if (left.length) {
    log('build', `${left.length} blocks of a way left standing (${left.slice(0, 4).map(p => move.fmt(p)).join(', ')}) - down before anything else`)
    // (out of the safehouse first: the morning's step begins in bed, the door step walled for the night, and the house's own
    //  floor was the whole walk - "no stand in my walk, 34b off" for a way's two blocks, 2026-12-22 21:20)
    if (move.insideHut(bot.entity.position.floored())) {
      if (shouldStop && shouldStop()) return // (called in: the door stays shut)
      await move.crossDoor(bot, new goals.GoalBlock(left[0].x, left[0].y, left[0].z)).catch(e => log('build', `door crossing threw: ${e.message}`))
      t0 = Date.now() // (the door's time is not the teardown's)
    }
    // (from a perch or a shut floor, or a search cut at its cap, the walk's "no" is no verdict on them: what is left then is
    //  the next step's; audit)
    await walkReach(bot).catch(() => null); const sure = !!reach && !reach.island && !reach.capped && !move.insideHut(bot.entity.position.floored())
    let threw = null
    await removeScaffold(bot, { maxPasses: 1, walker: false, extra: left.filter(p => !isStray(bot, p.x, p.y, p.z)), keep: p => !ks.has(key(p)) || !!keepsBuild(bot, p), shouldStop: () => (shouldStop && shouldStop()) || Date.now() - t0 > 90000 }).catch(e => { threw = e })
    if (threw) { log('build', `a way's leftovers: ${threw.message} - kept for the next step`); return }
    if (shouldStop && shouldStop()) return // (the day's stop: the next step goes on with them)
    const still = left.filter(p => { const b = at(p); return b && !world.isAirish(b) })
    log('build', `a way's leftovers: ${left.length - still.length} of ${left.length} down in ${Math.round((Date.now() - t0) / 1000)}s${still.length ? `, ${still.length} left to ${sure ? 'the daily teardown, or to the finish where its walk is too low' : 'the next step - no walk off here'} (${still.slice(0, 4).map(p => move.fmt(p)).join(', ')})` : ''}`)
    reach = null
    if (still.length && !sure) { mem.set('wayLaid', still); return }
  }
  mem.set('wayLaid', [])
}
const onCell = (bot, s) => { const f = world.standCell(bot); return f.x === s.x && f.z === s.z && f.y === s.y }
// (READ STANDING, never in the air: off its own block onto a flower pot, a carpet or a slab the centring was over the middle
//  while the body still fell, and the cell read one too low - "the step back not made", the way left up, three times in 15,
//  each a minute's walk at the next step's start, 2026-12-22)
// (on a ladder there is no landing to wait for: let go, the body slides out of the cell it was asked to; audit 124)
function onRungs (bot) { const p = bot.entity.position; const b = world.at(bot, p.x, p.y, p.z); return !!b && (b.name === 'ladder' || world.climbableTrapdoor(b, world.at(bot, p.x, p.y - 1, p.z))) }
async function wayDown (bot) { if (!bot.entity.onGround && !onRungs(bot)) await landed(bot) }
// (ONE STEP OF THE WAY, ITS PRICES NOT SUMMED: the way's plan chose the stand - no fire on it, no fall past the hp - and the walk's own dear cells
//  made it no move at all: a drop beside the start's head room, 30, a drop and a fire beside the end's, 60, the fire at its feet, 30, past the
//  planner's 100. The blocks laid, the step onto them refused, off them the body went: three times by one campfire, 2026-12-23 10:16-10:39. In the
//  two columns of the step dear costs nothing, a refusal stays one; every other cell, and every other walk, as it was)
function stepMoves (bot, a, s) {
  const m = move.movementsFor(bot, { dig: false, place: false }); const orig = m.exclusionStep; const rules = m.exclusionAreasStep.slice()
  const own = p => p.y >= Math.min(a.y, s.y) && p.y <= Math.max(a.y, s.y) + 1 && ((p.x === a.x && p.z === a.z) || (p.x === s.x && p.z === s.z))
  m.exclusionStep = b => !b || !b.position || !own(b.position) ? orig(b) : rules.some(f => f(b) >= 100) ? 101 : 0
  return m
}
async function wayStep (bot, s, label) {
  const a = world.standCell(bot); const one = Math.abs(a.x - s.x) <= 1 && Math.abs(a.z - s.z) <= 1 && Math.abs(a.y - s.y) <= 1
  if (!onCell(bot, s)) await move.goTo(bot, new goals.GoalBlock(s.x, s.y, s.z), Object.assign({ timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label }, one ? { movements: () => stepMoves(bot, a, s) } : {})).catch(() => null)
  await wayDown(bot)
  if (!onCell(bot, s)) return false
  await act.centre(bot, 0.12)
  await wayDown(bot)
  return onCell(bot, s)
}
// ITS STEPS LAID AND WALKED, from the last stand of the way as it is: null, or why it stopped (what was laid is on the way)
async function wayLay (bot, plan) {
  const gather = require('./gather'); let fail = null
  for (const s of plan.steps.slice(1)) {
    if (stepStop && stepStop()) { fail = 'stopped'; break }
    await reflex.waitClear()
    { const u = wayUnsafe(bot, plan); if (u) { fail = u; break } }
    const prev = myWay.steps[myWay.steps.length - 1]
    if (!onCell(bot, prev)) { fail = `off it, at ${move.fmt(world.standCell(bot))}`; break } // (a fight or a flee took the body)
    // (on the list before the first block goes in: a step that fails half way comes down with the rest)
    const st = { x: s.x, y: s.y, z: s.z, lay: [], tower: s.tower }
    const laid = q => { st.lay.push({ x: q.x, y: q.y, z: q.z }); wayLaidAdd(q) }
    const fill = s.lay.length ? ringFiller(bot)[0] : null
    if (s.lay.length && !fill) { fail = 'out of filler'; break }
    if (s.tower) {
      const up = await gather.towerUp(bot, { allowZones: ['build', 'base'], builder: true, comesDown: true, item: fill.n, onPlaced: laid })
      if (st.lay.length) myWay.steps.push(st)
      if (!up || !onCell(bot, s)) { fail = `the tower stopped at ${move.fmt(world.standCell(bot))} (${gather.towerWhy() || '?'})`; break }
      continue
    }
    for (const b of s.lay) {
      if (!await act.place(bot, b, fill.n, { faceHint: [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]], allowZones: ['build', 'base'], noWalk: true, useRefs: true, timeoutMs: 6000 }).catch(() => false)) { fail = `the block at ${move.fmt(b)} would not go in`; break }
      laid(b)
    }
    myWay.steps.push(st)
    if (fail) break
    if (!await wayStep(bot, s, 'along the way')) { if (!(stepStop && stepStop()) && !reflex.active()) wayMissed.set(key(s), (wayMissed.get(key(s)) || 0) + 1); fail = `the step to ${move.fmt(s)} not made, at ${move.fmt(world.standCell(bot))}`; break }
  }
  return fail
}
// ON FROM ITS TOP, not down and up again: the next cell by a few blocks more, where that is less than the walk to its stand
// or, with none, than another way like this one was as first laid (never as it has grown: a long one would allow itself ever
// more). The way back down is the same either way. Four ways in a minute stood on one foot, each
// climbed for one cell, dug down and built again for a cell a block or two over, 2026-12-23 00:30. It comes down as one, last
// step first - so nothing of ours goes in a cell the way is walked back through
// (AND ANY READY CELL ROUND ITS TOP, not the order's first only: that one lay a floor down with a stand in my walk, so the way came down - and
//  ways of 13, 16 and 13 blocks went up in four minutes for three cells at y142-143 within ten of each other, two of them on one foot, 96 cells
//  of walk between, 2026-12-23 04:33. The cheapest of the nearest few; answers the cell it now stands at, or null)
const WAY_NEAR = 10; const WAY_ASKED = 6
// THE DIGS THE PICKAXES IN THE PACK HAVE FOR A WAY, a few kept for the cells' own: a way takes no more blocks than they dig back down. The step
// asked for 32 uses at its start and for one at every cell - the last went 22 blocks up a way, and it came down by hand, ten blocks at 10s
// each and the cobble lost, 2026-12-23 10:18. With none in the pack no bound: by hand it is, as before
function pickSpare (bot) {
  const l = inv.items(bot).filter(i => i.name.endsWith('_pickaxe') && !inv.isWand(i.name)).map(i => inv.durabilityLeft(bot, i)).filter(n => n > 0)
  return l.length ? l.reduce((a, n) => a + n, 0) - 4 : Infinity
}
async function wayOn (bot, first, ready = []) {
  const top = myWay.steps[myWay.steps.length - 1]
  if (myPillar.length || !wayTop().some(s => onCell(bot, s))) return null
  const n0 = myWay.steps.reduce((a, s) => a + s.lay.length, 0)
  const t0 = Date.now(); const tick = ringTicker()
  const keep = new Set(myWay.steps.flatMap(s => [0, 1, 2].map(d => `${s.x},${s.y + d},${s.z}`))); const foot = myWay.steps[0]
  const near = ready.filter(q => q !== first && !q.foundation && world.dist3(q, top) <= WAY_NEAR && !act.reach(bot, new Vec3(q.x, q.y, q.z), 4.3)).sort((a, b) => world.dist3(a, top) - world.dist3(b, top))
  // (AT THE BOUND THE WAY WENT UP WITH: from up here "no safe way" is only none from this top, in 1000 nodes - the cell may have one from another foot, and
  //  an ordinary way must not grow into a deep one for it. Where it has none, wayFor says so and goes up deep; its next cells then go on from there; audit)
  let best = null; const no = [] // (why it is not gone on with, said on the way down's line's heels: 117s of a 414s step were ways coming down, 2026-12-23 21:27. Evidence only)
  for (const c of [first, ...near].slice(0, WAY_ASKED)) {
    if (stepStop && stepStop()) return null // (dusk or a call: down now, not five plans more on the tower; audit)
    if (c.foundation) continue
    // (a stand in my walk: down and to it FROM THE FOOT, at the least as the crow walks. Its length from up here was taken for
    //  that - a stand one step along the finished build read as "down is cheap", seven blocks dug and laid again for a cell two
    //  over, 2026-12-23. And no block may be needed at all: the walk along is a plan of none)
    const v = standWalk(bot, c); const st = v && v.ok ? reachStandFor(bot, new Vec3(c.x, c.y, c.z)) : null
    const other = v && v.ok ? (st ? Math.abs(st.x - foot.x) + Math.abs(st.y - foot.y) + Math.abs(st.z - foot.z) : 0) : myWay.cost
    const room = Math.min((world.ticksUntilNight(bot) < 3600 ? WAY_DUSK : WAY_GROWN) - n0, Math.floor(other / way.LAY), ringSpare(bot), pickSpare(bot) - n0, best ? Math.floor(best.plan.cost / way.LAY) : Infinity)
    if (room < 0 || other <= 0) { no.push(`${c.name} ${world.dist3(c, top).toFixed(0)}b: ${room < 0 ? 'no blocks left for it' : 'a stand by its foot'}`); continue }
    const stats = {}; const faces = wayFaces(bot, c)
    const plan = await way.planWay(wayWorld(bot, !!c.strip), { starts: [{ x: top.x, y: top.y, z: top.z, cost: 0 }], keep, walk: wayWalk(bot), stand: (x, y, z) => !stepBad({ x, y, z }) && world.standable(bot, x, y, z), target: c, goal: s => holdsStill(bot, s) && wayReaches(bot, s, c, faces), edgeDrop: wayDrop(bot, myWay.deep), maxBlocks: room, maxNodes: 1000, tick, stats })
    if (!plan) no.push(`${c.name} ${world.dist3(c, top).toFixed(0)}b: none of ${room} blocks (${stats.nodes} nodes)`); else if (plan.cost >= other) no.push(`${c.name} ${world.dist3(c, top).toFixed(0)}b: ${Math.round(plan.cost)} against ${Math.round(other)}`)
    if (!plan || plan.cost >= other || (best && plan.cost >= best.plan.cost)) continue
    plan.deep = myWay.deep; plan.deepest = Math.max(plan.deepest, myWay.deepest) // (the way back is over all of it, at the hp of now)
    const u = wayUnsafe(bot, plan); if (u) no.push(`${c.name}: ${u}`); else best = { c, plan, other, nodes: stats.nodes }
  }
  if (!best) log('build', `the way of ${n0} goes no further (${ringSpare(bot)} filler over, ${near.length} more cells near its top, ${Date.now() - t0}ms): ${no.join('; ') || 'nothing asked'}`)
  if (!best || !wayTop().some(s => onCell(bot, s))) return null
  const { c, plan, other } = best
  myWay.deepest = plan.deepest
  // (from another stand of its top: along it to the last one)
  for (let j = myWay.steps.findIndex(s => onCell(bot, s)) + 1; j < myWay.steps.length; j++) if (!await wayStep(bot, myWay.steps[j], 'along the way')) return null
  const fail = await wayLay(bot, plan)
  log('build', `on along the way to ${c.name} at ${move.fmt(c)}${c === first ? '' : ' (near its top)'}: ${plan.blocks.length} more on ${n0}, to ${move.fmt(plan.target)} - ${fail || 'there'} (${best.nodes} nodes, ${Date.now() - t0}ms in all; ${Math.round(plan.cost)} against ${Math.round(other)})`)
  reach = null; await walkReach(bot).catch(() => null)
  return fail ? null : c
}
let wornSaid = 0
async function wayFor (bot, c) {
  if (myWay) await wayBack(bot) // (one at a time: a second forgot the first's blocks; audit)
  if (!reachCurrent(bot) || reach.capped) return false
  const most = Math.min(WAY_MAX, pickSpare(bot))
  if (most < 1) { if (Date.now() - wornSaid > 60000) { wornSaid = Date.now(); log('build', `no way built to ${c.name} at ${move.fmt(c)}: the pickaxe has no digs left to take one down again`) } return false }
  const t0 = Date.now(); const tick = ringTicker(); const stats = {}; const faces = wayFaces(bot, c)
  // (A FOOT COSTS THE WALK TO IT, in the plan's own unit - a walked cell, a block LAY of them: at nothing, the way of the fewest
  //  blocks won from wherever it began. Two blocks saved for 111 and 127 cells of walk, 209s of 395 on the legs, 2026-12-22)
  const far = reachFromHere(bot) ? s => reach.depth.get(key(s)) || 0 : () => 0
  // (strip: no walk back to where I stand now is asked - every cell of the search has a walk out already, the one-way pockets are left out of it. The morning's search began on
  //  the hut's roof, a hop down from the site and none back up: the roof was all its two-way ground, "no stand of my walk within 20" of 33 pieces, 2026-12-24 22:30)
  const feet = (side, down) => {
    const l = []
    for (let dx = -side; dx <= side; dx++) for (let dz = -side; dz <= side; dz++) for (let dy = -down; dy <= 4; dy++) {
      const s = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
      if (!reach.cells.has(key(s)) || !holdsStill(bot, s) || (!c.strip && reach.twoWay && backToStart(bot) && !reach.twoWay.has(key(s)))) continue
      l.push(Object.assign(s, { cost: far(s) }))
    }
    return l
  }
  const said = r => { log('build', `way to ${c.name} at ${move.fmt(c)}: ${r}`); return false }
  const planFrom = (starts, deep) => way.planWay(wayWorld(bot, !!c.strip), { starts, walk: wayWalk(bot), stand: (x, y, z) => !stepBad({ x, y, z }) && world.standable(bot, x, y, z), target: c, goal: s => holdsStill(bot, s) && wayReaches(bot, s, c, faces), edgeDrop: wayDrop(bot, deep), maxBlocks: most, maxNodes: 4000, tick, stats })
  // THE FEET FURTHER OUT TOO: the castle's top is one floor of 109 stands with 140 blocks in stock waiting round it, and no foot within
  // 14 of most of them - the way goes up at its edge and over it. "No stand of my walk within 14", and the step ended after four blocks, 2026-12-23 11:48
  // (ALL OF THEM AT ONCE: the search takes the near one first by itself - its guess is the way left. Asked in two rings, each again with every foot alike, a cell with
  //  no way was searched for four times: over the castle's 41 cells out of reach the one search finds the same 27, 1.6 times faster; 2026-12-23)
  let plan = null; let deep = false
  const starts = feet(20, 24); const asked = starts.length; await tick()
  for (const d of [false, true]) {
    if (plan || !asked || (stepStop && stepStop())) break
    if (d && !stats.why['a stand over a drop']) break // (no drop stood in the way: a deeper one finds nothing either)
    deep = d; plan = await planFrom(starts, d); if (plan) plan.deep = d
  }
  // (AND STRAIGHT UP BESIDE IT, A LEDGE ROUND THE TOWER HALF WAY, where the fall was what stood in the way of every other: way.planTower. As long as a way may grow, its foot on whatever
  //  my walk stands on under the cell: a roof's tip is that far over the ground)
  let whole = true // (the tower asked with all a way may take: with less - dusk, a worn pickaxe - its none is no verdict on the cell; audit)
  if (!plan && !(stepStop && stepStop()) && (!asked || stats.why['a stand over a drop'])) {
    // (never with the dusk near: its ledge is walked round on the way down, the seconds WAY_DUSK does not count; audit)
    const cap = world.ticksUntilNight(bot) < 3600 ? 0 : Math.min(WAY_GROWN, pickSpare(bot)); const under = cap > 0 ? feet(4, WAY_GROWN) : []
    whole = cap === WAY_GROWN
    // (the open cells round it that the same stand would place too, each on a face that stands or is a cell's still to come)
    const next = c.strip ? [] : job.cells.filter(q => q !== c && !q.clear && !q.foundation && world.dist3(q, c) <= 5 && cellDone(bot, q) !== true).map(q => ({ q, faces: plansFor(q).filter(p => refOk(bot, q, p) || job.index.has(key({ x: q.x + p.off[0], y: q.y + p.off[1], z: q.z + p.off[2] }))).map(p => ({ n: p.off.map(v => -v), at: [q.x + 0.5 + p.off[0] * 0.5, q.y + 0.5 + p.off[1] * 0.5, q.z + 0.5 + p.off[2] * 0.5] })) })).filter(q => q.faces.length)
    if (under.length) plan = await way.planTower(wayWorld(bot, !!c.strip), { starts: under, target: c, goal: s => holdsStill(bot, s) && wayReaches(bot, s, c, faces), edgeDrop: wayDrop(bot, true), maxBlocks: cap, also: s => next.reduce((n, e) => n + (wayReaches(bot, s, e.q, e.faces) ? 1 : 0), 0), alsoAll: next.length, tick, stats })
    if (plan) plan.deep = deep = true
  }
  if (stepStop && stepStop() && !plan) return false // (called off: no verdict on the cell)
  if (!asked && !plan) return said('no stand of my walk within 20 of it')
  const ms = Date.now() - t0
  if (!plan && bot.health >= 20 && !reach.island && most === WAY_MAX && whole) { if (c.strip) noStrip.set(key(c), c.strip); else compNoWay.add(key(c)) } // (hurt, the fall allowed beside a stand is smaller - wayDrop: no verdict on the cell; nor is a closed floor's none, nor a worn pickaxe's)
  if (!plan) return said(`none (${ms}ms, ${stats.nodes} nodes, longest slice ${tick.longest()}ms${Object.keys(stats.why).length ? '; ' + Object.entries(stats.why).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([r, n]) => n + ' ' + r).join(', ') : ''}${stats.towerWhy ? '; straight up: ' + (Object.entries(stats.towerWhy).map(([r, n]) => n + ' ' + r).join(', ') || 'no foot under it') : ''})`)
  { const u = wayUnsafe(bot, plan); if (u) return said(`waits - ${u}`) }
  // (DAYLIGHT FOR ALL OF IT - there, up, the work, down: a block goes in and comes out again in about 3s, a walked cell is 0.3s, the chests a minute. The scaffold can wait a night)
  if (c.strip) {
    const secs = 30 + plan.blocks.length * 3 + far(plan.from) * 0.3 + (ringSpare(bot) < plan.blocks.length ? 60 : 0)
    if (world.ticksUntilNight(bot) < WAY_LIGHT + secs * 20) return said(`waits for the day - ${plan.blocks.length} blocks, about ${Math.round(secs)}s there, up and down`)
  }
  // (to its foot with the blocks for it in hand. Off a closed floor none are fetched: the walk to the chests is the way out through the
  //  build's own wall, and the foot is no walk back; audit)
  const foot = plan.from; const toFoot = () => goSite(bot, new goals.GoalBlock(foot.x, foot.y, foot.z), 'way', { place: false, dig: false, shouldStop: stepStop || undefined })
  if (ringSpare(bot) < plan.blocks.length) { if (!reach.island) await ensureScaffold(bot, plan.blocks.length + RING_RESERVE, { shouldStop: stepStop }).catch(() => {}); if (ringSpare(bot) < plan.blocks.length) return said(`waits - ${plan.blocks.length - ringSpare(bot)} filler short`) }
  const r0 = await toFoot(); await wayDown(bot)
  if (!onCell(bot, foot)) return said(`its foot ${move.fmt(foot)} not reached (${r0 ? r0.why : '?'})`)
  myWay = { steps: [{ x: foot.x, y: foot.y, z: foot.z, lay: [], tower: false }], cost: plan.cost, deepest: plan.deepest, deep: plan.deep }
  await act.centre(bot, 0.12); await wayDown(bot)
  const fail = await wayLay(bot, plan)
  const n = myWay.steps.reduce((a, s) => a + s.lay.length, 0)
  log('build', `way to ${c.name} at ${move.fmt(c)}: ${n} of ${plan.blocks.length} blocks from ${move.fmt(foot)} to ${move.fmt(plan.target)}, ${plan.deepest === Infinity ? 'a bottomless' : 'a ' + plan.deepest + '-block'} fall beside it at most - ${fail ? fail + ': it comes down' : 'there'} (planned in ${ms}ms${plan.ledges ? `, straight up with ${plan.ledges} ledge${plan.ledges > 1 ? 's' : ''} round it` : deep ? ', the deep fall: no other way' : ''}, ${stats.nodes} nodes, longest slice ${tick.longest()}ms; ${Math.round((Date.now() - t0) / 1000)}s in all)`)
  reach = null
  if (fail) { await wayBack(bot); return false }
  await walkReach(bot).catch(() => null)
  return true
}
// BACK DOWN IT, the last step first: from the step before, the blocks laid for the one left are dug. What a finished cell of
// the build hangs on stays (keepsBuild), said, on the ledger - the site's teardown has it
async function wayBack (bot) {
  if (!myWay) return
  const began = Date.now() // (the way down is not the cell's time, whoever asked for it: its clock is moved on by it below)
  const w = myWay; const gather = require('./gather')
  if (myPillar.length) await descendPillar(bot)
  const there = p => { const b = world.at(bot, p.x, p.y, p.z); return !!b && !world.isAirish(b) }
  let dug = 0; let why = null; const fill0 = ringSpare(bot)
  if (stepStop && stepStop()) log('build', 'the step is stopped - down off my way first')
  // (a step begun and never stood on: its blocks are dug from the one the body is on)
  let i = w.steps.length - 1
  if (i > 0 && !onCell(bot, w.steps[i]) && onCell(bot, w.steps[i - 1])) { for (const b of w.steps[i].lay.slice().reverse()) if (there(b) && await wayDig(bot, b)) dug++; i-- }
  else if (i > 0 && !onCell(bot, w.steps[i])) {
    // (still on it, no tower between - another stand of its top: along it, step by step. The walk search reads up there
    //  "perched", no answer, and the way stayed up with me on it; audit)
    const on = w.steps.findIndex(s => onCell(bot, s))
    if (on >= 0 && !w.steps.slice(on + 1).some(s => s.tower)) {
      for (let j = on + 1; j <= i && !why; j++) if (!await wayStep(bot, w.steps[j], 'back along the way')) why = `not back on its top ${move.fmt(w.steps[i])}, at ${move.fmt(world.standCell(bot))}`
    } else {
      // (off it: back up only by a walk there is, from where I am now - after a fall its top is a tower away, and a walk asked
      //  for it ends in the surfacing climb, digging and towering through the castle; audit)
      reach = null; await walkReach(bot).catch(() => null)
      if (!reach || !reach.cells.has(key(w.steps[i]))) why = `no walk back onto its top ${move.fmt(w.steps[i])}`
      else {
        await goSite(bot, new goals.GoalBlock(w.steps[i].x, w.steps[i].y, w.steps[i].z), 'way', { place: false, dig: false }).catch(() => null)
        if (!await wayStep(bot, w.steps[i], 'back onto the way')) why = `not back on its top ${move.fmt(w.steps[i])}, at ${move.fmt(world.standCell(bot))}`
      }
    }
  }
  for (; i > 0 && !why; i--) {
    const s = w.steps[i]; const p = w.steps[i - 1]
    if (s.tower) {
      dug += await gather.climbDownPillar(bot, q => s.lay.some(b => key(b) === key(q)) && !keepsBuild(bot, q), { allowZones: ['build', 'base'], force: true, own: true, max: 2, onDug: wayLaidGone }).catch(() => 0)
      if (!onCell(bot, p)) why = `the tower's block under ${move.fmt(s)} stays (${gather.downWhy() || 'the build hangs on it'})`
      continue
    }
    if (!await wayStep(bot, p, 'back along the way')) { why = `the step back to ${move.fmt(p)} not made, at ${move.fmt(world.standCell(bot))}`; break }
    for (const b of s.lay.slice().reverse()) if (there(b) && await wayDig(bot, b)) dug++
  }
  myWay = null; reach = null; cellEnd += Date.now() - began
  const left = w.steps.flatMap(s => s.lay).filter(there)
  log('build', `way down: ${dug} of ${dug + left.length} dug${left.length ? `, ${left.length} left standing (${left.slice(0, 5).map(p => move.fmt(p)).join(', ')})${why ? ' - ' + why : ''}, down at the next step's start` : ''}, me at ${move.fmt(world.standCell(bot))}, ${ringSpare(bot) - fill0} filler back in the pack`)
}

// THE STAND PLAN, SAID ONCE A CELL A BAND: a walk-search stand, else a pillar foot, else none - and for none, why each column
// round it was no foot. The upper layers' reach misses were 70% of a step at y129-130 with nothing to say which of these
// the cells lacked, 2026-10-07 16:21 - the data that decides between feetFor's rules and a scaffold ring (measurement only)
const planSaid = new Set(); let planBand = null
function standPlanSay (bot, c, pos) {
  const k = key(c) + '@' + planBand; if (planSaid.has(k)) return
  planSaid.add(k); if (planSaid.size > 5000) planSaid.clear()
  try {
    const rs = reachStandFor(bot, pos)
    let what
    if (rs) what = `walk stand ${move.fmt(rs)}`
    else if (rs === null) what = `the walk search has no answer from here (${reachWhyNone(bot)})`
    else {
      const rej = {}; const f = feetFor(bot, c, rej).filter(q => !footBad(q))
      what = f.length ? `pillar foot ${move.fmt(f[0])} (${f.length} feet)` : `none - no walk stand, no pillar foot (${Object.entries(rej).sort((a, b) => b[1] - a[1]).map(([r, n]) => n + ' ' + r).join(', ') || 'no column'})`
    }
    const me = world.standCell(bot)
    log('build', `stand plan for ${c.name} at ${move.fmt(c)} (band y${planBand}, me ${move.fmt(me)}, ${c.y - me.y >= 0 ? '+' : ''}${c.y - me.y}): ${what}`)
  } catch {}
}
// (getInReach's short cut past the look-at walker: taken once a cell - its next try walks - and never when the step has
//  nothing else to try; audit)
const noStandOnce = new Set()
let stepTry = null // ({ k, alone, last }: the build step's own try of the cell - only that caller knows a "not tried"; hut.js and the rest never get the short cut. last: the job's last cells)
// (where a try's time goes, for the step profile: the walk into reach (with its pillars), the digs clearing the cell - the
//  rest is the place itself; 22% of castle time went to placing at ~2s a block, 2026-09-28 - measured, not guessed)
const placeProf = { reach: 0, dig: 0 }
const sealSaid = new Set() // (cells covered for want of a route: said once)
const detSaidN = new Map() // (out-of-stock cells kept open, an item: said at its 1st, 2nd, 4th... cell)
const timed = async (k, p) => { const t = Date.now(); try { return await p } finally { placeProf[k] += Date.now() - t } }
// THE GROUND OPENED FOR A PLANT'S SOIL: the dirt in hand first (opened without it, the rim's wall stands open for as long as the dirt takes), the builder's own
// walk to a stand beside the hole (foundationStand, goSite - the dig's own look-at walk is the one that ended in a pocket under the floor, 2026-12-24 01:53), never
// from on top of it - two blocks go from under the feet -, then what stands in the plant's cell. The block in the soil's own cell is the placer's next dig.
// null: open, or nothing to open; else why not; audit
async function openSoil (bot, c, cur, own) {
  const uc = job && job.index.get(key({ x: c.x, y: c.y + 1, z: c.z })); const ub = world.at(bot, c.x, c.y + 1, c.z)
  const over = !!uc && !!ub && !world.isAirish(ub) && !world.isLiquidWater(ub) && !act.REPLACEABLE_RE.test(ub.name) && cellDone(bot, uc) !== true
  if (!over && !world.isSolid(cur)) return null
  if (!pickItem(bot, c)) return 'no dirt in hand - the ground stays shut until there is'
  const pos = new Vec3(c.x, c.y, c.z); const onIt = () => { const f = world.feetPos(bot); return f.x === c.x && f.z === c.z }
  if (onIt() || !act.reach(bot, pos, 4.3)) {
    await walkReach(bot).catch(() => null)
    const st = foundationStand(bot, c)
    if (!st) return 'no stand beside it to open the ground from'
    const r = await timed('reach', goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'soil', { doors: false, shouldStop: cellStop })).catch(() => null)
    if (r && r.why === 'shut in') return 'shut in - the escape has the body'
    if (onIt() || !act.reach(bot, pos, 4.3)) return `its stand ${move.fmt(st)} was not reached (${r ? r.why || 'arrived, out of reach' : 'no answer'})`
  }
  if (over && !await timed('dig', act.dig(bot, ub.position, Object.assign({}, own, { noWalk: true })))) return `could not clear the ${ub.name} out of the plant's cell over it (${act.lastDigWhy() || '?'})`
  return null
}
const onFiller = new Set() // (pour cells being poured against a filler in the pour cell under them - placeCell)
// THE RIGHT BLOCK THE WRONG WAY ROUND: let in with any axis while nothing stood on its own side (relaxAxis), it read as done for good - the castle was "13849 of 13849" with 49 logs and
// bales lying across, 33 of them to be seen, and a finished build is the blueprint's block AND its way round, 2026-12-24. Found by the world, never by the list alone: many a relaxed one lies right
function liesWrong (bot, c) {
  if (!c || !c.want || !c.want.axis) return false
  const b = world.at(bot, c.x, c.y, c.z); if (!b || !nameOk(c, b.name)) return false
  const a = propsOf(b).axis; return a != null && String(a) !== String(c.want.axis)
}
function wrongWay (bot) { return job ? (mem.get().axisRelaxed || []).map(k => job.index.get(k)).filter(c => c && !c.clear && !c.foundation && liesWrong(bot, c)) : [] }
// (WHY IT CANNOT BE TURNED NOW, read before its block comes out: null, it can. What hangs on it would come down with it - a pot stands on nothing, it stays)
const POT_RE = /^(potted_\w+|flower_pot)$/
function turnHeld (bot, c) {
  const it = pickItem(bot, c); if (!it) return 'no block for it in hand'
  if (![1, -1].some(s => refOk(bot, c, { off: ['x', 'y', 'z'].map(a => a === c.want.axis ? s : 0) }))) return 'nothing to place it against on its own side'
  const up = world.at(bot, c.x, c.y + 1, c.z); if (up && (world.FALLING_RE.test(up.name) || GRAVITY_RE.test(up.name))) return `the ${up.name} on it would fall`
  for (const [dx, dy, dz] of ALL_FACES) {
    const q = job.index.get(key({ x: c.x + dx, y: c.y + dy, z: c.z + dz })); if (!q || !q.sup || key(q.sup) !== key(c)) continue
    const b = world.at(bot, q.x, q.y, q.z); if (b && !world.isAirish(b) && !POT_RE.test(b.name)) return `the ${b.name} at ${move.fmt(q)} hangs on it`
  }
  return null
}
// ONE BLOCK TURNED: out and straight in again its own way, from where I stand - the block in hand, the face and the reach proven while the old one is still in. A miss puts it back
// at once as it was (any axis), so no cell stays open and the count never falls; the reach is placeCell's own (its stand, its pillar, its way)
let turnOpen = null // (the cell a turn has open this moment: its block is in the hand - status())
async function turnCell (bot, c, pos, own, getInReach) { try { return await turnCellInner(bot, c, pos, own, getInReach) } finally { turnOpen = null } }
// (the block that just came out, back into the pack, and me back in reach of its cell: it is its own spare. Never with a hurt body)
async function ownDrop (bot, pos, name, getInReach) {
  if (bot.health <= reflex.hurtLine()) return
  const mine = e => e.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) <= 6
  for (const t = Date.now(); Date.now() - t < 1000 && !inv.count(bot, name) && !act.droppedItems(bot, 8).some(mine);) await act.sleep(50) // (the drop comes a tick or two after the block goes)
  if (!inv.count(bot, name)) await act.collectDrops(bot, { radius: 8, maxMs: 6000, only: mine, dig: false, place: false /* a thing on the floor of a standing build: five cells of ground went for a door a storey up, 2026-12-25 */ }).catch(() => 0)
  log('build', `no ${name} left for the cell open at ${move.fmt(pos)} - its own block ${inv.count(bot, name) ? 'picked up again' : 'not got back'}`)
  if (inv.count(bot, name) && !act.reach(bot, pos, 4.3)) await timed('reach', getInReach(null)).catch(() => false)
}
async function turnCellInner (bot, c, pos, own, getInReach) {
  const why = w => { lastPlaceFail = w; return false }
  let no = turnHeld(bot, c); if (no) return why(no)
  if (!act.reach(bot, pos, 4.3) && !await timed('reach', getInReach(null))) return false
  if (!act.reach(bot, pos, 4.3)) return why('could not get within reach')
  no = turnHeld(bot, c) || (act.holdsUsUp(bot, pos) ? 'i stand on it' : null); if (no) return why(no)
  if (!liesWrong(bot, c)) return cellDone(bot, c) === true
  if (cellStop()) return why('stopped') // (the last look before it comes out: dusk leaves it as it is)
  const was = propsOf(bot.blockAt(pos)).axis; const name = pickItem(bot, c).name; const opts = { allowZones: ['build', 'base'], sneak: true, useRefs: true, accept: b => nameOk(c, b.name) }
  const own2 = plansFor(c).filter(p => refOk(bot, c, p))
  if (!own2.length) return why('nothing to place it against on its own side')
  if (!await timed('dig', act.dig(bot, pos, Object.assign({}, own, { noWalk: true })))) return why(`could not dig it out${act.lastDigWhy() ? ': ' + act.lastDigWhy() : ''}`)
  turnOpen = key(c)
  if (!inv.count(bot, name)) await ownDrop(bot, pos, name, getInReach)
  const n0 = inv.count(bot, name)
  if (n0 && await act.place(bot, c, name, Object.assign({ plans: own2, noWalk: true }, opts)).catch(() => false) && cellDone(bot, c) === true) {
    // (THE SPARE IS SPENT WHEN THE PACK SAYS SO: the server takes it off a tick after the block stands. The next turn, from the same stand, read a spare that was gone, took its
    //  block out and had none to put back, 2026-12-24 17:52. Half a second at most)
    surveyCache = null; for (const t = Date.now(); Date.now() - t < 500 && inv.count(bot, name) >= n0;) await act.sleep(25)
    return true
  }
  relaxAxis(c); surveyCache = null
  const b = bot.blockAt(pos)
  if (!b || world.isAirish(b) || world.isLiquidWater(b)) {
    if (n0 && !inv.count(bot, name)) await ownDrop(bot, pos, name, getInReach)
    const it = pickItem(bot, c); const back = ALL_FACES.map(off => ({ off })).filter(p => refOk(bot, c, p)).sort((p, q) => (q.off['xyz'.indexOf(was)] !== 0) - (p.off['xyz'.indexOf(was)] !== 0))
    if (!it || !await act.place(bot, c, it.name, Object.assign({ plans: back }, opts)).catch(() => false)) { log('build', `${c.name} at ${move.fmt(c)} would not go back in after a turn - the builder's next round has its cell`)
      // (for want of a block, not of a face: its own side was proven, so the refill is asked for its own way - relaxed still, it went in across again and cost a second turn, 2026-12-24)
      if (!it) { mem.update(m => { m.axisRelaxed = (m.axisRelaxed || []).filter(k => k !== key(c)) }); statusGen++; surveyCache = null }
      return why('its cell stayed open after a turn')
    }
  }
  return why('it would not go in its own way - put back as it was')
}
// ON THE WAY, WHILE THE BUILD GOES ON: a block of ours just placed may be the one its neighbour lacked. One in reach from where I stand, no step for it
async function turnNear (bot, just = null) { // (just: the cell placed this moment - never out again at once)
  if (turning.size || !(mem.get().axisRelaxed || []).length) return
  const c = wrongWay(bot).find(q => q !== just && act.reach(bot, new Vec3(q.x, q.y, q.z), 4.3) && !tdResting(bot, q) && !turnHeld(bot, q)); if (!c) return
  turning.add(key(c)); const f0 = cellFails.get(key(c)); cellFails.delete(key(c)); let ok = false
  try { ok = await placeCell(bot, c) } finally { turning.delete(key(c)); statusGen++; if (f0 && !ok) cellFails.set(key(c), f0) }
  if (ok) log('build', `${c.name} at ${move.fmt(c)} turned its own way (${c.want.axis}) in passing`)
  else if (!/\bstopped\b/.test(lastPlaceFail || '')) tdMissed(bot, c)
}
// THE FINISH TURNS THE REST: the build's own step with these cells alone to do - its stands, its pillars and its ways up, taken down after - every kind's spare block in the pack first (what comes
// out is the next one's). What misses rests 1, 2, 4... days (tdMiss) and is said by name; complete() waits for it, the count of blocks does not
async function turnWrong (bot, { shouldStop } = {}) {
  const stop = () => !!shouldStop && shouldStop()
  { const l = mem.get().toSwap || {}; const gone = Object.keys(l).filter(k => { const c = job.index.get(k); return !!c && cellDone(bot, c) === true }); if (gone.length) mem.update(m => { for (const k of gone) delete m.toSwap[k] }) } // (done since, or never one: off the list)
  const first = wrongWay(bot); if (!first.some(c => !tdResting(bot, c)) || stop()) return 0
  log('build', `${first.length} blocks of the ${job.name} lie the wrong way round - turning the ${first.filter(c => !tdResting(bot, c)).length} not resting`)
  const md = world.data(bot); const whyOf = new Map(); const noItem = new Set()
  for (let pass = 0; pass < 8 && !stop(); pass++) {
    const left = wrongWay(bot).filter(c => !tdResting(bot, c) && !noItem.has(itemOf(c, md))); if (!left.length) break
    const n0 = wrongWay(bot).length; const kinds = {}; for (const c of left) { const it = itemOf(c, md); kinds[it] = (kinds[it] || 0) + 1 }
    for (const it in kinds) { if (stop()) break; if (!await spareFor(bot, it, kinds[it], shouldStop)) { if (!stop()) { noItem.add(it); log('build', `no ${it} to be had for the turning - its ${kinds[it]} wait`) } } }
    if (stop()) break
    const todo = left.filter(c => { if (!inv.count(bot, itemOf(c, md))) return false; const no = turnHeld(bot, c); if (no) { whyOf.set(key(c), no); tdMissed(bot, c) } return !no })
    if (!todo.length) { if (left.every(c => tdResting(bot, c) || noItem.has(itemOf(c, md)))) break; continue }
    for (const c of todo) { turning.add(key(c)); cellFails.delete(key(c)) }
    statusGen++; supMemo.clear()
    try { await buildStep(bot, { shouldStop, maxMs: 4 * 60000 }) } finally { turning.clear(); statusGen++; surveyCache = null }
    for (const c of todo) if (liesWrong(bot, c) && ownFails(key(c)) > 0) { whyOf.set(key(c), 'missed'); tdMissed(bot, c) } // (a try of its own that failed; one the step never came to is the next pass's)
    // (stopped too: the block that came out is the kind's one spare, left lying at dusk it was gone by the morning)
    // (dusk's three seconds, never a hurt body's: the stop is its own way to safety too. An abort ends the pick-up by itself - control.token, the task's)
    if (!(bot.health <= reflex.hurtLine())) await act.collectDrops(bot, { radius: stop() ? 5 : 12, maxMs: stop() ? 3000 : 10000 }).catch(() => 0)
    if (stop()) break
    if (wrongWay(bot).length >= n0 && !todo.some(c => tdResting(bot, c))) { for (const c of todo) if (liesWrong(bot, c)) { whyOf.set(key(c), 'no way to it'); tdMissed(bot, c) } break } // (a whole step and none turned, none tried: no way to any)
  }
  const still = wrongWay(bot); const did = first.length - still.length
  log('build', `turned ${did} of ${first.length} blocks their own way${still.length ? ` - still lying wrong: ${still.slice(0, 12).map(c => `${c.name} ${move.fmt(c)}${whyOf.has(key(c)) ? ` (${whyOf.get(key(c))})` : ''}`).join(', ')}${still.length > 12 ? ` and ${still.length - 12} more` : ''}` : ''}`)
  return Math.max(0, did)
}
// THE STATE A BLOCK IS DRAWN IN, where a hand can set it: no part of "done" (KEY_PROPS: what the placing decides), so a finished castle burned 158 campfires drawn out, 15 candles drawn lit
// stood dark and 14 doors hung on the wrong side, 2026-12-24. One table, any build: the property, on what, the tool, the use - or taken out and set again (hang) with the click that
// decides it (plansFor). At the finish alone: a burning fire keeps the mobs off the site till then. Gates, doors and hatches open or shut are setGates' - the last, the walks open them
// (flint and steel clicks the UNDERSIDE: on a candle lit since, by a late answer, it would set a fire on top; under it is the block it stands on)
// (COPPER as it is drawn: placed in any stage, it ages on by itself. An axe takes a stage off, or the wax; a comb puts wax on and stops it - both in one visit, or it is a stage on before the comb comes. Drawn
//  without wax it is scraped ONCE: it ages again, and that is the time's work, no fault - a job for ever else)
const copperStage = n => /oxidized_/.test(n) ? 3 : /weathered_/.test(n) ? 2 : /exposed_/.test(n) ? 1 : 0
const waxed = n => /^waxed_/.test(n)
const DETAILS = [
  { say: 'copper to scrape and wax', copper: true, re: /^waxed_/, tool: 'honeycomb', spent: true, also: 'axe', waits: () => true },
  { say: 'copper to scrape', copper: true, re: /^(?!waxed_).*(copper|lightning_rod)/, tool: 'axe' },
  { say: 'campfire to put out', prop: 'lit', to: 'false', re: /campfire$/, tool: 'shovel' },
  { say: 'fire or candle to light', prop: 'lit', to: 'true', re: /(campfire|candle)$/, tool: 'flint_and_steel', face: 'down', dry: true },
  { say: 'candle to put out', prop: 'lit', to: 'false', re: /candle$/, tool: null },
  { say: 'note to tune', prop: 'note', re: /^note_block$/, tool: null, steps: 25 },
  { say: 'lectern without its book', prop: 'has_book', to: 'true', re: /^lectern$/, tool: 'writable_book', spent: true }, // (a plain book it does not take)
  { say: 'block to fill with water', prop: 'waterlogged', to: 'true', re: /_(trapdoor|stairs|slab)$/, tool: 'water_bucket', pour: true }, // (only where it stays in: staysWet)
  { say: 'door hung on the wrong side', prop: 'hinge', re: /_door$/, hang: true },
  { say: 'chest not joined to its half', prop: 'type', re: CHEST_RE, hang: true }
]
// (all the rows a cell may want, in their order: a copper slab drawn wet is waxed first, then filled)
const detailRules = c => c.clear || c.foundation || c.follows ? [] : DETAILS.filter(d => d.re.test(c.name) && (d.copper ? !!require('./materials').copperBase(c.name) : !!c.props && c.props[d.prop] != null && (!d.to || String(c.props[d.prop]) === d.to) && !(d.prop === 'type' && !chestHalf(c))))
let detailCells = { job: null, list: [] }
function detailOf (bot, c) {
  const b = world.at(bot, c.x, c.y, c.z); if (!b) return null
  for (const d of detailRules(c)) if (d.copper ? copperOff(c, b) : rowOff(bot, c, d, b)) return d
  return null
}
function copperOff (c, b) {
  const m = require('./materials'); if (b.name === c.name || m.copperBase(b.name) !== m.copperBase(c.name) || copperStage(b.name) < copperStage(c.name)) return false // (younger than drawn: it comes to that by itself)
  return waxed(c.name) || !(mem.get().copperSet || []).includes(key(c))
}
function rowOff (bot, c, d, b) {
  if (b.name !== c.name) return null
  const p = propsOf(b); if (p[d.prop] == null || String(p[d.prop]) === String(c.props[d.prop])) return null
  if (d.pour && !staysWet(bot, c)) return null
  return d.dry && String(p.waterlogged) === 'true' ? null : d // (under water nothing burns)
}
function detailsOff (bot) {
  if (!job) return []
  if (detailCells.job !== job) detailCells = { job, list: job.cells.filter(c => detailRules(c).length) }
  return detailCells.list.filter(c => detailOf(bot, c))
}
// (the hinge its neighbours force on it, or null: the click decides - vanilla's rule: a twin door on one side, more full blocks on one side)
function hingeForced (bot, c) {
  const f = c.props.facing; const at = (o, dy) => world.at(bot, c.x + DIRS[o][0], c.y + dy, c.z + DIRS[o][2])
  const full = b => !!b && b.boundingBox === 'block' && (b.shapes || []).length === 1 && b.shapes[0].every((v, i) => v === (i < 3 ? 0 : 1))
  const door = b => !!b && /_door$/.test(b.name) && propsOf(b).half === 'lower'
  const l = [0, 1].map(dy => at(CCW[f], dy)); const r = [0, 1].map(dy => at(CW[f], dy)); const n = r.filter(full).length - l.filter(full).length
  return (door(l[0]) && !door(r[0])) || n > 0 ? 'right' : (door(r[0]) && !door(l[0])) || n < 0 ? 'left' : null
}
// (WAX IS WAITED FOR, not fetched from here: three combs each time the nest by home is full, or a trip to a nest further off - the director's both. Till one is there this is no work)
const supplied = (bot, d) => !d || !d.waits || !!detailTool(bot, d) || base().bankCount(d.tool) > 0 || !d.waits(bot)
function combsShort (bot) {
  const st = cachedStatus(bot); if (!st || !(st.total > 0) || st.done < st.total) return 0
  const n = detailsOff(bot).filter(c => detailOf(bot, c).tool === 'honeycomb').length; return n ? Math.max(0, n - inv.count(bot, 'honeycomb') - base().bankCount('honeycomb')) : 0
}
const detailTool = (bot, d) => d.tool === 'shovel' || d.tool === 'axe' ? inv.bestTool(bot, d.tool, 0) : inv.items(bot).find(i => i.name === d.tool)
async function toolForDetail (bot, d, shouldStop, n = 1) {
  if (d.also) await toolForDetail(bot, { tool: d.also }, shouldStop)
  if (!d.tool || (n === 1 ? detailTool(bot, d) : inv.count(bot, d.tool) >= n)) return true
  const name = d.tool === 'shovel' || d.tool === 'axe' ? 'stone_' + d.tool : d.tool
  if (base().bankCount(name) > 0) await base().withdraw(bot, name, n - (n > 1 ? inv.count(bot, name) : 0)).catch(() => 0)
  // (WHAT IS NOT CRAFTED IS FORAGE'S TO GET, as the director's own trips have it: craft knows no way to a full bucket - "no recipe and no source for water_bucket" with three empties in the pack and the lake
  //  by home, 4 of 12 filled, 2026-12-25)
  const short = n > 1 ? n - inv.count(bot, name) : detailTool(bot, d) ? 0 : 1
  if (short > 0 && !(d.waits && d.waits(bot)) && !(shouldStop && shouldStop())) { const forage = require('./forage'); await (forage.handles(name) ? forage.gather(bot, name, short, { shouldStop }) : require('./craft').ensure(bot, name, n, { shouldStop })).catch(() => false) }
  return !!detailTool(bot, d)
}
// One set, from where I stand: null, or why not
async function setDetail (bot, c) {
  const d = detailOf(bot, c); if (!d) return null
  if (d.copper) return setCopper(bot, c)
  const pos = new Vec3(c.x, c.y, c.z); const want = String(c.props[d.prop]); const has = () => String(propsOf(bot.blockAt(pos))[d.prop]); const zones = { allowZones: ['build', 'base'] }
  if (d.hang) return hangAgain(bot, c, d, pos)
  const tool = detailTool(bot, d); if (d.tool && !tool) return 'no tool for it'
  if (d.pour) return await act.pour(bot, pos, tool.name, Object.assign({ into: true, noWalk: !!myWay, accept: b => String(propsOf(b).waterlogged) === 'true' }, zones)).catch(() => false) ? null : 'the bucket did not go into it'
  for (let i = d.steps ? (Number(want) - Number(has()) + d.steps) % d.steps : 1; i > 0; i--) {
    const was = has()
    if (!await act.useOn(bot, pos, tool ? tool.name : null, Object.assign({ accept: b => b.name !== c.name || (d.steps ? String(propsOf(b)[d.prop]) !== was : String(propsOf(b)[d.prop]) === want), face: d.face || 'up', noWalk: true }, zones)).catch(() => false)) return 'the click did nothing'
  }
  return detailOf(bot, c) ? 'the click did nothing' : null
}
async function setCopper (bot, c) {
  const pos = new Vec3(c.x, c.y, c.z); const now = () => { const b = bot.blockAt(pos); return b ? b.name : '' }; const bare = c.name.replace(/^waxed_/, ''); const use = (item, accept) => act.useOn(bot, pos, item, { accept, noWalk: true, allowZones: ['build', 'base'] }).catch(() => false)
  if (waxed(c.name) && !inv.count(bot, 'honeycomb')) return 'no comb for it' // (scraped and not waxed it is all to do again)
  for (let i = 0; i < 5 && now() !== bare && now() !== c.name; i++) { // (the wax and three stages at most)
    const was = now(); if (copperStage(was) < copperStage(c.name)) return 'it is younger than drawn'
    const axe = detailTool(bot, { tool: 'axe' }); if (!axe) return 'no axe for it'
    if (!await use(axe.name, b => b.name !== was)) return 'the axe took nothing off'
  }
  if (waxed(c.name) && now() === bare && !await use('honeycomb', b => b.name === c.name)) return 'the comb did not go on'
  if (now() !== c.name) return `it is ${now()} still`
  if (!waxed(c.name)) mem.update(m => { m.copperSet = [...new Set((m.copperSet || []).concat(key(c)))] })
  return null
}
async function hangAgain (bot, c, d, pos) {
  const h = d.prop === 'hinge' ? hingeForced(bot, c) : null; if (h && h !== String(c.props.hinge)) return `what stands beside it hangs it ${h}`
  if (act.holdsUsUp(bot, pos)) return 'i stand on it'
  if (d.prop === 'type') {
    const o = chestHalf(c); const b = world.at(bot, c.x + o[0], c.y + o[1], c.z + o[2]); if (!b || b.name !== c.name || propsOf(b).type !== 'single' || propsOf(b).facing !== String(c.props.facing)) return 'its other half does not stand ready'
    const w = await Promise.race([act.openSettled(bot, bot.blockAt(pos)), act.sleep(5000)]).catch(() => null); if (!w || !w.containerItems) /* never by base.openChest: it is no chest of ours */ return 'could not look into it'
    const n = w.containerItems().length; try { w.close() } catch {}; await act.sleep(300)
    if (n) return 'there are things in it' // (whoever's they are)
  }
  if (!await act.dig(bot, pos, { force: true /* crafted, but the job's own cell and the block it is drawn as */, allowZones: ['build', 'base'], own: true, noWalk: true })) return `could not take it out${act.lastDigWhy() ? ': ' + act.lastDigWhy() : ''}`
  statusGen++; surveyCache = null; cellFails.delete(key(c))
  const it = itemOf(c, world.data(bot)); if (!inv.count(bot, it)) await ownDrop(bot, pos, it, () => goSite(bot, new goals.GoalNear(c.x, c.y, c.z, 3), 'detail', { place: false, dig: false }))
  const ok = await placeCell(bot, c).catch(() => false); statusGen++; surveyCache = null
  return !ok ? `its cell stayed open: ${lastPlaceFail || '?'} - the builder's next round has it` : detailOf(bot, c) ? `it came out ${propsOf(bot.blockAt(pos))[d.prop]} again` : null
}
// THE GRASS OF A HIGH GARDEN (grassway.js): what is drawn as grass, stands as dirt and has none near to come from gets a stair of dirt from the meadow - laid once, by day, then left to grow
const GRASS_TICKS = 6000 // (of daylight, to begin: the way there, 24 steps up at five seconds, down again)
let grassMemo = { job: null, list: [] }
const grassJob = () => fndKey()
function grassOff (bot) {
  if (!job) return []
  if (grassMemo.job !== job) grassMemo = { job, list: job.cells.filter(c => !c.clear && !c.foundation && c.prefer && c.prefer[0] === 'grass_block') }
  return grassMemo.list.filter(c => { const b = world.at(bot, c.x, c.y, c.z); return !!b && b.name === 'dirt' })
}
function grassWorld (bot) {
  const at = (x, y, z) => world.at(bot, x, y, z); const barred = p => { const z = move.inZone(p, 1); return (!!z && !['build', 'grassway'].includes(z.label)) || !!move.inForeign(p) }
  return {
    grass: (x, y, z) => { const b = at(x, y, z); return !!b && b.name === 'grass_block' },
    open: (x, y, z) => { const b = at(x, y, z); return !!b && /(^|_)air$/.test(b.name) },
    // (vanilla: grass lives and spreads under what lets light through, never under water)
    seeThrough: (x, y, z) => { const b = at(x, y, z); return !!b && !world.isWaterBlock(b) && !world.isLavaBlock(b) && (b.boundingBox !== 'block' || b.transparent === true || !(b.shapes || []).some(s => s[0] <= 0 && s[1] <= 0 && s[2] <= 0 && s[3] >= 1 && s[4] >= 1 && s[5] >= 1)) },
    solid: (x, y, z) => { const b = at(x, y, z); return !!b && act.refUsable(b, true) },
    barred: (x, y, z) => { const q = job.index.get(`${x},${y},${z}`); return (!!q && !q.clear) || barred({ x, y, z }) },
    fall: (x, y, z) => { let n = 0; while (n < 40) { const b = at(x, y - 1 - n, z); if (!b || world.isSolid(b)) return n; n++ } return n }
  }
}
const isDirt = bot => p => { const b = world.at(bot, p.x, p.y, p.z); return !!b && (b.name === 'dirt' || b.name === 'grass_block') }
function grassFar (bot) { const off = grassOff(bot); if (!off.length) return []; const w = grassWorld(bot); return off.filter(c => !grassway.fed(w, c, isDirt(bot))) }
// what the stair wants of me now: 'lay' | 'take' | null
function grassDue (bot) {
  const g = grassway.state(grassJob()); if (world.ticksUntilNight(bot) < GRASS_TICKS || world.isNight(bot)) return null
  if (g) {
    if (tdResting(bot, g.foot)) return null
    const want = g.want.filter(p => { const b = world.at(bot, p.x, p.y, p.z); return !b || b.name === 'dirt' })
    if (!want.length || g.free || !grassway.sound(g)) return 'take'
    return grassway.cellsOf(g).some(p => { const b = world.at(bot, p.x, p.y, p.z); return !!b && !isDirt(bot)(p) }) ? 'lay' : null // (whole: it grows. A block of it gone - a creeper's - is put back)
  }
  const far = grassFar(bot); return far.length && !tdResting(bot, far[0]) ? 'lay' : null
}
// (not as drawn yet, whether or not there is anything to do for it today)
function grassOpen (bot) { if (!job) return false; if (grassway.state(grassJob())) return true; const far = grassFar(bot); return far.length > 0 && !tdResting(bot, far[0]) }
async function tendGrass (bot, { shouldStop } = {}) {
  const what = grassDue(bot); if (!what) return 0
  const stop0 = stepStop; stepStop = () => !!(shouldStop && shouldStop())
  try { return what === 'take' ? await takeGrass(bot) : await layGrass(bot) } finally { stepStop = stop0; reach = null }
}
const grassBad = bot => wayUnsafe(bot, { deepest: 8, deep: true })
async function layGrass (bot) {
  let g = grassway.state(grassJob()); const w = grassWorld(bot)
  await ontoSite(bot, stepStop); reach = null; await walkReach(bot).catch(() => null)
  if (!g) {
    const want = grassFar(bot); const t0 = Date.now(); if (!want.length) return 0
    const none = why => { log('build', `no stair for the garden's grass: ${why}`); if (!stepStop()) tdMissed(bot, want[0]); return 0 }
    if (!reachCurrent(bot) || reach.capped || reach.island) return none('no whole walk from here')
    const from = []; for (const k of reach.cells.keys()) { const [x, y, z] = k.split(',').map(Number); if (w.grass(x, y - 1, z) && [0, 1, 2].every(d => w.open(x, y + d, z)) && !job.index.has(`${x},${y - 1},${z}`) && !w.barred(x, y - 1, z)) from.push({ x, y: y - 1, z, cost: (reach.depth.get(k) || 0) * 0.05 }) }
    const p = await grassway.plan(w, { from, want, dirt: isDirt(bot), tick: ringTicker() }); if (!p) return none(`no way for one from ${from.length} grass blocks in my walk`)
    g = { job: grassJob(), foot: { x: p.foot.x, y: p.foot.y, z: p.foot.z }, steps: p.steps, links: p.links, want: want.filter(c => !p.rest.includes(c)).map(c => ({ x: c.x, y: c.y, z: c.z })), day: today(bot) }
    log('build', `a stair of dirt for the garden's grass: ${p.steps.length} steps from ${move.fmt(p.foot)} to ${move.fmt(p.steps[p.steps.length - 1])}, ${p.blocks} dirt, ${p.steps.filter(s => s.torch).length} torches, for ${g.want.length} of ${want.length} blocks (planned in ${Date.now() - t0}ms)`)
    grassway.save(g)
  }
  const gone = () => grassway.cellsOf(g).filter(p => !isDirt(bot)(p)).length
  const fail = why => { log('build', `the grass's stair: ${why} - ${gone()} blocks of it to lay`); if (!stepStop()) tdMissed(bot, g.foot, /^(the block|the step|its foot)/.test(why)); return 0 } // (a mob in sight, a knock, no dirt: nothing of the stair's own, asked again the next day)
  const lit = g.steps.filter(s => s.torch && !/torch/.test((world.at(bot, s.torch.x, s.torch.y, s.torch.z) || {}).name || '')).length
  for (const [it, n] of [['dirt', gone()], ['torch', lit]]) {
    if (inv.count(bot, it) < n && base().bankCount(it) > 0) await base().withdraw(bot, it, n - inv.count(bot, it)).catch(() => 0)
    if (inv.count(bot, it) < n && !stepStop()) await require('./craft').ensure(bot, it, n, { shouldStop: stepStop }).catch(() => false)
    if (stepStop()) return 0
    if (it === 'dirt' && inv.count(bot, it) < n) return fail(`${n - inv.count(bot, it)} dirt short`)
  }
  const up = p => ({ x: p.x, y: p.y + 1, z: p.z }); const zones = { allowZones: ['build', 'base', 'grassway'], noWalk: true, useRefs: true, timeoutMs: 6000, faceHint: [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] }
  const put = async (p, it = 'dirt') => isDirt(bot)(p) || !!await act.place(bot, p, it, zones).catch(() => false)
  if (!await toGrassFoot(bot, g)) return stepStop() ? 0 : fail(`its foot ${move.fmt(g.foot)} not reached`)
  let why = null; let i = 0
  for (; i < g.steps.length && !why; i++) {
    const s = g.steps[i]; await reflex.waitClear(); if (stepStop()) { why = 'stopped'; break }
    why = grassBad(bot); if (why) break
    if (!onCell(bot, up(i ? g.steps[i - 1] : g.foot))) { why = `off it, at ${move.fmt(world.standCell(bot))}`; break } // (a fight or a flee took the body)
    // (both sides of the next step before I stand on it)
    for (const p of [s.sup, s, ...(s.mates || [])]) if (p && !why && !await put(p)) why = `the block at ${move.fmt(p)} would not go in`
    if (!why && !await wayStep(bot, up(s), 'up the grass stair')) why = `the step to ${move.fmt(up(s))} not made`
    if (!why) for (const p of g.links) if (p.at === i) await put(p) // (one that would not go in is asked for again from the top)
    if (!why && s.torch && inv.count(bot, 'torch') && !/torch/.test((world.at(bot, s.torch.x, s.torch.y, s.torch.z) || {}).name || '')) await act.place(bot, s.torch, 'torch', Object.assign({}, zones, { faceHint: [[0, -1, 0]] })).catch(() => false)
  }
  if (!why) for (const p of g.links) {
    if (isDirt(bot)(p)) continue
    if (!act.reach(bot, p, 4.3)) await move.goTo(bot, new goals.GoalNear(p.x, p.y, p.z, 2), { timeoutMs: 10000, dig: false, place: false, label: 'to the garden' }).catch(() => null)
    if (!await put(p)) why = `the block at ${move.fmt(p)} would not go in`
  }
  await downGrass(bot, g)
  if (why) return fail(why)
  log('build', `the grass's stair stands, ${grassway.cellsOf(g).length} blocks: it grows by itself now`)
  return grassway.cellsOf(g).length
}
async function toGrassFoot (bot, g) {
  const f = { x: g.foot.x, y: g.foot.y + 1, z: g.foot.z }; if (onCell(bot, f)) return act.centre(bot, 0.12).then(() => true)
  if (!reachCurrent(bot)) { await ontoSite(bot, stepStop); await walkReach(bot).catch(() => null) }
  await goSite(bot, new goals.GoalBlock(f.x, f.y, f.z), 'grass', { place: false, dig: false, shouldStop: stepStop }).catch(() => null); await wayDown(bot)
  if (!onCell(bot, f)) return false
  await act.centre(bot, 0.12); await wayDown(bot); return onCell(bot, f)
}
// down it again, a step at a time as it went up; from off it (the garden) back onto its top first
async function downGrass (bot, g) {
  const st = [g.foot, ...g.steps].map(p => ({ x: p.x, y: p.y + 1, z: p.z })); let i = st.findIndex(s => onCell(bot, s))
  if (i < 0) { const f = world.standCell(bot); const n = st.map((s, j) => ({ s, j })).filter(o => o.j && isDirt(bot)(g.steps[o.j - 1])).sort((a, b) => world.dist3(a.s, f) - world.dist3(b.s, f))[0]; if (!n || world.dist3(n.s, f) > 12 || !await wayStep(bot, n.s, 'back onto the grass stair')) return false; i = n.j }
  for (i--; i >= 0; i--) { await reflex.waitClear(); if (!await wayStep(bot, st[i], 'down the grass stair')) return false }
  return true
}
// ALL GREEN: from its top down, each step's blocks from the one before it. What it does not get to is scaffold as any (free), the finish's own teardown takes it
async function takeGrass (bot) {
  const g = grassway.state(grassJob()); const there = isDirt(bot); const all = grassway.cellsOf(g); const n0 = all.filter(there).length
  const dig = async p => !there(p) || !!await act.dig(bot, new Vec3(p.x, p.y, p.z), { noWalk: true, force: true, own: true, allowZones: ['build', 'base', 'grassway'], timeoutMs: 6000 }).catch(() => false)
  let why = grassway.sound(g) ? null : 'it stands in its own way'
  if (why && !g.free) log('build', `the grass's stair: ${why} - down with it, and another`)
  if (!g.free && !why) {
    log('build', `the garden is green: its stair of ${n0} blocks comes down`)
    if (!await toGrassFoot(bot, g)) why = 'its foot not reached'
    let i = 0; for (; i < g.steps.length && !why; i++) { await reflex.waitClear(); if (stepStop()) { await downGrass(bot, g); return 0 } why = grassBad(bot); if (!why && (!there(g.steps[i]) || !await wayStep(bot, { x: g.steps[i].x, y: g.steps[i].y + 1, z: g.steps[i].z }, 'up the grass stair'))) why = `the step to ${move.fmt(g.steps[i])} not made`; if (!why) for (const p of g.links) if (p.at === i) await dig(p) }
    if (!why) for (const p of g.links) { if (!there(p)) continue; if (!act.reach(bot, p, 4.3)) await move.goTo(bot, new goals.GoalNear(p.x, p.y, p.z, 2), { timeoutMs: 10000, dig: false, place: false, label: 'to the garden' }).catch(() => null); await dig(p) }
    const top = g.steps.length - 1; const cell = j => { const p = j < 0 ? g.foot : g.steps[j]; return { x: p.x, y: p.y + 1, z: p.z } }
    if (!why && !onCell(bot, cell(top)) && !await wayStep(bot, cell(top), 'back onto the grass stair')) why = 'not back on its top'
    for (let j = top; j >= 0 && !why; j--) {
      await reflex.waitClear(); if (stepStop()) { await downGrass(bot, Object.assign({}, g, { steps: g.steps.slice(0, j + 1) })); break } // (what is left stands whole up to here: on with it the next day)
      if (!await wayStep(bot, cell(j - 1), 'down the grass stair')) { why = `the step back to ${move.fmt(cell(j - 1))} not made`; break }
      const s = g.steps[j]; for (const p of [...(s.mates || []), s, s.sup]) if (p) await dig(p)
    }
    if (why) log('build', `the grass's stair: ${why} - the rest as any scaffold`)
  }
  let left = all.filter(there)
  if (left.length && !stepStop() && (why || g.free)) {
    if (!g.free) grassway.save(Object.assign({}, g, { free: true }))
    const ks = new Set(left.map(key)); await removeScaffold(bot, { shouldStop: stepStop, extra: left.filter(p => !isStray(bot, p.x, p.y, p.z)), keep: p => !ks.has(key(p)) }).catch(e => log('build', `the grass's stair: ${e.message}`))
    left = all.filter(there)
  }
  if (!left.length) { grassway.save(null); log('build', `the grass's stair is down, ${n0} blocks`) } else if (stepStop()) { if (!(grassway.state(grassJob()) || {}).free) grassway.save(Object.assign({}, g, { steps: g.steps.filter(s => there(s)) })) } /* (given up as scaffold it stays so: cut short to what stood, a stair half down looked whole and was left to grow for good) */ else tdMissed(bot, g.foot)
  return n0 - left.length
}
// THE FINISH SETS THEM: whatever is in reach first, then the nearest - walked to, else from a pillar beside it, else as the site's walker finds a way. What misses rests 1, 2, 4... days (tdMiss), said by name; complete() waits for it
async function setDetails (bot, { shouldStop } = {}) {
  const stop = () => !!shouldStop && shouldStop(); const first = detailsOff(bot).length
  if (!detailsOff(bot).some(c => !tdResting(bot, c) && supplied(bot, detailOf(bot, c))) || stop()) return 0
  log('build', `${first} blocks of the ${job.name} are not in the state they are drawn in - setting them`)
  const tried = new Set(); const whyOf = new Map(); const none = new Set(); let fetched = false; const high = new Set() // (high: no stand and no pillar gets to it - a way for all of those, last)
  const miss = (c, no, its = true) => { whyOf.set(key(c), no); tdMissed(bot, c, its) }
  const pos = c => new Vec3(c.x, c.y, c.z); const left = () => detailsOff(bot).filter(c => !tried.has(key(c)) && !tdResting(bot, c) && !none.has(detailOf(bot, c).tool) && supplied(bot, detailOf(bot, c)) && !high.has(key(c)) && !((detailOf(bot, c).spent || detailOf(bot, c).pour) && !fetched && !detailTool(bot, detailOf(bot, c))))
  // (WHAT COMES OUT AND GOES IN AGAIN from its own floor alone: through a floor its block falls where the body does not go - a door from five below, a chest from three above, both lost, 2026-12-25. `loose`: no stand on its floor - a chest under a low ceiling -, so from wherever there is one)
  const loose = new Set()
  const level = (c, y) => { const d = detailOf(bot, c); return !d || !d.hang || loose.has(key(c)) || Math.abs(y - c.y) <= 1 }
  const gets = c => act.reach(bot, pos(c), 4.3) && level(c, Math.floor(bot.entity.position.y + 0.01)); const standOf = c => reachStandFor(bot, c, s => level(c, s.y))
  const here = async () => { // (everything in reach from this stand)
    let n = 0
    for (;;) {
      const c = stop() ? null : left().find(q => { const d = detailOf(bot, q); return gets(q) && (!d.tool || detailTool(bot, d)) && (!d.also || detailTool(bot, { tool: d.also })) }); if (!c) return n
      await reflex.waitClear(); if (!gets(c)) return n
      tried.add(key(c)); const no = await setDetail(bot, c).catch(e => 'threw: ' + e.message); if (no && !stop()) miss(c, no); else if (!no && detailOf(bot, c)) tried.delete(key(c)) /* (another row of it: waxed, now the water) */; n++
    }
  }
  // (WHAT IS USED UP - a book a lectern - AFTER ALL THE REST, in one go: it may be a hunt for the leather, and one before the first campfire took the day, 2026-12-25. None to be had, or the day over at it:
  //  those rest, and the doors are set without them)
  const noTool = d => { none.add(d.tool); log('build', `no ${d.tool} to be had - every ${d.say} waits`); for (const c of detailsOff(bot)) if (detailOf(bot, c).tool === d.tool) miss(c, `no ${d.tool}`, false) }
  const fetch = async () => { fetched = true; for (const d of DETAILS.filter(q => q.spent)) { const n = left().filter(c => detailOf(bot, c) === d).length; if (n && !stop() && !await toolForDetail(bot, d, shouldStop, n)) noTool(d) } }
  // (NO STAND, NO FOOT FOR A PILLAR: a way of my own up to them and down again, as the last scaffold came down. The walker sent there instead went 8 to 38s in vain for each of nine campfires, two rounds a
  //  day, 2026-12-25. What has none waits its days)
  const byWay = async () => {
    const l = detailsOff(bot).filter(c => high.has(key(c)))
    await stripByWay(bot, { list: () => l, wanted: c => { const d = detailOf(bot, c); return !!d && !tried.has(key(c)) && (!d.tool || !!detailTool(bot, d)) }, shouldStop, dig: async c => { tried.add(key(c)); const no = await setDetail(bot, c).catch(e => 'threw: ' + e.message); if (no && !stop()) miss(c, no); return !no } })
    if (!stop()) for (const c of l) if (detailOf(bot, c) && !tried.has(key(c))) miss(c, 'no stand, no pillar and no way to it')
    for (const c of l) tried.add(key(c)); high.clear()
  }
  try {
    while (!stop()) {
      // (the nearest that has a stand WITH A WALK BACK, those of a wing one only drops into after them, all in one go; then what no walk reaches)
      const me = bot.entity.position; const l = left().sort((p, q) => world.dist3(me, p) - world.dist3(me, q)); if (!l.length) { if (high.size) { await byWay(); continue } if (fetched) break; await fetch(); continue }
      await ontoSite(bot, shouldStop); await walkReach(bot).catch(() => null); const back = s => !!s && !!reach && (!reach.twoWay || reach.twoWay.has(key(s)))
      let st = null; let c = l.find(q => back(st = standOf(q))) || l.find(q => (st = standOf(q))); if (!c) c = l[0]
      const d = detailOf(bot, c); if (!d) continue // (as drawn by now: the pour given up on was the server's answer coming late, during the walk search - the round thrown out with the doors still open, 2026-12-25)
      if (!st && d.hang && !loose.has(key(c)) && reachCurrent(bot) && !reach.capped) { loose.add(key(c)); continue }
      // (as many buckets as there are of ours, up to what is to be filled: one at a time is a walk to the water for each)
      const n = d.pour ? Math.max(1, Math.min(left().filter(q => detailOf(bot, q) === d).length, ['bucket', 'water_bucket'].reduce((k, i) => k + inv.count(bot, i) + base().bankCount(i), 0))) : 1
      if (!(d.pour && detailTool(bot, d)) && !await toolForDetail(bot, d, shouldStop, n)) { if (!stop()) noTool(d); continue }
      if (!reachCurrent(bot) && !stop()) { await ontoSite(bot, shouldStop); await walkReach(bot).catch(() => null); if (reachCurrent(bot)) st = standOf(c) } // (the fetching led off: the stand looked for again from here)
      if (await here() && !left().includes(c)) continue
      if (stop()) break
      if (st) await goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'detail', { shouldStop }).catch(() => null)
      const far = () => !gets(c) && !stop()
      if (far() && (st || !d.hang || loose.has(key(c))) && reachCurrent(bot) && !reach.island) await reachByPillar(bot, c, { shouldStop, work: here }) // (its feet from the walk search)
      if (!st && far() && left().includes(c) && !d.hang && reachCurrent(bot) && !reach.capped && !reach.island) { high.add(key(c)); continue }
      if (far() && left().includes(c)) await goSite(bot, new goals.GoalNear(c.x, c.y, c.z, d.hang && !loose.has(key(c)) ? 1 : 3), 'detail', { shouldStop }).catch(() => null)
      if (!stop() && !await here() && left().includes(c)) { tried.add(key(c)); miss(c, 'no way to it') }
    }
  } finally { if (bot.heldItem && bot.heldItem.name === 'flint_and_steel') await bot.unequip('hand').catch(() => {}) }
  const still = detailsOff(bot); const did = first - still.length
  log('build', `set ${did} of ${first} as they are drawn${still.length ? ` - still off: ${still.slice(0, 12).map(c => `${c.name} ${move.fmt(c)}${whyOf.has(key(c)) ? ` (${whyOf.get(key(c))})` : ''}`).join(', ')}${still.length > 12 ? ` and ${still.length - 12} more` : ''}` : ''}`)
  return Math.max(0, did)
}
// (a spare of a kind in the pack: the chest's, a few at once - a drop falls where the hand does not follow - or one made)
async function spareFor (bot, it, n, shouldStop) {
  if (inv.count(bot, it) > 0) return true
  if (base().bankCount(it) > 0) await base().withdraw(bot, it, Math.min(n, 8)).catch(() => 0)
  if (inv.count(bot, it) > 0) return true
  // (AT HOME: the chests and the table are there, and a log is stripped on open ground - none within the build's zone, benchSpot. And of a stripped kind a handful while the logs for it lie
  //  there, four to three pieces: one spare a time was a walk down from the roof for every drop that fell out of reach)
  const home = mem.get().home; if (home && world.dist3(bot.entity.position, home) > 12) await move.travel(bot, home, { range: 4, shouldStop, label: 'home, to make a spare' }).catch(() => null)
  const plain = /^stripped_/.test(it) ? it.replace(/^stripped_/, '').replace(/_wood$/, '_log') : null; const logs = plain ? inv.count(bot, plain) + base().bankCount(plain) : 0
  const k = Math.max(1, Math.min(n, 6, /_wood$/.test(it) ? 3 * Math.floor(logs / 4) : logs))
  await require('./craft').ensure(bot, it, k, { shouldStop }).catch(() => false)
  return inv.count(bot, it) > 0
}
// WHO STANDS IN THE CELL GOES FIRST: the server refuses a block where a body is - one rule for the builder's cell and the finish's hole (a cow fallen into a shaft beside the castle
// kept two holes open for good, 2026-12-24). A farm animal out in the open is taken as a player would; never a named, a penned or a young one, one under a saddle or on a
// lead, one in somebody else's place - those are left alone and said. (No breeder's rule here - food.huntable: what is caught in a hole breeds nothing.) Any other body: null, the
// place's own tries say who. out: back up to where I stood before the block goes in - a hole filled from its bottom shuts me in. null: free; else why not
async function freeCell (bot, c, what, { out = false } = {}) {
  const food = require('./food')
  const inCell = e => { const w = (e.width || 0.9) / 2; const h = e.height || 1.3; const p = e.position; return p.x + w > c.x && p.x - w < c.x + 1 && p.z + w > c.z && p.z - w < c.z + 1 && p.y + h > c.y && p.y < c.y + 1 }
  const spared = e => Array.isArray(e.metadata) && e.metadata[2] ? 'named' : food.isBaby(bot, e) ? 'young' : require('./pen').penned(e.position) ? 'penned' : move.inForeign(e.position) ? "somebody else's" : (e.equipment || []).some(i => i && i.name === 'saddle') ? 'saddled' : e.vehicle && e.vehicle.id ? 'led' : null
  const from = world.feetPos(bot)
  for (let n = 0; n < 3; n++) {
    const occ = Object.values(bot.entities).find(e => e && e !== bot.entity && e.position && food.FOOD_ANIMALS.test(e.name || '') && inCell(e)); if (!occ) break
    const no = spared(occ); if (no) return `a ${no} ${occ.name} stands in it - left alone`
    if (bot.health <= reflex.hurtLine()) return `a ${occ.name} stands in it, and I am hurt`
    log('build', `a ${occ.name} stands in the ${what} cell at ${move.fmt(c)} - taking it`)
    // (a woolly sheep shorn first: 1-3 wool, and one more when it falls - wool is scarce round home; audit)
    const sh = inv.items(bot).find(i => i.name === 'shears'); const wl = occ.name === 'sheep' ? food.sheepWool(bot, occ) : null
    if (sh && wl && !wl.sheared) {
      if (occ.position.distanceTo(bot.entity.position) > 2.5) await move.goTo(bot, new goals.GoalFollow(occ, 1.5), { timeoutMs: 8000, stuckMs: 4000, dig: false, place: false, label: 'to the sheep' }).catch(() => null)
      try { await bot.equip(sh, 'hand'); await bot.lookAt(occ.position.offset(0, 0.8, 0), true); bot.activateEntity(occ) } catch {}
      await move.sleep(600)
    }
    // (OUT OF REACH - in a cave under the grass, its shaft 3 deep: the kill's own walk lays nothing and never goes where it cannot climb out. The site's walker does: a step dug down to one in the ground, filled again with the hole, 2026-12-24 20:26)
    if (occ.position.distanceTo(bot.entity.position) > 3) await goSite(bot, new goals.GoalNear(occ.position.x, occ.position.y, occ.position.z, 2), 'to the animal', out ? { dig: true } : {}).catch(() => null)
    if (occ.isValid) await food.killAnimal(bot, occ, { maxMs: 20000 }).catch(() => false)
    if (occ.isValid) { if (out) await backUp(bot, from); return `a ${occ.name} stands in it` }
  }
  if (out && !await backUp(bot, from)) return 'I am down in the hole myself, and did not get out'
  return null
}
async function backUp (bot, from) {
  if (world.feetPos(bot).y >= from.y - 1) return true
  await move.goTo(bot, new goals.GoalNear(from.x, from.y, from.z, 1), { timeoutMs: 30000, label: 'out of the hole again' }).catch(() => null)
  return world.feetPos(bot).y >= from.y - 1
}
async function placeCell (bot, c, j = job) {
  const why = w => { lastPlaceFail = w; return false }
  lastPlaceFail = ''
  const pos = new Vec3(c.x, c.y, c.z)
  const own = { force: true, own: true, allowZones: ['build', 'base'], timeoutMs: 15000 }
  let props = null // (the temporary support this try put in: taken back once the cell stands - takeProps)
  // AN ANIMAL STANDING IN THE CELL: the server refuses a block where a body is - a sheep fallen into a hole in the hub's
  // floor stood in its stone cell, "Server refused to place stone" for six hours, and the pen's leads walked to it and
  // "lost the sheep" thirty times, 2026-10-04. A wild farm animal (never a named one - someone's) is taken, as a player
  // would: its drops are the bot's
  { const no = await freeCell(bot, c, c.name); if (no) return why(no) }
  if (c.clear) {
    // a cell that must be empty: dig out whatever is in it
    if (cellDone(bot, c)) return true
    return act.dig(bot, pos, own)
  }
  // the second half of a two-block block (a door's or a tall plant's top, a bed's head) and flowing liquid come with
  // another cell - never placed on their own
  if (c.follows) return cellDone(bot, c) === true
  let cur = bot.blockAt(pos)
  if (!cur) return why('its cell is not loaded')
  if (cellDone(bot, c)) return true
  // attached things wait for what they hang on (not a failure - buildStep doesn't pick them until then)
  if (c.attach && !supportThere(bot, c)) return why('what it hangs on is not there yet')
  // HALF-WAY: the pot stands empty, two of three candles stand - the next step goes onto what is there, never a dig
  const step = stepOf(c, cur)
  // whatever else is in our cell that isn't the finished block comes out - a wrong block, the right one the wrong way
  // round (our own cell: the one dig allowed past the finished-block guard), a flower where another goes (a flower is
  // no grass tuft: the server keeps it, and the place "failed" for ever)
  // (soil under a plant's cell goes in from above, through that cell: whatever stands in it that is not the plant comes out first; ensureFoundation)
  if (!step && c.hole && c.soilFor) { const no = await openSoil(bot, c, cur, own); if (no) return why(no) }
  const turn = !step && j === job && turning.has(key(c)) && liesWrong(bot, c) // (the same block the other way round: out only from beside it - turnCell, below)
  let wasWet = false // (the block taken out was waterlogged: its source stays behind - the drying below, whatever the read says)
  if (!step && !turn && !world.isAirish(cur) && !world.isLiquidWater(cur) && !act.REPLACEABLE_RE.test(cur.name)) {
    try { wasWet = String(cur.getProperties().waterlogged) === 'true' } catch {}
    if (!await timed('dig', act.dig(bot, pos, own))) return why(`could not dig the ${cur.name} in the cell${act.lastDigWhy() ? ': ' + act.lastDigWhy() : ''}`)
    cur = bot.blockAt(pos)
  }
  // A WATER SOURCE IN A CELL THAT IS NOT WATER: what goes in would be waterlogged - and leak (a waterlogged block broken
  // leaves its source behind). A filler block in first takes the source, dug out after: the cell dry (flowing water runs
  // in again, but flowing water waterlogs nothing)
  // (read straight after the dig the cell still said air - the source's update not in yet - and the fence went back into
  //  it waterlogged, the leak now a full source, 2026-10-04: after a wet block, a moment and a fresh read)
  if (wasWet) { await act.sleep(300); cur = bot.blockAt(pos) }
  if (!/water/.test(c.name) && /_wall$|_fence$|_fence_gate$|_slab$|_stairs$|_pane$|_bars$|_trapdoor$|_sign$|lantern$|(^|_)chain$|^ladder$|^light$|_rail$|_leaves$|^scaffolding$|_button$/.test(c.name) && (wasWet || (cur && world.isLiquidWater(cur) && String((() => { try { return cur.getProperties().level } catch { return '' } })()) === '0'))) { // (wet before: dried whatever the read says - the update can come later than any wait; audit)
    const fil = fillerFor(bot, (pickItem(bot, c) || {}).name)
    if (fil && await act.place(bot, pos, fil.name, { allowZones: ['build', 'base'], mayWalk: offWayWalk }).catch(() => false)) { await act.dig(bot, pos, own).catch(() => false); cur = bot.blockAt(pos) }
    if (cur && world.isLiquidWater(cur) && String((() => { try { return cur.getProperties().level } catch { return '' } })()) === '0') return why('a water source in the cell - it would go in waterlogged')
  }
  // a two-block block needs its second cell clear (a scaffold block or a leaf in a door's top, a bed's head)
  const twin = c.twin && { x: c.x + c.twin[0], y: c.y + c.twin[1], z: c.z + c.twin[2] }
  // (a tall plant GROWN by bone meal wants plain air up there, at its second step too: vanilla grows nothing into a vine or a scaffold; audit)
  if (twin && (!step || GROWN[c.name])) {
    const t = world.at(bot, twin.x, twin.y, twin.z)
    if (t && !world.isLiquidWater(t) && (GROWN[c.name] ? !/^(cave_|void_)?air$/.test(t.name) : !world.isAirish(t) && !act.REPLACEABLE_RE.test(t.name))) { if (!await timed('dig', act.dig(bot, t.position, own))) return why(`could not clear the ${t.name} out of its second cell`) }
  }
  // Within reach of the cell, by the site walker: `faces` the faces to see, or none (a step onto a block that stands).
  // (where the miss was from: the body's cell and its height against the cell - down the slope or up to it; audit)
  const whereFrom = () => { const me = world.feetPos(bot); return ` - from ${me.x},${me.y},${me.z}, ${me.y - c.y >= 0 ? '+' : ''}${me.y - c.y} to the cell, ${world.dist3(me, c).toFixed(1)}b off` }
  const getInReach = async (faces, empty = false) => { // (empty: the cell holds nothing to look at yet - its support comes after)
    // A CELL HIGH OVER ITS FLOOR: pillar up from the floor beside it first. Left to find its own way, the planner climbed
    // onto the rose window's one-wide ring 8 over the plaza and stuck there, cell after cell (2026-09-27).
    let pillared = false
    // (ON A WAY: another stand of it, a few steps along - else down off it before any other road; audit)
    if (myWay && !act.reach(bot, pos, 4.3)) {
      const s = c.foundation ? null : wayStandFor(bot, c)
      if (s && await wayStep(bot, s, 'along the way') && act.reach(bot, pos, 4.4)) return true
      await wayBack(bot)
    }
    // A FOUNDATION CELL: a stand below it on the OUTSIDE first - the trench floor or the slope foot, as a player builds a
    // retaining wall - not a sight line from a pillar 5 off across a 3-wide gap: every south rim cell was "stuck"
    // (2026-09-28). Never from the hollow inside: its last rim cell would wall the bot in under the floor (audit)
    // (the BUILD's rule - its box and its cells: with no build set, a hut foundation cell goes by the walk below, as any cell)
    if (c.foundation && job && !act.reach(bot, pos, 4.3)) {
      await walkReach(bot).catch(() => null) // (a current search for the stand's pick: canWalkTo - goSite reads the same one)
      const st = foundationStand(bot, c)
      // (A HOLE WHOSE NEAREST STAND THE SEARCH, current and whole, does not reach: a miss at once, no walk. The chest cellar's 17 under the hall lie down a shaft 4 deep, and
      //  goSite searched and walked for one after the other, 7 misses and 30s a step, 2026-12-24 05:49)
      if (st && c.hole && reachCurrent(bot) && !reach.capped && !reach.island && !canWalkTo(bot, st)) return why('no stand of my walk to fill it from')
      // (an OUTSIDE stand is walked to from the outside: never through the castle's doors - the rim's trench lies below the
      //  floor, and the door fallback crossed the south-west rooms toward it, 40s a cell, 8 cells a step, 2026-09-29. Far
      //  or round the build, the long walk's legs; once down there, the in-reach cells round it go in before it leaves)
      if (st) {
        const r1 = await goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'place', { doors: false }).catch(() => null)
        if (r1 && r1.why === 'shut in') return why('shut in - the escape has the body')
        // (the long walk round only from OUTSIDE the footprint: begun inside the castle, its legs went through the rooms' doors
        //  and shut the bot in one, the escape digging the floor out, 2026-09-29)
        const fp = bot.entity.position; const outBox = fp.x < job.box.x1 || fp.x >= job.box.x2 + 1 || fp.z < job.box.z1 || fp.z >= job.box.z2 + 1
        if ((!r1 || !r1.ok) && !act.reach(bot, pos, 4.3) && !c.hole && outBox) await move.travel(bot, st, { range: 0, label: 'to the rim from outside', maxMs: 90000, shouldStop: stepStop || undefined }).catch(() => null)
      }
      // (from its outside stand or not at all: the planner's own way to a rim cell led from the castle floor into the hollow
      //  under it, walled in by then - fifteen minutes "stuck" under the build, 2026-09-28. It rests; the outside is tried again)
      // (an outside stand that was not reached: the next try goes from inside the hollow if one is safe - the same outside
      //  stand was chosen and missed every step, and the inside pass never ran, 2026-09-29)
      if (!act.reach(bot, pos, 4.3)) { if (st) c.noOutside = true; return why(st ? 'its outside stand was not reached' : 'no stand outside the build to place it from') }
    }
    if (!act.reach(bot, pos, 4.3)) {
      await walkReach(bot).catch(() => null) // (a current search for feetFor's reach filter: pillarTo)
      const foot = feetFor(bot, c).find(f => !footBad(f))
      if (foot && c.y - foot.y >= 3) { pillared = true; await pillarTo(bot, c, foot) }
    }
    if (act.reach(bot, pos, 4.3)) return true
    if (cellOutOfTime()) return why(`could not get within reach (its ${CELL_REACH_MS / 1000}s ran out)${whereFrom()}`)
    standPlanSay(bot, c, pos)
    // (NO STAND THE WALK REACHES - the search current, none within a player's reach of a cell above me: the look-at walker
    //  cannot tower to a "see this face" goal (below), so its 30s ran out first and the pillar went up after it - the same
    //  pillar, first. A pillar that does not get there leaves the walker its try as before)
    if (!pillared && c.y > bot.entity.position.y && reachStandFor(bot, pos) === false) {
      pillared = true
      if (await pillarTo(bot, c, undefined) && act.reach(bot, pos, 4.3)) return true
      if (cellOutOfTime()) return why(`could not get within reach (no stand in my walk; the pillar did not get there, its ${CELL_REACH_MS / 1000}s ran out)${whereFrom()}`)
    }
    // A STAND THE WALK SEARCH REACHES, WALKED TO IN LEGS (reachStandFor - the eye within a player's reach of the cell): the
    // look-at goal below is no stand, so goSite handed it straight to the walker - dig and place allowed, 30s, no route - and
    // it timed out 35 times since 11:30 (1074s, 51% of its tries), the body ending 6-12 under the cell or in a pocket, while
    // a stand the legs could walk to was there for some of them, 2026-10-07. The legs first, the look-at walk only after
    // (ON AN ISLAND - reach.island, walkReach: its "none" is no verdict on a cell off it. No far stand, no ring, no rest for
    //  it and no hold on the walk: the walker at once, as when the island had no set - by the step's order (onWalk) that is
    //  the island's own work done, or the room a closed one: the walker's failure there is the escape's proof, goSite)
    const rs0 = reachStandFor(bot, pos)
    const offIsland = rs0 === false && !!reach && !!reach.island
    const rs = offIsland ? null : rs0
    if (rs) {
      // (its route's own time on the cell's clock: a walk that goes on along a route the search has is no try that ran out -
      //  half a second a cell and a margin; the legs measured a third of a second a cell, 2026-10-07)
      { const n = reach && reach.depth ? reach.depth.get(key(rs)) : null; if (n != null) cellEnd = Math.max(cellEnd, Date.now() + 15000 + n * 500) }
      const r0 = await goSite(bot, new goals.GoalBlock(rs.x, rs.y, rs.z), 'place', { shouldStop: cellStop })
      if (r0 && r0.why === 'shut in') return why('shut in - the escape has the body')
      if (act.reach(bot, pos, 4.3)) return true
      // IN THE STAND'S CELL AND STILL SHORT: a stand is judged from its cell's MIDDLE (eyeReaches), and a walk ends anywhere
      // in the cell - still in the air of its last step, or a quarter of a block off the middle: the eye 4.44 from a cell its
      // stand's middle was 4.27 from, 4.64 from another a jump's top high, "its stand in my walk was not enough" - and the
      // look-at walker next, off the walk's ground onto a perch with no answer for any cell after: 15 misses, 368s of a 474s
      // step, 2026-11-14 22:02. As a player: land, a step to the middle, then the arm. (4.4 - the place's own reach, act.place:
      // the stand's 4.3 from the middle and the 0.08 the step leaves)
      if (r0 && r0.ok) {
        const sc = world.standCell(bot)
        if (sc.x === rs.x && sc.z === rs.z && Math.abs(sc.y - rs.y) <= 1) {
          await landed(bot)
          await act.centre(bot, 0.08)
          if (act.reach(bot, pos, 4.4)) return true
        }
      }
      if (cellOutOfTime()) return why(`could not get within reach (its stand ${move.fmt(rs)} in my walk not reached: ${r0 ? r0.why : '?'}; its ${CELL_REACH_MS / 1000}s ran out)${whereFrom()}`)
    }
    // NO STAND IN MY WALK AND NO PILLAR GOT THERE - the cell rests, said, never the open-ended look-at walk: with the search
    // current and answering "none", that walk timed out or stuck 15 of 21 times (567s against 74s for its 6 arrivals) since
    // 14:04, the body led down slopes and into pockets, 2026-10-07. A pillar went up first for a cell above (above). The walk
    // waits for a change - a block placed near it, another band, the rest's own end (a miss like any); the look-at walker
    // stays only where the search has no answer (unknown, capped)
    // (bounded - the look-at walker is also the only way in for a cell that needs a bridge or a dig, so the short cut is taken
    //  ONCE a cell (noStandOnce), never on a cell with a miss of its own already, never for the band's last ready cell or the
    //  job's last cells (stepTry.last), only in the build step's own try, and it is NOT TRIED, not a miss: no fail counted, nothing rested round it, the room
    //  rule's work list keeps it (the step holds it back for this step only); audit)
    // THE CASTLE'S OWN WAY UP FIRST, once a cell a band: a route of the finished build to a stand for c, blocked only by our
    // strays - taken out, and the cell tried again with the walk it opens
    const mine = rs === false && !!stepTry && stepTry.k === key(c)
    const first = mine && !ringTried.has(key(c) + '@' + planBand) && !feetFor(bot, c).some(f => !footBad(f))
    if (first) {
      ringTried.add(key(c) + '@' + planBand)
      const cleared = await clearDesignWay(bot, c)
      if (cleared) return why(`not tried: ${cleared} of our strays taken off the castle's own way up - its stand comes with the next pick${whereFrom()}`)
    }
    // THEN A WAY OF OUR OWN TO A STAND FOR IT (wayFor), every try of the cell: a plan is a tenth of a second, and what stood in
    // the last one's way may be built or gone
    // (ON AN ISLAND TOO - reach.island: a way is laid from the stands I do have, the floor of a closed room as good as any. Only the walk's
    //  "none" is no verdict there, and without a way the look-at walker had every cell off the floor: 3 arrivals of 18 in ten hours, 380s run
    //  out for them, four tries in a row for 137s of the best round of the night, 2026-12-23 05:29. From two such rooms the plan has a way to
    //  75 of the 80 roof cells. No way: the walker as before - the island's own work done, its failure there the escape's proof)
    if ((mine || (offIsland && !!stepTry && stepTry.k === key(c))) && await wayFor(bot, c)) {
      cellEnd = Date.now() + CELL_REACH_MS // (the way is up: the placing has its own time, as at the step's own wayFor - 27 of 378 climbs took over the 45s, and its other stands were never tried; audit)
      if (act.reach(bot, pos, 4.4)) return true
      return why(`could not get within reach (on its way's last stand and still short)${whereFrom()}`)
    }
    if (rs === false) {
      if (first) {
        // NO STAND AND NO PILLAR FOOT: a ring - the layer's walkway of our own filler (ring.js), laid once a cell a band; the
        // cell is then NOT TRIED this step (no miss): the next pick finds the ring's top in the walk
        // (A FLOOR OFF MY WALK FOR IT FIRST - the lift: a stand of a floor no walk climbs to, or a pillar foot on one, a tower of
        //  ours away; up there its walk stand or its pillar as on any floor, and the floor's other cells with the next picks)
        if (await liftFor(bot, c, liftTargets(bot, c))) {
          if (act.reach(bot, pos, 4.3)) return true
          const rs3 = reachStandFor(bot, pos)
          if (rs3) { const r3 = await goSite(bot, new goals.GoalBlock(rs3.x, rs3.y, rs3.z), 'place', { shouldStop: cellStop }); if (r3 && r3.why === 'shut in') return why('shut in - the escape has the body'); if (act.reach(bot, pos, 4.3)) return true }
          const f3 = feetFor(bot, c).find(f => !footBad(f))
          if (f3 && await pillarTo(bot, c, f3) && act.reach(bot, pos, 4.3)) return true
          return why(`not tried: a lift up to a floor off my walk beside it - its stand comes with the next pick${whereFrom()}`)
        }
        const laid = await ringFor(bot, c)
        if (laid) {
          const rs2 = reachStandFor(bot, pos)
          if (rs2) { const r2 = await goSite(bot, new goals.GoalBlock(rs2.x, rs2.y, rs2.z), 'place', { shouldStop: cellStop }); if (r2 && r2.why === 'shut in') return why('shut in - the escape has the body'); if (act.reach(bot, pos, 4.3)) return true }
          return why(`not tried: a ring of ${laid} laid for it - its stand comes with the next pick${whereFrom()}`)
        }
        if (!noStandOnce.has(key(c)) && !failsOf(c) && !stepTry.alone) { noStandOnce.add(key(c)); return why(`not tried: no stand in my walk reaches it, no pillar foot, no ring - a miss next time${whereFrom()}`) }
      } else if (stepTry && stepTry.k === key(c) && !stepTry.alone && !noStandOnce.has(key(c)) && !failsOf(c)) {
        noStandOnce.add(key(c))
        return why(`not tried: no stand in my walk reaches it${pillared ? ', and the pillar did not get there' : ''} - a miss next time${whereFrom()}`)
      }
    }
    // THE SEARCH'S "NONE" IS THE VERDICT WHILE OTHER WORK WAITS: current, uncapped, and no stand of it within a player's reach
    // of the cell - no pillar got there, no stand the long way round, no ring (all above). The look-at walk that came next
    // reached 11 of 59 such cells in the last evening's five hours and ran its 30s out on the other 48 (1450s for 153s of
    // arrivals; a placed block every 146s against 5s for the rest), laying its stepping stones on the site as it went, and
    // both of a day's first tries on 2026-11-14 (61s, the step ended with nothing placed). A miss, as that walk's timeout was
    // - the cell rests, a block placed beside it wakes it - without the walk. The walker stays the last resort where it is
    // one: the job's last cells (stepTry.last; the step's only ready cell no more - below), a search with no answer (stale, capped, shut
    // in), and every caller that is not the build step's own try
    // (AND FOR THE BAND'S LAST READY CELL: the step's other cells all missed, the last one tried was "alone" and walked - the
    //  look-at walk at a cell the current search has no stand for ran its 30s out 25 times of 26 in an evening, the cells
    //  9-18 over the floor it can walk, and its one "arrival" was a perch on a tree beside the castle that placed nothing,
    //  2026-11-15 18:55-23:30 - every build step ending "placed 0" 30s later than it would have. The walk stays the last
    //  resort for the JOB's last cells, where nothing else is left to do)
    if (rs === false && stepTry && stepTry.k === key(c) && !stepTry.last && !act.reach(bot, pos, 4.3)) return why(`no stand to get within reach from (the walk search current: none in reach of it, no pillar foot, no ring) - not walked while other cells wait${whereFrom()}`)
    // (an EMPTY cell has no face to see: a look-at goal ends on a ray that meets the block, and through air it never does - the
    //  walker would run its whole time out beside the cell. Near it instead - the scaffold's own goal; the support goes in from there)
    const goal = faces ? new goals.GoalPlaceBlock(pos, bot.world, { range: 4, faces, LOS: true }) : empty ? new goals.GoalNear(pos.x, pos.y, pos.z, 3) : new goals.GoalLookAtBlock(pos, bot.world, { reach: 4 })
    // (why the walker walks, said with its outcome: the next sample tells the cells the search has no stand for from the
    //  ones it cannot answer)
    const r = await goSite(bot, goal, 'place', { shouldStop: cellStop, why: rs ? `its stand ${move.fmt(rs)} in my walk was not enough (the eye ${bot.entity.position.offset(0, 1.62, 0).distanceTo(new Vec3(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5)).toFixed(2)}b from the cell, the body at ${bot.entity.position.x.toFixed(2)},${bot.entity.position.y.toFixed(2)},${bot.entity.position.z.toFixed(2)})` : rs === false ? 'no stand in my walk reaches it' : offIsland ? 'no stand of the floor I am on reaches it - off it' : 'the walk search has no answer from here' })
    if (r.why === 'shut in') return why('shut in - the escape has the body') // (no miss of the cell's: the step ends)
    if (!r.ok && cellOutOfTime() && !act.reach(bot, pos, 4.8)) return why(`could not get within reach (its ${CELL_REACH_MS / 1000}s ran out)${whereFrom()}`) // (never "stopped": that word ends the step)
    // (a cell high over us: the planner won't tower toward a "see this face" goal - it never found one for the nave's
    //  y127 pillar tops, an evening of "stuck" - but it towers to a place to STAND: up beside the cell, then place)
    // (any cell above our feet: standing on a wall top at y125, the y128 cells were "3 above" and never pillared to)
    if (!r.ok && !act.reach(bot, pos, 4.8) && c.y > bot.entity.position.y && !pillared) {
      const up = await pillarTo(bot, c, undefined)
      if (!up && !act.reach(bot, pos, 4.8)) return why(`could not get within reach (${r.why}; no pillar up to it)${whereFrom()}`)
    } else if (!r.ok && !act.reach(bot, pos, 4.8)) return why(`could not get within reach (${r.why})${whereFrom()}`)
    return true
  }
  if (turn) return turnCell(bot, c, pos, own, getInReach)
  if (!step) {
    // after three failures with its own axis, a log takes any face
    if (axisGivenUp(bot, c)) { relaxAxis(c); log('build', `${c.name} at ${move.fmt(c)} goes in with any axis (nothing to place it against on its own side)`) }
    const plans = plansFor(c)
    if (!plans.length) return why('no face to place it against in its plan')
    // A POUR OVER A POUR: the upper water of a two-deep well has no floor to be poured against - the cell under it is the
    // build's too, and no temporary support ever goes into a cell of the build (audit 2026-10-05). As a player does: a
    // filler block into the lower cell, the upper poured against its top, the filler dug straight after (ours) - the lower
    // cell then reads undone (dry, or the upper's fall) and takes its own pour through the same line
    const under = { x: c.x, y: c.y - 1, z: c.z }; const uc = c.pour && j.index.get(key(under))
    if (uc && uc.pour && !onFiller.has(key(c))) {
      const ub = world.at(bot, under.x, under.y, under.z); const fil = fillerFor(bot, (pickItem(bot, c) || {}).name)
      if (ub && (world.isAirish(ub) || world.isLiquidWater(ub))) {
        if (!fil) return why('a pour over a pour cell, and no filler to stand in the lower one while it goes in')
        if (!await act.place(bot, under, fil.name, { allowZones: ['build', 'base'], mayWalk: offWayWalk })) return why('a pour over a pour cell, and the filler would not go into the lower one')
        log('build', `a filler into ${move.fmt(under)} for the pour over it at ${move.fmt(c)} - dug straight after`)
        onFiller.add(key(c))
        try { return await placeCell(bot, c, j) } finally {
          onFiller.delete(key(c))
          const fb = world.at(bot, under.x, under.y, under.z)
          if (fb && FILLER_ITEMS.test(fb.name) && !await act.dig(bot, new Vec3(under.x, under.y, under.z), own)) log('build', `the filler at ${move.fmt(under)} would not come out - the builder takes it as a wrong block`)
        }
      }
    }
    // is there something to click?
    if (!plans.some(p => refOk(bot, c, p))) {
      if (c.attach) return why('nothing to hang it on')
      // temporary support on any face the cell can be clicked from: not a cell of the build, not where we
      // stand (only ever trying the first face put the support into the bot's own head, 4 minutes of
      // "blockUpdate did not fire")
      const own1 = (pickItem(bot, c) || {}).name; const filler = fillerFor(bot, own1)
      if (!filler) return why('nothing to click and no filler for a temporary support')
      // IN REACH OF THE CELL BEFORE ITS SUPPORT: the support went in first, from wherever the body stood - act.place's own
      // walk to a cell 26 blocks off across the site, no stand search, no legs: "place cobblestone at <x,y,z>: could not get
      // within reach (noPath) from <x,y,z>" eleven times in a step, 105s of its 227s, and a support that did go in stood by a
      // cell the body then never reached, 2026-11-14 20:03-20:05. As a player: walk to the place, then put the prop in. The
      // cell's own way there (its stand, its legs, its misses by their names); from there the support is a block at arm's length
      if (!act.reach(bot, pos, 4.3) && !await timed('reach', getInReach(null, true))) return false
      const me = bot.entity.position.floored()
      let supported = false
      for (const p of plans) {
        const sp = { x: c.x + p.off[0], y: c.y + p.off[1], z: c.z + p.off[2] }
        if (!propCell(sp, c)) continue
        if (walkProtected(sp)) continue // (never in the finished build's walking space: designwalk.js)
        if (c.pour && p.off[1] === 1) continue // (a pour against an underside wants an eye below it - never from the floor beside; audit)
        if (c.hole && p.off[1] === -1) continue // (never into the pocket under a hole - sealed by the floor, out of the teardown's reach; audit)
        if (sp.x === me.x && sp.z === me.z && (sp.y === me.y || sp.y === me.y + 1)) continue
        const spb = world.at(bot, sp.x, sp.y, sp.z)
        if (!spb || !(world.isAirish(spb) || world.isLiquidWater(spb))) continue
        if (await placeSupport(bot, sp, j, { noPillar: !!c.hole, not: own1, hung: j.index.has(key(sp)) })) { supported = true; props = propLaid.slice(); break }
      }
      if (!supported) faceMisses.set(key(c), (faceMisses.get(key(c)) || 0) + 1)
      if (!supported) return why('nothing to click and no temporary support would go in')
    }
    const item = pickItem(bot, c)
    if (!item) return why('no block for it in hand')
    const usable = plans.filter(p => refOk(bot, c, p))
    if (!await timed('reach', getInReach(usable.map(p => new Vec3(p.off[0], p.off[1], p.off[2]))))) return false
    const opts = { plans: usable.length ? usable : plans.filter(p => !slabMerges(c, world.at(bot, c.x + p.off[0], c.y + p.off[1], c.z + p.off[2]), p)), allowZones: ['build', 'base'], keepExit: true, mayWalk: offWayWalk }
    // (a liquid source is poured from its bucket; everything else placed - a pot or a cauldron is its first step. A
    //  chest of a pair is placed standing up: a sneaking placement never pairs)
    // A POUR BOXED IN BY ITS OWN RIM: no stand has a clear line to a face (the bucket's ray met a rim wall first and waterlogged
    // it - the hub's well, every bucket spent, 2026-10-05). A player opens the rim: one finished, dry, solid side cell of the
    // build - at the cell's height or one up - whose opening gives a clear line, dug (ours, the builder puts it back dry: a
    // wall placed into flowing water takes none), then the pour; the cell over a pour cell is never opened (audit)
    if (c.pour && !await act.pour(bot, c, item.name, Object.assign({}, opts, { probe: true }))) {
      let opened = null
      for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        for (const dy of [1, 0]) {
          const s = { x: c.x + dx, y: c.y + dy, z: c.z + dz }; const sb = world.at(bot, s.x, s.y, s.z); const sc = j.index.get(key(s))
          if (!sc || sc.pour || !sb || !world.isSolid(sb) || cellDone(bot, sc) !== true) continue
          try { if (sb.getProperties().waterlogged === true || sb.getProperties().waterlogged === 'true') continue } catch {}
          if (!await act.pour(bot, c, item.name, Object.assign({}, opts, { probe: true, asAir: [s.x + ',' + s.y + ',' + s.z] }))) continue
          if (await act.dig(bot, new Vec3(s.x, s.y, s.z), own)) { opened = Object.assign({ name: sb.name }, s); break }
        }
        if (opened) break
      }
      if (!opened) return why('a pour with no clear line from any stand, and no rim cell to open for one')
      log('build', `opened the ${opened.name} at ${move.fmt(opened)} for a clear line to pour ${move.fmt(c)} - the builder puts it back`)
    }
    wayHeld = null
    let ok = c.pour
      ? await act.pour(bot, c, item.name, Object.assign(opts, { accept: b => nameOk(c, b.name) && String(propsOf(b).level) === '0' }))
      : await act.place(bot, c, item.name, Object.assign(opts, { accept: b => partOk(c, b.name), sneak: !/_door$/.test(item.name) && !pairs(c), twin: c.twin || null, useRefs: !!c.attach || (!/_door$/.test(item.name) && !pairs(c)) }))
    // (the hand wanted a walk off the way - my body in the cell, or it would shut me in: from the way's other stands instead)
    if (!ok && wayHeld && myWay && !c.pour) {
      const fs = wayFaces(bot, c)
      for (const s of wayTop().filter(q => !onCell(bot, q) && wayReaches(bot, q, c, fs)).reverse()) {
        if (cellOutOfTime() || !await wayStep(bot, s, 'along the way')) break
        wayHeld = null
        ok = await act.place(bot, c, item.name, opts)
        if (ok || !wayHeld) break
      }
    }
    if (!ok) return why(c.pour ? 'the pour itself failed' : `the place itself failed${wayHeld ? ` (it wants a walk off my way: ${wayHeld})` : ''}`)
    surveyCache = null
  } else if (!await timed('reach', getInReach(null))) return false
  // THE STEPS AFTER THE FIRST PLACING: the plant into its pot, the bucket into its cauldron, one more candle/pickle/layer
  // onto what stands - each the item used on the block in the cell (vanilla useItemOn)
  for (let i = 0; i < 9 && cellDone(bot, c) !== true; i++) {
    const b0 = bot.blockAt(pos); const st = stepOf(c, b0)
    if (!st || st === 'turn') break // (the click for open or shut: below)
    const it = st === 'then' ? inv.items(bot).find(x => x.name === c.then) : pickItem(bot, c)
    if (!it) return why(`no ${st === 'then' ? c.then : c.item} in hand for its next step (${stateOf(b0)} stands)`)
    const before = st === 'more' ? amountOf(c, b0) : null
    const accept = b => (st === 'then' ? b.name !== c.base : amountOf(c, b) > before)
    // (a top slab takes its second half from below)
    const face = propsOf(b0).type === 'top' ? 'down' : 'up'
    if (!await act.useOn(bot, pos, it.name, { accept, face, allowZones: ['build', 'base'] })) return why(`the ${it.name} would not go onto the ${stateOf(b0)}`)
    surveyCache = null
  }
  if (cellDone(bot, c) !== true && c.want && c.want.open != null) {
    const b0 = bot.blockAt(pos); let open = null; try { open = String(b0.getProperties().open) } catch {}
    // (through useOn: a raw activateBlock under the ledge crouch was a sneaking click that opened nothing - trapdoors
    //  left shut, taken out and placed again, 2026-09-28. A gate turns to the opener's look when opened from its
    //  front, so it is opened looking the way it faces)
    const gate = /_fence_gate$/.test(c.name) && DIRS[c.want.facing] && !DIRS[c.want.facing][1]
    // (never opened under our own feet: a trapdoor walked over while it stood shut is a hole the moment it opens)
    if (open != null && c.want.open === 'true' && open !== 'true' && act.holdsUsUp(bot, pos)) {
      const off = act.stepOff(bot, pos); if (off) await move.goTo(bot, new goals.GoalBlock(off.x, off.y, off.z), { timeoutMs: 8000, dig: false, place: false, label: 'off the trapdoor' })
      if (act.holdsUsUp(bot, pos)) return why('i stand on the trapdoor it opens')
    }
    if (open != null && open !== c.want.open) await act.useOn(bot, pos, null, { accept: b => String(propsOf(b).open) === c.want.open, allowZones: ['build', 'base'], yaw: gate ? yawOf(c.want.facing) : null })
  }
  if (cellDone(bot, c) === true) { supForget(c); if (props && props.length && j === job) await takeProps(bot, props).catch(e => log('build', `taking the support back threw: ${e.message}`)); await openHatches(bot).catch(() => {}); return true }
  if (stepOf(c, bot.blockAt(pos)) === 'turn') return why('it would not turn at a click') // (never out for it: what stands on it would come down)
  // placed, but not what the blueprint shows: out again (our own cell), and the failure counts
  const b = bot.blockAt(pos)
  log('build', `${c.name} at ${move.fmt(c)} came out ${b ? stateOf(b) : '?'} (want ${JSON.stringify(c.want || wantOf(c))}) - taking it out again`)
  // (poured water is no block to dig out)
  if (!c.pour) await act.dig(bot, pos, own)
  return why('came out in the wrong state - taken out again') // (was "unlogged": 430s of the evening's misses; audit)
}

// THE PROP COMES OUT AGAIN once the block it was put in for stands - as a player takes his own scaffold block back while
// he still stands beside it. Left where they went in, the supports WERE the site's scaffold: 29 in a round, 1039 standing
// "from the band up, holding a finished cell, or out of reach" for the finish to take down a walk at a time (13 in a 384s
// teardown), in the way of stands and walks meanwhile, 2026-11-14 21:50. From the top of what was laid, each block only
// while: it is still our filler and no cell of the build; it went into no water and holds none back, nothing rests or
// hangs on it (propHolds); no part of my body stands on it; and it is in arm's reach from where I stand - never walked to.
// What stays, stays on the ledger for the teardown, as before. (Its drop is not fetched: it falls where it falls, picked
// up when a walk passes over it - no walk is made for it on a roof's edge)
let propsBack = 0
function propHolds (bot, p) {
  // (WATER OR LAVA beside or over it: it is the dam - a support by a pour's cell, one that shut a cave's flow; taken out,
  //  the well's source ran across the floor; audit S1-a)
  for (const [dx, dy, dz] of ALL_FACES) { if (dy < 0) continue; const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz); if (b && (world.isWaterBlock(b) || world.isLavaBlock(b))) return true }
  const up = world.at(bot, p.x, p.y + 1, p.z)
  if (up && (world.FALLING_RE.test(up.name) || GRAVITY_RE.test(up.name))) return true // (sand, gravel, powder, an anvil on it)
  for (const [dx, dy, dz] of ALL_FACES) {
    const n = { x: p.x + dx, y: p.y + dy, z: p.z + dz }
    const q = job.index.get(key(n))
    if (q && ((q.sup && key(q.sup) === key(p)) || (q.attach && cellDone(bot, q) === true))) return true // (a cell hung on it)
    // (and anything with no body of its own beside or on it - a torch of ours, a plant, a sign: it would pop off)
    if (dy >= 0) { const b = world.at(bot, n.x, n.y, n.z); if (!b || (!world.isAirish(b) && !world.isWaterBlock(b) && b.boundingBox === 'empty')) return true }
  }
  return false
}
async function takeProps (bot, laid) {
  const gone = new Set()
  for (const p of laid.slice().reverse()) {
    const b = world.at(bot, p.x, p.y, p.z)
    if (!b || !FILLER_ITEMS.test(b.name) || p.wet || (job.index.has(key(p)) && cellDone(bot, job.index.get(key(p))) !== false) || propHolds(bot, p)) break
    const f = world.feetPos(bot)
    if (p.x === f.x && p.z === f.z && p.y < f.y && f.y - p.y <= 2) break // (the column under my feet)
    // (and any block the HITBOX rests on - the body half over the next column stands on the prop from beside it; audit S1-b)
    if (require('./gather').standingOn(bot).some(q => q.x === p.x && q.y === p.y && q.z === p.z)) break
    const v = new Vec3(p.x, p.y, p.z)
    if (!act.reach(bot, v, 5)) break
    if (!await act.dig(bot, v, { force: true, allowZones: ['build', 'base'], timeoutMs: 6000, noWalk: true, reachMax: 5 })) break
    gone.add(key(p)); propsBack++
  }
  if (gone.size) {
    mem.update(m => { m.scaffold = (m.scaffold || []).filter(q => !gone.has(key(q))) }); surveyCache = null
    // (a prop the walk search stood a cell on is a floor gone: that search is no answer now - a leg to a stand on it would
    //  fail and mark the cell bad for ten minutes; only then, no search for the rest; audit S1-c)
    if (reach && [...gone].some(k => { const [x, y, z] = k.split(',').map(Number); return reach.cells.has(key({ x, y: y + 1, z })) })) reach = null
  }
  return gone.size
}

// Place as much as the pack allows. Returns {placed, blockedOn: item|null, done}.
// cells that keep failing rest a while - across build steps (a fresh map per step retried the same
// unplaceable cell every call)
// (kept in memory across reloads: a reload forgot every hard cell and each came back to fail three more times, minutes
//  of every build step spent re-learning the same eight unreachable pillar tops, 2026-09-27)
let supportsLaid = 0; let pillarLaid = 0; let pillarDug = 0 // (the builder's own supports, pillar blocks up and down - the step profile)
const cellFails = new Map(Object.entries((mem.get().cellFails) || {})) // key -> {n, at}
// (a cell's own-way mark - its cluster stand not reachable - outlives its counts: every rewrite of the entry keeps it)
{ const set0 = cellFails.set.bind(cellFails); cellFails.set = (k, v) => { const p = cellFails.get(k); if (p && p.ownWay && v && v.ownWay === undefined) v = Object.assign({}, v, { ownWay: true }); if (p && v && v.own === undefined && ownOf(p)) v = Object.assign({}, v, { own: ownOf(p) }); return set0(k, v) } }
// (only cells of the job are kept: a cell finished by any other way - a restart, a hand - is dropped at the next save; audit #38)
// (no throttle of its own: memory.save coalesces a burst into one write since 5ca11ef, and the old 5s throttle DROPPED the
//  last write of a burst - the step-end misses never reached memory and a restart brought a never-ready log back to
//  anchor the band, 2026-09-29; audit)
function saveCellFails () { const o = {}; for (const [k, v] of cellFails) { if (job && !job.index.has(k)) { cellFails.delete(k); continue } o[k] = v } mem.set('cellFails', o) }
// A reach miss is the GROUND's: the cells round it (3 across, a layer up or down) share the missed cell's rest, count and
// all. Held back for one step only, each round tried the next cell of the same patch - the south-west hollow's foundation
// took 7 walks of 46s for 1 block, round after round (2026-09-29). A block placed beside them still wakes them.
// does the block just placed at c end the rest of the cell k: at or below it, beside it within 2 - a stand or a support for it; a POUR on its container changing, above it too: the
// well's wet rim wall redone dry over the cell left it resting two hours, 2026-10-05
// (AND THE CELL RIGHT UNDER IT, WHERE IT IS THE FACE THAT CELL IS SET AGAINST: the fence that hangs from the last log of a roof's tip slept on with the log just in over it - the way of 35 blocks
//  came down two cells early, to be built once more for them, 2026-12-25)
function wokenBy (c, q, k) {
  const [x, y, z] = k.split(',').map(Number)
  if (Math.abs(x - c.x) > 2 || Math.abs(z - c.z) > 2) return false
  if (c.y <= y && y - c.y <= 2) return true
  if (!q) return false
  return (!!q.pour && Math.abs(y - c.y) <= 2) || (x === c.x && z === c.z && y === c.y - 1 && plansFor(q).some(p => p.off[0] === 0 && p.off[1] === 1 && p.off[2] === 0))
}
function restRound (c, ready, holdBack) {
  const f = cellFails.get(key(c)); let n = 0
  for (const q of ready) {
    if (q === c || Math.abs(q.x - c.x) > 3 || Math.abs(q.z - c.z) > 3 || Math.abs(q.y - c.y) > 1) continue
    holdBack.add(key(q)); n++
    const g = cellFails.get(key(q))
    // (and the cell's OWN WAY with it: they lie behind the same ground, and each walked to the same unreachable stand first -
    //  its fresh count too: a rest of hours from their old shared misses kept the new way from ever being tried, 2026-10-04)
    // (its OWN misses stay - count and licence - and it only learns the way; one with shared misses only takes the fresh count; audit)
    if (f && f.ownWay) { const own = g && !g.shared; cellFails.set(key(q), own ? Object.assign({}, g, { ownWay: true }) : { n: (g && g.n > f.n) ? g.n : f.n, at: f.at, shared: true, ownWay: true }) }
    else if (f && (!g || g.n < f.n)) cellFails.set(key(q), { n: f.n, at: f.at, shared: true }) // (shared: no count of its own - a log's axis stays)
  }
  if (n) saveCellFails()
  return n
}
function failsOf (c) { const f = cellFails.get(key(c)); return f ? f.n : 0 }
// THE CELL'S OWN TRIES THAT FAILED (n counts the shared misses with them: what it rests by). A record from before the field: n, unless shared
function ownOf (f) { return !f ? 0 : f.own != null ? f.own : f.shared ? 0 : f.n }
function ownFails (k) { return ownOf(cellFails.get(k)) }
let stepStop = null // (the running build step's stop - a pillar's scaffold top-up inside it keeps the step's day)
// ONE CELL'S REACH, ONE BUDGET: its stand walk, the look-at walk and the pillars' feet together - each capped on its own,
// they ran in sequence: 30s look-at, a foot's walk of 112s (its stuck recovery digging down eight blocks), two more feet of
// 30s - 202s for one oak plank, "could not get within reach x2 236s" in a step of 378, 2026-10-07. Past it the cell is a
// reach miss like any (its rest, its own way next time); the step goes on
const CELL_REACH_MS = 45000
let cellEnd = Infinity // (the chosen cell's deadline: buildStepInner sets it as it picks the cell)
const cellStop = () => (!!stepStop && stepStop()) || Date.now() > cellEnd
const cellOutOfTime = () => Date.now() > cellEnd && !(stepStop && stepStop())
// THE STEP'S PACE NOW: seconds a block over its last twelve (from the first placed: the walk up is no pace); null while it is
// young. Nothing placed for long is a pace too
let placedAt = []; let stepBegan = 0
// (THE LONGEST GAP LEFT OUT, and a minute of the rest wanted: one long walk or two misses are spent, and say nothing of the blocks
//  after them - at 03:42 the pace read 13s a block behind two misses, and the next 45 went in at 1.5s each; audit)
function stepPace () {
  const now = Date.now(); const n = placedAt.length; if (!stepBegan) return null
  const open = now - (n ? placedAt[n - 1] : stepBegan); if (open > 150000) return open / 1000
  if (n < 5) return null
  const ts = placedAt.slice(-13).concat(now); let worst = 0; for (let i = 1; i < ts.length; i++) worst = Math.max(worst, ts[i] - ts[i - 1])
  const rest = now - ts[0] - worst; const blocks = ts.length - 2 - (worst === open ? 0 : 1)
  return rest > 60000 && blocks > 0 ? rest / blocks / 1000 : null
}
// (THE PACE A STEP ENDED ON: stepPace's own, or where that has none - the step young, or one gap of 150s and more, which there is the pace
//  itself - the time over the last thirteen blocks, that gap spread over them. A morning goes by it: fifty blocks quickly in and a bad three
//  minutes at dusk were "160s a block"; audit. Null: it says nothing)
let closing = null
function closingPace () { return closing }
function closeStep () {
  const now = Date.now(); const p = stepPace(); if (p != null && p < 150) return p
  if (now - stepBegan < 90000) return null
  const k = Math.min(placedAt.length, 13); return (now - (k < 13 ? stepBegan : placedAt[placedAt.length - k])) / 1000 / (k + 1)
}
async function buildStep (bot, opts = {}) {
  placedAt = []; stepBegan = Date.now()
  try {
    const r = await buildStepInner(bot, opts)
    if (aside.size && r && !r.done) {
      missingAnchorItems = [...new Set([...aside, ...missingAnchorItems])]
      if (!r.blockedHolds) { r.blockedOn = [...aside][0]; r.blockedHolds = true }
    }
    return r
  } finally { for (const it of aside) { detached.delete(it); if (base().bankCount(it) + inv.count(bot, it) > 0) thenNone.delete(it) } aside.clear(); closing = closeStep(); if (myPillar.length) await descendPillar(bot).catch(() => {}); if (myWay) await wayBack(bot).catch(() => { myWay = null }); if (myLifts.length) await liftDown(bot).catch(() => {}); stepStop = null; cellEnd = Infinity } // (no stale stop for later walks: goSite's default)
}
async function buildStepInner (bot, { shouldStop, leave = null, maxMs = 10 * 60000 } = {}) {
  stepStop = shouldStop || null
  wayMissed.clear() // (each build step tries them afresh, 5s a try: a doorway in the finished build has no block to come near it, and two misses to a mob in the way would shut it for good; audit)
  const hadPick = !!inv.bestTool(bot, 'pickaxe', 1) // (read before the leftovers' teardown: that digs too)
  const hadDown = hadPick && pickSpare(bot) >= WAY_MAX // (a whole way's digs in it: kept for the way down - pickSpare)
  myPillar = [] // (a walk's tower from outside a step - the teardown's, the finish's - is no pillar of this one; audit)
  missingAnchorItems = [] // (this step's own, or none: a step that ends another way leaves no stale list; audit)
  const t0 = Date.now(); const supports0 = supportsLaid; const pl0 = pillarLaid; const pd0 = pillarDug; const pb0 = propsBack
  holdsMs = 0; holdsPasses = 0 // (this step's own)
  let roomMs = 0 // (the doorway checks' own time this step: the profile)
  let fillerTopUps = 0 // (mid-step scaffold top-ups this step: bounded)
  const compWait = new Set() // (cells this step held for a closed compartment: the profile says how many - growing, a room closed on its own work)
  let placed = 0
  let bandRose = -Infinity // (the highest the band has risen within this step on its own misses: bandRises)
  let placedAtRise = 0; let placedAtAside = 0 // (placed when it last rose: a rise only after a placement since - bandRises)
  let bandFloor = null // (the step's first band: it rises within the step at most two layers over it - bandRises)
  if (!ensureSnapshot(bot) || !ensureFoundation(bot)) return { placed, blockedOn: null, done: false }
  // ONTO THE SITE'S GROUND FIRST: the walk search starts only within REACH_MARGIN of the box (walkReach's inArea), and home
  // - where every round begins (the director's "to site" goes home, the home jobs come first) - lies past it. From there the
  // search had no answer, the step's first cell went to the 30s look-at walker blind: 10 of 104 "no answer" walks since
  // 2026-11-14 12:00, ending in the ground room under a cell 10-13 up, each a miss against the cell. A plain walk onto the
  // nearest ground inside the margin first (a few blocks from home); one that fails leaves the walker its try, as before
  await ontoSite(bot, shouldStop)
  if (shouldStop && shouldStop()) return { placed, blockedOn: null, done: false }
  await takeWayLeft(bot, shouldStop)
  if (shouldStop && shouldStop()) return { placed, blockedOn: null, done: false }
  // (a cell that keeps failing is tried again ever more rarely - 5 min after its third miss, then 10, 20... up to 2h -
  //  never forgotten: the same window glass cells took three tries each, every step, minutes of every day, 2026-09-26)
  const failed = { get: k => { const f = cellFails.get(k); return f ? f.n : 0 }, set: (k, n) => cellFails.set(k, { n, at: Date.now() }) }
  // (A MISS OF THE CELL'S OWN HAS ITS OWN COUNT: on top of a shared one - misses that were never a try of it - its first own miss read
  //  as its 4th or its 14th, rested two hours for it, and at three and more a cell counts as given up on; audit 157)
  // (IN A FIELD OF ITS OWN - own - and n, the rest's count, goes on as ever: restRound rests the cells round a reach miss only where
  //  their n is lower. Set back to 1 the missed cell put none of its patch to rest, and each was walked to by itself again; audit 158)
  const ownMiss = k => { const f = cellFails.get(k); cellFails.set(k, { n: (f ? f.n : 0) + 1, at: Date.now(), own: ownFails(k) + 1 }) }
  // (after ONE miss: a step's tries were 0 of 8 and 0 of 9 - 30-40s each, walking 25 blocks to cells the reach could not
  //  make, three tries apiece before they rested, while cells in reach waited, 2026-09-27)
  const resting = k => restLeft(k) > 0 // (one rule with the window's withdraw: restLeft)
  // what the lowest layers wait on, as last seen - reported even when the step placed something: a step that placed 19
  // scattered cobblestone in seven minutes counted as progress while 50 glass cells held every layer above them, and
  // the glass's sand and fuel were only fetched when a step placed nothing - at dusk, too late (2026-09-26)
  let waiting = null
  let waitingCell = null
  let waitingStock = null // (the anchor's own item, in stock, when the way's hold is named over it: the director takes it out of the chest if no trip goes; audit 126)
  let waitingHolds = false // (the item named holds the band up - not a detached one, named only because nothing else is missing)
  let wayNext = null // (the cell a way was taken on to: placed next)
  const badStands = new Set() // (stands whose walk failed this step: clusterStand passes them by)
  // (the stands' regions this step - standRegion's memo; stale when one of our blocks lands: a corridor cut)
  let regionMemo = new Map(); let regionMs = 0
  // (reachable: in the cells I can walk to - one sliced search a step, walkReach; a capped or missing one is "unknown")
  const reachOf = p => canWalkTo(bot, p)
  let walkable = null // (the band's cells in stock with a stand in my walk, a step: the way's hold weighed against them)
  const holdBack = new Set() // (cells that would wall the body in from where it stands: later this step, or the next - wallsMeIn)
  // (where a step's time goes: choosing the cell, walking to and placing it - measured, not guessed)
  const prof = { tries: 0, ms: 0, okMs: 0, dist: 0, pick: 0, down: 0, why: {} }; let tpick = Date.now()
  // (the misses by their reason - "stand not reached", "could not get within reach", "nothing to click"...: which failure
  //  class the step's time goes to, the numbers stripped; audit 2026-09-29)
  const missed = (why, ms) => { const k = String(why || 'unlogged').replace(/\s*[-(].*$/, '').replace(/-?\d+/g, '#').slice(0, 40) || 'unlogged'; const e = prof.why[k] || (prof.why[k] = { n: 0, ms: 0 }); e.n++; e.ms += ms }
  placeProf.reach = 0; placeProf.dig = 0
  const profLog = () => { if (prof.tries) log('build', `step profile: ${placed}/${prof.tries} placed, ${Math.round(prof.ms / prof.tries)}ms a try (${placed ? Math.round(prof.okMs / placed) : 0}ms a placed block), ${(prof.dist / prof.tries).toFixed(1)} blocks off on average, ${Math.round(prof.pick / Math.max(1, prof.tries))}ms choosing each (holds ${holdsPasses ? Math.round(holdsMs / holdsPasses) : 0}ms a pass${compWait.size ? `, ${compWait.size} cells wait for a way in` : ''}${regionMs ? `, stand regions ${regionMs}ms` : ''}${roomMs ? `, doorway checks ${roomMs}ms` : ''})${prof.down ? `, ${Math.round(prof.down / 1000)}s down off its ways` : ''}; a try: ${Math.round(placeProf.reach / prof.tries)}ms getting in reach, ${Math.round(placeProf.dig / prof.tries)}ms clearing, ${Math.round((prof.ms - placeProf.reach - placeProf.dig) / prof.tries)}ms placing; ${Math.round((prof.ms - prof.okMs) / 1000)}s of ${Math.round(prof.ms / 1000)}s on the ${prof.tries - placed} misses${Object.keys(prof.why).length ? ' (' + Object.entries(prof.why).sort((a, b) => b[1].ms - a[1].ms).slice(0, 4).map(([k, e]) => `${k} x${e.n} ${Math.round(e.ms / 1000)}s`).join(', ') + ')' : ''}; the walks laid ${reflex.plannerPlacedSince(t0).filter(q => q.x >= job.box.x1 - 3 && q.x <= job.box.x2 + 3 && q.z >= job.box.z1 - 3 && q.z <= job.box.z2 + 3).length} blocks on the site, the builder ${supportsLaid - supports0} supports (${propsBack - pb0} taken back out), ${pillarLaid - pl0} pillar blocks up, ${pillarDug - pd0} taken back down`) } // (where the site's scaffold comes from - ~1 a castle block, 2026-09-29)
  while (Date.now() - t0 < maxMs) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (shouldStop && shouldStop()) break
    if (leave && leave()) break // (the caller has better to do: between two cells only, never on the walk to one or up a pillar; audit)
    await reflex.waitClear()
    // (the pickaxe worn out within the step: over - the kit's rule makes the next one before the castle's next round. Begun
    //  with none, it goes on: none can be had, and a step that ended at once would come round for ever)
    if (hadPick && !inv.bestTool(bot, 'pickaxe', 1)) { log('build', `the pickaxe wore out - the step ends here for a new one (${placed} placed)`); break }
    if (hadDown && !myWay && pickSpare(bot) < WAY_MAX) { log('build', `the pickaxe is down to a way's digs (${Math.max(0, pickSpare(bot))} of ${WAY_MAX}) - the step ends here for a new one (${placed} placed)`); break }
    const todo = job.cells.filter(c => !c.follows && cellDone(bot, c) !== true && !resting(key(c)))
    // (nothing left to try but cells still missing: every one of them failed - stalled, the caller decides what
    //  might be in their way)
    if (!todo.length) { const done = cellsDone(bot); return { placed, blockedOn: null, done, stalled: !done } }
    // the band: attached cells and door tops never hold it down (a lantern under a roof slab waits for the
    // roof; the walls below it must not wait for the lantern)
    const det = detachedItems(todo, bot)
    refreshHolds(todo, bot)
    const lowestAll = lowestStructural(todo, bot, det)
    planBand = lowestAll // (the stand plan's band: one line a cell a band)
    // (what ANCHORS the band: the one definition - the step's end lines name it, and an item "holds" only when its cell is
    //  one: a trapdoor - infill - was said to hold the castle for two hours while a lightning rod did; audit 2026-09-29)
    const anchors = c => c.y === lowestAll && anchorable(bot, c, det)
    const items = inv.items(bot)
    // (a cell half-way - an empty pot - waits on its next step's item, the plant)
    // (a two-step cell is ready only with both steps' items in hand: the pot went in without its flower, the step "failed"
    //  and rested, and a second walk came later for the plant - 5 of a step's 16 misses, 2026-09-28)
    const turns = c => stepOf(c, world.at(bot, c.x, c.y, c.z)) === 'turn'
    const has = c => turns(c) || (stepOf(c, world.at(bot, c.x, c.y, c.z)) === 'then' ? items.some(i => i.name === c.then) : !!pickItem(bot, c, items) && (!c.then || items.some(i => i.name === c.then)))
    // (THE ITEM A CELL `has` IS SHORT OF: a pot in hand and its flower not waits on the flower - one reading for the name the
    //  director steers by and for the anchors' withdraw list, which took more pots and never the flower; audit 50-(b))
    const missingFor = c => (stepOf(c, world.at(bot, c.x, c.y, c.z)) !== 'then' && c.then && pickItem(bot, c, items) ? c.then : stepItem(bot, c))
    // what the band is really held up by: a structural cell of the lowest layers first. A carpet or a pot holds
    // nothing up - reported first, the director chased unreachable sheep for "red_carpet" while two granite stairs
    // and twelve panes (sand) were what kept the walls from rising (2026-09-23)
    const missingItem = () => {
      // (an item with none in stock is DETACHED - the band rises past it, by the builder's own rule - so it holds nothing up
      //  and is no bottleneck: named first, the director spent the young day on 15 note blocks' chain - redstone, an iron
      //  pickaxe, the iron's fuel - while the walls waited on nothing of it, 2026-09-28. Named last, once nothing else is)
      const lowAll = todo.filter(c => !c.attach && !c.follows && !cellUnsourced(c) && c.y <= lowestAll + 1)
      const low = lowAll.find(c => !has(c) && anchors(c)) || lowAll.find(c => !has(c) && !det.has(stepItem(bot, c))) // (the anchor's own missing item first)
      // (and EVERY anchor's missing item, for the window's withdraw: one named a round, the band anchored by two - a birch
      //  fence gate and dark oak stairs - got one each round, and the stairs lost the pack's room to lower cells' blocks, the
      //  band at y125 for an hour with 182 in the chest, 2026-10-03)
      // (of a two-step cell with neither in hand BOTH: by the first alone the cauldron came one round and its water the next; audit)
      missingAnchorItems = [...new Set(lowAll.filter(c => !has(c) && anchors(c)).flatMap(c => [missingFor(c), c.then && !items.some(i => i.name === c.then) ? c.then : null]).filter(Boolean))]
      // (then infill waiting on its material - glass: the sand trips are still wanted, only the layers don't wait)
      const m = low || todo.filter(c => c.attach && !cellUnsourced(c) && supportThere(bot, c)).find(c => !has(c)) || todo.filter(c => infillCell(c) && !cellUnsourced(c) && c.y <= lowestAll + 1).find(c => !has(c)) || todo.filter(c => infillCell(c) && !cellUnsourced(c)).sort((a, b) => a.y - b.y).find(c => !has(c)) || lowAll.find(c => !has(c))
      // (the item really missing: a pot in hand and its flower not is waiting on the flower - named for the director; audit)
      waitingCell = m || null
      return m ? missingFor(m) : null
    }
    // the lowest two layers of what we HAVE the blocks for: 24 missing glass panes in a wall no longer hold up
    // every brick above them (the windows go in when the glass comes)
    // (a ground cell already full of ground - the courtyard's coarse dirt over the terrain's grass - is the swap list's, at the
    //  end: walked for as band work it was half the misses of a step, 2026-10-02 analysis)
    const groundHeld = c => { const b = groundHeldBy(bot, c); if (!b) return false; noteToSwap(c, b); return true }
    const structural = todo.filter(c => !c.attach && !c.foundation && has(c) && (turns(c) || (!det.has(stepItem(bot, c)) && !fallsIn(bot, c, stepItem(bot, c)) && !groundHeld(c))))
    const footing = todo.filter(c => c.foundation && !c.attach && has(c)) // (the foundation: outside the band, lowest first)
    const attached = todo.filter(c => c.attach && has(c) && supportThere(bot, c))
    // (the window's floor from the cells that can be TRIED: one kept out by another - a shared miss (the cell under it waits),
    //  a hole's last face, a column over a waiting hole - pinned the window at y120 for a few leaves and walls, and the
    //  4,868 blocks in hand for y122 and up were never offered: steps of 1-10 blocks, 2026-09-29; audit. They stay in the
    //  window - below its floor - and go in when their blocker does)
    // (THE ANCHOR'S OWN RULES: no cell under it waiting (belowWaits - the step's sealsBelow), a door's floor there, and READY -
    //  a face now or a place for a support (readyNow). The window's floor was read from cells the band's rule passes over: 1131
    //  in hand from y124, the y124-125 layer all over waiting cells, filtered out after the window was cut - nothing doable,
    //  and the band's 14 anchors at y128 never offered, "not ready (no face or support yet)", 2026-10-07 12:47)
    // (FREE: no rule of the window holds it now. TRYABLE: free and with no shared miss - what the window's floor is read from. A shared
    //  miss was no try of the cell's own, and `todo` has left out the ones still resting: past its rest it is offered again, only never
    //  pins the floor. Read as untryable for good, 450 cells in hand's stock sat out - 386 of them woken by a block placed beside
    //  them, 252 with a stand on the walk once the stairs were open - while the builder climbed for the last awkward few, 3 blocks in
    //  87s, 2026-12-23)
    const free = c => { if (holdAround.has(key(c)) || compHeld.has(key(c))) return false; if (overWaitingHole(c)) return false; if (belowWaits(bot, c) || (c.twin && !supportThere(bot, c))) return false; return readyNow(bot, c) }
    const tryable = c => { const f = cellFails.get(key(c)); return !(f && f.n >= 1 && f.shared) && free(c) }
    let minY = Infinity; for (const c of structural) if (c.y < minY && tryable(c)) minY = c.y
    if (minY === Infinity && structural.length) minY = Math.min(...structural.map(c => c.y)) // (none tryable: as before)
    // no more than 3 layers above the lowest unfinished cell: walls rise together, nothing floats far up
    let doable = minY <= lowestAll + 3 ? structural.filter(c => c.y <= minY + 1) : []
    // (a thin window is the whole band's three layers: the lowest two with the blocks in hand held 1-5 cells - the rest waits
    //  on wool, flowers, leaves - 20-35 blocks apart, 35s a placed block and 27 blocks an hour, while the same walls a layer
    //  or two up stood ready in hand; 2026-10-03. Still never past the band's 3-layer cap: walls rise together)
    // (added to the window, never in place of it: the window keeps an anchor below its floor that waits on a blocker, and a
    //  cell at lowestAll+4; replaced, the anchor was never offered and the band could stall; audit)
    // (THIN BY WHAT CAN BE TRIED: counted by its cells whatever their state, two layers of 20 cells kept out by their own blockers
    //  - a shared miss, a waiting column, no face - and held back this step read as a full window, the three layers over them
    //  were never added, and the step ended "nothing ready ... 9 doable none clickable" with 0 placed, 154 spruce planks in the
    //  pack and the y130 anchors "ready, out of the step's window (its floor y127)" - the round went home and out for acacia
    //  leaves, 2026-11-14 19:50. The cells a try can still go to this step are the window's measure)
    let live = 0; for (const c of doable) { if (!holdBack.has(key(c)) && tryable(c) && ++live >= 16) break }
    if (live < 16 && minY <= lowestAll + 3) { const dk = new Set(doable.map(key)); for (const c of structural) if (c.y <= lowestAll + 3 && !dk.has(key(c)) && free(c)) doable.push(c) }
    // (UP ON A WAY, WHAT CAN GO IN ROUND ITS TOP TOO, whatever its layer: the window stood at y141 for stairs left in the chests, the ready cell two over at y145 was
    //  not offered, 20 blocks came down and went up again on the same foot 34s later - 13 ways of 116 ended within six of the last one just dug, 550s of the
    //  day, 2026-12-23. By `free`: never over a waiting cell, nor one held)
    if (myWay) { const top = myWay.steps[myWay.steps.length - 1]; const dk = new Set(doable.map(key)); for (const c of structural) if (!dk.has(key(c)) && world.dist3(c, top) <= WAY_NEAR && free(c)) doable.push(c) }
    // (the ground swaps once nothing else is ready: nothing else ever does them, and left out for good the build could never
    //  read done; audit)
    if (!doable.length) { const gh = todo.filter(c => !c.attach && has(c) && groundHeldBy(bot, c)); if (gh.length) { const y0 = Math.min(...gh.map(c => c.y)); doable = gh.filter(c => c.y <= y0 + 1) } }
    // a door goes in once its floor stands (and its own two cells are ours to clear)
    doable = doable.filter(c => !c.twin || supportThere(bot, c)).concat(attached)
    // (the foundation's cells whose column below them is laid already: the wall rises bottom-up, never a block in the air)
    // (a HOLE's cell is its top one now, over the pocket left open - never laid bottom-up: clicked on a side or a temporary
    //  support - held for a solid block under it, the hub's gravel columns were never offered, 2026-10-04)
    doable = doable.concat(footing.filter(c => { if (c.hole) return true; const b = world.at(bot, c.x, c.y - 1, c.z); return b && world.isSolid(b) }))
    // NEVER SEAL AN EMPTY CELL: a block placed straight over a cell still waiting for its own (coal not yet had), when that
    // cell has no other open side, closes the last way to it - the plank floor went in over the base layer's coal blocks
    // and campfires, and they failed "could not get within reach" every step after (2026-09-28). Covered only once it is
    // filled, or while it keeps an open side (a window in a wall does: inside and out)
    // (an anchor's miss whose only reason is the cell UNDER it waiting is not its own: shared, so the band still rises past it
    //  but nothing is placed over it - counted as its own, the cell above it sealed it in, and the waiting cell under both;
    //  audit 2026-09-29)
    const anchorMiss = c => { cellWhy.set(key(c), sealsBelow(c) ? 'the cell under it waits' : 'never its turn: what it goes on is not there yet'); const n = failed.get(key(c)) + 1; if (sealsBelow(c)) cellFails.set(key(c), { n, at: Date.now(), shared: true }); else ownMiss(key(c)) }
    const sealsBelow = c => {
      const b = job.index.get(key({ x: c.x, y: c.y - 1, z: c.z }))
      if (!b || b.clear || cellDone(bot, b) === true) return false
      // (a cell FULL of ground - the base layer's leaves, flower and coarse-dirt cells with the terrain's grass still in them -
      //  is no hole: covered, nothing is sealed in. Held for the cell's own item, every stair over the base layer anchored
      //  the band one step at a time, 2026-09-29)
      { const wb = world.at(bot, b.x, b.y, b.z); if (wb && world.isSolid(wb)) { if (!turning.has(key(b))) noteToSwap(b, wb.name); return false } } // (one to be turned holds its own block: nothing to swap)
      // (never a deadlock: a cell with no route to its item, or one that has already rested once, is covered - else a whole
      //  floor waits for ever on a hay block no trip can bring; audit 2026-09-28)
      if (cellUnsourced(b)) { if (!sealSaid.has(key(b))) { sealSaid.add(key(b)); log('build', `covering ${b.name} at ${move.fmt(b)} - no route for it`) } noteToSwap(b, 'air'); return false } // (covered AND listed: a route may appear - one reopen for all; audit)
      // (and one whose item is out of stock - detached: the band's cells in hand waited on the decorative cells under them,
      //  one anchor freed a step, 4,156 blocks in hand and nothing doable, 2026-09-29. Covered; on the swap list for when
      //  the item comes - the endgame reopens it from above)
      // (NO LONGER COVERED: an out-of-stock item is coming - covered, its hole was buried for an endgame reopen nobody built;
      //  55 cells on the swap list by 2026-09-29, 50 of them holes. Kept open, the column over it waits, and the band rises
      //  past it all the same: the anchor over it takes a shared miss (anchorMiss). Operator: "i dont want this to ruin a
      //  build". A solid wrong block is caught above; an item with no route at all is covered as before)
      // (said at an item's 1st, 2nd, 4th, 8th... cell, with the count: one line a cell was 126 andesite lines in one pass after
      //  every restart - the watchdog's loop alarm each time, 2026-11-15 04:31)
      if (det.has(stepItem(bot, b)) && !sealSaid.has('det:' + key(b))) { sealSaid.add('det:' + key(b)); const n = (detSaidN.get(b.name) || 0) + 1; detSaidN.set(b.name, n); if ((n & (n - 1)) === 0) log('build', `keeping ${b.name} at ${move.fmt(b)} open - out of stock; the column over it waits (${n} ${b.name} cell${n > 1 ? 's' : ''} kept open so far)`) }
      if (failsOf(b) >= 1 && !(cellFails.get(key(b)) || {}).shared) { noteToSwap(b, (world.at(bot, b.x, b.y, b.z) || {}).name || 'air'); return false } // (covered, never forgotten: the endgame's worklist; audit) // (its OWN miss only: a patch's shared rest proves nothing about it, and covered it is sealed in and dropped - a hole in the wall; audit)
      return !!belowWaits(bot, c) // (the rule itself, with anchorable: one definition - the branches above are its notes)
    }
    doable = doable.filter(c => !sealsBelow(c) && !holdAround.has(key(c)))
    // (a liquid waits for the ground under it: water poured over the hollow's open column runs down and floods it - the
    //  castle's one base water cell sits over a hole the foundation fills first; audit 2026-09-29)
    // (the upper water of a two-deep well has its own lower cell under it, dry: no hollow to flood - placeCell stands a
    //  filler in the lower cell for it; the filter alone kept it out for good while the lower rested, "nothing doable" with
    //  the well dry, 2026-10-05)
    doable = doable.filter(c => { if (!c.pour) return true; const b = world.at(bot, c.x, c.y - 1, c.z); if (!!b && !world.isAirish(b)) return true; let yy = c.y - 1; while (yy > c.y - 64 && (job.index.get(key({ x: c.x, y: yy, z: c.z })) || {}).pour) yy--; if (yy === c.y - 1) return false; const fb = world.at(bot, c.x, yy, c.z); return !!fb && !world.isAirish(fb) /* (the pool's own cells down to ground: never over a hollow; audit) */ }) // (anything but air under it: ground, a slab, the pool's own water below - or the pool's own cell)
    // (and with nothing else ready, the cells a SHARED miss keeps out of the window, past their rest: only a block placed beside one
    //  wakes it, and none ever will beside a canopy - the hub's 8 oak leaves at y75 sat 'in hand, nothing doable' for hours
    //  behind a pour that waits on its own cell, 2026-10-04. Lowest first, the band's other holds still stand)
    if (!doable.length) {
      const sh = structural.filter(c => { const f = cellFails.get(key(c)); return !!f && !!f.shared && !holdAround.has(key(c)) && !compHeld.has(key(c)) && !c.pour && !sealsBelow(c) && !overWaitingHole(c) && ALL_FACES.some(([dx, dy, dz]) => world.isSolid(world.at(bot, c.x + dx, c.y + dy, c.z + dz))) }) // (over no waiting column; and a face to click - past the band's height cap no support pillar is raised for one; audit)
      if (sh.length) { const y0 = Math.min(...sh.map(c => c.y)); doable = sh.filter(c => c.y <= y0 + 1) }
    }
    waiting = missingItem()
    waitingHolds = !!waiting && !!waitingCell && anchors(waitingCell); waitingStock = null
    // (THE CASTLE'S OWN WAY HELD BY A HOLE UNDER IT: an access cell - a stair the finished build walks up (accessFor) - standing
    //  in the column over a hole kept open for its out-of-stock item cannot go in till the hole does (waitCols), so that item
    //  holds every cell the way leads to. Named "detached - holding nothing", no morning went for it: a potted allium under
    //  the castle's stair held the way to 348 upper cells, 536 clay short and not one clay trip all day, 1 block a minute,
    //  2026-11-15. Named as the band's wait - the round's bottleneck trip goes for its raw while the day is young. What
    //  the step reports only: every hold of the window stands)
    // (AND PAST A WAIT THAT IS IN STOCK: the next round takes that out of the chest - no trip is for it. Named over the way's
    //  own hold it hid it: "waiting on andesite_stairs" (6 in the chests), composter (3), chest (4), red_wool (2) ended the
    //  day's steps while one spruce_planks out of stock held the way to 277 cells, and no spruce trip was ever booked,
    //  2026-12-22)
    const wst = accessMemo && accessMemo.job === job ? wayStock(bot) : null
    if (wst && (!waitingHolds || !wayItemOut(waiting, det, wst))) {
      let best = null; let top = null
      for (const [k, n] of accessMemo.cells) {
        { const c0 = job.index.get(k); if (c0 && !c0.clear && (!top || n > top.n) && cellDone(bot, c0) !== true) top = { n, c: c0 } }
        if (best && n <= best.n) continue
        const c = job.index.get(k); if (!c || c.clear || cellDone(bot, c) === true) continue
        // (what really holds it: its own item out of stock, else down the chain of "the cell under it waits" (belowWaits - the
        //  rule that keeps it out) to the first cell whose item is out of stock. NOT the column's lowest waiting hole (waitCols
        //  is the anchor's rule only - a carpet 8 over a jack o'lantern was named held by it while the carpet itself was the
        //  one out of stock, 05:12; audit)
        let hole = null
        // (OUT OF STOCK BY THE STOCK ITSELF, not only by det: det is read off the band's structural cells, and a pot, a carpet or a
        //  torch never is one - the stairs that make the castle's own way for 183 cells stood on a potted_allium whose flower_pot
        //  had none in the pack or the chests (100 wanted, its bricks out too) and the chain said "no out-of-stock item": the way
        //  never held the build, no clay trip, 05:10-06:33 2026-11-15)
        let it = null
        for (let q = c, i = 0; q && i < 12; i++) { it = wayHoldItem(bot, q, det, wst); if (it) { hole = q; break } q = belowWaits(bot, q) }
        if (!hole) continue
        best = { n, c, hole, it }
      }
      // (THE TOP WAY-MAKER WITH NO OUT-OF-STOCK HOLE in its chain, said once a cell with the chain: spruce_stairs@x,y,z
      //  led "access first" for ~200 cells from 05:10 to 06:10 and was never tried nor named held - what keeps it is the
      //  question. Evidence only)
      if (top && (!best || best.c !== top.c) && !topChainSaid.has(key(top.c))) {
        topChainSaid.add(key(top.c)); if (topChainSaid.size > 200) topChainSaid.clear()
        try {
          const chain = []; let q = top.c
          for (let i = 0; q && i < 12; i++) { const it = stepItem(bot, q); const wb = world.at(bot, q.x, q.y, q.z); const ho = wayHoldItem(bot, q, det, wst); chain.push(`${q.name}@${key(q)} [item ${it}${q.then && q.then !== it ? '+' + q.then : ''}${ho ? ' OUT ' + ho : ''}, done ${cellDone(bot, q)}, holds ${wb ? wb.name : '?'}, misses ${failsOf(q)}${(cellFails.get(key(q)) || {}).shared ? ' shared' : ''}]`); q = belowWaits(bot, q) }
          log('build', `the castle's top way ${top.c.name}@${key(top.c)} (for ${top.n} cells) holds on no out-of-stock item - its chain: ${chain.join(' <- ')}${q ? '' : ' (nothing under the last waits)'}`)
        } catch {}
      }
      // (AND NO WAIT WHILE MORE CAN GO IN WITHOUT IT: the cells its way opens against the band's own with a stand in my walk - counted once
      //  a walk search. The enchanting table held 105 cells with the stairs shut and 3 once they are open, and named as the build's wait it
      //  sent two mornings and 868s down the mine with hundreds in hand, 2026-12-23. They run out: then it is the wait.
      //  In STOCK, the chests' too, each item as often as it is there: by the pack's own a step that ends because the pack is empty counts
      //  0, and the trip goes with the chests full. And only in a step that placed: cells that read ready and never go in hold no trip; audit)
      if (best && placed) {
        // (the search is often gone by the step's last pass - a try, a move off its floor: the count stands, less what went in since; none
        //  yet, one search for it. Counted again when it is 30s old or no longer outweighs the way; audit)
        const leftOf = () => (walkable ? walkable.n - (placed - walkable.placed) : 0)
        if (!walkable) await walkReach(bot).catch(() => null)
        if (reachCurrent(bot) && !reach.capped && (!walkable || (walkable.at !== reach.at && (leftOf() < best.n || Date.now() - walkable.t > 30000)))) {
          let n = 0; const left = Object.assign({}, wst)
          for (const c of todo) {
            if (c.y > lowestAll + 3 || holdBack.has(key(c))) continue
            const it = stepItem(bot, c); if (!(left[it] > 0) || !tryable(c) || !standOnWalk(bot, c)) continue
            left[it]--; n++
          }
          walkable = { at: reach.at, t: Date.now(), n, placed }
        }
        if (best.n <= leftOf()) best = null
      }
      // (over a wait in stock only for an item a trip is made for: infill is never the director's errand; audit 126)
      if (best && !(waitingHolds && infillItem(best.it))) {
        if (waitingHolds) waitingStock = waiting
        waiting = best.it; waitingHolds = true
        if (wayHoldSaid !== best.it + '@' + key(best.hole)) { wayHoldSaid = best.it + '@' + key(best.hole); log('build', `the castle's own way ${best.c.name}@${key(best.c)} (for ${best.n} cells) waits on the ${best.it} ${best.hole === best.c ? 'it is made of' : 'kept open under it at ' + key(best.hole)} - out of stock: it holds the build`) }
      }
    }
    // (EVERY anchor in hand that is never doable - the cell under it waits - takes its miss at the step's end, not only the
    //  first: one a step, the band rose one cell a step - "andesite_wall ... anchors the band but is never doable" ending
    //  step after step with 4,480 in hand, 2026-09-29; audit. Shared where the cell under it waits: nothing seals it)
    const missAnchors = () => {
      // (ALWAYS shared: an anchor never doable was never TRIED - kept out by the cell under it, a hole's last face, a pour, or
      //  no face yet (a neighbour not placed). An own miss is the licence to cover a cell - earned only by placeCell's
      //  refusals; a burst of them over untried cells would be a burial by the hundred; audit)
      const dk = new Set(doable.map(key)); let n = 0; const why = {}
      for (const a of todo) {
        if (n >= 200) break
        if (!anchors(a) || !has(a) || dk.has(key(a)) || holdBack.has(key(a))) continue
        // (the reason as the step read it - each of the window's own rules by name; "not ready" only when readyNow says so: it
        //  covered every exclusion, and a ready anchor kept out of the window read as one with no face, 2026-10-07 12:47)
        const r = holdAround.has(key(a)) ? 'the last face of a hole' : sealsBelow(a) ? 'the cell under it waits' : a.pour ? 'a pour over air' : !readyNow(bot, a) ? 'not ready (no face or support yet)' : (a.twin && !supportThere(bot, a)) ? 'its floor not there yet' : `ready, out of the step's window (its floor y${minY})`
        { const prev = cellFails.get(key(a)); cellFails.set(key(a), { n: failed.get(key(a)) + 1, at: Date.now(), shared: prev ? !!prev.shared : true }) } n++ // (a real own fail is never downgraded by a shared miss; audit)
        if (!why[r]) why[r] = { n: 0, first: a }; why[r].n++
      }
      if (n) { saveCellFails(); log('build', `${n} cell${n > 1 ? 's' : ''} anchoring the band never doable - shared misses, the band rises past: ${Object.entries(why).map(([r, e]) => `${r} x${e.n} (${e.first.name} at ${move.fmt(e.first)})`).join(', ')}`) }
      return n
    }
    // THE BAND RISES IN THE STEP: a step-end miss that lifts the band (an anchor never doable, the window's cells none
    // clickable) is acted on now - returned instead, the round went home for its chores and came back a band higher, one
    // blocker a round: "1 cell anchoring the band never doable ... the band rises past" ended a step with the walls a layer
    // up in hand, then 3 minutes at home, 2026-10-06. Bounded: only ever higher than this step has risen before, only after a
    // block went in since the last rise (a chain of empty passes gave layer after layer an own miss - the licence to cover a
    // cell - and lifted the window over resting layers; audit), and at most two layers over the band the step began with
    // (the floor for now before the step gives up - nothing doable, or nothing of it ready; not from a way or a pillar: layFloorForNow's own no)
    const floorAtTheEnd = async () => { if (myWay || myPillar.length || myLifts.length) return false; await walkReach(bot).catch(() => null); await accessFor(bot, todo.filter(q => !q.foundation && q.y <= lowestAll + 3)); return layFloorForNow(bot) }
    if (!doable.length && await floorAtTheEnd()) continue
    if (bandFloor == null) bandFloor = lowestAll
    const bandRises = (anchor, why) => {
      if (!(placed > placedAtRise)) return false
      const y = lowestStructural(todo, bot, det)
      if (!(y > lowestAll) || !(y > bandRose) || !(y <= bandFloor + 2)) return false
      bandRose = y; placedAtRise = placed
      log('build', `band rises within the step: y${lowestAll}${anchor ? ' (' + stepItem(bot, anchor) + '@' + anchor.x + ',' + anchor.y + ',' + anchor.z + (has(anchor) ? ', in hand' : ', not in hand') + ')' : ''} ${why} - now from y${y === Infinity ? ' none (every layer)' : y}, ${placed} placed so far`)
      return true
    }
    // (what the cell `has` not, by missingFor: a cauldron in hand with its water in the chest was no piece left at home, and held the band; audit)
    // (only once something went in: at the start the round is at home still, and takes the piece out of the chest. And only with a cell to go on to)
    const setAside = () => {
      if (!placed || !structural.some(c => c.y > lowestAll && !holdBack.has(key(c)) && tryable(c))) return false
      const its = [...new Set(todo.filter(c => anchors(c) && !has(c)).map(missingFor))].filter(it => it && !aside.has(it))
      if (!its.length) return false
      for (const it of its) aside.add(it)
      log('build', `${its.join(', ')} for y${lowestAll} left at home - its cells kept open, on with what is in hand above (${structural.length} cells, ${placed} placed so far)`)
      return true
    }
    if (!doable.length && setAside()) continue
    if (!doable.length) {
      // (the band as it ended the step - which layer anchors it, and by which cell: a step that ends "waiting on X" after
      //  a few blocks said nothing of what held the band down, 2026-09-28)
      const anchor = todo.find(anchors)
      noteCoverMiss(bot, anchor, anchor && has(anchor))
      // (an anchor IN HAND but never doable - the cell under it waits - is a miss here too; one NOT in hand is the supply's
      //  wait, which steers the gathering, and is left to hold; audit)
      missAnchors()
      if (bandRises(anchor, 'never doable')) continue
      if (placed) log('build', `step ended: band anchored at y${lowestAll}${anchor ? ' by ' + stepItem(bot, anchor) + '@' + anchor.x + ',' + anchor.y + ',' + anchor.z + (has(anchor) ? ' (in hand)' : ' (not in hand)') : ''}, ${structural.length} structural in hand (min y${minY}), ${todo.length} todo`)
      profLog(); if (!placed) log('build', `nothing doable: lowest structural y${lowestAll}, ${todo.length} todo, ${structural.length} structural in hand (min y${minY}), ${attached.length} attached ready, ${waitingHolds ? 'waiting on ' + waiting : (waiting ? waiting + ' missing (detached - holding nothing)' : 'waiting on nothing')}`); return { placed, blockedOn: waiting, blockedHolds: waitingHolds, inStock: waitingStock, done: false, dry: !placed } }
    const me = bot.entity.position
    // cells that can be clicked right now first; one whose every face is another unbuilt cell of this
    // build waits for its neighbours (trying it costs ~20s of failed placing, and a wall of x-axis logs
    // placed out of order was nothing but failures)
    const clickable = c => clickableNow(bot, c)
    const supportable = c => supportableNow(bot, c)
    axisBack(bot, doable)
    // (asked here first, the event loop back every 8ms: a cell not yet read costs its faces' and its column's blocks)
    { let sl = Date.now(); for (const c of doable) { const m = supMemo.get(key(c)); if (!(m && Date.now() - m.t < 30000) && !c.attach && !c.twin && !clickable(c)) supportableNow(bot, c); if (Date.now() - sl > 8) { await new Promise(r => setImmediate(r)); sl = Date.now() } } }
    // (and an axis with no way in of its own, ever, takes any face now - axisHopeless)
    for (const c of doable) if (c.want && c.want.axis && !clickable(c) && !supportable(c) && axisHopeless(bot, c)) { relaxAxis(c); supMemo.delete(key(c)); log('build', `${c.name} at ${move.fmt(c)} goes in with any axis (no face nor support on its own axis, and nothing still to come there)`) }
    const ready = doable.filter(c => !holdBack.has(key(c)) && (clickable(c) || supportable(c)))
    // (with nothing at all ready the floor for now matters most: laid here too, before the step gives up; audit 157)
    if (!ready.length && await floorAtTheEnd()) continue
    if (!ready.length) {
      // (and what anchors the band there - the lowest cell that holds the layers: the step's end is its reach, not the
      //  item a trapdoor waits on, 2026-09-29)
      const anchor = todo.find(anchors)
      noteCoverMiss(bot, anchor, anchor && has(anchor))
      const anc = anchor ? `, band anchored by ${stepItem(bot, anchor)}@${anchor.x},${anchor.y},${anchor.z}${has(anchor) ? ' (in hand)' : ' (not in hand)'}${holdBack.has(key(anchor)) ? ' (held back)' : ''}` : ''
      // (a cell that can never be readied - nothing to click, nothing to prop it on - is never tried, so it never fails,
      //  and a cell that never fails anchors the band for ever: a down-facing lightning rod whose only click face is the
      //  candle that stands on it held the castle at y120 for two hours, 2026-09-29. Unready at the step's end is a miss:
      //  it rests like any, the band rises past it, a block placed beside it wakes it)
      for (const c of doable) if (!holdBack.has(key(c))) { cellWhy.set(key(c), 'no face to click it on yet, nor a place for a prop'); ownMiss(key(c)) }
      // (and the ANCHOR itself when it was never even doable - kept out by the cell under it: a stair over a coarse-dirt
      //  cell of grass, coarse dirt out of stock, anchored the band while nothing was ever tried; audit)
      missAnchors()
      // (and a log's axis relaxes on these misses too: that rule lived in the try, and a log never tried - a z-axis oak log
      //  between two unplaced z-axis logs - anchored the band round after round, 2026-09-29)
      for (const c of doable) if (axisGivenUp(bot, c)) { relaxAxis(c); log('build', `${c.name} at ${move.fmt(c)} goes in with any axis (never ready with its own)`) }
      if (doable.length) saveCellFails()
      // (the misses just given are own ones, and a chain of passes that place nothing would give them layer after layer - the licence to cover a cell: bandRises' own rule; audit)
      if (placed > placedAtAside && setAside()) { placedAtAside = placed; continue }
      if (bandRises(anchor, `${doable.length} doable none clickable or supportable`)) continue
      // (dry here too: one lantern in a closed compartment was "doable" at every step's end, and with it the build did not count as out of work - the long trips were not weighed anew, 2026-12-24 06:14.
      //  Not with a cell held back only for where the body stands: the next step may put it in)
      profLog(); log('build', `${placed ? `step ended after ${placed} placed - ` : ''}nothing ready${anc}: lowest y${lowestAll}, ${doable.length} doable (${doable.slice(0, 5).map(c => c.name + '@' + c.x + ',' + c.y + ',' + c.z).join(' ')}) none clickable or supportable (${doable.filter(c => holdBack.has(key(c))).length} held back this step), ${waitingHolds ? 'waiting on ' + waiting : (waiting ? waiting + ' missing (detached - holding nothing)' : 'waiting on nothing')}`); return { placed, blockedOn: waiting, blockedHolds: waitingHolds, inStock: waitingStock, done: false, dry: !placed && doable.every(c => !holdBack.has(key(c)) || compHeld.has(key(c))) } }
    // everything within reach of where we stand first, then the nearest - a layer down counts one block, not four:
    // the walk between cells is most of a block's six seconds, and "lower first" sent the bot back and forth across the
    // 50x140 site between two layers (2026-09-27)
    const inReach = c => act.reach(bot, new Vec3(c.x, c.y, c.z), 4.3) ? 1 : 0
    // (ACCESS FIRST - accessFor: a cell that makes the finished build's way to the window's stand-less cells, before one in reach)
    if (ready.length > 1) await accessFor(bot, todo.filter(q => !q.foundation && q.y <= lowestAll + 3))
    if (await layFloorForNow(bot)) continue // (the walk is a new one: what it opens is chosen afresh)
    const acc = q => accessHas(q) ? 1 : 0
    // WHAT MY WALK REACHES FIRST - a stand for it in the walk search's set (standOnWalk), in arm's reach, or a foundation cell
    // (its own outside stand): before any cell that needs a pillar, a ring or the walker to get to. By distance and height
    // alone, a round begun on the ground went at the upper floor's cells one by one - "no walk stand, no pillar foot", "not
    // tried", 13 and 27 cells resting with them, 110s at two strays no walk got to - three minutes before the first block; and
    // up on a floor the next pick was a cell whose stand lay off it, the walker took the body down to the ground and the
    // floor's other cells were left, 2026-11-14 20:10-20:25. As a player: what I can walk to from here, then the climb.
    // Only with a current, uncapped search - without one every cell ranks alike, as before
    // AND THE NEAREST BY THE WALK, NOT BY THE LINE: on the upper floors the next cell "5 blocks off" lay a floor down or behind
    // a wall - legs of 93, 104, 82, 104 cells, 25-31s each, for two to five blocks a walk: 19 placed in the first 3.5 minutes
    // of a day with the whole site in the search, 2026-11-14 20:44-20:48. The distance in the order is the route's length to
    // the cell's nearest stand (standWalk's dep) - from a search begun where I stand: redone here when the body has moved off
    // its start and no ready cell is in arm's reach (a walk is coming: goSite would redo it anyway); the straight line where
    // there is no such search, and for a cell with no stand in it
    await walkReach(bot).catch(() => null)
    // (asked once a cell before the sort, the event loop back every 8ms: a fresh search's first pick asks it of every ready cell)
    const onW = new Map(); const wd = new Map(); const twoW = new Map(); const rank = new Map()
    // (THE RANKS FIRST, THE DISTANCE ONLY BETWEEN EQUALS: summed, a route of 80-130 cells outvoted "clickable" (100) and
    //  "access first" (75) - the straight line rarely passed 30 and never did. The ranks weigh against each other as they
    //  always have; the layer and the walk's length order the cells of one rank - nearer by the walk beats a layer lower,
    //  within the band's cap. A foundation cell has no stand in the set: its straight line, so it goes first in its rank -
    //  meant; audit E5-b, E5-d)
    // (AND WHAT I CAN DO AND COME BACK FROM, FIRST - twoW, a tier of its own under "on my walk": a cell in arm's reach, a
    //  foundation cell, or one with a stand that has a walk back to where I stand (standWalk's two), before a cell whose
    //  only stand is a step off this ground with no walk back - the perch, the floor a pillar took me to, are finished
    //  before they are left. Only when the search's start is ground I can walk back to - backToStart; from the ground the
    //  whole site is two-way and the tier says nothing)
    const order = async () => {
      const walkKnown = reachCurrent(bot) && !reach.capped
      const fromHere = walkKnown && reachFromHere(bot)
      const backKnown = walkKnown && !!reach.twoWay && backToStart(bot)
      let sl = Date.now()
      for (const q of ready) {
        const near = inReach(q); const v = walkKnown && !near ? standWalk(bot, q) : null
        onW.set(q, (walkKnown && (q.foundation || near || (v && v.ok))) ? 1 : 0)
        twoW.set(q, (backKnown && (q.foundation || near || (v && v.ok && v.two))) ? 1 : 0)
        wd.set(q, near ? 0 : fromHere && v && v.dep != null ? v.dep : world.dist3(q, me))
        if (Date.now() - sl > 8) { await new Promise(r => setImmediate(r)); sl = Date.now() }
      }
      for (const q of ready) rank.set(q, onW.get(q) * 1000 + twoW.get(q) * 500 + clickable(q) * 100 + acc(q) * 75 + inReach(q) * 50)
      ready.sort((a, b) => (rank.get(b) - rank.get(a)) || ((a.y - b.y) + wd.get(a) - wd.get(b)))
    }
    await order()
    // (THE SEARCH FROM HERE when the body has left its start and the order's first cell wants a walk - goSite would search
    //  again for that walk anyway: one search a walk, none while the cells in arm's reach go in. AND when I cannot walk
    //  back to its start at all - backToStart: off a perch, down a drop, the set is somebody else's, a cell in arm's reach
    //  or not: kept, the perch's stands were "walk stands" to a body with no way back to them, 2026-11-14 21:29. No set
    //  from here - perched: the set AND the verdict I had, the pair as it was; audit E5-a)
    if (reachCurrent(bot) && !reachFromHere(bot) && (!inReach(ready[0]) || (!!reach.twoWay && !backToStart(bot)))) {
      const prev = reach; const prevShut = shutIn; reach = null; await walkReach(bot).catch(() => null)
      if (!reach) { reach = prev; shutIn = prevShut } else await order()
    }
    // (the cell the way was just taken on to, before any other: chosen past, its blocks were laid for nothing)
    const c = (wayNext && ready.find(q => key(q) === wayNext && inReach(q))) || ready[0]; wayNext = null
    cellEnd = Date.now() + CELL_REACH_MS // (this cell's reach budget: cellStop)
    const tp = Date.now(); const d0 = world.dist3(c, bot.entity.position)
    prof.pick += tp - tpick
    // ONE STAND, MANY CELLS: out of reach of the chosen cell, the walk goes to the stand beside it that reaches the most
    // ready cells, and the in-reach-first order places them all before the next walk. Cell by cell, the walks were 80% of
    // a step - 9.3s a block, the next cell 6-9 blocks off (2026-09-28)
    // (a stand whose walk failed is not tried again this step; and when that walk ran out of time, the cell rests without its
    //  own try - the same ground defeats both, 8s + 14s for one cell; a quick no-path falls through to it; audit)
    // (on our pillar and the next cell out of its reach: down first - the next walk starts from the ground)
    if (myPillar.length && !inReach(c)) await descendPillar(bot)
    // (DOWN OFF A WAY IS NOT THE NEXT CELL'S TIME, NOR IS THE NEXT CELL CHOSEN FROM UP THERE: 34 and 37 blocks dug on the way down took the 45s of a roof cell
    //  never tried - "its 45s ran out", resting, three cells round it with it, 2026-12-23 21:04, 21:11. Down, and the pick anew from the ground)
    const offWay = async () => { const t = Date.now(); await wayBack(bot); tpick = Date.now(); prof.down += tpick - t }
    // (and off the way once none of its stands reaches the next cell: wayBack)
    let onWay = !!myWay && !c.foundation && !inReach(c) && !!wayStandFor(bot, c)
    if (myWay && !inReach(c) && !onWay) { const on = await wayOn(bot, c, ready); if (!on) { await offWay(); continue } else if (on !== c) { wayNext = key(on); tpick = tp; continue } else if (!inReach(c)) { onWay = !!wayStandFor(bot, c); if (!onWay) { await offWay(); continue } } } // (taken on to c itself: its stand is on the way now. Read before that, the walk to another stand left the way with 44 blocks of it standing; audit)
    // (and off the lifts once the next cell has no stand in this floor's walk: its walk starts from below - liftDown)
    if (myLifts.length && !inReach(c)) { const v = standWalk(bot, c); if (v && !v.ok) await liftDown(bot) }
    cellEnd = Date.now() + CELL_REACH_MS // (a pillar's and a lift's way down the same: the cell's own time starts here)
    let skipTry = false; let wayFirst = false
    const waitsShut = () => {
      holdBack.add(key(c)); compWait.add(key(c)); compHeld.add(key(c))
      if (!compartmentSaid.has(key(c))) { compartmentSaid.add(key(c)); log('build', `${c.name} at ${move.fmt(c)}: every stand for it is in a closed compartment of the build I am not in - it waits for a way in`) }
      tpick = Date.now()
    }
    // (c.ownWay: a cell whose cluster stand's walk ran out goes its own way next time - placeCell's look-at walk, which may
    //  find a wall top; the same unreachable stand was chosen again every step and the look-at walk never ran; audit)
    // A CELL WHOSE EVERY STAND IS IN A CLOSED COMPARTMENT I AM NOT IN waits - never tried: as a last resort those walks
    // failed every time, 8 of 8 on 2026-09-29, 30-60s each, and the look-at walk after them failed the same way ("could
    // not get within reach"); misses were 57% of the evening's build-step time. It goes in once the compartment opens
    // (its door or gap is built) or the bot is inside it. A cell with no stand at all goes on as before (the tower)
    if (!c.foundation && !inReach(c) && !onWay) {
      await walkReach(bot) // (fresh for where I stand now - cheap when I am still in the last one)
      const probe = clusterStand(bot, c, ready, badStands, reachOf)
      if (probe && !probe.out) compHeld.delete(key(c))
      // (a CLOSED compartment is one whose stand's own walk region does not lead out - wayOut from the stand: the box's edge,
      //  or a sky column a tower may climb. A stand merely out of my walk from here - an upper floor whose stairs are not built,
      //  a ledge a tower reaches - is no closed room: "84 cells wait for a way in" held the castle's whole upper floor, the
      //  walker never asked, 2026-10-07. Those go their own way and rest on a miss like any; audit)
      // (by WALKING only - rooms.region: the box's edge or a region too big to be a pocket. wayOut's sky column is an escape's
      //  way out (a tower), never a way in: a roofless pocket in the south strip read "open" by its sky, the builder walked in
      //  by a drop, was enclosed in it, the walks gave up 14 times in a minute and five places there were refused, 2026-10-07)
      if (probe && probe.out && rooms.region(roomWorld(bot), job.box, probe, { cap: 300 }).out) { compHeld.delete(key(c)); probe.out = false }
      // (A WAY OF OUR OWN FROM OUTSIDE IT FIRST: the room is shut to a walk, not to a hand - of 65 cells held so on 2026-12-23, 57
      //  went in from a stand of a few blocks over or beside the room. Only one with no such way waits. Built below, once the
      //  doorway rule has let the cell go in: a way climbed for a cell held there was 7 blocks and a minute for nothing, 2 of 32)
      if (probe && probe.out) { if (compNoWay.has(key(c))) { waitsShut(); continue } wayFirst = true }
    }
    // (and REMEMBERED with its fails: a cell object is rebuilt with the job at every restart - the leaf canopy 7 up at the hub's
    //  market walked to the same unreachable stand on top of its own leaves after each of a day's deploys, 2 hours a try)
    if (!c.ownWay && (cellFails.get(key(c)) || {}).ownWay) c.ownWay = true
    // (a LONE far cell walks to its stand too: the stand's GoalBlock is what goSite walks in legs along the reach search's
    //  route; left to placeCell's look-at goal, the walker alone crossed the castle - "site place: timeout after 30s", 33s a
    //  try getting in reach with the low layers' scattered cells one a stand, 2026-10-06. Only a stand the walk model
    //  reaches: an unknown one goes the old way)
    if (!c.foundation && !c.ownWay && !inReach(c) && !onWay && !wayFirst) {
      const st = clusterStand(bot, c, ready, badStands, reachOf)
      // (A STAND THE WALK SEARCH PROVES OUT OF REACH is never walked to: the walker's 30s to it ended in a timeout and then the
      //  cell's own way anyway - 14 of the day's 85 'site place' timeouts began at such a stand, 2026-10-07. Not a closed room
      //  (that waits above): its own way - getInReach's pillar from a foot the search reaches, then the walker)
      if (st && st.out) log('build', `no stand for ${c.name} at ${move.fmt(c)} in my walk from ${move.fmt(world.standCell(bot))} (the nearest ${move.fmt(st)}; its room leads out - no closed room) - its own way`)
      if (st && !st.out && (st.n >= 3 || (st.n >= 1 && reachCurrent(bot) && reach && !reach.capped && reach.cells.has(key(st))))) {
        const tw = Date.now()
        const r = await goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'place', { shouldStop: cellStop }).catch(() => null)
        placeProf.reach += Date.now() - tw
        if (r && r.why === 'stopped' && cellOutOfTime()) r.why = `timeout (the cell's ${CELL_REACH_MS / 1000}s)` // (the cell's budget, not the step's stop: a stand not reached)
        if (r && (r.why === 'stopped' || r.why === 'shut in')) break // (the step's stop, not the stand's verdict; audit) (shut in: the escape has the body - no verdict on the cell either)
        if (r && !r.ok) {
          badStands.add(key(st)); if (/timeout|stuck/.test(r.why || '')) { skipTry = true; c.ownWay = true; const f0 = cellFails.get(key(c)); if (f0) { f0.ownWay = true; saveCellFails() } else { cellFails.set(key(c), { n: 0, at: 0, ownWay: true }); saveCellFails() } }
          // (the stand itself, for the next root: what stands at it, and whether a hold keeps it - a waiting hole, its column,
          //  a hole's last face, a remembered trap; audit)
          try {
            const nm = (dy) => { const b = world.at(bot, st.x, st.y + dy, st.z); return b ? b.name : '?' }
            const traps = mem.get().trapCells || []
            const flags = [holdAround.has(key(st)) ? 'a held face' : '', overWaitingHole(st) ? 'over a waiting hole' : '', job.index.has(key(st)) ? 'a cell of the build' : '', traps.some(t => Math.abs(t.x - st.x) <= 1 && Math.abs(t.y - st.y) <= 1 && Math.abs(t.z - st.z) <= 1) ? 'by a remembered trap' : ''].filter(Boolean)
            log('build', `the cluster stand ${move.fmt(st)} for ${c.name} at ${move.fmt(c)} not reached (${r.why}) - feet ${nm(0)}, head ${nm(1)}, floor ${nm(-1)}${flags.length ? '; ' + flags.join(', ') : ''}; from ${move.fmt(world.feetPos(bot))}`)
          } catch {}
        }
      }
    }
    if (skipTry) {
      // (the walk to the stand ran out and the cell goes its OWN way next: a new method starts its count afresh - one miss, the
      //  3-minute rest. Counted on top of its history, the hub's canopy leaves came to their own way after a 2-hour rest, every
      //  time, 2026-10-04)
      if (c.ownWay) cellFails.set(key(c), { n: 1, at: Date.now(), ownWay: true, own: 1 }); else ownMiss(key(c))
      cellWhy.set(key(c), 'the walk to its stand ran out'); saveCellFails(); missed('the cluster stand not reached', Date.now() - tp); prof.tries++; prof.ms += Date.now() - tp; prof.dist += d0; tpick = Date.now()
      // (the stand's walk ran out: the cells round it lie behind the same ground - the walled garden's 18 tries were all
      //  this branch, one door crossing each, silent; they wait for the next step)
      const n = restRound(c, ready, holdBack)
      log('build', `${c.name} at ${move.fmt(c)}: its stand could not be reached${n ? ` - ${n} cells round it rest with it` : ''}`)
      continue
    }
    // THE DOORWAY STAYS OPEN until the room behind it is done - a player leaves the gap until the room's inside is built:
    // closed on its own interior, a room's cells waited for good (0 of 6, stands in compartments the builder had shut,
    // 2026-09-29; audit). rooms.closesRoom: a doorway's foot or lintel, never a door; a side's walk region closed with a
    // cell of the build placeable only from within. Held this step with a SHARED miss (never tried - no licence to cover)
    // (a block being turned stands already: it closes nothing that was open)
    if (!c.attach && !turning.has(key(c))) {
      const jobUnbuilt = (x, y, z) => { const q = job.index.get(`${x},${y},${z}`); return !!q && !q.clear && cellDone(bot, q) !== true }
      // (the work that keeps an opening open is work that CAN go in: never a cell no route can source, nor one its own misses
      //  have rested three times and more - kept for those, a small room's opening stayed open for good and the build could
      //  never read done; audit 2026-10-07. Out of stock stays: its stock comes)
      const work = todo.filter(q => !q.clear && Math.abs(q.x - c.x) <= 12 && Math.abs(q.z - c.z) <= 12 && Math.abs(q.y - c.y) <= 4 && !cellUnsourced(q) && !(ownFails(key(q)) >= 3 && !(cellFails.get(key(q)) || {}).shared))
      const tRoom = Date.now()
      const held = rooms.closesRoom(roomWorld(bot), c, { box: job.box, jobUnbuilt, work, standsOf: q => standsOf(bot, q) }) || (work.some(q => Math.abs(q.x - c.x) <= 6 && Math.abs(q.z - c.z) <= 6 && Math.abs(q.y - c.y) <= 4 && key(q) !== key(c)) ? rooms.closesPocket(roomWorld(bot), c, { box: job.box, work, standsOf: q => standsOf(bot, q) }) : null) // (and any cell that is a pocket's last opening: rooms.closesPocket - asked only with work near it: its searches are the step's "doorway checks" time)
      roomMs += Date.now() - tRoom
      // (THE ENDGAME lets the opening go in - the few cells left, the detached rule's own test: the interior cell is covered
      //  and on the swap list, the endgame's way; held, a last room could keep the build from ever reading done; audit)
      if (held && todo.length < Math.min(200, job.cells.length * 0.03)) { noteToSwap(held.cell, (world.at(bot, held.cell.x, held.cell.y, held.cell.z) || {}).name || 'air') } else if (held) {
        holdBack.add(key(c)); { const prev = cellFails.get(key(c)); cellFails.set(key(c), { n: failed.get(key(c)) + 1, at: Date.now(), shared: prev ? !!prev.shared : true }) }
        if (!doorwaySaid.has(key(c))) { doorwaySaid.add(key(c)); log('build', `keeping the opening at ${move.fmt(c)} open (${c.name} waits) - the room behind it still has ${held.cell.name} at ${move.fmt(held.cell)} to place, from inside only`) }
        tpick = Date.now(); continue
      }
    }
    if (wayFirst) {
      const got = await wayFor(bot, c)
      if (stepStop && stepStop()) break
      if (!got) { waitsShut(); continue }
      compHeld.delete(key(c)); cellEnd = Date.now() + CELL_REACH_MS // (the way is up: the placing has its own time)
    }
    if (!turning.has(key(c)) && wallsMeIn(bot, c)) { holdBack.add(key(c)); log('build', `${c.name} at ${move.fmt(c)} would wall me in from ${move.fmt(world.feetPos(bot))} - later`); tpick = Date.now(); continue }
    const hadItem = c.pour ? inv.items(bot).some(i => i.name === c.item) : true // (a pour's bucket before the try: spent into a leak is the cell's miss; audit)
    stepTry = { k: key(c), alone: ready.filter(q => !holdBack.has(key(q)) && key(q) !== key(c)).length === 0 || todo.length <= 20, last: todo.length <= 20 }
    // (THE LAST OF ITS KIND: the server takes it off the pack a tick after the block stands, and picked in that tick the next cell of the kind had "one in hand" - a way
    //  built up to it, "no block for it in hand", 199s of a day, 2026-12-23. Waited for by the pack's count, half a second at most, and only for a kind's last one)
    // (as many as the cell takes - two halves of a slab, four candles - and each of a pot and its plant: the pot's own zero came first and ended the wait; audit)
    const b0 = world.at(bot, c.x, c.y, c.z); const st0 = stepOf(c, b0); const takes = c.count ? c.count.n - (st0 === 'more' ? amountOf(c, b0) : 0) : 1
    const lasts = st0 === 'turn' ? [] : [st0 === 'then' ? null : [(pickItem(bot, c) || {}).name, takes], [c.then, 1]].filter(e => e && e[0] && inv.count(bot, e[0]) > 0 && inv.count(bot, e[0]) <= e[1]).map(e => e[0])
    let ok; try { ok = await placeCell(bot, c) } finally { stepTry = null }
    if (ok && lasts.length) { const t = Date.now(); while (lasts.some(nm => inv.count(bot, nm) > 0) && Date.now() - t < 500) await new Promise(r => setTimeout(r, 25)) }
    if (ok) await turnNear(bot, c).catch(e => log('build', `turning a block in passing threw: ${e.message}`)) // (after the wait: the block just placed is no spare)
    // (NOT TRIED - getInReach's one short cut past the look-at walk: no fail, no rest, no own way; held back this step only;
    //  the next step's try walks; audit)
    if (!ok && /^not tried\b/.test(lastPlaceFail || '')) { holdBack.add(key(c)); log('build', `${c.name} at ${move.fmt(c)}: ${lastPlaceFail}`); tpick = Date.now(); continue }
    // (a walk stopped by the step's own stop - dusk, survival - is no verdict on the cell: no miss, no rest, no own way; an
    //  own miss lets the cell be covered over; audit 2026-10-06)
    // (and SHUT IN - the escape has the body, or waits out its finished-wall rule: no cell's fault; counted a miss, every cell
    //  after it was "could not get within reach" in a ms, its fails persisted and rested out of the room rule's work; audit)
    if (!ok && (/\bstopped\b|\bshut in\b/.test(lastPlaceFail || '') || (stepStop && stepStop()))) break
    prof.tries++; prof.ms += Date.now() - tp; prof.dist += d0; if (ok) prof.okMs += Date.now() - tp; else missed(lastPlaceFail, Date.now() - tp)
    tpick = Date.now()
    // NO FULL BUCKET AT THE POUR is the pack's, not the cell's (as the supports' filler below): left this step, never a miss - the
    // well's cell took nine "misses" for empty buckets and rested two hours with the water banked in the chest, 2026-10-05
    if (!ok && c.pour && !hadItem) { log('build', `${c.name} at ${move.fmt(c)}: no ${c.item} in the pack at the pour - no miss of the cell's`); holdBack.add(key(c)); continue }
    // OUT OF FILLER FOR THE SUPPORTS is the pack's, not the cell's: topped up now (the scaffold's one getter - the chest, then
    // the mine) and the cell tried again, never a miss; none to be had ends the step on cobblestone. The hub's stairs each
    // wanted a support, the pack ran dry mid-step and 135 stairs "won't place" in ten minutes, each resting for later, 2026-10-03
    if (!ok && /no filler for a temporary support/.test(lastPlaceFail || '') && ++fillerTopUps <= 3) { // (three a step: filler in hand and still "no filler" is no pack's want - the miss counts as before)
      // (down off our pillar first - the trip would walk off the tower and leave it standing; and late in the step the
      //  fetch is the round's, not a step run past its clock; audit)
      if (myPillar.length) await descendPillar(bot)
      if (myWay) await wayBack(bot)
      if (Date.now() - t0 > maxMs - 60000) { profLog(); return { placed, blockedOn: 'cobblestone', blockedHolds: true, done: false } }
      await ensureScaffold(bot, SCAFFOLD_WANT, { shouldStop }).catch(() => false)
      if (!inv.items(bot).some(i => FILLER_ITEMS.test(i.name))) { log('build', 'out of filler for the supports - the step ends to fetch it'); profLog(); return { placed, blockedOn: 'cobblestone', blockedHolds: true, done: false } }
      continue
    }
    // (a block placed is a new foothold: the resting cells round it wake - a wall top built is how the south wall's high
    //  cells get their stand; the clock was the only waker. Their count stays, only the rest ends; audit 2026-09-28)
    // (bounded: only a block that could be a stand or a support for it - at or below it, beside it within 2 - and once a
    //  rest: a row laid beside a truly unreachable cell would wake it at every block, a 16s failure each; the next failure
    //  writes a fresh record, and the flag with it; audit 2026-09-28)
    // (and the daily teardown's resting blocks round it: a new stand, the ground changed - their rest ends; audit)
    if (ok && tdMiss.size) { let w = 0; for (const k of [...tdMiss.keys()]) { const [x, y, z] = k.split(',').map(Number); if (Math.abs(x - c.x) <= 2 && Math.abs(y - c.y) <= 2 && Math.abs(z - c.z) <= 2) { tdMiss.delete(k); w++ } } if (w) { const o = {}; for (const [k, v] of tdMiss) o[k] = v; mem.set('teardownMiss6', o) } }
    if (ok && wayMissed.size) for (const k of [...wayMissed.keys()]) { const [x, y, z] = k.split(',').map(Number); if (Math.abs(x - c.x) <= 2 && Math.abs(y - c.y) <= 2 && Math.abs(z - c.z) <= 2) wayMissed.delete(k) }
    if (ok && compNoWay.size) for (const k of [...compNoWay]) { const [x, y, z] = k.split(',').map(Number); if (Math.abs(x - c.x) <= 4 && Math.abs(y - c.y) <= 4 && Math.abs(z - c.z) <= 4) compNoWay.delete(k) }
    if (ok) for (const [k, f] of cellFails) if (f.at && !f.woke && wokenBy(c, job.index.get(k), k)) { f.at = 0; f.woke = true }
    if (ok && (mem.get().toSwap || {})[key(c)]) mem.update(m => { delete m.toSwap[key(c)] }) // (swapped: off the list - it says what is left; audit)
    if (ok && (mem.get().floorNow || {})[key(c)]) mem.update(m => { delete m.floorNow[key(c)] })
    if (ok) { placed++; placedAt.push(Date.now()); if (regionMemo.size) regionMemo = new Map(); if (cellFails.delete(key(c))) saveCellFails(); if (placed % 25 === 0) { const st = status(bot); log('build', `${st.done}/${st.total} placed`) } } else if (c.foundation && c.name === 'torch' && !world.isAirish(world.at(bot, c.x, job.box.y1, c.z))) dropFoundation(bot, c, 'the floor over it is laid - no way to it from above') // (a hollow's torch goes in from above or not at all)
    else if (c.foundation && !c.soilFor && sealedIn(bot, c)) dropFoundation(bot, c, 'sealed in') // (a reach miss rests like any cell: a rim cell faces the outside ground - the miss is the stand's, not the cell's, and dropped it is a hole in the wall; audit 2026-09-28)
    else {
      cellWhy.set(key(c), lastPlaceFail || 'unlogged'); ownMiss(key(c)); saveCellFails(); if (failed.get(key(c)) === 1) log('build', `${c.name} at ${move.fmt(c)} won't place (${lastPlaceFail || 'unlogged'}) - leaving it for later`)
      // (a REACH miss is the ground's, not the cell's: the cells round it - 3 across, a layer up or down - lie behind the same
      //  wall. Tried one by one, a walled garden's 18 cells took 18 walks through a door into a dead-end vestibule, 18s each,
      //  0 placed in a 323s step (2026-09-28). They wait for the next step; the step goes elsewhere)
      if (/within reach|stand was not reached|stuck|timeout/.test(lastPlaceFail)) {
        const n = restRound(c, ready, holdBack)
        if (n) log('build', `${n} cells round ${move.fmt(c)} rest with it - the same ground stopped the walk`)
      }
    }
  }
  profLog()
  return { placed, blockedOn: waiting, blockedHolds: waitingHolds, inStock: waitingStock, done: false }
}

// ---- the site as it was: snapshot, scaffold, holes -------------------------------------------------
// Before the first block is dug or placed, the region round the footprint is recorded to a file next to
// memory (once - it survives restarts). Afterwards scaffold is whatever the bot left standing where the
// site was open, and a hole is ground the site work took away.
let site = null // { name, origin, region, palette: [names], layers: [string per y, one char per (z,x)] }
// (how far down the site's own teardown looks; under it a block of ours is litter: litter.ours)
function siteFloor () { return job ? siteRegion(job).y1 : -Infinity }
function siteRegion (j) { const b = j.box; return { x1: b.x1 - SITE_PAD, x2: b.x2 + SITE_PAD, z1: b.z1 - SITE_PAD, z2: b.z2 + SITE_PAD, y1: b.y1 - 2, y2: b.y2 + SITE_PAD } }
function siteFile (j) { return path.join(path.dirname(mem.FILE), `site-${String(j.name).replace(/[^A-Za-z0-9_-]/g, '_')}-${j.origin.x}_${j.origin.y}_${j.origin.z}.json`) }
function loadSite (j) {
  try {
    const s = JSON.parse(fs.readFileSync(siteFile(j), 'utf8'))
    const r = siteRegion(j)
    if (s && s.region && ['x1', 'x2', 'y1', 'y2', 'z1', 'z2'].every(k => s.region[k] === r[k])) return s
  } catch {}
  return null
}
// The region is ~45k blocks: scans read the state id straight from the chunk (no Block object per cell),
// so a look at the whole site costs a few ms, not a tick. null = chunk not loaded.
function kindAt (bot, x, y, z) {
  const w = bot.world
  if (!w || !w.getColumnAt || !w.getBlockStateId) { const b = world.at(bot, x, y, z); return b ? { name: b.name, boundingBox: b.boundingBox } : null }
  const v = new Vec3(x, y, z)
  if (!w.getColumnAt(v)) return null
  return world.data(bot).blocksByStateId[w.getBlockStateId(v)] || null
}
let snapWaitLog = 0
function ensureSnapshot (bot) {
  if (!job) return false
  if (site) return true
  const r = siteRegion(job)
  const palette = []; const pidx = new Map(); const layers = []
  for (let y = r.y1; y <= r.y2; y++) {
    let row = ''
    for (let z = r.z1; z <= r.z2; z++) {
      for (let x = r.x1; x <= r.x2; x++) {
        const b = kindAt(bot, x, y, z)
        if (!b) {
          // every chunk of the region, or none of it: a half snapshot would call real terrain scaffold
          if (Date.now() - snapWaitLog > 60000) { snapWaitLog = Date.now(); log('build', `site snapshot waits: ${x},${y},${z} not loaded - no site work until it is`) }
          return false
        }
        let i = pidx.get(b.name)
        if (i === undefined) { i = palette.length; palette.push(b.name); pidx.set(b.name, i) }
        row += String.fromCharCode(48 + i)
      }
    }
    layers.push(row)
  }
  site = { name: job.name, origin: job.origin, region: r, palette, layers, at: new Date().toISOString() }
  try { fs.writeFileSync(siteFile(job), JSON.stringify(site)) } catch (e) { log('build', `couldn't write the site snapshot: ${e.message}`) }
  log('build', `site snapshot taken: ${(r.x2 - r.x1 + 1) * (r.y2 - r.y1 + 1) * (r.z2 - r.z1 + 1)} blocks, ${palette.length} kinds -> ${path.basename(siteFile(job))}`)
  return true
}
// THE FOUNDATION: the base layer stood over a drop - the castle's south and west edges over a slope 5-9 blocks down -
// and every cell there was a pillar climbed, stuck at its foot, or a fall (2026-09-28). A player lays a foundation on a
// slope first: under the RIM of the base layer, the air, water or plants down to the ground become cells of the job
// (a filler block each) - a retaining wall, not a solid box - so the band lays it bottom-up before the walls over it rise,
// and the floor inside is placed from solid footing. Only under the BASE layer - a blueprint's own overhang higher up is not propped - and
// no deeper than FOUNDATION_MAX (a ravine keeps its pillars); a column with lava in it is left. Taken once the chunks
// are here, from the ground as it stands (anything solid ends the column: a block of ours there is kept as foundation).
const FOUNDATION_MAX = 16
// (and the dirt family as it weathers: a foundation cell filled with dirt grows grass in the light - still the fill, and read
//  as "not done" the builder tried to dig its own block out, three misses a step; 2026-09-29, audit)
const FOUNDATION_BLOCKS = /^(cobblestone|dirt|coarse_dirt|grass_block|rooted_dirt|podzol|mycelium|andesite|diorite|granite|tuff|cobbled_deepslate|netherrack|stone|deepslate)$/
// (AND THE GROUND LOST UNDER A PLANT SINCE: natural, no cell of the build, so nothing laid it again and the plant had nothing to stand on for good. A cell of the job from then on, dirt, before the plant)
function soilLost (bot) {
  for (const c of job.onLand || (job.onLand = job.cells.filter(q => q.soil && q.sup && !q.follows && !q.clear && !job.index.has(key(q.sup))))) {
    const k = key(c.sup); if (cellDone(bot, c) !== false || job.index.has(k)) continue
    const b = world.at(bot, c.sup.x, c.sup.y, c.sup.z); if (!b || !(world.isAirish(b) || world.isLiquidWater(b))) continue
    const cell = { x: c.sup.x, y: c.sup.y, z: c.sup.z, name: 'dirt', props: {}, foundation: true, hole: true, want: null, item: 'dirt', alt: /^(dirt|grass_block|coarse_dirt|rooted_dirt)$/, prefer: ['dirt'], itemAlt: /^dirt$/, soilFor: true }
    job.cells.push(cell); job.index.set(k, cell); statusGen++
    log('build', `the ground under the ${c.name} at ${move.fmt(c)} is gone - dirt there first`)
  }
}
// The steps the doors of the base layer want, as cells; null: ground not loaded. The build is read as finished: a cell of it as its own block, the box over the base as cleared, the
// ground as it lies, a support of ours as air (the teardown takes it), a cell of the footing (have) as laid
const DOOR_PASS_RE = /_door$|_carpet$|_pressure_plate$|_trapdoor$|^ladder$|_fence_gate$/
function doorSteps (bot, { outside, ledger, have }) {
  const bx = job.box; const md = world.data(bot); const out = []
  const inBox = (x, z) => x >= bx.x1 && x <= bx.x2 && z >= bx.z1 && z <= bx.z2
  const isOut = (x, z) => !inBox(x, z) || outside.has(`${x},${z}`)
  const kind = (x, y, z) => {
    const k = `${x},${y},${z}`; if (have.has(k)) return 'floor'
    const c = job.index.get(k); let n = null
    if (c) { if (c.clear || DOOR_PASS_RE.test(c.name)) return 'open'; n = md.blocksByName[c.name] } else {
      if (inBox(x, z) && y >= bx.y1) return 'open'
      n = kindAt(bot, x, y, z); if (!n) return null
      if (ledger.has(k)) return 'open'
    }
    if (!n) return 'shut'
    if (/^(water|bubble_column)$/.test(n.name)) return 'water'
    if (/^lava$|_fence$|_wall$|_fence_gate$|fire$/.test(n.name) || world.LEAF_RE.test(n.name)) return 'shut'
    return n.boundingBox === 'block' ? 'floor' : 'open'
  }
  const foreign = require('./foreign')
  const mayFill = (x, y, z) => isOut(x, z) && !job.index.has(`${x},${y},${z}`) && !foreign.near({ x, y, z }, 0) // (outside only: never a block of ours in a room or a court of it)
  const doors = []
  for (const c of job.cells) {
    if (!/_door$/.test(c.name) || (c.props && c.props.half === 'upper') || c.y > bx.y1 + 1) continue
    // (one side out: a door in the outer wall. None: a porch or a path of the build's own lies before it, or it is a door between two rooms - asked after the outer ones, their steps laid,
    //  out by either side: a porch that hangs gets the step at its edge. Open ground on both sides, a gate, is none of this)
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => /[ew]/.test(((c.props && c.props.facing) || '')[0] || '') ? dx : dz)
    const o = sides.filter(([dx, dz]) => isOut(c.x + dx, c.z + dz)); if (o.length < 2) doors.push({ c, sides: o.length ? o : sides, outer: o.length === 1 })
  }
  for (const { c, sides, outer } of doors.sort((a, b) => b.outer - a.outer)) {
    const r = require('./doorstep').stepsFor({ kind, mayFill }, c, sides, { box: bx }); if (!r) return null
    if (!r.ok && !outer) continue // (a room shut by design, or by what this search does not know - a slab, a ladder: nothing to say of its door)
    if (!r.ok) log('build', `the ${c.name} at ${move.fmt(c)} hangs over the ground outside and no step goes in up to it - ${r.why}`)
    else if (r.cells.length) log('build', `the ${c.name} at ${move.fmt(c)} hangs over the ground outside - a step up to it: ${r.cells.map(move.fmt).join(' ')}`)
    for (const p of r.cells) { have.add(key(p)); out.push(p) }
  }
  return out
}
function ensureFoundation (bot) {
  if (job && job.foundation) { soilLost(bot); return true }
  if (!job) return true
  const add = []
  const y1 = job.box.y1
  // (a support of ours in a column is air to the scan: the teardown takes it, and the fill must not end on it - audit)
  const ledger = new Set((mem.get().scaffold || []).map(key))
  const cols = []
  for (const c of job.cells) {
    if (c.y !== y1 || c.clear) continue
    const col = []
    let ok = true; let deep = false; let lastKind = null // (the bottom cell's kind: a torch goes on dry ground only)
    for (let y = y1 - 1; ; y--) {
      const k = kindAt(bot, c.x, y, c.z)
      if (!k) return false // (a column not loaded: taken whole or not at all)
      if (/^lava$/.test(k.name)) { ok = false; break }
      // (a solid block where the site's snapshot had open air is ours - the foundation laid on an earlier day: the scan ran
      //  through it as its own column, else the laid rim read as ground, left the job, and the teardown took it down as
      //  stray scaffold after every restart - 44 cells left became 100, 2026-09-29)
      const laid = !!site && FOUNDATION_BLOCKS.test(k.name) && (() => { const was = snapName(c.x, y, c.z); return was !== k.name && wasOpen(bot, was) })()
      if (k.boundingBox === 'block' && !world.LEAF_RE.test(k.name) && !ledger.has(`${c.x},${y},${c.z}`) && !laid) break
      // (past the cap: a wall that deep is no foundation - but a HOLE under a cell that is no floor needs only its top cell,
      //  and dropped whole, the hub's two gravel cells over the cave under the plaza could never go in: "nothing doable" with
      //  the gravel in hand, 2026-10-04. Kept, marked deep - only a hole takes it)
      if (y1 - y > FOUNDATION_MAX) { deep = true; break }
      col.push(y); lastKind = k
    }
    if (ok && col.length) cols.push({ x: c.x, z: c.z, ys: col, deep, dry: !/^(water|bubble_column)$/.test(lastKind.name) })
  }
  // THE EDGE ONLY: a one-wide wall down the rim - a column of the base with a side on anything that is not the base
  // (the outside, a courtyard) - not the whole box under it. The floor inside goes in clicked against the rim and its own
  // neighbours as any cell does; the hollow under it is closed in. A solid fill was 1,000-1,900 blocks of mining for the
  // same footing (the operator, 2026-09-28)
  const base = k2 => job.index.has(`${k2.x},${y1},${k2.z}`) && !job.index.get(`${k2.x},${y1},${k2.z}`).clear
  // (the OUTSIDE only: the columns off the base that the open ground round the build reaches - a flood from the ring round
  //  the box through every column that is not the base. A courtyard walled in by the base is not outside: its rim cells
  //  could only be reached through the castle's doors and failed every try, 17 of 29 in a step, 2026-09-28)
  const bx = job.box; const outside = new Set(); const q0 = []
  for (let x = bx.x1 - 1; x <= bx.x2 + 1; x++) for (const z of [bx.z1 - 1, bx.z2 + 1]) q0.push({ x, z })
  for (let z = bx.z1; z <= bx.z2; z++) for (const x of [bx.x1 - 1, bx.x2 + 1]) q0.push({ x, z })
  for (const q of q0) outside.add(`${q.x},${q.z}`)
  while (q0.length) {
    const q = q0.pop()
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = { x: q.x + dx, z: q.z + dz }; const k = `${n.x},${n.z}`
      if (n.x < bx.x1 || n.x > bx.x2 || n.z < bx.z1 || n.z > bx.z2 || outside.has(k) || base(n)) continue
      outside.add(k); q0.push(n)
    }
  }
  const outer = k2 => outside.has(`${k2.x},${k2.z}`)
  // THE HOLLOW LIT: the floor over it goes in row by row for hours, and until the last cell it is a dark room under the
  // work - monsters spawn at block light 0 by day as by night (since 1.18). A torch on its ground every 8 blocks, placed
  // while it is still open (an attached cell: in as soon as a torch is in hand and its ground stands; audit 2026-09-28)
  const torches = []
  const inner = new Map()
  // (and a base cell that is NO FLOOR - a wall sign, a torch, an open trapdoor: its column is filled like the rim's, or the
  //  floor has a hole into the hollow. The lectern room's sign square dropped the bot into the hollow three times in a
  //  morning, the ladder beside it the only way back up, 2026-09-29)
  const md0 = world.data(bot)
  const noFloor = q => {
    const c = job.index.get(`${q.x},${y1},${q.z}`); if (!c) return false
    if (/_trapdoor$/.test(c.name) && c.props && String(c.props.open) === 'true') return true
    // (and a block that FALLS - gravel, sand, concrete powder: over a hole it drops into it. The hub's gravel path stood over
    //  the well's spill and the pond under the plaza: placed, fell, nine cells failed all afternoon, 2026-10-04)
    if (/^(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/.test(c.name)) return true
    // (and one that STANDS ON WHAT IS UNDER IT - a door, a carpet, a candle, a pot: it has a body, and read as floor its column stayed open - two doors, seven
    //  carpets, a candle and a tulip of the castle's base over two blocks of air, waiting for good for a support that is no cell of the build, 2026-12-24; audit)
    if (c.sup && c.sup.x === q.x && c.sup.y === y1 - 1 && c.sup.z === q.z) return true
    // (and a LADDER: a plate on a wall, by its body a floor to the line below - the feet of the castle's three hung over open air, no step onto the one behind the
    //  tower's door, and the room it climbs to read as a closed compartment, its lantern waiting for a way in, 2026-12-24)
    if (c.name === 'ladder') return true
    const d = md0.blocksByName[c.name]; return !!d && d.boundingBox === 'empty'
  }
  let holes = 0
  for (const q of cols) {
    const rim = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => outer({ x: q.x + dx, z: q.z + dz }))
    if (q.deep && (rim || !noFloor(q))) continue // (a deep column is a hole's top cell or nothing - as before the cap)
    if (!rim && !noFloor(q)) { inner.set(`${q.x},${q.z}`, q); continue }
    if (!rim) holes++
    // (under a plant the top of the fill is dirt: a tulip or a rose bush stands on nothing else)
    // (the rim's too: its cobblestone took no plant; below)
    const top = job.index.get(`${q.x},${y1},${q.z}`); const soil = !!top && (rim ? !!top.soil : act.PLANT_RE.test(top.name) || /(rose_bush|lilac|peony|sunflower|orchid|allium|lily_of_the_valley|sapling)$/.test(top.name))
    // (a HOLE needs only its top cell - the one under the floor: a block of cobblestone clicks on a side, the gravel or the
    //  sign stands on it, the pocket under it is sealed. The whole column from the bottom up asked for cells 3-4 under the
    //  floor, out of reach from it - the hub's gravel columns waited on a y61 cell failing fifteen times, 2026-10-04)
    // (and any cell of ours already laid deeper stays the job's - out of it, it would read as stray scaffold; audit)
    for (const y of (rim ? q.ys : q.ys.filter((y, i) => i === 0 || world.isSolid(world.at(bot, q.x, y, q.z))))) add.push({ x: q.x, y, z: q.z, hole: !rim, soil: soil && y === y1 - 1 })
  }
  if (holes) log('build', `foundation: ${holes} column${holes > 1 ? 's' : ''} under a base cell that is no floor (a sign, a torch, an open trapdoor) filled - no hole into the hollow`)
  // THE GROUND OF ITS ROOMS AND COURTS: a column inside the build where the blueprint has nothing at the base layer is floored by the land itself, and where the land lay
  //  lower there was none - 79 of the castle's 168, a forge with a pit inside its door whose trough no walk reached with a bucket, 2026-12-24. Dirt in the one cell
  //  under the base, as a hole's
  const court = new Set(); const rests = new Set(); let pits = 0
  for (const c of job.cells) if (c.sup && !c.clear) rests.add(key(c.sup))
  for (let x = bx.x1; x <= bx.x2; x++) for (let z = bx.z1; z <= bx.z2; z++) {
    if (base({ x, z }) || outside.has(`${x},${z}`)) continue
    const g = kindAt(bot, x, y1 - 1, z); if (!g) return false
    if (!rests.has(`${x},${y1},${z}`)) court.add(`${x},${z}`)
    if (/^lava$/.test(g.name) || (g.boundingBox === 'block' && !world.LEAF_RE.test(g.name) && !ledger.has(`${x},${y1 - 1},${z}`))) continue
    add.push({ x, y: y1 - 1, z, hole: true, soil: true }); pits++
  }
  if (pits) log('build', `foundation: ${pits} column${pits > 1 ? 's' : ''} of its rooms and courts with no ground at the floor's level - dirt in ${pits > 1 ? 'them' : 'it'}`)
  // GROUND A PLANT CAN STAND ON, under every plant of the build whose support is no cell of it: the columns above fill open ground, and gave dirt to a hole's top
  //  only - a plant over natural stone, over the rim's own cobblestone, over a filler block never had soil, and three tall grass cells waited for ever with their
  //  grass and bone meal in the chest, unsaid, 2026-12-24. The one cell under it, swapped from above through the plant's own open cell (a hole's way)
  { const have = new Map(add.map(p => [key(p), p])); let n = 0
    for (const c of job.cells) {
      if (!c.soil || c.clear || c.follows || !c.sup || job.index.has(key(c.sup)) || cellDone(bot, c) === true) continue
      const k = kindAt(bot, c.sup.x, c.sup.y, c.sup.z); const q = have.get(key(c.sup))
      if (!k || k.boundingBox !== 'block' || c.soil.test(k.name) || world.LEAF_RE.test(k.name) || k.hardness == null || k.hardness < 0) continue
      if (q) { if (!q.soil || !q.hole) { q.soil = q.hole = true; n++ } } else { add.push({ x: c.sup.x, y: c.sup.y, z: c.sup.z, hole: true, soil: true }); n++ }
    }
    if (n) log('build', `foundation: ${n} plant cell${n > 1 ? 's' : ''} over ground no plant stands on - dirt under ${n > 1 ? 'them' : 'it'} first`) }
  // THE STEP UP TO A DOOR that hangs over the ground (doorstep.js): cells of the footing like the rim's, laid with it, kept with the build. A door that can be walked to gets none
  { const have = new Set(add.map(key)); const from = (mem.get().foundationCells || {})[fndKey()] || []; for (const q of from) if (q.t !== 't' && !job.index.has(key(q))) have.add(key(q))
    const steps = doorSteps(bot, { outside, ledger, have }); if (!steps) return false
    for (const p of steps) add.push({ x: p.x, y: p.y, z: p.z, hole: false, soil: false }) }
  // (every hollow region lit: the 8-grid's cells in it, or - a strip the grid misses, a tower's, the west edge's - its
  //  shallowest dry column, the one a walk down reaches most easily, nearest its middle; audit 2026-09-28)
  const seen = new Set()
  for (const [k0, q0] of inner) {
    if (seen.has(k0)) continue
    const region = []; const stack = [q0]; seen.add(k0)
    while (stack.length) {
      const q = stack.pop(); region.push(q)
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const kk = `${q.x + dx},${q.z + dz}`; if (inner.has(kk) && !seen.has(kk)) { seen.add(kk); stack.push(inner.get(kk)) } }
    }
    // (a torch only where a mob could stand: 2 high at least - a 1-high gap under the floor spawns nothing, and its torch
    //  could neither be reached nor kept: "left unlit - could not dig the cobblestone in the cell", 2026-09-28)
    // (and only where the floor over it is still open: a hollow's torch goes in from above or not at all, and the drop that
    //  said so came only after a 20-40s walk to each - every job load, so every restart brought the same 4-5 back, 2026-09-28)
    const open = q => world.isAirish(world.at(bot, q.x, y1, q.z))
    const dry = region.filter(q => q.dry && q.ys.length >= 2 && open(q))
    if (!dry.length && region.some(q => q.dry && q.ys.length >= 2)) { log('build', `hollow of ${region.length} columns under the floor near ${region[0].x},${region[0].z} left unlit - the floor over it is laid`); continue }
    let pick = dry.filter(q => (q.x - job.box.x1) % 8 === 4 && (q.z - job.box.z1) % 8 === 4)
    if (!pick.length && dry.length) {
      const cx = region.reduce((a, q) => a + q.x, 0) / region.length; const cz = region.reduce((a, q) => a + q.z, 0) / region.length
      pick = [dry.sort((a, b) => (a.ys.length - b.ys.length) || (Math.hypot(a.x - cx, a.z - cz) - Math.hypot(b.x - cx, b.z - cz)))[0]]
    }
    if (!dry.length && region.some(q => q.ys.length >= 2)) log('build', `hollow of ${region.length} columns under the floor near ${region[0].x},${region[0].z} is all water - left unlit`)
    for (const q of pick) torches.push({ x: q.x, y: q.ys[q.ys.length - 1], z: q.z })
  }
  // THE FOUNDATION REMEMBERED: its cells as first worked out, kept with the job - on every boot the scan re-read the world,
  //  and each mistake it made was a misreading of its own past work (supports read as air, laid rim read as ground and torn
  //  down after a restart, counts jumping 44 -> 100, 2026-09-29). The scan now only ADDS columns (a new drop), the saved
  //  cells come back as they were, and a cell dropped for good leaves the list (dropFoundation); audit
  const saved = (mem.get().foundationCells || {})[fndKey()] || []
  { const have = new Set(add.map(key).concat(torches.map(key)))
    for (const q of saved) {
      const k = key(q); if (have.has(k) || job.index.has(k)) continue
      if (q.h && q.t !== 't' && q.y < y1 - 1 && !world.isSolid(world.at(bot, q.x, q.y, q.z))) continue // (a hole is its top cell now - an older scan's deeper open cells are dropped; audit)
      if (q.t === 't') { if (world.isAirish(world.at(bot, q.x, y1, q.z)) && !have.has(`${q.x},${y1 - 1},${q.z}`)) torches.push({ x: q.x, y: q.y, z: q.z }); else continue } else add.push({ x: q.x, y: q.y, z: q.z, hole: !!q.h, soil: q.t === 'd' }) // (a torch only while the floor over it is still open - as the scan's own rule; audit)
      have.add(k)
    } }
  mem.update(m => { { const kept = new Set((m.buildPlaces || []).filter(p => p.origin).map(placeKey).concat(fndKey())); m.foundationCells = Object.fromEntries(Object.entries(m.foundationCells || {}).filter(([k]) => kept.has(k))) }  m.foundationCells[fndKey()] = add.map(p => ({ x: p.x, y: p.y, z: p.z, t: p.soil ? 'd' : 'c', h: p.hole ? 1 : 0 })).concat(torches.map(p => ({ x: p.x, y: p.y, z: p.z, t: 't' }))) })
  for (const p of add) {
    const cell = { x: p.x, y: p.y, z: p.z, name: 'cobblestone', props: {}, foundation: true, hole: !!p.hole, want: null, item: 'cobblestone', alt: FOUNDATION_BLOCKS, prefer: ['cobblestone', 'dirt'], itemAlt: FILLER_ITEMS }
    if (p.soil) Object.assign(cell, { name: 'dirt', item: 'dirt', alt: /^(dirt|grass_block|coarse_dirt|rooted_dirt)$/, prefer: ['dirt'], itemAlt: /^dirt$/, soilFor: true })
    job.cells.push(cell); job.index.set(key(cell), cell)
  }
  // (a support of ours standing in a foundation cell does the foundation's work now: off the scaffold ledger, so no teardown
  //  takes it; and said - the count of cells standing already, which the scan read through as air; audit 2026-09-28)
  const standing = add.filter(p => ledger.has(key(p)) && world.isSolid(world.at(bot, p.x, p.y, p.z)))
  if (standing.length) { const sk = new Set(standing.map(key)); mem.update(m => { m.scaffold = (m.scaffold || []).filter(q => !sk.has(key(q))) }) }
  const md = world.data(bot)
  for (const p of torches) {
    const cell = Object.assign(describe({ x: p.x, y: p.y, z: p.z, name: 'torch', props: {} }, md), { foundation: true }) // (stands on the ground under it)
    job.cells.push(cell); job.index.set(key(cell), cell)
  }
  job.foundation = { cells: add.length, torches: torches.length, outside, court } // (the flood's open ground: where a rim cell's stand may be)
  statusGen++
  // (headed by what is LEFT - the number status reports: the cells added count our supports standing in them as well)
  if (add.length || cols.length) log('build', `foundation: ${add.filter(p => !world.isSolid(world.at(bot, p.x, p.y, p.z))).length} blocks left of ${add.length}${standing.length ? ` (${standing.length} of them our supports already standing)` : ''} - a wall under the rim of the base where it stands over a drop (${new Set(add.map(p => p.x + ',' + p.z)).size} of ${cols.length} columns over the drop) - laid first${torches.length ? `, ${torches.length} torch${torches.length > 1 ? 'es' : ''} in the hollow under the floor` : ''}`)
  return true
}
// NEVER WALL MYSELF IN: a cell placed while the body stands inside the footprint must leave it a way out - a walk (steps
// up of one, drops of SAFE_DROP at most, the cell counted solid) to a column outside the footprint, or to open sky over a
// cell that is not the build's own (a tower may rise there). Walled in at floor level at dusk, the bed out of reach, the
// night ladder sent the bot on a 43b walk in the dark and it died (2026-09-28); sealed in the hollow under the floor it
// stood 5 minutes. A region bigger than 300 cells is no trap. True: this cell would seal us in - it waits.
function wallsMeIn (bot, c, from = null) {
  if (!job) return false
  // (only a cell that CLOSES the way out seals us: sealed with it and open without it. Sealed either way - a room already
  //  closed - it is no reason to hold that cell back)
  // (BY WALKING, doors crossed: the box's edge reached on foot, or a region too big to be a room. wayOut's open sky is the
  //  escape's tower, never the builder's way out - judged by it, a room's last openings went in round the bot, its door's
  //  far side had no stand yet, and the night came with the bot sealed in, digging out a finished log, 2026-10-07)
  // (BODY FIRST: the region without c is kept for this cell of mine until a block in the box changes (statusGen) - its cells
  //  are the way out it found (best-first toward the edge: rooms.exitReach); c off that way closes nothing of mine, answered
  //  at once; only a c on or beside it costs the second search. Capped at 700: past that, no room. Two fresh 1500-cell
  //  searches a cell blocked the body 50-150ms; audit)
  watchStatus(bot)
  const rw = roomWorld(bot); const f = from || world.standCell(bot) // (the planner's start: on a lantern, the cell over the floored feet)
  const mk = `${f.x},${f.y},${f.z}|${statusGen}`
  if (!wallMemo || wallMemo.key !== mk) { const r = rooms.exitReach(rw, job.box, f, { cap: WALL_CAP }); wallMemo = { key: mk, out: r.out, seen: r.seen } }
  if (!wallMemo.out) return false // (closed already without c: c is no reason to hold)
  const near = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1], [0, -2, 0], [0, -3, 0]].some(([dx, dy, dz]) => wallMemo.seen.has(`${c.x + dx},${c.y + dy},${c.z + dz}`))
  if (!near) return false
  const isC = (x, y, z) => x === c.x && y === c.y && z === c.z
  return !rooms.exitReach(rw, job.box, f, { isC, cap: WALL_CAP }).out // (a c beside the way out found: is there another)
}
const WALL_CAP = 700
let wallMemo = null
// A walk from `from` (the feet) reaches a way out of the footprint - a column outside it, or open sky over a cell not the
// build's own - with the cell counted solid (withC) or not. Outside the footprint: out already.
// wayOutPoint: where the walk found its way out - a cell outside the footprint, or the cell under open sky a tower rises
// from (the planner never plans that tower: escapeUp walks here first and climbs; audit 2026-09-29)
// The edge of a door's cell its panel stands on - closed: opposite its facing; open: turned to the hinge's side (vanilla's
// DoorBlock shapes). The lower half carries facing, hinge and open.
// (the door panel and the edge names live in rooms.js with the step model - one copy)
function doorPanel (door) { return rooms.doorPanel(door) }
function edgeOf (dx, dz) { return rooms.edgeOf(dx, dz) }
// THE WALK'S STEP MODEL - one copy for the way-out search and the stand's reach: what a body standing at p may step to next
// (walk only: no dig, no place). isC: a cell taken as solid (wayOut's candidate block).
// (a door or a fence gate is a way through - the bot crosses them; counted solid, a room behind a door read as sealed and
//  every cell placed from inside it was held back, 2026-09-29)
// (and an OPEN trapdoor - an edge, not a wall: the planner's rule (move.js panel edges). Counted solid, the room behind the
//  castle's inner trapdoors read as sealed and the escape dug out a trapdoor of the build, 2026-09-29)
// THE WALK'S STEP MODEL - rooms.js, the one copy (the way-out search, the stands' regions, the room rule), over the
// live world
function roomWorld (bot) { return { thinFloor: world.thinFloor, floorTop: (x, y, z) => y + world.floorTop(world.at(bot, x, y, z)), at: (x, y, z) => world.at(bot, x, y, z), isAirish: world.isAirish, bodyPassable: world.bodyPassable, isOpenTrapdoor: world.isOpenTrapdoor, isSolid: world.isSolid, standable: (x, y, z) => world.standable(bot, x, y, z), plateEdge: world.plateEdge, SAFE_DROP: world.SAFE_DROP } }
function walkModel (bot, isC = () => false) { return rooms.walkModel(roomWorld(bot), isC) }
// THE WALK MODEL WITH SOME CELLS TAKEN OUT (open: a Set of keys, read as air): the steps there would be once they are dug -
//  the escape asks it of the pair it would open before opening any (a plate edge in the body's own column, the head room of
//  a step up: two finished cells broken beside two open trapdoors whose panels shut that very side, 2026-10-07 18:50)
function walkModelOver (bot, open) {
  const air = require('prismarine-block')(bot.registry).fromProperties('air', {}, 0)
  const fake = { registry: bot.registry, blockAt: v => { const x = Math.floor(v.x); const y = Math.floor(v.y); const z = Math.floor(v.z); if (open.has(x + ',' + y + ',' + z)) return Object.assign(Object.create(air), { position: new Vec3(x, y, z) }); return bot.blockAt(v) } }
  return rooms.walkModel(roomWorld(fake), () => false)
}
// A STAND'S REGION: whether the walk-only region round a cell gets out of the build (the box's edge, or a sky column a
// tower may climb) - the same search as wayOut, from the stand. A stand whose region is closed off inside the build is in
// one of its compartments: reachable only from inside it (a stand no walk gets to is no stand: 0 of 6 placed, three stands
// in the castle's closed compartments, 155s, 2026-09-29; audit). A search from the BOT ran over the whole outdoors (over
// 2000 cells, 233ms, no answer) - a region is small, and its verdict is every one of its cells' (memo: key -> region)
let lastExit = null
function wayOutPoint (bot, from = null) { lastExit = null; return wayOut(bot, { x: NaN, y: NaN, z: NaN }, from, false) ? lastExit : null }
// (open: cells read as dug - a Set of keys, walkModelOver's: would there be a way out with them gone; audit 130)
function wayOut (bot, c, from = null, withC = true, open = null) {
  if (!job) return true
  const b0 = job.box; const f = from ? { x: from.x, y: from.y, z: from.z } : world.standCell(bot)
  const inBox = p => p.x >= b0.x1 && p.x <= b0.x2 && p.z >= b0.z1 && p.z <= b0.z2
  if (!inBox(f)) return true
  const isC = (x, y, z) => withC && x === c.x && y === c.y && z === c.z
  const W = open ? walkModelOver(bot, open) : walkModel(bot, isC)
  const seen = new Set([key(f)]); const q = [{ x: f.x, y: f.y, z: f.z }]
  while (q.length) {
    if (seen.size > 300) return true // (a region this big is no trap)
    const p = q.shift()
    if (!inBox(p)) { lastExit = p; return true }
    // (open sky is out only where a tower may rise: below the floor a column with a cell of the build over it is the
    //  climb's "no tower - a cell of the build", and read as a way out it kept the wall-opening escape from running -
    //  the south rim's trench, walk and climb failing in turn, 2026-09-29)
    if (!job.index.has(key(p)) && world.openSky(bot, p) && !isC(p.x, p.y, p.z)) { let clear = true; for (let y = p.y + 2; y < p.y + 22; y++) if (isC(p.x, y, p.z)) clear = false; for (let y = p.y + 1; y <= b0.y2; y++) { const q = job.index.get(`${p.x},${y},${p.z}`); if (q && !q.clear && !(q.foundation && q.name === 'cobblestone')) clear = false } /* (a filler foundation cell a tower may rise through: the protector's rule) (at ANY height, not only under the floor: a sky column through the layer's unbuilt cells read as an exit the tower may never take - the crawlspace under the floor was "a way out" to the search through eleven give-ups, 2026-09-29; audit) */ if (clear) { lastExit = p; return true } }
    for (const n of W.next(p)) { const k = key(n); if (!seen.has(k)) { seen.add(k); q.push(n) } }
  }
  return false
}
// A foundation cell sealed in under the base already built is dropped, not rested: it is no part of the blueprint, nothing
// can reach it again, and a rest would retry it for ever (the build could never read done; audit 2026-09-28). A cell
// merely out of reach rests like any other.
function fndKey () { return `${job.name}@${job.origin.x},${job.origin.y},${job.origin.z}` } // (a job's name and where it stands)
function dropFoundation (bot, c, why) {
  job.cells = job.cells.filter(q => q !== c); job.index.delete(key(c)); cellFails.delete(key(c)); statusGen++
  mem.update(m => { const l = m.foundationCells && m.foundationCells[fndKey()]; if (l) m.foundationCells[fndKey()] = l.filter(q => !(q.x === c.x && q.y === c.y && q.z === c.z)) }) // (dropped for good: off the remembered list)
  if (job.foundation) job.foundation.dropped = (job.foundation.dropped || 0) + 1
  // (a torch dropped is a hollow left dark under the work - said as such, never lost in the foundation's own drops)
  log('build', c.name === 'torch' ? `hollow at ${move.fmt(c)} left unlit - ${why}` : `foundation cell at ${move.fmt(c)} dropped - ${why}`)
}
// The stand beside `c` (feet within 3 across, four below to one above - the reach rule drops what is too far; two below never saw the ground under the market stalls' eaves, 3-4 up, and they waited "in a closed compartment" for good, 2026-10-03) from which the most ready cells are in reach: clear
// to stand in, no cell of the job at its feet or head, never on a lip, and `c` itself in reach. {x,y,z,n} or null.
const EYE = 1.62; const REACH = 4.2
// (a stand on a floor over a block high - a fence, a wall, a closed gate - has the body's head in the cell two up: never a cell
//  of the build there either, as at the feet and the head; world.floorTop)
function highHead (bot, p) { return world.floorTop(world.at(bot, p.x, p.y - 1, p.z)) > 1.01 && job.index.has(key({ x: p.x, y: p.y + 2, z: p.z })) }
// Every cell a body could stand at to place c - clusterStand's own candidates (standable, within reach, no cell of the build
// at the feet or head): the room rule asks whether all of them lie inside a room
function standsOf (bot, c) {
  const eyeM = new Map(); const eyeOf = p => { const k = key(p); let v = eyeM.get(k); if (v === undefined) { v = world.eyesAt(bot, p); eyeM.set(k, v) } return v } // (one floor read a stand; every height the eye can be at on it - world.eyesAt)
  const within = (p, q) => { const dx = q.x - p.x; const dz = q.z - p.z; const h = dx * dx + dz * dz; return eyeOf(p).every(e => { const dy = q.y + 0.5 - e; return h + dy * dy <= REACH * REACH }) }
  const out = []
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -4; dy <= 1; dy++) {
    const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
    if (!within(p, c) || job.index.has(key(p)) || job.index.has(key({ x: p.x, y: p.y + 1, z: p.z })) || highHead(bot, p) || !world.standable(bot, p.x, p.y, p.z) || !holdsStill(bot, p)) continue
    out.push(p)
  }
  return out
}
function clusterStand (bot, c, ready, bad = new Set(), reachOf = null) {
  const near = ready.filter(q => Math.abs(q.x - c.x) <= 8 && Math.abs(q.z - c.z) <= 8 && Math.abs(q.y - c.y) <= 6)
  // (a cell counts for a stand only if it has a face to click on the stand's side - within 4.2 through a wall is no reach:
  //  each cell's usable faces, once; audit 2026-09-28)
  const normals = new Map(near.map(q => [q, plansFor(q).filter(pl => refOk(bot, q, pl)).map(pl => pl.off.map(v => -v))]))
  const faces = (p, q) => (normals.get(q) || []).some(nv => (p.x - q.x) * nv[0] + (p.y + 1 - q.y) * nv[1] + (p.z - q.z) * nv[2] > 0)
  const me = bot.entity.position
  const eyeM = new Map(); const eyeOf = p => { const k = key(p); let v = eyeM.get(k); if (v === undefined) { v = world.eyesAt(bot, p); eyeM.set(k, v) } return v } // (one floor read a stand; every height the eye can be at on it - world.eyesAt)
  const within = (p, q) => { const dx = q.x - p.x; const dz = q.z - p.z; const h = dx * dx + dz * dz; return eyeOf(p).every(e => { const dy = q.y + 0.5 - e; return h + dy * dy <= REACH * REACH }) }
  let best = null; const cands = []; const byRoute = reachFromHere(bot)
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -4; dy <= 1; dy++) {
    const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
    if (bad.has(key(p)) || !within(p, c) || job.index.has(key(p)) || job.index.has(key({ x: p.x, y: p.y + 1, z: p.z })) || highHead(bot, p) || !world.standable(bot, p.x, p.y, p.z) || !holdsStill(bot, p)) continue
    // (never under the build's floor - move.underFloorAt: the eviction sends the bot home from it; the open slope inside the
    //  box below the base is the castle's own way to its gate, not the hollow)
    if (move.underFloorAt(p)) continue
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ax, az]) => world.dropAt(bot, p.x + ax + 0.5, p.y, p.z + az + 0.5) > world.SAFE_DROP)) continue
    let n = 0; for (const q of near) if (within(p, q) && faces(p, q)) n++
    // (the route's length when the search began where I stand - else the straight line: standWalk)
    const dep = byRoute ? reach.depth.get(key(p)) : null
    const d = dep != null ? dep : world.dist3(p, me)
    // (a stand the bot can walk to first, whatever it serves: an unreachable one is tried only when no other stands; reach
    //  null = unknown, no preference)
    const inR = !reachOf || reachOf(p) ? 1 : 0
    cands.push({ x: p.x, y: p.y, z: p.z, n, d, inR, dep: dep != null ? dep : null })
  }
  // (THE STAND THAT SERVES THE MOST - among those about as near by the route as the nearest: one that serves a cell more a
  //  floor down, 100 cells round by the stairs, is a 30s walk for it. Twelve cells of slack: a stand a few steps along)
  let depMin = Infinity; for (const q of cands) if (q.inR && q.dep != null && q.dep < depMin) depMin = q.dep
  for (const q of cands) {
    if (q.inR && q.dep != null && q.dep > depMin + 12) continue
    if (!best || q.inR > best.inR || (q.inR === best.inR && (q.n > best.n || (q.n === best.n && q.d < best.d)))) best = q
  }
  if (best && reachOf && !best.inR) {
    // (every stand out of walking reach and HIGH - a roof's own top, 3+ over where the bot walks: no room to wait for a way
    //  into; the cell goes its own way - the look-at walk, the pillar. Held as "a closed compartment", the market stalls'
    //  upper roofs at y70 waited for good, the ground at y65, 2026-10-03. A closed room's stands stand at its floor)
    // (and UNCOVERED - nothing of the build over it, open sky: a raised room's floor has its ceiling over it, built or to come,
    //  and waits for its way in as before; audit)
    const covered = () => { for (let y = best.y + 2; y <= job.box.y2; y++) if (job.index.has(key({ x: best.x, y, z: best.z }))) return true; return !world.openSky(bot, new Vec3(best.x, best.y, best.z)) }
    if (best.y - Math.floor(me.y + 0.01) >= 3 && !covered()) return null
    best.out = true
  }
  return best
}

// A hollow's torch goes in FROM ABOVE, through the floor not built over it yet: a stand on the base floor already laid, the
// torch's cell within reach below - the hollow never entered (its stands inside were the trap; audit 2026-09-28). The floor
// cell over the torch open is the sight line; once it is built the torch has no way in and is dropped (placeCell).
function torchStand (bot, c) {
  const y1 = job.box.y1
  if (!world.isAirish(world.at(bot, c.x, y1, c.z))) return null
  const me = bot.entity.position; let best = null; let bd = Infinity
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    const p = { x: c.x + dx, y: y1 + 1, z: c.z + dz }
    if (!world.isSolid(world.at(bot, p.x, y1, p.z)) || !world.standable(bot, p.x, p.y, p.z)) continue
    if (job.index.has(key(p)) && cellDone(bot, job.index.get(key(p))) !== true) continue // (a cell still to build: not a stand)
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ax, az]) => world.dropAt(bot, p.x + ax + 0.5, p.y, p.z + az + 0.5) > world.SAFE_DROP && !(p.x + ax === c.x && p.z + az === c.z))) continue
    if (world.dist3({ x: p.x + 0.5, y: p.y + 1.62, z: p.z + 0.5 }, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) > 4.4) continue
    const d = world.dist3(p, me)
    if (d < bd) { bd = d; best = p }
  }
  return best
}

// Where to stand for a foundation cell: OUTSIDE the footprint (no cell of the base over the column - never in the hollow
// the rim closes), feet within 2 across of it, four below to two above, clear to stand in, never a cell of the job,
// within reach of the cell; the nearest to the body.
function foundationStand (bot, c) {
  if (c.name === 'torch') return torchStand(bot, c)
  const me = bot.entity.position; let best = null; let bd = Infinity
  // (a HOLE in the floor - the column under a sign, a torch, an open trapdoor: filled from the room beside it, placed down
  //  into it. One wide, it walls nothing in)
  if (c.hole) {
    const whole = reachCurrent(bot) && !reach.capped; const tw = whole && reach.twoWay && backToStart(bot) ? reach.twoWay : null
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -1; dy <= 3; dy++) {
      if (!dx && !dz) continue
      const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
      // (never one the walk has no way back from: the hollow under the hole itself, shut by the block that fills it; and a cell of the walk that is no plain floor
      //  serves as well - an open trapdoor's beside the ladder's door, the only one in reach of that hole - but a doorway, whose door shuts behind the body)
      const walked = whole && reach.cells.has(key(p)); if (walked && tw && !tw.has(key(p))) continue
      if (!world.standable(bot, p.x, p.y, p.z) && !(walked && holdsStill(bot, p) && !/_door$/.test((world.at(bot, p.x, p.y, p.z) || {}).name || ''))) continue
      if (world.dist3({ x: p.x + 0.5, y: p.y + 1.6, z: p.z + 0.5 }, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) > 4.2) continue
      const d = world.dist3(p, me) + (canWalkTo(bot, p) ? 0 : 1000) // (one the walk search reaches first - below)
      if (d < bd) { bd = d; best = p }
    }
    if (best) return best // (a deep column's lower cells are out of reach from the room: the passes below, from the hollow; audit)
  }
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -4; dy <= 2; dy++) {
    if (c.noOutside) break // (its outside stand was missed: the inside pass below)
    if (!dx && !dz) continue
    const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
    if (job.index.has(`${p.x},${job.box.y1},${p.z}`) || move.underFloorAt(p)) continue // (under the base: inside - and by the walk search's own reading, the layer over the base too: under a bush at y120 with nothing at y119 the nearest stand was one no search ever enters, picked every time, and a hole in the rim's wall stayed open, 2026-12-24 01:56; audit)
    // (on the OPEN ground round the build - the rim's own flood from the ring round the box: a courtyard walled in by the
    //  base is not in it (its stands went through the castle's doors, 17s a try, 2026-09-28), but the ground outside that
    //  reaches in under the rim is - "outside the box" left 21 rim cells a step with no stand at all)
    const open = job.foundation && job.foundation.outside
    const inBox = p.x >= job.box.x1 && p.x <= job.box.x2 && p.z >= job.box.z1 && p.z <= job.box.z2
    if (inBox && !(open && open.has(`${p.x},${p.z}`))) continue
    if (job.index.has(key(p)) || job.index.has(key({ x: p.x, y: p.y + 1, z: p.z })) || !world.standable(bot, p.x, p.y, p.z)) continue
    // (never on a lip: a trench's outer edge or a ledge of the slope beside a drop that hurts - audit, the falls' posture)
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([ax, az]) => world.dropAt(bot, p.x + ax + 0.5, p.y, p.z + az + 0.5) > world.SAFE_DROP)) continue
    if (world.dist3({ x: p.x + 0.5, y: p.y + 1.6, z: p.z + 0.5 }, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) > 4.2) continue
    const d = world.dist3(p, me) + (canWalkTo(bot, p) ? 0 : 1000) // (one the walk search reaches first, whatever the straight line says)
    if (d < bd) { bd = d; best = p }
  }
  if (best) return best
  // (the hollow is DARK and closed: a spawner. Never in with a hostile down there - every one the world holds, seen or not -
  //  and an unlit region only by day at full health; a lit one - a foundation torch within 12 - is the one to prefer; audit)
  const hostileIn = Object.values(bot.entities).some(e => e && e.position && reflex.HOSTILE.has(e.name) && e.position.y <= job.box.y1 + 1 && world.dist3(e.position, c) < 12)
  if (hostileIn) { c.noOutside = false; return null }
  // (from the hollow only when already IN it: sent in from the floor above - through the castle's doors, down its holes -
  //  the walk failed round after round, the bot ended stuck under the floor every other step, 2026-09-29. The holes are
  //  being filled; the hollow is the rim's inside, not a way to it)
  { const f = world.feetPos(bot); if (!move.underFloorAt(f)) { c.noOutside = false; return null } } // (IN it - move.underFloorAt)
  const lit = job.cells.some(q => q.foundation && q.name === 'torch' && world.dist3(q, c) <= 12 && cellDone(bot, q) === true)
  if (!lit && !(world.phase(bot) === "day" && bot.health >= 20)) { c.noOutside = false; return null }
  // FROM INSIDE THE HOLLOW when no outside stand will do - the rim's trench stands sat behind drops the walk would not take,
  // and 75 rim cells waited for days while the bot fell off the edge they would close (2026-09-29). Safe by wallsMeIn's own
  // rule, asked from the stand: with this cell in, a walk from there must still find a way out (audit route 2)
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -3; dy <= 1; dy++) {
    if (!dx && !dz) continue
    const p = { x: c.x + dx, y: c.y + dy, z: c.z + dz }
    if (!job.index.has(`${p.x},${job.box.y1},${p.z}`)) continue // (inside: under the base only)
    if (job.index.has(key(p)) || job.index.has(key({ x: p.x, y: p.y + 1, z: p.z })) || !world.standable(bot, p.x, p.y, p.z)) continue
    if (world.dist3({ x: p.x + 0.5, y: p.y + 1.6, z: p.z + 0.5 }, { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }) > 4.2) continue
    if (!wayOut(bot, c, p, true)) continue // (from there, with the cell in, a way out must stay)
    const d = world.dist3(p, me)
    if (d < bd) { bd = d; best = p }
  }
  if (best) log('build', `${c.name} at ${move.fmt(c)}: no stand outside - from inside the hollow at ${move.fmt(best)} (a way out stays)`)
  else if (c.noOutside) c.noOutside = false // (no safe inside stand either: the outside one again next time)
  return best
}
function sealedIn (bot, c) { return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].every(([dx, dy, dz]) => world.isSolid(world.at(bot, c.x + dx, c.y + dy, c.z + dz))) }
function snapName (x, y, z) {
  if (!site) return undefined
  const r = site.region
  if (x < r.x1 || x > r.x2 || y < r.y1 || y > r.y2 || z < r.z1 || z > r.z2) return undefined
  return site.palette[site.layers[y - r.y1].charCodeAt((z - r.z1) * (r.x2 - r.x1 + 1) + (x - r.x1)) - 48]
}
// open before the work: nothing solid there (air, plants, water), or a tree - the site work took those away
function wasOpen (bot, name) {
  if (name == null) return false
  const b = world.data(bot).blocksByName[name]
  return !b || b.boundingBox !== 'block' || world.LEAF_RE.test(name) || world.LOG_RE.test(name) || world.WATER_RE.test(name) || world.LAVA_RE.test(name)
}
// ground before the work: solid natural earth/rock (not a tree)
function wasGround (bot, name) {
  if (name == null) return false
  const b = world.data(bot).blocksByName[name]
  return !!b && b.boundingBox === 'block' && world.NATURAL_RE.test(name) && !world.LEAF_RE.test(name) && !world.LOG_RE.test(name)
}
// Places that belong to someone else's work and are never scaffold or holes: the base (hut, furniture), the
// farm plot, any other build's cells, the mine's stairs.
function othersWork (p, { mine = true } = {}) {
  const z = move.inZone(p, 1)
  if (z && z.label === 'base') return true
  for (const [, j] of extraJobs) if (j.index.has(key(p)) || (j.box && !(j.built && job && within(job.box, p)) && p.x >= j.box.x1 - 1 && p.x <= j.box.x2 + 1 && p.z >= j.box.z1 - 1 && p.z <= j.box.z2 + 1 && p.y >= j.box.y1 - 2 && p.y <= j.box.y2 + 1)) return true
  const m = mem.get()
  const f = m.farm && m.farm.water
  if (f && Math.abs(p.x - f.x) <= 5 && Math.abs(p.z - f.z) <= 5 && p.y >= f.y - 1 && p.y <= f.y + 2) return true
  // (every level's stairs and face: mining.mineBox, the mine's one extent)
  const bx = mine && require('./mining').mineBox(m.mine)
  if (bx && p.x >= bx.x1 - 2 && p.x <= bx.x2 + 2 && p.z >= bx.z1 - 2 && p.z <= bx.z2 + 2 && p.y >= bx.y1 - 1 && p.y <= bx.y2 + 3) return true
  return false
}
// Scaffold = in the region, not a cell of the build, not someone else's work, where the site was open, and
// now a block the bot stands on / props with (filler) or anything crafted. Natural terrain that was there is
// never touched; a filler block where there was ground is ground given back (a filled hole), not scaffold.
function isStray (bot, x, y, z, k = kindAt(bot, x, y, z)) {
  if (!k) return false
  const n = k.name
  if (/air$/.test(n) || world.WATER_RE.test(n) || world.LAVA_RE.test(n) || FURNITURE_RE.test(n)) return false
  if (!(STRAY_RE.test(n) || (!world.NATURAL_RE.test(n) && k.boundingBox === 'block'))) return false
  // (IN A FINISHED BUILD WHAT IS NO FILLER IS SOMEBODY'S: a wall of planks, a window put in later would have been taken down at the next round. Handed over the day its list was written - oddCells)
  const handed = (mem.get().oddCells || {})[fndKey()]; if (handed && !STRAY_RE.test(n)) return false
  const p = { x, y, z }
  if (handed) { const mine = (mem.get().ownFill || {})[fndKey()]; if (!seeding && !(mine && mine[key(p)])) return false } // (and filler only what I set down myself: a path of cobblestone somebody lays in the court is theirs)
  if (job.index.has(key(p)) || grassway.holds(key(p))) return false
  const was = snapName(x, y, z)
  return was !== n && wasOpen(bot, was) && !othersWork(p)
}
// One cell of the site's stray scaffold (the snapshot diff, within its region): the escape's word for "ours" on the rim
function strayAt (bot, p) {
  if (!job || !site || !p) return false
  const r = site.region
  if (p.x < r.x1 || p.x > r.x2 || p.y < r.y1 || p.y > r.y2 || p.z < r.z1 || p.z > r.z2) return false
  return isStray(bot, p.x, p.y, p.z)
}
// WHAT THE WORK LEFT INSIDE THE WALLS, once every cell stands: a torch or a table to work by, a water source nobody drew, rock laid where the ground was earth. The blueprint has nothing there and the
//  counts looked at its cells and at filler in the air alone: a castle "complete" had a spring running out of its west gate and 41 patches of granite and cobblestone in its courts, 2026-12-25
let allStands = null // (the job it was said of: another build's word is none for this one) // (survey's: before that a torch is the builder's light and a table its bench)
const ODD_ROCK_RE = /^(cobblestone|granite|andesite|diorite|cobbled_deepslate|tuff)$/; const EARTH_RE = /^(dirt|grass_block|coarse_dirt|podzol)$/
const isSourceAt = (bot, x, y, z) => { const b = world.at(bot, x, y, z); return !!b && b.name === 'water' && String((b.getProperties() || {}).level) === '0' }
function oddKind (bot, x, y, z, k) {
  if (!k || job.index.has(key({ x, y, z })) || grassway.holds(key({ x, y, z })) || othersWork({ x, y, z }, { mine: false })) return null
  const was = snapName(x, y, z); if (was === undefined) return null
  // (a torch or a table is left: nothing says it is the bot's, and somebody hung a banner in here as well)
  if (k.name === 'water') return !world.WATER_RE.test(was) && isSourceAt(bot, x, y, z) ? 'scoop' : null
  if (y === job.box.y1 && ODD_ROCK_RE.test(k.name) && EARTH_RE.test(was)) { const up = world.at(bot, x, y + 1, z); return up && /air$/.test(up.name) ? 'swap' : null }
  return null
}
// THE GROUND THE WORK LEFT HANGING: earth and rock of the site as it was, joined to the ground then and to none now - the cells of the build were dug out of a hillside, what stood over and between them
//  stayed in the air against its walls: 31 blocks round a tower, on no list, 2026-12-25. Inside the box (outside it, dug away, it would be a hole to fill). A whole piece or none of it: left where any of it
//  lies on the build, carries something of it or of somebody else, or touches what is neither ground, plant nor the build
const LAND_RE = /^(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|clay|gravel|sand|red_sand|sandstone|stone|granite|diorite|andesite|tuff|deepslate|calcite|moss_block|.*_ore)$/
const sameLand = (was, now) => LAND_RE.test(was || '') && (was === now || (EARTH_RE.test(was) && EARTH_RE.test(now || ''))) // (earth goes green and brown again by itself)
const SIDES6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
// what a piece may touch and still be let go: nothing, a plant, leaves, its own kind of ground. (Never water: taken away it runs out over the build; audit)
const looseBy = (bot, n) => { const b = world.data(bot).blocksByName[n]; return /air$/.test(n) || LAND_RE.test(n) || world.LEAF_RE.test(n) || (!!b && !world.WATER_RE.test(n) && b.boundingBox !== 'block' && world.NATURAL_RE.test(n)) }
// (and a cell of the build beside it: not a well it is the wall of, nor what would fall or come off with it - sand, a door, a rail, a carpet; audit)
function cellLeans (bot, kq, b) {
  const c = job.index.get(kq); if (c.pour) return true
  if (b !== 1 || c.clear) return false
  const d = world.data(bot).blocksByName[c.name]; return world.FALLING_RE.test(c.name) || GRAVITY_RE.test(c.name) || /_door$|_carpet$|rail$|_bed$|_pressure_plate$/.test(c.name) || !d || d.boundingBox !== 'block'
}
function leftHanging (bot) {
  if (!job || !site) return []
  const r = site.region; const bx = job.box
  const inside = (x, y, z) => x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2 && z >= r.z1 && z <= r.z2
  const now = new Map(); const nameNow = (x, y, z) => { const k = key({ x, y, z }); let n = now.get(k); if (n === undefined) { const kd = kindAt(bot, x, y, z); n = kd ? kd.name : null; now.set(k, n) } return n }
  // the ground is what joins the region's floor or its sides
  const joined = is => {
    const seen = new Set(); const q = []
    const add = (x, y, z) => { if (!inside(x, y, z)) return; const k = key({ x, y, z }); if (seen.has(k) || !is(x, y, z)) return; seen.add(k); q.push([x, y, z]) }
    for (let z = r.z1; z <= r.z2; z++) for (let x = r.x1; x <= r.x2; x++) { add(x, r.y1, z); if (x === r.x1 || x === r.x2 || z === r.z1 || z === r.z2) for (let y = r.y1 + 1; y <= r.y2; y++) add(x, y, z) }
    while (q.length) { const [x, y, z] = q.pop(); for (const [a, b, c] of SIDES6) add(x + a, y + b, z + c) }
    return seen
  }
  const land = (x, y, z) => !job.index.has(key({ x, y, z })) && sameLand(snapName(x, y, z), nameNow(x, y, z))
  const then = joined((x, y, z) => LAND_RE.test(snapName(x, y, z) || '')); const still = joined((x, y, z) => !job.index.has(key({ x, y, z })) && LAND_RE.test(nameNow(x, y, z) || ''))
  const held = new Set(job.cells.filter(c => c.sup).map(c => key(c.sup)))
  const out = []; const done = new Set()
  for (const k0 of then) {
    if (still.has(k0) || done.has(k0)) continue
    const p0 = k0.split(',').map(Number); if (!land(...p0)) continue
    const piece = [p0]; done.add(k0); let ok = true
    for (let i = 0; i < piece.length; i++) {
      const [x, y, z] = piece[i]; const k = key({ x, y, z })
      if (x < bx.x1 || x > bx.x2 || z < bx.z1 || z > bx.z2 || y < bx.y1 || held.has(k) || grassway.holds(k) || othersWork({ x, y, z }, { mine: false })) ok = false
      for (const [a, b, c] of SIDES6) {
        const q = [x + a, y + b, z + c]; const kq = key({ x: q[0], y: q[1], z: q[2] }); if (done.has(kq)) continue
        const n = nameNow(...q); if (n === null) return null // (not loaded: no word on any of it)
        if (job.index.has(kq)) { if ((b === -1 && !wasOpen(bot, n)) || cellLeans(bot, kq, b)) ok = false; continue } // (it lies on the build)
        if (land(...q)) { done.add(kq); piece.push(q); continue }
        if (!looseBy(bot, n)) ok = false
      }
    }
    if (ok) for (const [x, y, z] of piece) out.push({ x, y, z })
  }
  return out
}
// (one of them, still as it was written down, and nothing set on it or against it since)
// the ground of a build that stood whole once (its list of leavings is written that day)
const handedOver = () => !!job && !!(mem.get().oddCells || {})[fndKey()]
const siteGround = b => !!b && GROUND_RE.test(b.name)
function isHanging (bot, p) {
  const l = (mem.get().oddCells || {})[fndKey()]; if (!l || l[key(p)] !== 'hang' || job.index.has(key(p))) return false
  const n = kindAt(bot, p.x, p.y, p.z); if (!n || !sameLand(snapName(p.x, p.y, p.z), n.name)) return false
  return SIDES6.every(([a, b, c]) => { const q = { x: p.x + a, y: p.y + b, z: p.z + c }; if (job.index.has(key(q))) return true; const k = kindAt(bot, q.x, q.y, q.z); return !!k && looseBy(bot, k.name) })
}
// (WRITTEN DOWN ONCE, the first time every cell stands, and never looked for again: what comes to stand in a finished build after that - a torch, a table - is somebody's who lives there)
function oddCells (bot) {
  const l = (mem.get().oddCells || {})[fndKey()]; if (l) { seedOwnFill(bot); pruneOwnFill(bot) } if (l || allStands !== fndKey() || !site) return l || {}
  const cells = {}; const bx = job.box
  for (let y = bx.y1; y <= bx.y2; y++) for (let z = bx.z1; z <= bx.z2; z++) for (let x = bx.x1; x <= bx.x2; x++) { const kd = kindAt(bot, x, y, z); if (!kd) return {}; const odd = oddKind(bot, x, y, z, kd); if (odd) cells[`${x},${y},${z}`] = odd }
  const hang = leftHanging(bot); if (!hang) return {}
  for (const p of hang) cells[key(p)] = 'hang'
  mem.update(m => { (m.oddCells = m.oddCells || {})[fndKey()] = cells })
  seedOwnFill(bot)
  const n = Object.keys(cells); if (n.length) log('build', `${n.length} cells inside the ${job.name} hold what the work left there (${['scoop', 'swap', 'hang'].map(w => `${w} ${n.filter(q => cells[q] === w).length}`).join(', ')}): ${n.slice(0, 6).join(' ')}${n.length > 6 ? ' ...' : ''}`)
  return cells
}
// WHAT I SET DOWN IN A FINISHED BUILD, by the packet that places it (craters.install): from the day it is handed over only that is scaffold of mine. Begun with what stands as scaffold that day
let seeding = false
function seedOwnFill (bot) { if (!site || (mem.get().ownFill || {})[fndKey()]) return; const cells = {}; seeding = true; try { const r = site.region; for (let y = r.y1; y <= r.y2; y++) for (let z = r.z1; z <= r.z2; z++) for (let x = r.x1; x <= r.x2; x++) if (isStray(bot, x, y, z)) cells[`${x},${y},${z}`] = 1 } finally { seeding = false } mem.update(m => { (m.ownFill = m.ownFill || {})[fndKey()] = cells }) }
// (WRITTEN DOWN WHEN THE BLOCK IS THERE, not at the click: a door opened with cobblestone in hand sends the same packet, and the cell beside it may hold somebody's block; one the server refused was on record until the next look)
const clicked = new Map() // cell -> when, until its block shows
function setDown (bot, p, name) {
  if (!job || !site || !STRAY_RE.test(name) || job.index.has(key(p))) return
  const mine = (mem.get().ownFill || {})[fndKey()]; const r = site.region
  if (!mine || mine[key(p)] || p.x < r.x1 || p.x > r.x2 || p.y < r.y1 || p.y > r.y2 || p.z < r.z1 || p.z > r.z2) return
  const now = world.at(bot, p.x, p.y, p.z); if (!now || now.boundingBox === 'block') return
  if (clicked.size > 200) clicked.clear()
  clicked.set(key(p), Date.now())
}
// (gone, it is no word on what somebody sets in that cell later)
function changed (p, now) {
  const mine = job && site && (mem.get().ownFill || {})[fndKey()]; const k = key(p)
  if (mine && clicked.has(k) && STRAY_RE.test(now || '')) { const t = clicked.get(k); clicked.delete(k); if (Date.now() - t < 10000) mem.update(m => { m.ownFill[fndKey()][k] = t }); return }
  if (!mine || !mine[k] || STRAY_RE.test(now || '')) return
  mem.update(m => { delete m.ownFill[fndKey()][k] })
}
// (...and what went while nobody looked - a restart, a chunk away: read again at each look at the whole site)
function pruneOwnFill (bot) {
  const mine = (mem.get().ownFill || {})[fndKey()]; if (!mine) return
  const gone = Object.keys(mine).filter(k => { const [x, y, z] = k.split(',').map(Number); const b = kindAt(bot, x, y, z); return !!b && !STRAY_RE.test(b.name) })
  if (gone.length) mem.update(m => { for (const k of gone) delete m.ownFill[fndKey()][k] })
}
// what one of them still wants (a swap: until earth lies there, the rock dug and nothing put back counts as well)
function oddWants (bot, k, what) {
  if (job.index.has(k)) return false
  const [x, y, z] = k.split(',').map(Number); const b = kindAt(bot, x, y, z); if (!b) return false
  if (what === 'hang') return isHanging(bot, { x, y, z })
  return what === 'scoop' ? isSourceAt(bot, x, y, z) : /air$/.test(b.name) || (ODD_ROCK_RE.test(b.name) && /air$/.test((world.at(bot, x, y + 1, z) || {}).name || '') && !job.cells.some(c => c.sup && c.sup.x === x && c.sup.y === y && c.sup.z === z)) // (never from under something that has come to stand on it, or out from behind what the build hangs on it)
}
const oddList = (bot, what) => allStands !== fndKey() ? [] : Object.entries(oddCells(bot)).filter(([k, w]) => w === what && oddWants(bot, k, w)).map(([k]) => { const [x, y, z] = k.split(',').map(Number); return { x, y, z, was: snapName(x, y, z), [what]: true } })
function scaffoldList (bot) {
  if (!job || !site) return []
  const r = site.region; const out = []
  for (let y = r.y2; y >= r.y1; y--) for (let z = r.z1; z <= r.z2; z++) for (let x = r.x1; x <= r.x2; x++) {
    const k = kindAt(bot, x, y, z)
    if (isStray(bot, x, y, z, k)) out.push({ x, y, z, name: k.name, was: snapName(x, y, z) })
  }
  for (const p of oddList(bot, 'hang')) out.push({ x: p.x, y: p.y, z: p.z, name: (kindAt(bot, p.x, p.y, p.z) || {}).name, was: p.was }) // (taken down with the scaffold: hanging in the air they are reached the same way)
  return out
}
// Holes: ground the site work took away, outside the blueprint's own space (inside the footprint at and
// above its base layer the blueprint says what goes where).
// (AND A HOLE THE FINISHED BUILD SHUTS IN, the same reason where no floor cell lies over it: the chest cellar's ground, 2026-12-24 - its only way in a drop of three and a gap one block high,
//  no walk in and back whatever block was laid in its shaft. Counted, it kept the castle from ever being complete, and sent a walk after each of its holes every day. Worked out by the finishing
//  round alone, with every block standing (noteShutHoles), anew each time; kept in memory so a restart reads the same. Left open, and said so)
function shutHoles () { const s = mem.get().shutHoles; return new Set(s && s.job === fndKey() ? s.cells : []) }
// (A STAND TO FILL A HOLE FROM IS ONE I CAN WALK BACK FROM: into a room by a drop, and the hole filled there, the body stood shut in; no hole is worth it. As reachStandFor: false is none, null no answer)
function holeStandFor (bot, p) { const st = reachStandFor(bot, p, s => s.x !== p.x || s.z !== p.z || s.y < p.y); /* (never on top of it) */ const tw = st && reach.twoWay && backToStart(bot) ? reach.twoWay : null; return tw && !tw.has(key(st)) ? false : st }
async function noteShutHoles (bot) {
  const bx = job.box; await walkReach(bot).catch(() => null)
  // (no whole search, or one that does not go on past the site - reach.open: a room with its door shut behind me, a treetop beside the wall - is no judge of the rest: no verdict, the last one stays)
  if (!reachCurrent(bot) || reach.capped || reach.island || !reach.open) return false
  const cells = holesList(bot, { all: true }).filter(p => p.y < bx.y1 && p.x >= bx.x1 && p.x <= bx.x2 && p.z >= bx.z1 && p.z <= bx.z2 && holeStandFor(bot, p) === false).concat(oddList(bot, 'scoop'), oddList(bot, 'swap')).filter(p => (!p.scoop && !p.swap) || holeStandFor(bot, p) === false).map(key) // (one of the work's leavings in a closed room as well: waited for, the castle was never complete)
  const was = shutHoles(); if (cells.length === was.size && cells.every(k => was.has(k))) return true
  mem.set('shutHoles', { job: fndKey(), cells })
  if (cells.length) log('build', `${cells.length} holes in the ground under the ${job.name} are shut in by the finished build, no stand of my walk reaches them - left open: ${cells.slice(0, 6).join(' ')}${cells.length > 6 ? ' ...' : ''}`)
  return true
}
function holesList (bot, { all = false } = {}) {
  if (!job || !site) return []
  const shut = all ? new Set() : shutHoles()
  const r = site.region; const bx = job.box; const out = []
  for (let y = r.y1; y <= r.y2; y++) for (let z = r.z1; z <= r.z2; z++) for (let x = r.x1; x <= r.x2; x++) {
    if (y >= bx.y1 && x >= bx.x1 && x <= bx.x2 && z >= bx.z1 && z <= bx.z2) continue
    // under the floor the building stands on: sealed in, out of sight, and only reachable by breaking the floor
    // ("filled 0 of 73 holes" - the ground dug out from under the nave before the gatherer kept off it, 2026-09-23)
    if (x >= bx.x1 && x <= bx.x2 && z >= bx.z1 && z <= bx.z2 && job.index.has(key({ x, y: bx.y1, z }))) continue
    const k = kindAt(bot, x, y, z)
    if (!k || (k.boundingBox === 'block' && !world.WATER_RE.test(k.name)) || world.LAVA_RE.test(k.name)) continue
    const was = snapName(x, y, z)
    if (!wasGround(bot, was) || othersWork({ x, y, z }) || shut.has(key({ x, y, z }))) continue
    out.push({ x, y, z, was })
  }
  // (AND A GAP IN THE FOOTING'S OWN WALL: its cells are no part of the blueprint's count, so with every cell of that in place nobody looked, and three stood open under a castle called complete, 2026-12-25)
  if (!all) out.push(...oddList(bot, 'scoop').concat(oddList(bot, 'swap')).filter(q => !shut.has(key(q))))
  // (shut in like any other hole where no stand reaches it - noteShutHoles says so: else the finish waited for it for good)
  { const have = new Set(out.map(key)); for (const c of job.cells) if (c.foundation && !c.hole && c.name === 'cobblestone' && !have.has(key(c)) && !shut.has(key(c)) && cellDone(bot, c) === false) out.push({ x: c.x, y: c.y, z: c.z, was: c.name, rim: true }) }
  return out
}

// Leftovers that failed three times today rest until tomorrow (a Minecraft day): the site is not declared
// finished with them - the director comes back for them the next day.
const leftovers = new Map() // key -> { n, day }
// THE DAY, counted the way watchNights and the tidy gates read one - a night seen and then day, or the clock wrapped back
// (a night slept through) - never bot.time.day; kept in memory so a restart keeps the count (audit 2026-09-29)
function today (bot) { return require('./day').dayNo(bot) } // (THE day - day.js)
function resting (bot, p) { const l = leftovers.get(key(p)); return !!l && l.n >= 3 && l.day === today(bot) }
// THE DAILY TEARDOWN'S MISSES, across days: its leftovers rest after 3 tries in a day, and it runs once a day, one pass -
// a block out of reach never rested, and every day walked to the same ones, 30s each, until its 4 minutes ran out: 7
// taken of 108 counted, 2026-09-29. A miss rests 1, 2, 4, 8... days (the build moves on; a stand may open)
const tdMiss = new Map(Object.entries(mem.get().teardownMiss6 || {})) // key -> { n, day } (6: read afresh, the water's misses were a bucket nobody was asked to fill; 5: the campfires' and the doors' first misses were a sneaking click and a refused dig; 4: since the pillar goes first and from three aside - the misses before it were the walk's, 2026-12-24)
function tdResting (bot, p) { const m = tdMiss.get(key(p)); return !!m && today(bot) - m.day < Math.pow(2, Math.min(m.n, 6) - 1) }
// (its: the miss is the block's own and the next rest is longer; a thing not to be had says nothing of the block - asked again the next day)
function tdMissed (bot, p, its = true) { const m = tdMiss.get(key(p)); tdMiss.set(key(p), { n: m ? m.n + (its ? 1 : 0) : 1, day: today(bot) }); const o = {}; for (const [k, v] of tdMiss) o[k] = v; mem.set('teardownMiss6', o) }
function failLeftover (bot, p) { const l = leftovers.get(key(p)); const d = today(bot); leftovers.set(key(p), { n: l && l.day === d ? l.n + 1 : 1, day: d }) }

// Take down every scaffold block, top-down. A block out of reach is walked to with the planner allowed to
// tower (its tower is new scaffold, found by the next pass); standing on a pillar, the pillar is dug from
// under our own feet a block at a time (how a player takes one down). Bounded: 4 passes, 3 tries per
// block a day; what is left is logged with coordinates.
// THE SITE'S OLD SCAFFOLD, DAILY: pillars left from before the builder took its own down (391 round the castle on
// 2026-09-28, the rim bank's among them - raised, it put the foundation's stand behind a drop the bot could not take).
// Only below the band being built (the band only rises: that scaffold is never wanted again), never a block a finished
// attached cell hangs on. One pass, the day's stop.
// (a cap: 4 minutes a day - the first run took 1037s, pillaring up to high leftovers, while the castle waited; the rest
//  comes down on the days after, and build.finish takes what is left)
const SITE_TIDY_MS = 4 * 60000
// What the day's teardown may take: under the band, holding nothing, not a step - and our ledger's blocks under the site's
// region. One reading for the teardown and for the director's count: it counted every block standing (the builder's own,
// from the band up, too), so the teardown ran every game day - 4 minutes for ~25 blocks, 2026-09-29
// THE CELLS LEFT THAT A WALK SERVES (looked at as each teardown begins, from where the body stands): with the castle 155 cells from done all 1128 blocks of the site's old
// scaffold stood "for the builder", every one within 6 across of some carpet that waits on wool - and with all of them gone the walk is as wide and not one of those cells loses
// its stand (the site as it stood, 2026-12-24 10:05). Left for the finish they are two hours of work after the last block; now they come down while the build waits
let servedLeft = null // { job, cells: Set of keys }
// (THE ENDGAME: a few cells left of all of them - a share as well: on a small build 200 left is still layers of work; audit)
const endgame = left => left.length > 0 && left.length < Math.min(200, job.cells.length * 0.03)
function nearlyDone (bot) { return !!job && siteLoaded(bot) && endgame(job.cells.filter(c => !c.follows && cellDone(bot, c) !== true)) }
// (false: nothing answered)
async function lookServed (bot) {
  const left = job.cells.filter(c => !c.follows && cellDone(bot, c) !== true); servedLeft = null; if (!endgame(left)) return true
  await walkReach(bot).catch(() => null); if (!reachCurrent(bot) || reach.capped) return false // (no search answered: unknown, never "no cell has a stand" - the plan keeps as before the look; audit)
  const cells = new Set(); let n = 0
  for (const c of left) { if (reachStandFor(bot, c)) cells.add(key(c)); if (++n % 8 === 0) await new Promise(r => setImmediate(r)) }
  servedLeft = { job, cells }; return true
}
// (hope: the director's count before the first look - every cell left taken as served; the teardown's own plan is made after its look)
function siteTeardownPlan (bot, { hope = false } = {}) {
  if (!job || !site) return null
  // (the foundation's cells first: they are worked out by the first build step, and the day's teardown ran before it after
  //  every restart - the rim's laid cobble read as stray scaffold and came down, 44 cells left became 100, 2026-09-29)
  if (!ensureFoundation(bot)) return null
  let bandY = Infinity
  for (const c of job.cells) if (!c.attach && !c.follows && !c.foundation && c.y < bandY && cellDone(bot, c) !== true) bandY = c.y
  const sups = new Set(job.cells.filter(q => q.sup && cellDone(bot, q) === true).map(q => key(q.sup)))
  // (below the band only: it never needs its scaffold again, and that is what raises banks and blocks stands - above it
  //  the same columns would be pillared again within the week; those are build.finish's; audit)
  // (from the band's lowest layer up is the builder's; everything under it is done with - the rim bank's top at y117 was
  //  kept at "band - 2" and stayed in the foundation's way, 2026-09-28)
  // (but a STEP up onto the floor stays: a block just under the base (box.y1 - the floor, for good; not the band, which
  //  rises) with room over it and, beside it, a floor one higher
  //  to step onto - the only way up that side for the walks, which no longer lay steps cheaply; audit)
  const air = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && world.isAirish(b) }
  const isStep = p => p.y === job.box.y1 - 1 && air(p.x, p.y + 1, p.z) && air(p.x, p.y + 2, p.z) &&
    [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => world.standable(bot, p.x + dx, p.y + 2, p.z + dz))
  // (THE ENDGAME: with a few cells left, the band is one low cell - the well's water at y64 - and "from the band up" kept every
  //  block of the site's ~1300 scaffold while the bot stood idle for days waiting on string and wool, 2026-10-04. Then only the
  //  scaffold within 6 across of a cell still to do is the builder's; the rest is done with)
  const left = bandY === Infinity ? [] : job.cells.filter(c => !c.follows && cellDone(bot, c) !== true)
  let nearLeft = null; const served = servedLeft && servedLeft.job === job ? servedLeft.cells : null
  if (endgame(left)) { nearLeft = new Map(); for (const c of left) if (served ? !served.has(key(c)) : !hope) for (let dx = -6; dx <= 6; dx++) for (let dz = -6; dz <= 6; dz++) { const k = (c.x + dx) + ',' + (c.z + dz); nearLeft.set(k, Math.max(nearLeft.has(k) ? nearLeft.get(k) : -Infinity, c.y)) } }
  globalBot = bot; const rings = ringHolds() // (a ring's blocks while it still serves a cell: kept, whatever the band - ring.js)
  const keep = p => !walkProtected(p) && ((p.y >= bandY && (!nearLeft || nearLeft.get(p.x + ',' + p.z) >= p.y - 2)) /* (over its head it is no way up to it) */ || sups.has(key(p)) || isStep(p) || rings.has(key(p))) // (a stray in the finished build's walking space is never kept: designwalk.js)
  // (and our ledger's blocks under the snapshot's region - it starts 2 under the base: the rim bank's columns at y112-116
  //  were never in the site diff, so never taken; audit)
  const r = site.region
  const extra = (mem.get().scaffold || []).filter(p => p.y < r.y1 && p.x >= r.x1 && p.x <= r.x2 && p.z >= r.z1 && p.z <= r.z2)
  return { keep, extra, bandY }
}
function siteScaffoldTakeable (bot) {
  const pl = siteTeardownPlan(bot, { hope: true }); if (!pl) return 0
  return scaffoldList(bot).filter(p => !pl.keep(p) && !resting(bot, p) && !tdResting(bot, p)).length + pl.extra.filter(p => { const b = world.at(bot, p.x, p.y, p.z); return !!b && LEDGER_RE.test(b.name) && !resting(bot, p) && !tdResting(bot, p) }).length
}
async function siteScaffoldTeardown (bot, { shouldStop } = {}) {
  if (!job || !site) return 0
  await ontoSite(bot, shouldStop) // (the look starts only on the site's ground: begun by the cactus or the mine it freed 155 blocks where 905 are; audit)
  if (shouldStop && shouldStop()) return 0
  // (no answer: shut in where I stand - at home in the morning behind the door step blocked for the night, which the first walk out opens: 47 taken on of 870, 2026-12-24 10:57.
  //  Out onto the site's ground and looked again, once)
  // (a search that ran into its cap is no body shut in: on a site that large each teardown would begin with a walk for nothing; audit)
  if (!await lookServed(bot) && !(reachCurrent(bot) && reach.capped)) { const f = world.standCell(bot); const W = siteWalk(bot); const seen = new Set(); await groundLeads(W, f, seen); await toSiteEdge(bot, W, f, seen, shouldStop); if (shouldStop && shouldStop()) return 0; await lookServed(bot) }
  const pl = siteTeardownPlan(bot); if (!pl) return 0
  const { keep, extra, bandY } = pl
  const t0 = Date.now(); const stop0 = shouldStop
  shouldStop = () => (stop0 && stop0()) || Date.now() - t0 > SITE_TIDY_MS
  const before = scaffoldList(bot).length + extra.length
  const n = await removeScaffold(bot, { shouldStop, maxPasses: 1, keep, extra, climb: false })
  if (n) { const gone = new Set(extra.filter(p => { const b = world.at(bot, p.x, p.y, p.z); return !b || !LEDGER_RE.test(b.name) }).map(key)); if (gone.size) mem.update(m => { m.scaffold = (m.scaffold || []).filter(q => !gone.has(key(q))) }) }
  log('build', `site scaffold: ${n} taken down, ${Math.max(0, before - n)} left (from the band y${bandY} up, holding a finished cell, or out of reach)`)
  return n
}
// THE NEXT OF THEM FROM WHERE I STAND: the list was sorted once, by the distance from the first stand, and worked in that order - rings round it, a hundred cells of walk from one
// side of the castle to the other between two blocks, 28 taken down in 4 minutes and 1140 to go, 2026-12-24 06:46. What the hand reaches here first, then the shortest walk (the
// search's own, from here); by the straight line where no search answers. A column from its top (the sort alone did not keep to it)
const STRAY_LOOK = 24
async function nextStray (bot, queue, wanted) {
  const cols = new Map(); for (const q of queue) { const c = q.x + ',' + q.z; const l = cols.get(c); if (l) l.push(q); else cols.set(c, [q]) }
  const take = q => { queue.splice(queue.indexOf(q), 1); return q }
  const me = bot.entity.position; const far = q => Math.abs(q.x + 0.5 - me.x) + Math.abs(q.z + 0.5 - me.z) + 2 * Math.abs(q.y - me.y)
  // (asked of those looked at alone, the nearest first: of the whole queue it was a thousand readings a pick in the finish's teardown; audit 320)
  const l = []; const gone = new Set()
  for (const c of cols.values()) c.sort((a, b) => b.y - a.y)
  for (const c of [...cols.values()].sort((a, b) => far(a[0]) - far(b[0]))) {
    if (l.length >= STRAY_LOOK) break
    const q = c.find(x => { const ok = wanted(x); if (!ok) gone.add(x); return ok }); if (q) l.push(q)
  }
  if (gone.size) { const keep = queue.filter(q => !gone.has(q)); queue.length = 0; for (const q of keep) queue.push(q) }
  l.sort((a, b) => far(a) - far(b))
  const near = l.filter(q => act.reach(bot, q, 4.3)); const here = near.find(q => !cutsMeOff(bot, q)); if (here) return take(here)
  const away = l.filter(q => !near.includes(q)); if (!away.length) return null // (what is left here carries my own way off: from its other side, another pass)
  // (FROM HERE: walkReach keeps a search half a minute wherever in it I have walked to, and its depths are from where IT began - the same rings again. The walk to
  //  the one picked wants a search from here anyway - goSite - and takes this one; audit 320)
  if (!reachFromHere(bot)) { const prev = reach; reach = null; await walkReach(bot).catch(() => null); if (!reach) reach = prev }
  let best = null; let bd = Infinity
  if (reachFromHere(bot)) for (const q of away) { const w = standWalk(bot, q); if (w && w.ok && w.dep != null && w.dep < bd) { bd = w.dep; best = q } }
  return take(best || away[0])
}
// WITH IT GONE, WOULD I STAND CUT OFF: the walk from here had room before, and has none over the cell it leaves. The hand takes all round it now before the body moves on, the
// plank it came by among them; audit 320
const CUT_ROOM = 40
function cutsMeOff (bot, p) {
  if (!world.isAirish(world.at(bot, p.x, p.y + 1, p.z)) || !world.isAirish(world.at(bot, p.x, p.y + 2, p.z))) return false // (nobody walks on it)
  const room = W => { const f = world.standCell(bot); const seen = new Set([key(f)]); const q = [{ x: f.x, y: f.y, z: f.z }]; while (q.length && seen.size < CUT_ROOM) for (const n of W.next(q.shift())) { const k = key(n); if (!seen.has(k)) { seen.add(k); q.push(n) } } return seen.size }
  return room(walkModelOver(bot, new Set([key(p)]))) < CUT_ROOM && room(walkModel(bot)) >= CUT_ROOM
}
// THE PIECES NO STAND AND NO PILLAR GETS TO, BY A WAY: the finish's teardown stood still at 85 - against the roof's edge, over a ledge no floor is under within nine, inside a
// tower. The builder's own way goes to them as it went to the cells there (wayFor: the search, its bounds, the ledger, the way back), takes all the hand reaches from its top,
// goes on along to what is a few blocks further, and comes down as it went up. The piece with the most of them round it first: one way for the most.
// What it lays stands on the ledger from the moment it is in (wayLaidAdd), so a way that does not come down whole is scaffold like any other - the next pass has it.
// (noStrip: a piece with no way, and how much scaffold stood when it was asked: asked again only when that has changed - a way may lean on, or go through, what has gone since)
const noStrip = new Map()
const WAY_LIGHT = 900 // (ticks over the time it takes: a dusk that comes early in a fight; the day's stop is that far before the night too)
// (ITS WAY DOWN, AGAIN FROM WHERE I STAND when a step of it was not made: up there no walk leads off - a ledge of seven blocks with the drop round it - and the pass after would
//  stand on it asking for walks. For as long as it gets on, and three times from one stand; off it altogether, its blocks are scaffold for the next pass)
async function stripDown (bot) {
  const w = myWay; await wayBack(bot)
  for (let last = Infinity, same = 0; same < 3;) {
    const on = w.steps.findIndex(s => onCell(bot, s))
    if (on <= 0 || !w.steps.slice(1, on + 1).some(s => s.lay.some(p => world.isSolid(world.at(bot, p.x, p.y, p.z))))) return
    same = on < last ? 0 : same + 1; last = Math.min(last, on)
    await reflex.waitClear()
    log('build', `still on my way at ${move.fmt(w.steps[on])} - down again from here`)
    myWay = Object.assign({}, w, { steps: w.steps.slice(0, on + 1) }); await wayBack(bot)
  }
}
// (list: other blocks than scaffold, to be got at and not taken - what the finish sets: those whose stand and pillar the caller has looked for already)
async function stripByWay (bot, { wanted, dig, shouldStop, list = null }) {
  if (!site || myWay || myPillar.length) return 0
  const stop0 = stepStop; stepStop = () => !!(shouldStop && shouldStop())
  const asked = new Set(); let taken = 0; let noPick = false
  try {
    while (!stepStop()) {
      await reflex.waitClear()
      if (!reachFromHere(bot)) { reach = null; await walkReach(bot).catch(() => null) }
      if (!reachCurrent(bot) || reach.capped || reach.island || !reachFromHere(bot)) break // (no answer, or a closed floor: no verdict on any of them)
      const all = (list ? list() : scaffoldList(bot)).filter(p => wanted(p)); const n = list ? 'day ' + today(bot) : all.length
      const out = []
      for (const p of all) {
        await new Promise(resolve => setImmediate(resolve))
        const w = standWalk(bot, p)
        // (one with a pillar's foot is the pillar's, the next pass - but one it has failed on today is asked for here)
        if (w && !w.ok && !asked.has(key(p)) && noStrip.get(key(p)) !== n && (list || (leftovers.get(key(p)) || {}).day === today(bot) || !pillarFeet(bot, p).length)) out.push(p)
      }
      if (!out.length) break
      // (A WHOLE WAY'S DIGS IN THE PICKAXES FIRST, as the build step has: with an iron one of 3 uses left and five in the chests every way was "none - more blocks than I have for it",
      //  2026-12-24 22:49. Before each way - they wear out on them; none to be had: said by keepTool, and not asked again in this round)
      if (!noPick && pickSpare(bot) < WAY_MAX) {
        noPick = !await require('./craft').keepTool(bot, 'pickaxe', { minUses: WAY_MAX + 4, noWithdraw: false, shouldStop: stepStop }).catch(() => false) || pickSpare(bot) < WAY_MAX
        await ontoSite(bot, stepStop) // (the chests are off the site's ground)
        continue
      }
      const round = p => out.filter(q => world.dist3(p, q) <= 4).length
      const first = out.map(p => ({ p, n: round(p) })).sort((a, b) => b.n - a.n || a.p.y - b.p.y)[0].p
      asked.add(key(first))
      const floors = reach.cells // (a piece my walk goes over stays till I am off this way: from its own stand, as the rest)
      const cell = p => ({ x: p.x, y: p.y, z: p.z, name: p.name, strip: n })
      if (!await wayFor(bot, cell(first))) continue
      let laid = 0; let got = 0
      const handful = async () => {
        const mine = new Set(myWay.steps.map(s => `${s.x},${s.y - 1},${s.z}`)); const laidOf = new Set(myWay.steps.flatMap(s => s.lay.map(key))); const no = new Set()
        for (let i = 0; i < 40 && !stepStop(); i++) {
          await reflex.waitClear()
          if (!wayTop().some(s => onCell(bot, s))) return // (a fight or a flee took the body)
          const q = all.filter(p => !no.has(key(p)) && (list || (!mine.has(key(p)) && !laidOf.has(key(p)) && !floors.has(`${p.x},${p.y + 1},${p.z}`))) && act.reach(bot, p, 4.3) && wanted(p) && (list || !keepsBuild(bot, p))).sort((a, b) => b.y - a.y)[0]
          if (!q) return
          if (await dig(q, true)) { got++; leftovers.delete(key(q)) } else no.add(key(q))
          if (inv.freeSlots(bot) <= 1) await base().tossJunk(bot)
        }
      }
      try {
        await handful()
        for (let i = 0; i < 12 && !stepStop() && myWay; i++) {
          const top = myWay.steps[myWay.steps.length - 1]
          const rest = out.filter(p => wanted(p) && !act.reach(bot, p, 4.3) && world.dist3(p, top) <= WAY_NEAR).sort((a, b) => world.dist3(a, top) - world.dist3(b, top)).map(cell)
          if (!rest.length || !await wayOn(bot, rest[0], rest)) break
          const before = got; await handful(); if (got === before) break
        }
      } finally { if (myWay) { laid = myWay.steps.reduce((a, s) => a + s.lay.length, 0); await stripDown(bot) } }
      taken += got
      log('build', `${list ? 'details' : 'scaffold'} by a way: ${got} ${list ? 'set' : 'taken'} for ${laid} blocks laid and taken up again, from ${move.fmt(first)}${got && laid > got && !list ? ' - more laid than taken: no stand, no pillar and no shorter way gets to them' : ''}; ${out.length - out.filter(p => !wanted(p)).length} of the ${out.length} out of reach left`)
    }
  } finally { stepStop = stop0 }
  return taken
}
async function removeScaffold (bot, { shouldStop, maxPasses = 4, keep = null, extra = [], climb = true, walker = true } = {}) {
  if (!job) return 0
  if (!ensureFoundation(bot)) return 0 // (the foundation's cells known first - else its laid cobble reads as scaffold)
  let removed = 0
  // (walker: false - a way's leftovers were floors of the walk themselves: one dug, the search that stood on it is no answer any
  //  more and the next stand is asked of a fresh one - a walk over a block just taken out had no path)
  const dig = async (p, noWalk = false) => {
    const b0 = world.at(bot, p.x, p.y, p.z); const hung = isHanging(bot, p)
    const ok = await act.dig(bot, p, { force: true, allowZones: ['build', 'base'], timeoutMs: 10000, noWalk, reachMax: noWalk ? 5 : 4.3 })
    if (ok && (mem.get().oddCells || {})[fndKey()]) log('build', `took ${b0 ? b0.name : 'a block'} at ${key(p)} off the finished ${job.name} - ${hung ? 'ground my digging left in the air' : 'scaffold of mine'}`)
    if (ok && !walker && reach && reach.cells.has(`${p.x},${p.y + 1},${p.z}`)) reach = null
    return ok
  }
  if (!site) {
    // no snapshot (a job set before snapshots): the remembered placements and filler in the footprint
    for (const p of (mem.get().scaffold || []).slice()) {
      const b = world.at(bot, p.x, p.y, p.z)
      if (b && LEDGER_RE.test(b.name) && !job.index.has(key(p)) && await act.dig(bot, p, { force: true, allowZones: ['build', 'base'] })) removed++ // (the ledger: cobble supports we placed too)
    }
    mem.update(m => { m.scaffold = [] })
    if (removed) log('build', `removed ${removed} scaffold blocks (no site snapshot - remembered ones only)`)
    return removed
  }
  // (extra: ledger cells outside the snapshot's region - under it, where the site diff cannot see - still our filler)
  const extraSet = new Set(extra.map(key))
  const isExtra = p => { if (!extraSet.has(key(p)) || job.index.has(key(p))) return false; const b = world.at(bot, p.x, p.y, p.z); return !!b && LEDGER_RE.test(b.name) }
  const isScaf = p => isStray(bot, p.x, p.y, p.z) || isHanging(bot, p) || isExtra(p)
  const miss = p => { failLeftover(bot, p); if (!climb) tdMissed(bot, p) } // (the daily teardown's miss rests across days)
  const rests = p => resting(bot, p) || (!climb && tdResting(bot, p))
  // THE WAYS FIRST, in the morning's light: they take most of a day and are not begun near its end. Asked after the round of all the pieces, that round - 48 pieces, 400s, none taken -
  // was the whole day, every day, and no way was ever begun, 2026-12-24 22:01. Asked again after it, for what the pillars failed on
  // (onto the site's ground first: the search starts only on it, and the morning starts in the house)
  const byWay = async () => { if (!climb || !walker || (shouldStop && shouldStop())) return 0; const n = await stripByWay(bot, { wanted: p => isScaf(p) && !(keep && keep(p)), dig, shouldStop }); removed += n; return n }
  if (climb && walker && scaffoldList(bot).some(p => !(keep && keep(p)))) { await ontoSite(bot, shouldStop); await byWay() }
  for (let pass = 0; pass < maxPasses; pass++) {
    const list = scaffoldList(bot).concat(extra.filter(isExtra)).filter(p => !rests(p) && !(keep && keep(p)))
    if (!list.length) break
    const me0 = bot.entity.position
    // nearest first (top-down within a column): highest-first sent the bot towering up the outside of the transept
    // for one block at y77 and it stuck there in the canopy, pass after pass (2026-09-23)
    list.sort((a, b) => (a.x === b.x && a.z === b.z) ? b.y - a.y : world.dist3(a, me0) - world.dist3(b, me0))
    if (pass === 0) log('build', `taking down ${list.length} scaffold blocks`)
    let got = 0
    const queue = list.slice()
    // UP HERE, ALL THE HAND REACHES FIRST, then the way down: the block under the feet went first, so each climb took one block and the next of the same column was a climb of its
    // own - 29 laid for 8 taken, 2026-12-24 18:02. Never the column I stand on, nor the one step on from where I land when it goes; the highest first
    const handful = async () => {
      for (let n = 0; n < 40; n++) {
        if ((shouldStop && shouldStop()) || !bot.entity.onGround) return
        await reflex.waitClear()
        const f = bot.entity.position.floored(); const mine = { x: f.x, y: f.y - 1, z: f.z }
        const q = queue.filter(c => (c.x !== f.x || c.z !== f.z) && act.reach(bot, c, 4.3) && isScaf(c) && !rests(c) && !(keep && keep(c)) && landsWithWayOn(bot, mine, isScaf, c)).sort((x, y) => y.y - x.y)[0]
        if (!q) return
        queue.splice(queue.indexOf(q), 1)
        if (await dig(q, true)) { removed++; got++ } else miss(q)
        if (inv.freeSlots(bot) <= 1) await base().tossJunk(bot)
      }
    }
    while (queue.length) {
      await new Promise(r => setImmediate(r))
      if (shouldStop && shouldStop()) return removed
      await reflex.waitClear()
      // standing on scaffold: that block first, from under our own feet (a drop of one)
      const feet = bot.entity.position.floored()
      const under = { x: feet.x, y: feet.y - 1, z: feet.z }
      if (bot.entity.onGround && isScaf(under) && !rests(under) && !(keep && keep(under)) && safeDrop(bot, under) && landsWithWayOn(bot, under, isScaf)) {
        if (walker) { await handful(); const f2 = bot.entity.position.floored(); if (f2.x !== feet.x || f2.y !== feet.y || f2.z !== feet.z) continue } // (a fight on the way: where I stand now is read again)
        if (await dig(under, true)) { removed++; got++; await landed(bot) } else miss(under)
        continue
      }
      const p = walker ? await nextStray(bot, queue, q => isScaf(q) && !rests(q) && !(keep && keep(q))) : queue.shift()
      if (!p) break
      if (!isScaf(p) || rests(p) || (keep && keep(p))) continue
      // (the block under me by any road: only where the landing has a way on - landsWithWayOn; else left for later)
      { const fu = bot.entity.position.floored(); if (p.x === fu.x && p.z === fu.z && p.y === fu.y - 1 && !landsWithWayOn(bot, p, isScaf)) continue }
      if (!act.reach(bot, p, 4.3)) {
        // (near enough, not look-at: the look-at raycast through pews and pillars "stuck" at 5-6b; the server checks distance)
        // a short walk first; then the pillar from the ground beside it; the church door only for what is inside
        // A STAND THE WALK SEARCH REACHES, WALKED TO IN LEGS (reachStandFor - as getInReach): the GoalNear 3 is no stand, so
        //  goSite handed every far block to the walker - "site walker (scaffold): timeout in 30s ... no stand goal", several a
        //  minute of the day's teardown, 2026-10-07 19:14. The search's "none" in the daily teardown: tried again tomorrow (no
        //  walker, no pillar - the finish's); its "unknown" (capped, stale, outside the site): the walker as before
        if (!reachCurrent(bot)) await walkReach(bot).catch(() => null)
        const rs = reachStandFor(bot, p)
        if (rs === false && !climb) { miss(p); continue }
        let r = null
        if (rs) {
          r = await goSite(bot, new goals.GoalBlock(rs.x, rs.y, rs.z), 'scaffold', { doors: false })
          // (its stand not reached: the daily teardown leaves it for tomorrow; the finish's teardown tries the walker and the pillar)
          if (!r.ok && !act.reach(bot, p, 4.8) && (!climb || /shut in|stopped/.test(r.why || ''))) { if (!climb) miss(p); continue }
        }
        // (walker: false - a way's leftovers: no stand in my walk, or none known, is the pillar's case at once. The open-ended walk toward a block
        //  nine up ends in the surfacing climb, digging and towering through the castle; audit F115-3's rule)
        // (AND NO WALKER WHERE THE SEARCH'S ANSWER IS "NONE": 26 of 26 such walks ended in a timeout, 35s each, 16 minutes of teardown, 2026-12-24 20:24-21:13 -
        //  the pillar beside it took a piece in 7s right after. Its "unknown" goes to the walker as before)
        if (!walker || rs === false) r = r || { ok: false, why: 'no stand in my walk' }
        else if (!r || (!r.ok && !act.reach(bot, p, 4.8))) r = await goSite(bot, new goals.GoalNear(p.x, p.y, p.z, 3), 'scaffold', { doors: false })
        if (!r.ok && !act.reach(bot, p, 4.8)) {
          // (climb:false - the daily teardown: no pillar to take a pillar down; a block out of reach from the ground is
          //  build.finish's. Pillaring for leftovers took 1037s of a day; audit)
          if (!climb) { miss(p); continue }
          if (await reachByPillar(bot, p, { shouldStop, walkOnly: !walker, onTop: walker ? handful : null })) { if (!walker) reach = null; removed++; got++; continue }
        }
        if (!r.ok && !act.reach(bot, p, 4.8)) {
          log('build', `scaffold ${move.fmt(p)}: couldn't get within reach (${r.why}, ${world.dist3(bot.entity.position, p).toFixed(1)}b off, from ${move.fmt(bot.entity.position)})`); miss(p); continue
        }
      }
      if (walker && cutsMeOff(bot, p)) continue // (my own way off: from its other side, another pass)
      // within a player's reach after the walk: dig from here (act.dig's stricter 4.3 walked again, 20s a block)
      if (await dig(p, act.reach(bot, p, 5))) { removed++; got++ } else { log('build', `scaffold ${move.fmt(p)}: the dig failed (${world.dist3(bot.entity.position, p).toFixed(1)}b off)`); miss(p) }
      if (inv.freeSlots(bot) <= 1) await base().tossJunk(bot)
    }
    got += await byWay()
    await act.collectDrops(bot, { radius: 10, maxMs: 8000 })
    if (!got) break
  }
  // the hint list only ever shrinks to what is still standing
  mem.update(m => { m.scaffold = (m.scaffold || []).filter(p => { const b = world.at(bot, p.x, p.y, p.z); return !b || (!world.isAirish(b) && LEDGER_RE.test(b.name)) }) }) // (keeps cobble supports on the ledger)
  surveyCache = null
  const left = scaffoldList(bot)
  if (removed) log('build', `removed ${removed} scaffold blocks`)
  if (left.length) log('build', `${left.length} scaffold blocks still standing (tried again tomorrow if they failed 3x): ${left.slice(0, 20).map(p => `${p.name}@${p.x},${p.y},${p.z}`).join(' ')}`)
  return removed
}
// Digging the block under us drops us to the next solid block: only while that is a short, dry fall.
// A stray block high on the building that no walk gets near: stand on solid ground within two blocks of it, pillar
// straight up until it is in reach, dig it, then dig the pillar back down from the top - the player's way, with no
// route over the roofs (the planner towered onto the transept roof and stuck in the canopy pass after pass, 48
// blocks left standing, 2026-09-23). Returns true if the block is gone.
// (walkOnly: feet in the walk search's own set alone - a travel to feet over 4 up from under a roof surfaces, digging; audit)
// (AND FOR EVERY CALLER where the search is a current answer: a ledge of the wall is a floor within two blocks too, and the travel to it stood "stuck x3" under it, 38-47s a time,
//  2026-12-24 18:05. No answer - stale, capped, off its ground, outside its box: any feet, as before. onTop: the caller's, up there, before the way down)
const pillarKnown = bot => reachCurrent(bot) && !reach.capped && !reach.island
function pillarFeet (bot, p, walkOnly = false) {
  const known = pillarKnown(bot)
  const me = bot.entity.position
  const cands = []
  // (THE HAND'S OWN REACH, 4.3 from the eye - act.reach, what the climb below stops at: three cells aside does as well as two, and the column need be free only as far
  //  as the body rises. Two aside and free past the piece's own height left pieces with no foot at all, 2026-12-24 21:12. 9 blocks up at most, the climb's count)
  const rise = (dx, dz, y) => { for (let h = y; h <= y + 9; h++) if (Math.hypot(dx, h + 1.62 - (p.y + 0.5), dz) <= 4.3) return h; return null }
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    if (!dx && !dz) continue
    const x = p.x + dx; const z = p.z + dz
    for (let y = p.y; y >= p.y - 11; y--) {
      if (!world.standable(bot, x, y, z)) continue
      // (THE TOP OF A LADDER IS NO FOOT: nobody stands still on it and no block goes in under one there - a minute up and down the shaft below it, and the walk's way through
      //  it marked as failed, 2026-12-24 21:44)
      if (!holdsStill(bot, { x, y, z })) break
      // (NOR IS A CARPET, A SLAB, A STAIR, or a cell anything stands in: the tower's block goes in at the feet, and there the server refuses it or the jump never clears the cell -
      //  15 tries in 25s, none up, 2026-12-24 22:34. A whole block under plain air, and the way has the piece at once where there is none)
      if (world.floorTop(world.at(bot, x, y - 1, z)) !== 1 || !/(^|_)air$/.test(world.at(bot, x, y, z).name)) break
      const top = rise(dx, dz, y); if (top === null) break
      let clear = true // the column we will stand in, from our feet up to the head's height at the top
      // (and nothing of the build's own in it: a flower, a sign is no wall to the body, but the server puts no block into its cell - and its short grass the block would replace; audit)
      for (let yy = y; yy <= top + 1; yy++) { const b = world.at(bot, x, yy, z); if (!b || !world.isAirish(b) || (!/(^|_)air$/.test(b.name) && job.index.has(`${x},${yy},${z}`))) { clear = false; break } }
      if (clear && (walkOnly || (known && onSiteGround({ x, y, z })) ? reach && reach.cells.has(`${x},${y},${z}`) : true)) cands.push({ x, y, z, d: world.dist3(me, { x, y, z }) + (top - y) * 2 })
      break
    }
  }
  return cands.sort((a, b) => a.d - b.d)
}
async function reachByPillar (bot, p, { shouldStop, walkOnly = false, onTop = null, work = null } = {}) { // (work: what is done up there in place of taking p out)
  if (!walkOnly && !reachCurrent(bot)) await walkReach(bot).catch(() => null)
  const known = pillarKnown(bot)
  for (const c of pillarFeet(bot, p, walkOnly).slice(0, 3)) {
    if (shouldStop && shouldStop()) return false
    // (THE WAY THE SEARCH KNOWS, walked: these feet are cells of it. The planner looking for one of its own went to and fro 67s and 76s below one piece and never came to a foot
    //  the search had 11 cells off, 2026-12-24 20:43)
    const walk = () => known && onSiteGround(c) ? goSite(bot, new goals.GoalBlock(c.x, c.y, c.z), 'under the scaffold', { shouldStop }).then(r => r || { ok: false, why: 'no walk' }) : move.travel(bot, c, { range: 0, label: 'under the scaffold', maxMs: 90000, shouldStop })
    const r = await walk()
    const f = bot.entity.position.floored()
    if (!r.ok && !(f.x === c.x && f.z === c.z && f.y === c.y)) { if (known) return false; continue } // (a known way that does not go: the other feet stand by the same place - it rests)
    if (!inv.items(bot).some(i => FILLER_ITEMS.test(i.name))) {
      const r2 = await topUpAt(bot, 16, c, walk, { shouldStop })
      if (r2.why === 'stopped') return false
      if (!r2.ok) continue
    }
    const base = bot.entity.position.floored().y
    // (comesDown: taken back below before I leave, and a stray for the next pass if a fight cuts it short. Without it every pillar in a room, a stair or a corridor of the castle was
    //  refused at its foot - "the castle's own walking space" - and nobody said so: a day of walks to feet no block went up from, 2026-12-24 22:19)
    let stop = null
    for (let i = 0; i < 9 && !act.reach(bot, p, 4.3); i++) { if (!await require('./gather').towerUp(bot, { allowZones: ['build', 'base'], builder: true, comesDown: true })) { stop = require('./gather').towerWhy(); break } }
    const top = bot.entity.position.clone(); const near = act.reach(bot, p, 5)
    let gone = work ? act.reach(bot, p, 4.3) && !!await work() : near && await act.dig(bot, p, { force: true, allowZones: ['build', 'base'], timeoutMs: 10000, noWalk: true, reachMax: 5 })
    if (gone && onTop) await onTop()
    // down again: our own pillar, dug from the top
    for (let i = 0; i < 12 && bot.entity.position.floored().y > base; i++) {
      const u = bot.entity.position.floored().offset(0, -1, 0)
      const ub = world.at(bot, u.x, u.y, u.z)
      if (!ub || !FILLER_ITEMS.test(ub.name) || job.index.has(key(u)) || !safeDrop(bot, u)) break
      if (!await act.dig(bot, u, { force: true, allowZones: ['build', 'base'], timeoutMs: 6000, noWalk: true })) break
      await landed(bot)
    }
    // (cut short on the way down - a fight, a dig that failed: said; it is scaffold under my feet, the first the round takes next)
    { const h = bot.entity.position.floored(); if (h.y > base) log('build', `the pillar at ${move.fmt(c)} is not down: ${h.y - base} of it left, me at ${move.fmt(h)}`) }
    if (work) { if (gone) return true; continue }
    gone = gone || !isStray(bot, p.x, p.y, p.z)
    if (gone) { log('build', `took down the scaffold at ${move.fmt(p)} from a pillar at ${c.x},${c.z}`); return true }
    log('build', `scaffold ${move.fmt(p)}: the pillar at ${move.fmt(c)} did not take it - ${(top.y - base).toFixed(1)} up, ${world.dist3(top, p).toFixed(1)}b off, ${near ? 'the dig failed' : `out of reach (${stop || 'as high as it goes'})`}`)
  }
  return false
}
function safeDrop (bot, under) {
  for (let y = under.y - 1; y >= under.y - 4; y--) {
    const b = world.at(bot, under.x, y, under.z)
    if (!b || world.isLavaBlock(b)) return false
    if (world.isSolid(b)) return under.y - y <= 3
    if (world.isWaterBlock(b)) return false
  }
  return false
}
// WHERE THE BODY LANDS when the block under it goes: a walk-model step on from there, or more of our own scaffold under it
//  (a pillar dug down from its top). The teardown took our cobblestone from under the body and dropped it
//  into the chimney nest below, where every walk was noPath again, 2026-10-07 19:00
function landsWithWayOn (bot, under, isScaf, also = null) { // (also: one more block gone by then)
  for (let y = under.y - 1; y >= under.y - 4; y--) {
    const b = world.at(bot, under.x, y, under.z)
    if (!b || world.isAirish(b)) continue
    if (isScaf({ x: under.x, y, z: under.z })) return true
    const land = { x: under.x, y: y + 1, z: under.z }
    return walkModelOver(bot, new Set([`${under.x},${under.y},${under.z}`].concat(also ? [key(also)] : []))).next(land).length > 0
  }
  return false
}
async function landed (bot) { const t0 = Date.now(); await act.sleep(150); while (!bot.entity.onGround && Date.now() - t0 < 2000) await act.sleep(50) }

// Holes the site work left in the ground (the snapshot says there was earth or rock) are filled with dirt,
// lowest first. Without a snapshot, the old groundwork round the outside.
// (a stand of my walk that reaches p and is outside the build's walls: the nearest)
function outsideStandFor (bot, p) {
  if (!reachCurrent(bot) || reach.capped) return null
  const bx = job.box; let best = null; let bd = Infinity
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -5; dy <= 2; dy++) {
    const s = { x: p.x + dx, y: p.y + dy, z: p.z + dz }; if (!reach.cells.has(key(s)) || underBuild(s, bx) || !eyeReaches(bot, s, p, 4.3) || !holdsStill(bot, s)) continue
    const d = world.dist3(s, p); if (d < bd) { bd = d; best = s }
  }
  return best
}
function underBuild (s, bx) { for (let y = s.y + 1; y <= Math.min(bx.y2, s.y + 12); y++) { const c = job.index.get(key({ x: s.x, y, z: s.z })); if (c && !c.clear && world.isSolid(world.at(globalBot, s.x, y, s.z))) return true } return false }
const onIt = (bot, h) => { const f = world.feetPos(bot); return f.x === h.x && f.z === h.z }
async function finishSite (bot, { shouldStop } = {}) {
  if (!job) return 0
  const bx = job.box
  if (!site) {
    const gy = bx.y1 - 1
    const fixed = await require('./ground').prepare(bot, {
      x1: bx.x1 - 4, z1: bx.z1 - 4, x2: bx.x2 + 4, z2: bx.z2 + 4, groundY: gy, height: bx.y2 + 3 - gy,
      keep: b => !SCAFFOLD_RE.test(b.name),
      skip: (x, z) => (x >= bx.x1 && x <= bx.x2 && z >= bx.z1 && z <= bx.z2) || (move.inZone({ x, y: gy, z }) || {}).label === 'base',
      allowZones: ['base', 'build'] // (the site's own ring: the build zone is its ground)
    }, { shouldStop, label: `finishing round the ${job.name}` })
    log('build', `finished the ground round the ${job.name}: ${fixed} blocks tidied`)
    return fixed
  }
  const stop = () => !!shouldStop && shouldStop()
  let holes = holesList(bot).filter(p => !resting(bot, p))
  if (!holes.length || stop()) { surveyCache = null; return 0 }
  if (inv.count(bot, 'dirt') < holes.length + 2) {
    await base().withdraw(bot, 'dirt', holes.length + 2 - inv.count(bot, 'dirt')).catch(() => 0)
    if (inv.count(bot, 'dirt') < holes.length) await require('./craft').ensure(bot, 'dirt', Math.min(holes.length + 2, 128), { noWithdraw: true, shouldStop }).catch(() => false)
  }
  if (stop()) return 0
  // (WHICH OF THEM THE BUILD SHUTS IN, asked from the ground: up a tree the walk search is an island of one cell and says nothing, and all 213 stayed on the list, 2026-12-24 16:55. After the
  //  dirt - the chests are the ground - or from home. Without an answer, now or before, only the holes outside the walls are filled this round: the rest may lie behind them)
  let judged = await noteShutHoles(bot); const home = mem.get().home
  if (!judged && home && !stop()) { await move.travel(bot, home, { range: 3, shouldStop, label: 'down to the ground, for the holes' }).catch(() => null); judged = await noteShutHoles(bot) }
  if (stop()) return 0
  const s = mem.get().shutHoles; const known = judged || (!!s && s.job === fndKey())
  holes = holesList(bot).filter(p => !resting(bot, p) && (known || p.x < bx.x1 || p.x > bx.x2 || p.z < bx.z1 || p.z > bx.z2))
  if (!known) log('build', 'which holes the finished build shuts in is not known (no whole walk search from here) - those under it wait')
  if (!holes.length) { surveyCache = null; return 0 }
  log('build', `filling ${holes.length} holes the site work left in the ground: ${holes.slice(0, 6).map(h => `${h.was}@${key(h)}`).join(' ')}${holes.length > 6 ? ' ...' : ''}`)
  const me0 = bot.entity.position
  // (the lowest of each column, the nearest next: by height alone a layer went from one end of the site to the other and back)
  const cols = new Map(); for (const h of holes.slice().sort((a, b) => a.y - b.y)) { const k = h.x + ',' + h.z; if (cols.has(k)) cols.get(k).push(h); else cols.set(k, [h]) }
  let fixed = 0; let at = me0
  while (cols.size) {
    if (shouldStop && shouldStop()) break
    await reflex.waitClear()
    let h = null; let hd = Infinity; for (const q of cols.values()) { const d = world.dist3(q[0], at) + (q[0].y - bx.y1) * 2; if (d < hd) { hd = d; h = q[0] } }
    { const k = h.x + ',' + h.z; const q = cols.get(k); q.shift(); if (!q.length) cols.delete(k) }
    at = h
    const cur = world.at(bot, h.x, h.y, h.z)
    if (!cur || (world.isSolid(cur) && !h.swap)) continue
    if (h.scoop && !inv.has(bot, 'bucket') && !await base().withdraw(bot, 'bucket', 1).catch(() => 0)) { log('build', `no bucket for the water at ${move.fmt(h)}`); failLeftover(bot, h); continue }
    const filler = inv.items(bot).find(i => (h.rim ? /^cobblestone$/ : /^(dirt|coarse_dirt)$/).test(i.name))
    if (!filler && h.rim) { log('build', `no cobblestone in hand for the footing's gap at ${move.fmt(h)}`); continue }
    if (!filler) { log('build', 'out of dirt to fill holes with'); break }
    if (!h.swap && !world.isAirish(cur) && !world.isLiquidWater(cur)) await act.dig(bot, h, { force: true, allowZones: ['build', 'base'], timeoutMs: 4000 })
    if (!act.reach(bot, h, 4.3) || (h.swap && onIt(bot, h))) {
      // (A STAND OF MY WALK that reaches it, walked to in legs. None, and it lies under the build: a miss with no walk - ten of the chest cellar's, shut in under the hall, took 30 to 40 s each
      //  from the floor over them, "4.1b off, dy -4", 2026-12-24 17:01. Outside, the walker may have a way of its own)
      await walkReach(bot).catch(() => null); const st = holeStandFor(bot, h); const inside = h.x >= bx.x1 && h.x <= bx.x2 && h.z >= bx.z1 && h.z <= bx.z2
      if (st === false && inside) { failLeftover(bot, h); continue }
      let r = st ? await goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'fill', { place: false, shouldStop }) : null
      if (!(st && act.reach(bot, h, 4.6)) && !inside) r = await goSite(bot, new goals.GoalNear(h.x, h.y + 1, h.z, 3), 'fill', { shouldStop })
      if (r && r.why === 'stopped') break
      if (!act.reach(bot, h, 4.8)) { failLeftover(bot, h); continue }
    }
    // (THE GAP I CAME IN BY: a hole under a wall is a way into the room behind it, filled from in there it shut me in. Down outside first, and from there; else another round's)
    if (wallsMeIn(bot, h)) {
      const home = mem.get().home; if (home) await move.travel(bot, home, { range: 3, shouldStop, label: 'out, before the gap is filled' }).catch(() => null)
      await walkReach(bot).catch(() => null)
      if (!act.reach(bot, h, 4.3)) { const st = wallsMeIn(bot, h) ? null : outsideStandFor(bot, h); if (st) await goSite(bot, new goals.GoalBlock(st.x, st.y, st.z), 'fill', { place: false, shouldStop }) }
      if (!act.reach(bot, h, 4.6) || wallsMeIn(bot, h)) { failLeftover(bot, h); continue }
    }
    if (h.scoop) { await require('./farm').useBucketAt(bot, 'bucket', { x: h.x + 0.5, y: h.y + 0.4, z: h.z + 0.5 }, h).catch(() => false); if (isSourceAt(bot, h.x, h.y, h.z)) failLeftover(bot, h); else { fixed++; log('build', `scooped the water at ${move.fmt(h)} - no part of the ${job.name}`) } continue }
    if (h.swap && world.isSolid(cur)) { if (onIt(bot, h) || !await act.dig(bot, h, { own: true, force: true, noWalk: true, reachMax: 4.8 /* the walk's own word above, and the place's below */, allowZones: ['build', 'base'], timeoutMs: 8000 }).catch(() => false)) { failLeftover(bot, h); continue } }
    let no = await freeCell(bot, h, 'hole', { out: true }); let put = false
    for (let n = 0; n < 2 && !no && !put && act.reach(bot, h, 4.8); n++) {
      put = await act.place(bot, h, filler.name, { allowZones: ['build', 'base'], sneak: false })
      if (!put) no = await freeCell(bot, h, 'hole', { out: true }) // (it walked in meanwhile)
    }
    if (put) fixed++
    else { if (no) log('build', `the hole at ${move.fmt(h)} waits: ${no}`); failLeftover(bot, h) }
  }
  surveyCache = null
  log('build', `filled ${fixed} of ${holes.length} holes round the ${job.name}`)
  return fixed
}

// ---- completion: derived from the world, never latched --------------------------------------------
let surveyCache = null // { at, v }
// (scaffold and holes are only looked for once every cell stands - until then there is building to do anyway;
//  `full` asks for them regardless)
function survey (bot, maxAgeMs = 0, { full = false } = {}) {
  if (!job) return null
  if (surveyCache && Date.now() - surveyCache.at <= maxAgeMs && (!full || surveyCache.v.full)) return surveyCache.v
  const st = status(bot)
  allStands = st.done === st.total && !st.unknown ? fndKey() : null
  const look = site && (full || st.done === st.total)
  const v = { cellsLeft: st.total - st.done, unknown: st.unknown, snapshot: !!site, full: !!look, scaffold: look ? scaffoldList(bot) : [], holes: look ? holesList(bot) : [], turned: look ? wrongWay(bot) : [], details: look ? detailsOff(bot) : [], gates: look ? gatesLeft(bot, true) : [] }
  surveyCache = { at: Date.now(), v }
  return v
}
// Every cell stands (in loaded chunks - unloaded counts as not known, so not complete), no scaffold is
// left and no hole in the ground.
function complete (bot) {
  const s = survey(bot)
  return !!s && s.cellsLeft === 0 && s.snapshot && !s.scaffold.length && !s.holes.length && !s.turned.length && !s.details.length && !s.gates.length && !grassOpen(bot)
}
// THE ITEMS THE JOB PLACES - every cell's item and its second step's (then), a stand-in a cell accepts (acceptsFor) counted
// with them: what a deposit keeps whole while the window cannot be read (director bandKeep, the site not loaded). Once a job
const usesMemo = { job: null, set: null, alts: null, m: new Map() }
function jobUses (bot, name) {
  if (!job || !name) return false
  if (usesMemo.job !== job) {
    const md = world.data(bot); const set = new Set()
    for (const c of job.cells) { if (c.clear) continue; let it = null; try { it = itemOf(c, md) } catch {} if (it) set.add(it); if (c.then) set.add(c.then) }
    usesMemo.job = job; usesMemo.set = set; usesMemo.alts = [...set].map(n => acceptsFor(n)).filter(Boolean); usesMemo.m = new Map()
  }
  let v = usesMemo.m.get(name); if (v === undefined) { v = usesMemo.set.has(name) || usesMemo.alts.some(re => re.test(name)); usesMemo.m.set(name, v) }
  return v
}
function siteLoaded (bot) {
  if (!job) return false
  const r = siteRegion(job)
  for (const [x, z] of [[r.x1, r.z1], [r.x2, r.z1], [r.x1, r.z2], [r.x2, r.z2]]) if (!world.at(bot, x, job.box.y1, z)) return false
  return true
}
// Does the site want the builder? Near it: anything left (a missing cell - a creeper hole is a repair -,
// scaffold, a hole) that isn't resting until tomorrow. Away from it: the last look said so, or the last
// look is a Minecraft day old (go and see - cheap upkeep, never a spin: at most one check a day when done).
let lastCheckWrite = 0
function needsWork (bot) {
  if (!job) return false
  if (!siteLoaded(bot)) {
    const m = mem.get().siteCheck
    return !m || !m.complete || Date.now() - m.at > 20 * 60000
  }
  ensureSnapshot(bot)
  const s = survey(bot, 15000)
  const done = s.cellsLeft === 0 && s.snapshot && !s.scaffold.length && !s.holes.length && !s.turned.length && !s.details.length && !s.gates.length && !grassOpen(bot)
  const m = mem.get().siteCheck
  if (!m || m.complete !== done || Date.now() - lastCheckWrite > 5 * 60000) { lastCheckWrite = Date.now(); mem.set('siteCheck', { at: Date.now(), complete: done }) }
  if (done) return false
  if (s.cellsLeft > 0 || !s.snapshot) return true
  return s.scaffold.some(p => !resting(bot, p)) || s.holes.some(p => !resting(bot, p)) || s.turned.some(p => !tdResting(bot, p)) || s.details.some(p => !tdResting(bot, p) && supplied(bot, detailOf(bot, p))) || s.gates.some(p => !tdResting(bot, p)) || !!grassDue(bot)
}
// Every cell stands: the finishing round - leftover obstructions, scaffold down, holes filled. Returns
// true when it changed something (nothing changed = the director backs off).
const SITE_NEAR = 40
async function finish (bot, { shouldStop } = {}) {
  if (!job) return false
  if (!ensureSnapshot(bot)) return false
  // from afar every walk to a scaffold block would time out and count against it: be there first
  const bx = job.box; const mid = { x: Math.round((bx.x1 + bx.x2) / 2), y: bx.y1, z: Math.round((bx.z1 + bx.z2) / 2) }
  // (NEAR IS ONE NUMBER, what sends it there is what it is there by: asked to within 8 of the middle - rooms behind shut doors - from 63 off, it stood in a gap between the east wall and its hedge, "no way",
  //  the round over with nothing done, and the next one broke the hedge to get out, 2026-12-25)
  const far = () => world.dist2(bot.entity.position, mid) > SITE_NEAR
  if (far()) { await move.travel(bot, mid, { range: SITE_NEAR, shouldStop, label: 'to site' }); if (far()) return false }
  const s0 = survey(bot)
  log('build', `${job.name}: every block stands - finishing (${s0.scaffold.length} scaffold, ${s0.holes.length} holes in the ground${s0.turned.length ? `, ${s0.turned.length} blocks the wrong way round` : ''}${s0.details.length ? `, ${s0.details.length} not in the state they are drawn in` : ''}${s0.gates.length ? `, ${s0.gates.length} doors and gates to set` : ''})`)
  if (otherWork(bot, s0) && mem.get().gatesSet) mem.set('gatesSet', null)
  // the ground first - a minute's work, and behind the day-long teardown it never got a turn before dusk
  // (and before the trees: behind them its first round began at dusk, "filled 0 of 213", and its look for the holes the build shuts in went out from a treetop, 2026-12-24 16:55)
  if (s0.holes.length) await ensureScaffold(bot, 32, { shouldStop }).catch(() => {})
  // (A BREATH AFTER EACH: with nothing to do every step is a look over the whole castle and no more, six in a row held the event loop - and the reflexes with it - for 1.7 and 1.9 s, 2026-12-25)
  let did = 0; const add = async n => { did += n; await new Promise(resolve => setImmediate(resolve)) }
  await add(await finishSite(bot, { shouldStop }))
  // then the stray blocks, then what lies the wrong way round - while the scaffold still stands to reach it from - then our scaffold down; the leftover canopy leaves last (a
  // day of leaf-clearing walks left the scaffold standing, 2026-09-23 - and leaves are taken without towering)
  await add(await clearSite(bot, { finishing: true, shouldStop, leaves: false }))
  if (s0.scaffold.length || s0.turned.length || s0.details.length || s0.gates.length) await ensureScaffold(bot, 32, { shouldStop }).catch(() => {})
  await add(await turnWrong(bot, { shouldStop }))
  await add(await setDetails(bot, { shouldStop })) // (its pillars come down with the scaffold)
  await add(await removeScaffold(bot, { shouldStop }))
  await add(await clearSite(bot, { finishing: true, shouldStop }))
  surveyCache = null; if (!otherWork(bot, survey(bot, 0, { full: true }))) await add(await tendGrass(bot, { shouldStop }).catch(e => { log('build', `the grass's stair threw: ${e.message}`); return 0 })); else await add(0)
  surveyCache = null; if (!otherWork(bot, survey(bot, 0, { full: true }))) await add(await setGates(bot, { shouldStop })); else await add(0) // (the last of all: any walk after it opens them again)
  surveyCache = null
  if (complete(bot)) { log('build', `${job.name} complete: every block in place, no scaffold, the ground made good`); mem.set('siteCheck', { at: Date.now(), complete: true }) }
  return did > 0
}

// THE SHAFT'S HATCHES OPEN while the build goes on (job.hatches): each one in reach, shut, with its ladder under it - never
// one the body stands on. After every placing: a hatch just placed comes out shut, and one placed shut before is opened
// whenever the body passes by it. (A hatch that would not open rests ten minutes - after every placing a refused click was
// paid again for each block laid beside the shaft; audit H13-1)
const hatchFailed = new Map()
async function openHatches (bot) {
  if (!job || !job.hatches || !job.hatches.length) return
  const under = new Set(require('./gather').standingOn(bot).map(key))
  for (const c of job.hatches) {
    const pos = new Vec3(c.x, c.y, c.z)
    if (under.has(key(c)) || !act.reach(bot, pos, 4.3) || Date.now() - (hatchFailed.get(key(c)) || 0) < 600000) continue
    const b = world.at(bot, c.x, c.y, c.z); const u = world.at(bot, c.x, c.y - 1, c.z)
    if (!b || b.name !== c.name || world.isOpenTrapdoor(b) || !u || u.name !== 'ladder') continue
    const ok = await act.useOn(bot, pos, null, { accept: b2 => world.isOpenTrapdoor(b2), noWalk: true, allowZones: ['build', 'base'] }).catch(() => false)
    if (ok) hatchFailed.delete(key(c)); else hatchFailed.set(key(c), Date.now())
    log('build', `the shaft's hatch at ${move.fmt(c)} ${ok ? 'opened - the ladder is the way up and down while the build goes on' : 'would not open'}`)
  }
}
// THE GATES AS DRAWN, at the finish: a gate's open state and which of its two ways it faces are no part of "done" (counts, gateTurned) - the walks open them - so the last
// round sets each one the blueprint draws open or shut, a click from beside it (and the shaft's hatches: job.hatches, and
// the wooden doors - left open by the walks, move.crossDoor; the lower half's click swings both)
const gateCell = c => !!c.props && c.props.open != null && (/_fence_gate$/.test(c.name) || !!c.hatch || (/_door$/.test(c.name) && !/^iron_/.test(c.name) && c.props.half === 'lower'))
function gatesOff (bot) {
  if (!job) return []
  return job.cells.filter(c => { if (!gateCell(c)) return false; const b = world.at(bot, c.x, c.y, c.z); if (!b || b.name !== c.name) return false; const p = propsOf(b); return p.open != null && (String(p.open) !== String(c.props.open) || gateTurned(c, p)) })
}
const gatesKey = () => `${job.name}@${key(job.origin)}#2` // (#2: set again from the start, the first round turned gates the wrong way)
// (set once, at the very end: a door somebody opens in the finished house is theirs to open. Work on the build after that opens them for the walks again: finish.
//  And the ones A WALK OF MINE opened since, whichever it was - the way home, a flee: noted at the click, put back by the next finish)
// (resting: with those that wait their days - not work, but not as drawn either: complete() waits for them)
const gatesLeft = (bot, resting = false) => { if (mem.get().gatesSet !== gatesKey()) return gatesOff(bot); const o = mem.get().gatesOpened || []; return o.length ? gatesOff(bot).filter(c => o.includes(key(c)) && (resting || !tdResting(bot, c))) : [] }
function noteGateClick (bot, b) {
  if (settingGates || !job || !b || !b.position || mem.get().gatesSet !== gatesKey()) return
  const p = b.position; const c = job.index.get(key({ x: p.x, y: /_door$/.test(b.name) && propsOf(b).half === 'upper' ? p.y - 1 : p.y, z: p.z }))
  if (!c || !gateCell(c) || gateIsOff(bot, c)) return // (off before my click: theirs)
  mem.update(m => { m.gatesOpened = m.gatesOpened || []; if (!m.gatesOpened.includes(key(c))) m.gatesOpened.push(key(c)) })
}
const otherWork = (bot, s) => s.cellsLeft > 0 || !s.snapshot || s.scaffold.some(p => !resting(bot, p)) || s.holes.some(p => !resting(bot, p)) || s.turned.some(p => !tdResting(bot, p)) || s.details.some(p => !tdResting(bot, p) && supplied(bot, detailOf(bot, p)))
// one door, gate or hatch as it is drawn, from where I stand
async function setGate (bot, c) {
  const at = new Vec3(c.x, c.y, c.z)
  const set = (v, yaw = null) => act.useOn(bot, at, null, { accept: q => q.name !== c.name || String(propsOf(q).open) === v, noWalk: true, allowZones: ['build', 'base'], yaw }).catch(() => false)
  const turn = /_fence_gate$/.test(c.name) ? yawOf(c.props.facing) : null
  // (a gate facing the other way: shut, then opened with the look the way it is drawn: it turns to that; then shut again if it is drawn so)
  if (gateTurned(c, propsOf(bot.blockAt(at)))) { if (await set('false')) await set('true', turn) }
  // (and every opening of a gate with that look: it opens away from the body, and a click from the other side turned the one that faced right - 2 turned became 12 in two days of setting them, 2026-12-24)
  return set(String(c.props.open), turn)
}
// THE DOOR BEHIND ME IS PUT BACK: a walk opens the doors on its way and left them so. Setting them one by one the next walk opened again what was right - a whole day of it and more were off
//  than before, 2026-12-24. While they are set each one a leg went through is put as it is drawn, from the first stand behind it; in the finished build those that were as drawn before the walk
//  (one that somebody else left open is theirs)
let settingGates = false
const gatesDone = () => settingGates || (!!job && mem.get().gatesSet === gatesKey())
const gateIsOff = (bot, c) => { const b = world.at(bot, c.x, c.y, c.z); if (!b || b.name !== c.name) return false; const p = propsOf(b); return p.open != null && (String(p.open) !== String(c.props.open) || gateTurned(c, p)) }
const gatesOn = route => { const on = new Set(route.map(key)); return job.cells.filter(c => gateCell(c) && !c.hatch && on.has(key(c))) } // (never a hatch behind me: it is my way back)
async function shutBehind (bot, mine) { for (const c of mine) if (gateIsOff(bot, c) && act.reach(bot, new Vec3(c.x, c.y, c.z), 4.3)) await setGate(bot, c) }
// (the nearest by the walk first, all in reach from each stand; at the end out of the walls, the doors shut on the way)
async function setGates (bot, { shouldStop } = {}) {
  const stop = () => !!shouldStop && shouldStop(); const first = gatesLeft(bot).length; if (!first || stop()) return 0
  const all = mem.get().gatesSet !== gatesKey(); const b = job.box; const tries = new Map(); const near = c => act.reach(bot, new Vec3(c.x, c.y, c.z), 4.3)
  const walk = (goal, label) => goSite(bot, goal, label, { place: false, dig: false, shouldStop }).catch(() => null)
  const search = async () => { const f = world.standCell(bot); if (!reach || !reach.start || key(reach.start) !== key(f)) { const prev = reach; reach = null; await walkReach(bot).catch(() => null); if (!reach) reach = prev } return reachCurrent(bot) && !reach.capped }
  const set = async c => { if (!stop() && (tries.get(key(c)) || 0) < 3 && near(c)) { tries.set(key(c), (tries.get(key(c)) || 0) + 1); await setGate(bot, c) } }
  // (THE HATCHES OVER THE LADDERS LAST, the highest first, each from under it: shut, it is the end of the way up, and shut from above I am the one shut in. And no doorway is a stand: the door
  //  would shut on me)
  // (A SHAFT WITH TWO: one of mine shut under it, as drawn since an earlier round, and there is no way up to the open one for good - 163 searches and 30s on the ladder a round, 2026-12-25. Those under it are
  //  opened first, the lowest first, each from under it, and are off again then: the highest first shuts them on the way down)
  const toHatch = (c, st) => walk(st ? new goals.GoalBlock(st.x, st.y, st.z) : new goals.GoalNear(c.x, c.y - 3, c.z, 1), 'hatch')
  const openUnder = async (c, went) => {
    for (const u of (job.hatches || []).filter(q => q.x === c.x && q.z === c.z && q.y < c.y).sort((p, q) => p.y - q.y)) {
      const at = new Vec3(u.x, u.y, u.z); const shut = () => { const q = bot.blockAt(at); return !!q && q.name === u.name && String(propsOf(q).open) === 'false' }; if (stop() || !shut()) continue
      const f = world.feetPos(bot); if (f.x === c.x && f.z === c.z && f.y > u.y) continue // (over it already)
      await toHatch(u, await search() ? reachStandFor(bot, u, q => { const g = job.index.get(key(q)); return !(g && gateCell(g)) && q.y + 1 < u.y }) : null)
      if (stop() || !near(u) || world.feetPos(bot).y + 1 >= u.y) return false
      mem.update(m => { m.gatesOpened = [...new Set((m.gatesOpened || []).concat(key(u)))] }); went.delete(key(u)); tries.delete(key(u))
      await act.useOn(bot, at, null, { accept: q => q.name !== u.name || String(propsOf(q).open) === 'true', noWalk: true, allowZones: ['build', 'base'] }).catch(() => false)
      if (shut()) return false
      log('build', `opened the hatch at ${move.fmt(u)} on the way to the one at ${move.fmt(c)}`)
    }
    return true
  }
  const onReach = async () => { for (const c of gatesLeft(bot)) if (!c.hatch && !inDoorway(c)) await set(c) }
  const inDoorway = c => { const f = world.feetPos(bot); return f.x === c.x && f.z === c.z && Math.abs(f.y - c.y) <= 1 }
  const high = async () => { // (what hangs where no stand gets to it - a gate, a hatch as a shutter high on the outside: by a way of my own, before any door is shut)
    if (!await search() || reach.island) return
    await stripByWay(bot, { list: () => gatesLeft(bot).filter(c => !c.hatch && !/_door$/.test(c.name)), wanted: c => gateIsOff(bot, c) && (tries.get(key(c)) || 0) < 3, shouldStop, dig: async c => { await set(c); return !gateIsOff(bot, c) } })
  }
  settingGates = all // (all of them - or the few of mine: another's door I walk through stays as I found it)
  try {
    await high()
    for (let pass = 0; pass < 3 && !stop(); pass++) {
      const went = new Set()
      while (!stop()) {
        await onReach()
        const todo = gatesLeft(bot).filter(c => !went.has(key(c)) && (tries.get(key(c)) || 0) < 3); if (!todo.length) break
        const known = await search(); const doors = todo.filter(c => !c.hatch); const standOk = c => q => { const g = job.index.get(key(q)); return !(g && gateCell(g)) && (!c.hatch || q.y + 1 < c.y) }
        const list = (doors.length ? doors : todo).map(c => { const st = known ? reachStandFor(bot, c, standOk(c)) : null; return { c, st, d: st ? reach.depth.get(key(st)) || 0 : 1e6 + world.dist3(c, world.feetPos(bot)) } }).sort((p, q) => doors.length ? p.d - q.d : q.c.y - p.c.y || p.d - q.d)
        const { c, st } = list[0]; went.add(key(c))
        if (known && !reach.island && !st && !c.hatch && !/_door$/.test(c.name)) continue // (it had its way: the walker finds no other, 30s in vain each)
        // (no stand in the search - a tower's top over its ladder: the walker, no dig and no block, last of all)
        if (c.hatch) { if (!await openUnder(c, went)) continue; await toHatch(c, st); if (world.feetPos(bot).y + 1 < c.y) await set(c); continue }
        await walk(st ? new goals.GoalBlock(st.x, st.y, st.z) : new goals.GoalNear(c.x, c.y, c.z, 3), 'gate')
        if (st && !stop() && !near(c)) await walk(new goals.GoalNear(c.x, c.y, c.z, 2), 'gate') // (a stand at the reach's edge: nearer)
      }
      if (stop() || !await search()) break
      const f = world.standCell(bot); const outside = p => (p.x < b.x1 || p.x > b.x2 || p.z < b.z1 || p.z > b.z2)
      const out = outside(f) ? null : [...reach.cells].map(k => { const [x, y, z] = k.split(',').map(Number); return { x, y, z } }).filter(p => outside(p) && onSiteGround(p) && holdsStill(bot, p)).sort((p, q) => (reach.depth.get(key(p)) || 0) - (reach.depth.get(key(q)) || 0))[0]
      if (out) { await walk(new goals.GoalBlock(out.x, out.y, out.z), 'out of the walls'); await onReach() }
      if (!gatesLeft(bot).some(c => (tries.get(key(c)) || 0) < 3)) break
    }
  } finally { settingGates = false }
  // (what stayed off is not done: it stays on the list and rests 1, 2, 4... days)
  const left = gatesLeft(bot); if (!stop()) { for (const c of left) tdMissed(bot, c); mem.update(m => { m.gatesSet = gatesKey(); m.gatesOpened = left.map(key) }) }
  log('build', `set ${Math.max(0, first - left.length)} of ${first} doors and gates open or shut as the blueprint draws them${left.length ? ` - still off: ${left.slice(0, 8).map(c => `${c.name} ${move.fmt(c)}`).join(', ')}` : ''}`)
  return Math.max(0, first - left.length)
}

function getJob () { return job }
const boxAt = (origin, st, en) => ({ x1: origin.x, y1: origin.y, z1: origin.z, x2: origin.x + en.x - st.x, y2: origin.y + en.y - st.y, z2: origin.z + en.z - st.z })
// a build's box from its record, loaded or not (movebase right after a boot saved the hub with no box: the job was still
// loading, and the hub read as someone else's place, 2026-10-06)
async function boxFor (bot, name, origin, prefs) { const s = await loadSchematic(name, bot.version, prefs || null); return boxAt(origin, s.start(), s.end()) }
function snapshotInfo (bot) {
  if (!job) return null
  const r = siteRegion(job)
  return { taken: !!site, at: site && site.at, file: siteFile(job), region: r, kinds: site ? site.palette.length : 0, loaded: siteLoaded(bot) }
}

// (a scaffold top-up AT a stand: the top-up may walk to the chest or the mine, so it ends back on the stand - every tower after
//  a top-up goes through here. The pillar rose where the top-up left the bot, at home, onto our own torch, 2026-10-03; audit)
async function topUpAt (bot, n, at, walkBack, opts = {}, slack = 0) { // (slack: how far off the stand still counts - a pillar foot 1, as its walk lands)
  await ensureScaffold(bot, n, opts).catch(() => {})
  if (opts.shouldStop && opts.shouldStop()) return { ok: false, why: 'stopped' }
  const on = () => { const p = world.feetPos(bot); return world.dist2(p, at) <= slack && Math.abs(p.y - at.y) <= 1 }
  if (on()) return { ok: true }
  const r = await walkBack()
  return on() ? { ok: true } : { ok: false, why: (r && r.why) || 'not back on the stand' }
}
// Filler blocks to stand on while building high (the planner towers with them).
let scaffoldMineFailAt = 0
const SCAFFOLD_WANT = 32 // (THE scaffold stock a build step starts with - the smelt queue keeps cobblestone back to this)
const SCAFFOLD_STACK = 64 // (what a walk to the chest for it brings: one slot either way)
// (AND WHAT THE WINDOW'S OWN DEPOSITS LEAVE OF A FILLER KIND - the number it is stocked to: kept at SCAFFOLD_WANT, 11 cobblestone went into the chest and out of it at
//  every round's start, twice a round, 44 times in a day, and the roof's way of 40 had climbed with 49 blocks for want of them, 2026-12-23 21:22. A stack is a slot either way)
const scaffoldKeep = nm => FILLER_ITEMS.test(nm) ? SCAFFOLD_STACK : 0
async function ensureScaffold (bot, n = SCAFFOLD_WANT, { shouldStop } = {}) { // (shouldStop: the caller's day - a top-up is never a night descent)
  // cobblestone counts: the pack carries hundreds for the walls and the planner towers on it. Asking for dirt first sent
  // the bot to dig grass at the foot of the west cliff it could not reach, twenty seconds a block for ten minutes, with
  // 250 cobblestone in the pack (2026-09-27). Dirt is dug only when there is no cobblestone either.
  // (THE SCAFFOLD IN THE PACK IS THE SPARE: filler over the build's own claim on it (base.buildNeedOf - the window's blocks,
  //  the band's anchors), the ring's own reading (ringFiller) and the walks' (move.scaffoldOk). Counted whole, 30 andesite the
  //  window wanted for its own cells made "32 in hand" here while the rings had 9: "ring waits: 2 filler short" 108 times in
  //  ten minutes with 5817 cobblestone in the chests and 5 in the pack, 2026-11-15 06:10-06:20; audit)
  const base = require('./base')
  const filler = () => ringFiller(bot).reduce((s, e) => s + e.spare, 0)
  // (what the pack must hold of a kind before any of it is spare: the build's claim less what is in hand - none for a kind
  //  the band claims whole (Infinity: an anchor), never taken as scaffold)
  const claimGap = nm => { const c = base.buildNeedOf(nm); return c === Infinity ? null : Math.max(0, c - inv.count(bot, nm)) }
  const KINDS = ['andesite', 'diorite', 'tuff', 'dirt', 'cobbled_deepslate', 'cobblestone']
  // A STACK, NOT THE HANDFUL SHORT: the walk to the chest is the cost, ~50s from the upper floors, and it fetched what the next way
  // lacked to the block - 12 walks in a night, 1 to 13 dirt each, 437s, with 118 dirt and 7623 cobblestone banked, 2026-12-23. And
  // at the chests anyway the stack is filled before the step climbs. (The mine and the ground are asked for `n` only, as before)
  const home0 = mem.get().home; const atHome = !!home0 && world.dist3(bot.entity.position, home0) < 24
  // (AND THE FILLER STACKS ALREADY BEGUN FILLED, at the chests: 17 diorite and 4 dirt lie in a slot each beside the cobblestone's - full, they are the way's next forty
  //  blocks for no slot more. The roof's way stopped at 35 with 1 block over, 8 cells round its top, and a third of what it lays is not caught again on the way down,
  //  2026-12-23 21:36. From 16 of room in a stack: not a chest opened for a handful. Only what the build does not want of it, as below)
  const fillBegun = async () => {
    if (!atHome) return
    const st = (cachedStatus(bot) || {}).need || {}
    for (const nm of KINDS) {
      const h = inv.count(bot, nm); if (!(h > 0) || claimGap(nm) == null) continue
      const k = Math.min(Math.ceil(h / 64) * 64 - h, base.buildNeedOf(nm) + SCAFFOLD_STACK - h, Math.max(0, base.bankCount(nm) - (st[nm] || 0)))
      if (k >= 16) await base.withdraw(bot, nm, k).catch(() => 0)
    }
  }
  if (filler() >= (atHome && KINDS.some(k => base.bankCount(k) > 0) ? Math.max(n, SCAFFOLD_STACK) : n)) { if (n >= SCAFFOLD_WANT) await fillBegun(); return true } // (a round's stocking, not a pillar's four blocks asked for in the middle of a step near home: that was a walk to the chests; audit)
  // (what the build does not place first: the castle's own andesite, tuff and coarse dirt went up as scaffold while its 559
  //  andesite cells were short, and the bank ran dry of filler, 2026-10-06. Still taken last - a tower over none)
  const need = (cachedStatus(bot) || {}).need || {}
  // (the spare first - only what is over the build's need of it - then a second pass for the rest; audit)
  const spare = nm => Math.max(0, base.bankCount(nm) - (need[nm] || 0))
  const want = Math.max(n, SCAFFOLD_STACK)
  const fromBank = async () => {
    for (const name of KINDS) {
      const have = filler()
      if (have >= want) return
      const gap = claimGap(name); if (gap == null) continue
      // (over `n` only what fills a stack already begun - by this withdraw or before it: a second kind for the rest is a slot of the
      //  window's blocks, three or four free at a round's start; audit)
      const base0 = have < n ? n - have + gap : 0; const h = inv.count(bot, name); const fill = Math.ceil((h + base0) / 64) * 64 - h
      const k = Math.min(want - have + gap, Math.max(base0, fill), spare(name))
      if (k > 0) await base.withdraw(bot, name, k).catch(() => 0)
    }
    for (const name of KINDS) {
      const have = filler()
      if (have >= n) return
      const gap = claimGap(name); if (gap == null) continue
      if (base.bankCount(name) > 0) await base.withdraw(bot, name, n - have + gap).catch(() => 0)
    }
  }
  await fromBank()
  if (filler() >= n) { await fillBegun(); return true }
  // (the bank has it but the pack was full: room first, at the chests beside home, then the bank again - the full pack's
  //  failed withdraw went straight on to the mine, 32 cobblestone dug at y15 at dusk with 3762 in the chest, 2026-10-03)
  { const home = mem.get().home
    if (filler() < n / 2 && KINDS.some(k => base.bankCount(k) > 0) && inv.freeSlots(bot) <= 4 && home && world.dist3(bot.entity.position, home) < 24) {
      log('build', `pack nearly full (${inv.freeSlots(bot)} free) with scaffold in the chest - depositing, then the chest again`)
      await base.depositHaul(bot, { shouldStop }).catch(() => {})
      await fromBank()
      if (filler() >= n / 2) return true
    } }
  // (none banked: cobblestone from the mine at home first - the castle burns it as stone anyway, and the mine is a
  //  known walk; the surface dirt round home is protected ground, so "27 dirt" explored 104 blocks out, and the
  //  pathfinder stepped the bot into a roofed water pocket there - drowned with 390 items, 2026-09-28. Dirt only
  //  when the mine gave nothing.)
  // (and short of the want with the bank now EMPTY of every kind: the next top-up finds nothing either - a handful at a time
  //  (1-9 cobblestone) the step walked the 50 blocks to the chest seven times in seven minutes, 2026-10-04. The mine's
  //  haul now, not the next walk for a handful)
  const bankDry = !KINDS.some(k => base.bankCount(k) > 0)
  // (a mine trip that brought nothing rests this second trigger ten minutes - the urgent one below half still tries; audit)
  if (filler() < n / 2 || (bankDry && filler() < n && Date.now() - scaffoldMineFailAt > 10 * 60000)) {
    const cobbleBefore = inv.count(bot, 'cobblestone')
    const short = n - filler()
    // (room in the pack first, at the chests beside home: last round's kit filled it, the mine said "pack full" at 0 of 32
    //  and walked the haul home and back - 1.5 minutes a round, 2026-09-29. The kit comes out again right after this)
    const home = mem.get().home
    if (inv.freeSlots(bot) <= 4 && home && world.dist3(bot.entity.position, home) < 24) { log('build', `pack nearly full (${inv.freeSlots(bot)} free) - depositing before the mine trip for scaffold`); await base.depositHaul(bot, { shouldStop }).catch(() => false) }
    // (a trip's worth, not a round's: the foundation's cells are cobblestone too and took each 32 the step it came, so every
    //  round walked to the mine again - 1-3 minutes a round, 2026-09-29. What the foundation still wants rides along, two
    //  stacks at most)
    // (and the whole build's cobblestone - stone is smelted cobble, the castle ~900 short: the mine walk is the fixed cost, so
    //  a trip fills the pack; the smelt queue's keep-back holds the scaffold's and the foundation's share; audit)
    const fnd = job ? job.cells.filter(q => q.foundation && q.name === 'cobblestone' && cellDone(bot, q) !== true).length : 0
    let whole = 0; try { whole = (require('./materials').planFor(bot, cachedStatus(bot).need).raw || {}).cobblestone || 0 } catch {}
    const room = Math.max(1, inv.freeSlots(bot) - 2) * 64
    const ask = Math.max(short, 32, Math.min(room, 256, short + fnd + whole)) // (four stacks: ~10 minutes at the face, not the half-hour a full pack would hold the building up for)
    log('build', `getting ${ask} cobblestone from the mine to scaffold with${fnd || whole ? ` (and ${fnd} foundation cells, ${whole} for the build's stone)` : ''}`)
    await require('./craft').ensure(bot, 'cobblestone', inv.count(bot, 'cobblestone') + ask, { noWithdraw: true, shouldStop }).catch(() => false)
    if (inv.count(bot, 'cobblestone') <= cobbleBefore) scaffoldMineFailAt = Date.now()
  }
  if (filler() < n / 2) { log('build', `getting ${n - filler()} dirt to scaffold with`); await require('./craft').ensure(bot, 'dirt', inv.count(bot, 'dirt') + (n - filler()), { noWithdraw: true, shouldStop }).catch(() => false) }
  return true
}

// WHAT A BLUEPRINT COSTS TO GATHER, by the block the bot would place: count, seconds a unit by the planner's own route, the
// raw metal it takes - and the ones out of all proportion flagged, for the operator to keep, skip or swap before a build
// starts (the hub's 23 anvils were ~700 raw iron and its lamp posts 420 raw copper, found only when the gathering began,
// 2026-10-03). prefs: choices to price in (the panel's check asks with none)
const COST_METALS = ['raw_iron', 'raw_copper', 'raw_gold', 'diamond', 'emerald', 'lapis_lazuli', 'redstone']
const COST_HINT = { lightning_rod: 'oak_fence', end_rod: 'oak_fence', copper_block: 'stone_bricks', cut_copper: 'stone_bricks', cherry_leaves: 'oak_leaves', cherry_log: 'oak_log', azalea_leaves: 'oak_leaves', flowering_azalea_leaves: 'oak_leaves', mangrove_leaves: 'oak_leaves', iron_block: 'smooth_stone', gold_block: 'yellow_concrete', diamond_block: 'light_blue_concrete', emerald_block: 'lime_concrete' }
const COST_DECOR_RE = /anvil|_head$|_skull$|_banner$|^(bell|lodestone|enchanting_table|jukebox|beacon|conduit|lectern|brewing_stand|cauldron|grindstone|smithing_table|cartography_table|fletching_table|loom|stonecutter|blast_furnace|smoker|composter|flower_pot|potted_.*|candle|.*_candle|chain|end_rod|lightning_rod)$/
async function costReport (bot, name, prefs = null) {
  const s = await loadSchematic(name, bot.version, prefs)
  const md = world.data(bot)
  const m = require('./materials'); const pl = m.getPlanner(bot)
  const kinds = new Map()
  const st = s.start(); const en = s.end()
  for (let y = st.y; y <= en.y; y++) {
    await new Promise(r => setImmediate(r)) // (a layer at a time: body first)
    for (let z = st.z; z <= en.z; z++) for (let x = st.x; x <= en.x; x++) {
      const b = s.getBlock(new Vec3(x, y, z)); if (!b || b.name === 'air') continue
      const item = itemForBlock(b.name, b.getProperties(), md)
      const e = kinds.get(b.name) || { block: b.name, count: 0, item: null }
      if (item) { e.count++; e.item = item } // (a door's upper half, a bed's head: no item of their own)
      kinds.set(b.name, e)
    }
  }
  const rows = []
  for (const e of kinds.values()) {
    if (!e.count || !e.item) continue
    let unit = Infinity; try { unit = pl.cost(m.nodeOf(e.item)) } catch {}
    let raw = {}; try { raw = pl.plan({ [m.nodeOf(e.item)]: e.count }, { stock: () => 0, inFlight: () => 0 }).raw || {} } catch {}
    const metal = {}; for (const k of COST_METALS) if (raw[k] >= 1) metal[k] = Math.ceil(raw[k])
    rows.push({ block: e.block, item: e.item, count: e.count, unitSec: Number.isFinite(unit) ? Math.round(unit * 10) / 10 : null, totalSec: Number.isFinite(unit) ? Math.round(unit * e.count) : null, metal })
  }
  const total = rows.reduce((a, r) => a + (r.totalSec || 0), 0)
  // the typical block's price (by count): a flag is a block far dearer than the build's own run of blocks
  const units = rows.filter(r => r.unitSec != null).map(r => [r.unitSec, r.count]).sort((a, b) => a[0] - b[0])
  let med = 0; { let acc = 0; const half = units.reduce((a, u) => a + u[1], 0) / 2; for (const [u, n] of units) { acc += n; if (acc >= half) { med = u; break } } }
  for (const r of rows) {
    const why = []
    if (r.unitSec == null) why.push('no way to get it here')
    for (const [k, n] of Object.entries(r.metal)) if (n >= 64) why.push(n + ' ' + k.replace(/^raw_/, ''))
    const share = total ? (r.totalSec || 0) / total : 0
    if (share >= 0.08 && r.unitSec != null && r.unitSec >= 5 * Math.max(1, med)) why.push(Math.round(share * 100) + '% of all the gathering')
    r.share = Math.round(share * 1000) / 10
    if (why.length) { r.flag = why.join(', '); r.suggest = COST_HINT[r.block] ? 'swap:' + COST_HINT[r.block] : COST_DECOR_RE.test(r.block) ? 'skip' : null }
  }
  rows.sort((a, b) => (b.totalSec == null) - (a.totalSec == null) || (b.totalSec || 0) - (a.totalSec || 0))
  return { name, total, typicalUnitSec: med, kinds: rows.length, blocks: rows.reduce((a, r) => a + r.count, 0), flagged: rows.filter(r => r.flag), top: rows.slice(0, 12) }
}

module.exports = { handedOver, siteGround, leftNow, wokeSince, restsFor, isBuiltCell, setDown, changed, registerBuilt, siteFloor, othersWork, combsShort, noteGateClick, nearlyDone, cellsOpened, ourScaffold, stepPace, closingPace, siteLoaded, keepsBuild, wayLaidGone, jobUses, holeFaceAt, sinkAt, pocketHere, walkModelOver, walkProtected, designFor, boxFor, costReport, missingAnchors: () => missingAnchorItems.slice(), walkModel, walkReach, reachStandFor, strayAt, takeStray, siteScaffoldTakeable, wayOut, wayOutPoint, FILLER_ITEMS, SCAFFOLD_WANT, scaffoldKeep, cachedStatus, exactWood, isOpenCell, INFILL_RE, infillItem, unsourced, strayBuildBlocks,
  finishSite, woodClass, woodForm, acceptsFor, itemOf, LOG_ANY, PLANKS_ANY, ensureScaffold, unskippedObstructions, setJob, getJob, status, PACK_KINDS, nextNeeds,
  buildStep, clearSite, obstructions, removeScaffold, siteScaffoldTeardown, loadSchematic, cellDone, cellsDone, inBox, placeCell, registerJob, key,
  complete, needsWork, finish, survey, scaffoldList, holesList, ensureSnapshot, snapshotInfo, snapName,
  // pure helpers (offline checks)
  describe, plansFor, predict, yawOf, facingOfYaw, wantOf, nameOk, partOk, itemForBlock, thenItem, stepOf, stepItem, needsOf, propsOf, KEY_PROPS, COUNT_PROPS
}
