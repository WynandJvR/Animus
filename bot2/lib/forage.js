'use strict'
// FORAGE - the gathering and the handwork beyond digging, chopping, mining and hunting: the plants of every dye, shears
// work (leaves, grass, vines, honeycomb), snow, pumpkins carved, logs stripped, concrete set at the water's edge, bone
// meal out of a composter, obsidian off a lava pool. The planner (materials.js) names these raws and handwork; this
// module is the ONE gatherer of each (gather) and the one worker of each piece of handwork (process).
// A source is searched for a bounded number of trips: not found round this home, it is marked EXHAUSTED - no route, so
// its cells wait and the planner takes another source of the same thing (materials.hasRoute / route()). A sighting of
// it (gather.survey watches for exactly the exhausted ones) or a new home opens it again - conditions, never a timer.
// A rare biome's block (sea pickles, cocoa, acacia leaves) therefore never holds a build: it costs three trips at most.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const mem = require('./memory')
const reflex = require('./reflex')
const { log } = require('./log')

const craft = () => require('./craft')
const gather = () => require('./gather')
const mats = () => require('./materials')
const food = () => require('./food')
const base = () => require('./base')

const sleep = ms => new Promise(r => setTimeout(r, ms))
const stopped = ctx => !!(ctx && ctx.shouldStop && ctx.shouldStop())
const key = p => `${p.x},${p.y},${p.z}`

// ---- which raws are ours -------------------------------------------------------------------------------
const LEAVES = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|azalea|flowering_azalea|pale_oak)_leaves$/
// cut with shears: the block itself drops (bare-handed a leaf gives a sapling at best, grass a seed)
const SHEARED = /^(short_grass|fern|vine|dead_bush)$/
// dug with a tool: snow gives snowballs to a shovel only
const DUG = {
  snowball: { blocks: /^(snow|snow_block)$/, tool: 'shovel' },
  moss_block: { blocks: /^moss_block$/, tool: null }
}
// picked by hand (craft.js GATHER holds their blocks, filters and drops: one definition - craft.ensure picks them too)
const PICKED = /^(pumpkin|cactus|bamboo|cocoa_beans|sea_pickle|red_mushroom|brown_mushroom|azalea|flowering_azalea)$/

// spec(raw): how the raw is got, or null when it is not ours
function spec (raw) {
  const f = /^(\w+)_flower$/.exec(raw)
  const plants = mats().DYE_PLANTS
  if (f && plants[f[1]]) {
    // (red: the director's own red_flower trip picks poppies, tulips and rose bushes - the class also counts beetroot)
    const ps = plants[f[1]]
    return { kind: 'plant', blocks: new RegExp(`^(${ps.join('|')})$`), drops: mats().CLASSES[raw] || new RegExp(`^(${ps.join('|')})$`) }
  }
  if (Object.values(plants).some(ps => ps.includes(raw))) return { kind: 'plant', blocks: new RegExp(`^${raw}$`), drops: raw }
  if (raw === 'kelp') return { kind: 'plant', blocks: /^(kelp|kelp_plant)$/, drops: raw, water: true } // (clay.cutKelp)
  if (raw === 'sea_pickle') return { kind: 'plant', blocks: /^sea_pickle$/, drops: raw, water: true } // (clay.divePickles)
  if (PICKED.test(raw)) { const g = craft().GATHER[raw]; if (g) return { kind: 'plant', blocks: g.blocks, drops: raw, filter: g.filter, force: g.force } }
  if (LEAVES.test(raw)) return { kind: 'shears', blocks: new RegExp(`^${raw}$`), drops: raw, leaves: true }
  if (SHEARED.test(raw)) return { kind: 'shears', blocks: new RegExp(`^${raw}$`), drops: raw }
  // compost: tufts of grass or ferns, whichever grows here
  if (raw === 'compostable') return { kind: 'shears', blocks: /^(short_grass|fern)$/, drops: mats().COMPOSTABLE }
  if (DUG[raw]) return Object.assign({ kind: 'dig', drops: raw }, DUG[raw])
  if (raw === 'honeycomb') return { kind: 'honey', drops: raw }
  if (raw === 'ink_sac') return { kind: 'hunt', drops: raw }
  if (raw === 'obsidian') return { kind: 'obsidian', drops: raw }
  // water carried in a bucket (a pour in a build): the empties filled at still water
  if (raw === 'water_bucket') return { kind: 'fill', drops: raw }
  // a place, not a thing: still water to set concrete in
  if (raw === 'water') return { kind: 'site' }
  return null
}
function handles (raw) { return !!spec(raw) }

// ---- the searched-out memory -----------------------------------------------------------------------------
// Per raw, per home: fruitless trips so far, and whether it is exhausted. Three trips, each exploring out in new
// directions (explore's rings turn every leg), is the bounded search; a trip that brings any back starts it over.
const SEARCH_TRIPS = 3
let gen = 0 // moves whenever a raw is marked exhausted or opened again: the planner chooses its routes afresh
function generation () { return gen }
function home () { return mem.get().home }
function sameHome (r) { const h = home(); return !!(r && r.home && h && world.dist2(r.home, h) < 16) }
function record (raw) { const f = mem.get().forage; return f ? f[raw] || null : null }
// (kelp grows in no river or lake, the pickles in the warm sea alone: with no shore of them on record the search is of the sea's land, never of the ground round home)
function exhausted (raw) { if ((raw === 'kelp' || raw === 'sea_pickle') && !gather().knownResource(raw, home(), { maxFromHome: 480 })) return true; const r = record(raw); return !!(r && r.exhausted && sameHome(r)) }
function exhaustedKinds () { return Object.keys(mem.get().forage || {}).filter(exhausted) }
// A trip that brought none counts toward exhaustion only when it SEARCHED and found none (opts.searched): a trip cut
// short - dusk, danger, a full pack, the operator - says nothing about the source, and counted, three short trips shut
// dark oak round a forest of it (audit R7, 2026-09-27). Any gain opens the source again, however the trip ended.
// opts.now: shut at once - the source is there but has nothing to give (nests not full): the survey opens it when one is
// (a bare boolean for opts is `now`, the old call).
// (the last trip that ended with no search made - blocked, stopped, or 'cut' (a full pack, only dead spots cleared): the
//  director's own empty-trip count skips it, as noteTrip does; audit 2026-10-04)
let lastCut = null
function tripWasCut (raw, since) { return !!lastCut && lastCut.raw === raw && lastCut.at >= since }
// A WOOD SEARCHED OUT ROUND HOME STILL HAS ITS OWN COUNTRY, as a plant has its land (landLead): the trees remembered far out,
// else its biome on record. The chop goes there by itself (too far for a day: the expedition) - but the route was shut before
// it was asked: spruce marked searched out on 11-16 while eight groves stood on record 1400 west, and the castle waited on
// spruce_planks with every round sent for something else, 2026-12-22. Ends by itself: a grove found empty is forgotten, and
// its land with it (gather.chop) - none left, no route
function treesLead (raw) {
  const h = home(); if (!h || !/_log$/.test(raw)) return null
  // (three tries at it and no log of it: shut, whatever ended them - a walk that fails or a death on the way leaves the grove or
  //  its land on record, and it set out again for ever. A log of it got, a sighting or a new home opens it; audit 120)
  const r = record(raw); if (r && sameHome(r) && (r.far || 0) >= SEARCH_TRIPS) return null
  const k = gather().knownResource(raw, h, { maxFromHome: 5000 })
  return k ? { x: k.x, y: k.y, z: k.z, biome: 'known trees', d: world.dist2(k, h) } : gather().speciesLand(raw, h)
}
function farTrips (raw) { const r = record(raw); return r && sameHome(r) ? r.far || 0 : 0 }
// An expedition for a wood sets out: counted at the start, so every ending counts - none found, food, nights, a death
function farOut (raw) {
  mem.update(m => { const f = m.forage = m.forage || {}; let r = f[raw]; if (!r || !sameHome(r)) r = f[raw] = { home: m.home ? { x: m.home.x, y: m.home.y, z: m.home.z } : null, fails: 0, exhausted: false }; r.far = (r.far || 0) + 1 })
  gen++
}
function noteTrip (raw, got, why, opts = {}) {
  if (typeof opts === 'boolean') opts = { now: opts, searched: true }
  const now = !!opts.now
  if (got <= 0 && !opts.searched && !now) { log('forage', `${raw}: none this trip, but it was cut short${why ? ' (' + why + ')' : ''} - not counted as searched`); return }
  let flip = null
  mem.update(m => {
    const f = m.forage = m.forage || {}
    let r = f[raw]
    if (!r || !sameHome(r)) r = f[raw] = { home: m.home ? { x: m.home.x, y: m.home.y, z: m.home.z } : null, fails: 0, exhausted: false }
    if (got > 0) { if (r.exhausted) flip = 'open'; r.fails = 0; r.far = 0; r.exhausted = false; return }
    r.fails++
    if (!r.exhausted && (r.fails >= SEARCH_TRIPS || now)) { r.exhausted = true; flip = 'shut' } else if (r.exhausted) { flip = 'still'; if (!(m.expedition && m.expedition.raw === raw)) r.far = (r.far || 0) + 1 } // (its far country may have been the last: the routes are chosen afresh)
  })
  if (flip) gen++
  const r = record(raw)
  if (flip === 'shut') log('forage', `NO ${raw} to be had round this home (${why || r.fails + ' trips searched'}) - its cells wait, and another source is used where there is one; ${sightsFor(raw) ? 'a sighting opens it again' : 'a new home opens it again'}`)
  else if (got <= 0) log('forage', `${raw}: a trip for nothing (${r.fails}/${SEARCH_TRIPS}${why ? ', ' + why : ''})`)
}
// One seen on a walk (gather.survey looks for exactly the exhausted ones): open again.
function seen (raws) {
  let opened = []
  mem.update(m => { for (const raw of raws) { const r = (m.forage || {})[raw]; if (r && r.exhausted) { r.exhausted = false; r.fails = 0; r.far = 0; opened.push(raw) } } })
  if (opened.length) { gen++; log('forage', `seen ${opened.join(', ')} again - the route is open`) }
}
// What the survey watches for: the blocks whose sighting would open an exhausted raw, and the rule a sighting must pass
// (a nest full of honey, a pod ripe, leaves on a tree - not a hedge).
const SIGHT = [
  { raws: r => /_flower$/.test(r) ? mats().DYE_PLANTS[r.replace(/_flower$/, '')] || [] : null },
  { raws: r => r === 'honeycomb' ? ['bee_nest'] : null, ok: (bot, b) => honeyLevel(b) >= 5 },
  { raws: r => r === 'snowball' ? ['snow', 'snow_block'] : null },
  { raws: r => r === 'cocoa_beans' ? ['cocoa'] : null, ok: (bot, b) => age(b) >= 2 },
  // (a pool to quench, never obsidian itself: every portal frame in sight reopened the trip - audit 2026-09-27)
  { raws: r => r === 'obsidian' ? ['lava'] : null, ok: (bot, b) => quenchable(bot, b) },
  { raws: r => r === 'water' ? ['water'] : null, ok: (bot, b) => !!shoreAt(bot, b) },
  { raws: r => r === 'water_bucket' ? ['water'] : null, ok: (bot, b) => Number(props(b).level || 0) === 0 },
  { raws: r => LEAVES.test(r) ? [r] : null, ok: (bot, b) => !persistent(b) },
  // a species log (exact wood, shut by the director's trip - noteTrip): a wild tree of it, never a cabin's wall - the
  // chop's own rule (gather.treeOK + isNaturalTree). Without this row a shut species never opened again (audit R7)
  { raws: r => mats().LOG_ANY.test(r) ? [r] : null, ok: (bot, b) => gather().wildTree(bot, b) },
  { raws: r => r === 'compostable' ? ['short_grass', 'fern'] : null },
  { raws: r => r === 'red_mushroom' ? [r, 'red_mushroom_block'] : null, ok: (bot, b) => spec('red_mushroom').filter(bot, b) },
  { raws: r => (spec(r) || {}).kind === 'plant' || SHEARED.test(r) || r === 'moss_block' ? [(craft().GATHER[r] || {}).block || r] : null }
]
function sightsFor (raw) { for (const s of SIGHT) { const b = s.raws(raw); if (b && b.length) return { blocks: b, ok: s.ok } } return null }
// WHAT THE BUILD IS SHORT OF IS LOOKED FOR ON EVERY WALK, as a player with the list in his head does: the survey watched for the
// searched-out alone, and after thousands of blocks through savanna and jungle there was not one cactus, pumpkin, bee nest, moss
// or dead bush on record - 150 cells of the castle with no trip to price, 2026-12-23. Till SPOTS_KNOWN places of it are on record;
// a spot picked out is forgotten and it is looked for again. (What it lists is dear - the plan of the whole build, ~30ms: every
// two minutes at most, and only as the survey asks)
const SPOTS_KNOWN = 3; const WANTED_MS = 120000
const KNOWN_FAR = 1200 // (LAND_FAR: a day trip's reach)
// How far from home a remembered spot of `raw` still counts - ONE number for the trip's price (director.tripWay) and the trip itself:
// priced to 1200 and walked to 200, a far spot of grass or a nest would have been a trip that looked round home instead
function knownReach (raw) { const s = spec(raw); return s && !s.leaves && /^(plant|shears|dig|honey)$/.test(s.kind) ? KNOWN_FAR : 200 }
function spotKey (raw) { return raw === 'honeycomb' ? 'bee_nest' : raw } // (what its trip notes and reads)
function spotsKnown (raw) { const h = home(); return ((mem.get().resources || {})[spotKey(raw)] || []).filter(p => !h || world.dist2(p, h) < knownReach(raw)).length }
let wantedAt = 0; let wantedList = []
function wanted (bot) {
  if (Date.now() - wantedAt < WANTED_MS) return wantedList
  wantedAt = Date.now(); wantedList = []
  try {
    const build = require('./build'); const cs = build.getJob() && build.cachedStatus(bot)
    if (cs && cs.need) wantedList = Object.entries(mats().planFor(bot, cs.need).raw || {}).filter(([r, n]) => { const s = n > 0 && spec(r); return !!s && !s.water && /^(plant|shears|dig|honey)$/.test(s.kind) }).map(([r]) => r)
  } catch {}
  return wantedList
}
// (nothing a hand made within 3 - a garden, a cane farm, a village's pumpkins: never noted, never picked by the way)
function handMadeNear (bot, p) {
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -2; dy <= 2; dy++) {
    const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz)
    if (b && b.boundingBox === 'block' && !world.grownMushroom(b) && (!world.NATURAL_RE.test(b.name) || /^(mossy_)?cobblestone$/.test(b.name)) && !/^(sugar_cane|cactus|pumpkin|bamboo|(flowering_)?azalea|sea_pickle|bee_nest|moss_block)$/.test(b.name)) return true
  }
  return false
}
function watch (bot) {
  const blocks = {}
  for (const raw of exhaustedKinds()) { const s = sightsFor(raw); if (s) for (const b of s.blocks) (blocks[b] = blocks[b] || []).push({ raw, ok: s.ok }) }
  // (under the open sky, trees aside: a spot in a cave is no trip's)
  for (const raw of bot ? wanted(bot) : []) {
    if (exhausted(raw) || spotsKnown(raw) >= SPOTS_KNOWN) continue
    const s = sightsFor(raw); if (!s) continue
    // (only a spot that would COUNT: within its reach of home and 24 past those on record (noteResources' own merge) - the same tuft of
    //  grass was noted, said and written to memory again every leg, and leaves 2000b out on an expedition the same; audit)
    const h = home(); const on = (mem.get().resources || {})[spotKey(raw)] || []; const reach = knownReach(raw)
    const ok = (bot, b) => (!h || world.dist2(b.position, h) < reach) && !on.some(q => world.dist2(q, b.position) < 24) && (!s.ok || s.ok(bot, b)) && world.openSky(bot, b.position, { throughTrees: true }) && (raw === 'honeycomb' ? !move.inForeign(b.position) : !handMadeNear(bot, b.position)) // (a nest is never a hand's work, and two cobblestones of my own scaffold beside it hid the one by home, 2026-12-23)
    for (const b of s.blocks) (blocks[b] = blocks[b] || []).push({ raw, ok, note: true })
  }
  const names = Object.keys(blocks)
  return names.length ? { re: new RegExp(`^(${names.join('|')})$`), open: (b, had) => (blocks[b.name] || []).some(w => !w.note || !had.has(spotKey(w.raw))), sighted: (bot, b) => (blocks[b.name] || []).filter(w => !w.note && (!w.ok || w.ok(bot, b))).map(w => w.raw), noted: (bot, b, had) => (blocks[b.name] || []).filter(w => w.note && !had.has(spotKey(w.raw)) && w.ok(bot, b)).map(w => spotKey(w.raw)) } : null
}

// Mobs: a squid in view opens ink sacs again (the survey asks with what it sees round it)
const SIGHT_MOBS = { ink_sac: /^squid$/ }
function sightMobs (bot) {
  const want = exhaustedKinds().filter(r => SIGHT_MOBS[r])
  if (!want.length || !bot.entity) return
  const me = bot.entity.position
  const near = Object.values(bot.entities).filter(e => e && e.name && e.position && e.position.distanceTo(me) < 48)
  seen(want.filter(r => near.some(e => SIGHT_MOBS[r].test(e.name))))
}

// ---- block state -----------------------------------------------------------------------------------------
const props = b => { try { return b.getProperties() || {} } catch { return {} } }
function honeyLevel (b) { return Number(props(b).honey_level || 0) }
function age (b) { return Number(props(b).age || 0) }
function still (b) { return b && b.name === 'lava' && Number(props(b).level || 0) === 0 }
function persistent (b) { const p = props(b).persistent; return p === true || p === 'true' }

// ---- gather: one trip for one raw -------------------------------------------------------------------------
function counter (s) { return bot => inv.count(bot, s.drops) }
async function gatherRaw (bot, raw, n, ctx = {}) {
  const s = spec(raw)
  if (!s || s.kind === 'site') { log('forage', `no gatherer for ${raw}`); return false }
  // (GROWN FIRST: the garden by home before a walk out - a flower of a land, meal at hand. Its yield is no sighting of the
  //  wild ones: the wild's exhaustion and its trips' count stay the wild's)
  let grown = 0
  if (gardenOpen(bot, raw)) {
    grown = await growFlowers(bot, raw, n, ctx).catch(e => { log('forage', `${raw}: the garden threw: ${e.message}`); return 0 })
    if (grown >= n || stopped(ctx) || ctx.gardenOnly) return grown > 0
    if (MOSS_GROWN.test(raw) && (grown > 0 || bedKnown())) return grown > 0 // (the bed gives more tomorrow, or the next round: no search of the wild for the rest, where none was ever seen; audit)
    if (LEAF_GROWN.test(raw) && (grown > 0 || leafTree() || bushAtHand(bot))) return grown > 0 // (its tree by home gives the rest: no search of a country that never showed one)
    n -= grown
  }
  if (ctx.onWild) ctx.onWild() // (the wild's part runs: its yield alone counts for its back-off - director gatherFor; F89-2)
  if (exhausted(raw)) {
    // (searched out round home is not the end of a plant: it grows in its own country - a trip there, as a player would)
    const L = s.kind === 'plant' ? landLead(raw) : null
    if (!L) { log('forage', `${raw}: searched out round this home - not going again until one is seen`); return grown > 0 }
    if (L.overnight) { log('forage', `${raw}: its land, the ${L.biome} ${Math.round(L.d)}b off, is past a day's walk there and back - an expedition's (the far trip)`); return grown > 0 }
    return (await landTrip(bot, raw, s, n, L, ctx)) || grown > 0
  }
  const count = counter(s)
  const before = count(bot)
  let r = false
  try {
    if (tall(raw)) await packMeals(bot, raw)
    if (s.kind === 'plant') r = await gather().pickPlants(bot, s.blocks, s.drops, n, Object.assign({}, ctx, { label: raw, filter: s.filter ? b => s.filter(bot, b) : null, force: !!s.force }))
    else if (s.kind === 'shears') r = await shearTrip(bot, s, n, ctx)
    else if (s.kind === 'dig') r = await digTrip(bot, raw, s, n, ctx)
    else if (s.kind === 'honey') r = await honeyTrip(bot, n, ctx)
    else if (s.kind === 'hunt') r = await food().huntFor(bot, raw, n, ctx)
    else if (s.kind === 'obsidian') r = await obsidianTrip(bot, n, ctx)
    else if (s.kind === 'fill') r = await fillTrip(bot, n, ctx)
  } catch (e) { log('forage', `${raw} trip threw: ${e.message}`) }
  const got = count(bot) - before
  // a trip cut short (dusk, the operator) or held up by its tool is no search: only a finished, empty one counts
  // ('cut': the trip itself ended early - a full pack - and is no search either)
  if (r === 'blocked' || (got <= 0 && (stopped(ctx) || r === 'cut'))) { if (r === 'blocked' || r === 'cut') lastCut = { raw, at: Date.now() }; return false } // (no search: the director's empty-trip count leaves a blocked or cut one too - a day-stopped one it judges itself)
  // (ink: its spots keep their own count - clay.inkVisit; "searched out" here shut every remembered one till a squid was in view again; audit)
  if (got > 0 || raw !== 'ink_sac') noteTrip(raw, got, r === 'waiting' ? 'none ready to take yet' : null, { now: r === 'waiting', searched: true })
  // (ONE SEARCH OF THE GROUND ROUND HOME FOR EVERY FLOWER OF ANOTHER LAND: the survey watched for them all on that walk. Ten kinds
  //  short and three empty trips each before the first set out for the plains 421b off where they all grow. Only those with a land
  //  to go to - the rest keep their own searches - and none known nearer)
  if (got <= 0 && s.kind === 'plant' && !s.water) for (const o of wanted(bot)) { const so = spec(o); if (o !== raw && so && so.kind === 'plant' && !exhausted(o) && !spotsKnown(o) && landLead(o)) noteTrip(o, 0, `the ground searched for ${raw}`, { searched: true }) }
  if (got > 0) log('forage', `${raw}: +${got} this trip`)
  return got > 0 || grown > 0
}

// WHERE A PLANT GROWS - vanilla's flower placement, by biome. A dye flower searched out round home was the end of it: "its
// cells wait" - the hub's 20 light gray carpets and its flower beds stood on azure bluets and oxeye daisies for an afternoon
// while the biome map held a sunflower plain 228b off and a flower forest 461b off, 2026-10-04. The nearest land of its
// kind the map knows (past the home's own ground, within a day's walk), each tried once a raw until it gives some
const PLANT_BIOMES = {
  dandelion: /^(plains|sunflower_plains|flower_forest|meadow|forest|birch_forest|old_growth_birch_forest|dark_forest|savanna|savanna_plateau|taiga|snowy_plains|cherry_grove)$/,
  poppy: /^(plains|sunflower_plains|flower_forest|meadow|forest|birch_forest|old_growth_birch_forest|dark_forest|savanna|taiga|swamp)$/,
  azure_bluet: /^(plains|sunflower_plains|flower_forest|meadow)$/,
  oxeye_daisy: /^(plains|sunflower_plains|flower_forest|meadow)$/,
  cornflower: /^(plains|sunflower_plains|flower_forest|meadow)$/,
  red_tulip: /^(plains|sunflower_plains|flower_forest)$/,
  orange_tulip: /^(plains|sunflower_plains|flower_forest)$/,
  white_tulip: /^(plains|sunflower_plains|flower_forest)$/,
  pink_tulip: /^(plains|sunflower_plains|flower_forest)$/,
  allium: /^(flower_forest|meadow)$/,
  lily_of_the_valley: /^flower_forest$/,
  blue_orchid: /^swamp$/,
  kelp: /^(deep_)?(cold_|lukewarm_)?ocean$/, // (vanilla: none in the warm ocean, none under the frozen)
  sunflower: /^sunflower_plains$/,
  lilac: /^(flower_forest|forest|birch_forest|old_growth_birch_forest|dark_forest)$/,
  rose_bush: /^(flower_forest|forest|birch_forest|old_growth_birch_forest|dark_forest)$/,
  peony: /^(flower_forest|forest|birch_forest|old_growth_birch_forest|dark_forest)$/
}
// (what grows in its own land only and takes no bone meal: not the garden's flowers, the same search)
const COUNTRY = Object.assign({}, PLANT_BIOMES, { cactus: /^(desert|(eroded_|wooded_)?badlands)$/, sea_pickle: /^warm_ocean$/ })
const countryNames = raw => { const s = spec(raw); return s && s.kind === 'plant' ? Object.keys(COUNTRY).filter(p => s.blocks.test(p)) : [] }
// NONE OF ITS LAND EVER SEEN: not on record anywhere, nor a plant of it. (With land on record the searches round home come first, as they did.) No search round home is owed before its own land is
// asked for - 72 cactus stood in the shortfall for weeks without one trip: "searched out" is what a trip says, and with no source known none was made
function growsFar (raw) {
  if (exhausted(raw)) return true
  if ((spec(raw) || {}).kind === 'dig') return !!landLead(raw)
  // (A PLANT KNOWN WHERE IT STANDS, PAST A DAY'S WALK AND BACK: far as well. One spot on record made it "not far" and the day's trip refused the walk: 12 rose bushes seen
  //  947b off, 24 cells behind them, and no trip of either kind for them, 2026-12-24)
  if ((spec(raw) || {}).kind === 'plant' && spotLead(raw, null, [])) return true
  return landUnseen(raw)
}
// (grows in its own land only, and none of that nor a plant of it was ever seen)
function landUnseen (raw) {
  const names = countryNames(raw); if (!names.length || spotsKnown(raw)) return false
  return !Object.entries(mem.get().biomes || {}).some(([n, l]) => l.length && names.some(p => COUNTRY[p].test(n)))
}
// (NO SEARCH OF A DAY FINDS IT: none of its land seen, and all the country such a search looks at has been)
function pastDaySearch (raw) { return landUnseen(raw) && gather().homeCountrySeen() }
// ITS LAND, OR WITH NONE ON RECORD THE WAY TO COUNTRY NOT SEEN YET (gather.countryLead): an expedition's, walked till its land is in view
function landOrLead (bot, raw, from = null, not = []) {
  if (raw === 'cactus' && require('./cactusfarm').grows(from ? null : bot)) return null // (from: on the trip itself, its first find in the pack is no farm yet)
  const L = landLead(raw, from, not); if (L) return L
  const names = countryNames(raw); const at = from || home(); if (!names.length || !at) return null
  return gather().countryLead(bot, new RegExp(names.map(p => COUNTRY[p].source).join('|')), at, not, EXPEDITION_WALK)
}
const LAND_NEAR = 80; const LAND_FAR = 1200
// (AN EXPEDITION'S REACH: a land whose walk there is up to a day and a half of daylight - an expedition camps on the way and
//  walks home after its nights. LAND_FAR held it to 1200 blocks: eight meadows within it searched empty for the allium, the
//  flower forests the map knows 2630-3025 blocks out, "no more land of allium known", 2026-11-15 15:16)
// (tied to the director's MAX_NIGHTS 3: a day and a half each way and a day's look round is about the nights it allows; the
//  director's expedition start says so when a land's round trip runs past them - audit 81(b))
// (ONE REACH FOR A LAND ON RECORD AND FOR COUNTRY NOT SEEN. Held to 18000 a desert came into view in 42 made worlds of 80, at this in 69, at 40000 in 69 as well: two days and a third there, the
//  third day's look round still inside the nights out. The known land kept the 18000: 9 sea pickles had the one warm ocean on record 23000 off, and it was refused where a walk into the unknown
//  was not, 2026-12-24. The nearest is still the one taken, and its walk is in its price: director leadPays)
const EXPEDITION_WALK = 28000
const NIGHT_TICKS = 12000 // (a night camped out: a day of the build's daylight lost - the land rank's price of one)
const LAND_HOPS = 3; const LAND_HOP = 40 // (the land looked round: three more looks, each 40 from the last - see landTrip)
// (ROUND THIS LAND, not to the next: a look's spot within LAND_SPAN of where the land was reached - the 776b meadow's first
//  look found none, and its nearest other sample of meadow was 202b back east, the meadow given up twice by a pillager camp:
//  the "look round" walked off to it, 2026-11-15 13:39. Another land is the expedition's next land, or another day's)
const LAND_SPAN = 96
// (A SEA IS LOOKED AT FROM ITS SHORE, one look as far as the eye reaches over open water: the next is a longer walk along the coast, and more of it is
//  this sea's. The first kelp trip stood at one spot of the coast, saw none and walked 365b home, tod 1900 of the day, 2026-12-23 09:09)
const SEA_HOP = 96; const SEA_SPAN = 288
const SEA_RE = /ocean|river/
// (not: lands to pass over besides the given-up ones - an expedition's own, searched this trip: landLead)
// A DUG ONE'S PATCH NO DAY HOLDS: 50 moss short and the patch seen 727b off - past what the day's trip fits from its first minute, and with no land to ask for, no
// expedition either: it stood on record for nothing, 2026-12-23. The spot itself is its land then. Three set out for one spot with nothing brought (a walk that fails, a
// death on the way leave it on record): that spot is passed over - a count on the spot, not on the raw: another one seen later is another trip (audit)
function spotLead (raw, from, not) { const p = seenSpot(raw, from, not); return p && p.overnight ? p : null }
// (the nest to go to for wax, a day's trip or an expedition's: nothing else asks for one - a nest a day holds, the nearest on record, hid the far ones behind it and nobody went to it; audit)
function nestLead () { return seenSpot('honeycomb', null, []) }
function seenSpot (raw, from, not) {
  const h = home(); if (!h) return null
  const known = also => gather().knownResource(spotKey(raw), from || h, { maxFromHome: knownReach(raw), filter: q => (q.out || 0) < SEARCH_TRIPS && !not.some(t => world.dist2(t, q) < 24) && also(q) })
  const p = known(q => q.cut == null) || known(() => true) // (cut: a far nest emptied on an earlier trip)
  return p ? { x: p.x, y: p.y, z: p.z, biome: `${raw} seen`, d: world.dist2(p, from || h), overnight: pastADay(h, p), spot: true } : null
}
function spotOut (raw, L, n = 1) { mem.update(m => { for (const q of ((m.resources || {})[spotKey(raw)] || [])) if (world.dist2(q, L) < 24) q.out = n ? (q.out || 0) + n : 0 }) }
function pastADay (at, p) { return world.walkTicks(at, p) * 2 + 1200 + world.homeMargin(world.walkTicks(at, p)) > 12000 }
function landLead (raw, from = null, not = []) {
  if (raw === 'cactus' && require('./cactusfarm').grows()) return null // (it grows by home: no country gone out to for it)
  const s = spec(raw); if (s && s.kind === 'dig') return raw === 'moss_block' && bedGives() ? null : spotLead(raw, from, not) // (the bed by home gives it: no cave)
  if (s && s.kind === 'honey') return spotLead(raw, from, not) // (a nest seen past a day's walk: the spot is its land)
  if (!s || s.kind !== 'plant') return null
  { const p = spotLead(raw, from, not); if (p) return p } // (one SEEN, past what a day holds: before any land that may hold one)
  const names = countryNames(raw); if (!names.length) return null
  const at = from || home(); if (!at) return null
  const tried = ((mem.get().plantLandTried || {})[raw]) || []
  // (WHAT EACH KIND OF LAND HAS GIVEN THIS PLANT: its empty visits, by biome - the land's own record (t.biome), or for one
  //  written before it kept one, the biome the map knows there. A biome all empty visits is a thin land for it: ten empty
  //  visits to meadows (a flower's gradient leaves most of a meadow grass) and the next meadow was still the nearest lead,
  //  the flower forest - a flower at every spot - never one, 2026-11-15. Ranked by the walk times one more than its empty
  //  visits: the nearest first while nothing is known, the record deciding once it has spoken)
  const biomesMap = mem.get().biomes || {}
  const biomeOf = t => { if (t.biome) return t.biome; let bn = null; let bd = 64; for (const [n0, l] of Object.entries(biomesMap)) for (const q of l) { const dd = world.dist2(q, t); if (dd < bd) { bd = dd; bn = n0 } } return bn } // (the nearest sample's)
  const empties = {}
  const h0 = home()
  for (const t of tried) { const b = biomeOf(t); if (b) empties[b] = (empties[b] || 0) + (t.n || 1) }
  // (A LEAD GOES FURTHER THAN A LAND IS GONE FOR (EXPEDITION_WALK): what comes into view there is a few steps more on a walk home that is made anyway. Held to EXPEDITION_WALK from home, a desert
  //  117 off the bot was no land at all past 2760 blocks out, and the next lead lay 3972 out; audit 331)
  const reach = Math.max(EXPEDITION_WALK, from && h0 ? world.walkTicks(h0, { x: at.x, y: h0.y, z: at.z }) + 2400 : 0)
  let best = null
  for (const [n, list] of Object.entries(biomesMap)) {
    if (!names.some(p => COUNTRY[p].test(n))) continue
    for (const q0 of list) {
      // (A SEA IS GONE TO BY ITS SHORE, from the first step: the sample lies out on the water, and the expedition walks to what it is given - the nearest of the warm ocean's 144 from any land on
      //  record. One with no shore known is passed over; its visits are the shore's)
      const q = s.water ? shoreOf(q0) : q0; if (!q) continue
      const d = world.dist2(q, at)
      // (a day trip's lands within LAND_FAR; past it, an expedition's within its walk - EXPEDITION_WALK - from here AND from
      //  home: an expedition's next land, asked from where it stands, never leads it on past a walk home it can make)
      // (the home's own ground, that is: on an expedition the land it stands in, come into view at the end of a lead, is the one to look round)
      if ((!from && d < LAND_NEAR) || (d > LAND_FAR && world.walkTicks(at, { x: q.x, y: at.y, z: q.z }) > EXPEDITION_WALK) || (h0 && world.walkTicks(h0, { x: q.x, y: h0.y, z: q.z }) > reach) || tried.some(t => world.dist2(t, q) < 64 && (t.n || 1) >= 2) || not.some(t => world.dist2(t, q) < LAND_SPAN + 16)) continue // (a land searched this trip is all its look covered: the span round the arrival, the arrival within 16 of it; audit F76-1) // (a land is given up after two empty visits: flowers grow in patches; audit)
      const p = { x: q.x, y: at.y, z: q.z } // (a height for the walk's own estimate: the home's)
      // (A LAND NO DAY REACHES AND RETURNS FROM IS AN EXPEDITION'S, not no land: dropped here, the allium's one meadow in a
      //  day's reach given up after two empty looks, the next one 776b off read as no land at all - and the castle's 11 allium
      //  became a plant nothing could fetch, the round still told "11 allium first", 2026-11-15 13:22. Flagged: the day trip
      //  never takes it (gatherRaw), the director's far trip sets out on an expedition for it, nights camped)
      const overnight = d > LAND_FAR || pastADay(at, p)
      // (IN WALK TIME, THE NIGHTS PRICED: a day trip and an expedition are not two distances - a 500b meadow tried twice would
      //  have lost to a 1400b forest and its nights camped; a night out is a day of the build lost; audit F81-2)
      const round = 2 * world.walkTicks(at, p); const nights = overnight ? Math.ceil(round / 12000) : 0
      const rank = (round + nights * NIGHT_TICKS) * (1 + (empties[n] || 0))
      if (!best || rank < best.rank) best = { x: q.x, y: at.y, z: q.z, biome: n, d, overnight, rank, empties: empties[n] || 0 }
    }
  }
  return best
}
// A SEA IS LOOKED AT FROM ITS SHORE: the known land nearest the sea's sample, within a look of it - a walk to the sample itself is a swim out
function shoreOf (L) {
  let best = null
  for (const [n, l] of Object.entries(mem.get().biomes || {})) { if (SEA_RE.test(n)) continue; for (const q of l) { const d = world.dist2(q, L); if (d <= 128 && (!best || d < best.d)) best = { x: q.x, z: q.z, d } } }
  return best
}
// (overnight: an expedition's look round its land - the walk home is the expedition's, days off; each hop only asks for
//  the daylight to get there, the night rules camp wherever it finds the bot)
async function landTrip (bot, raw, s, n, L, ctx, { overnight = false } = {}) {
  const me = bot.entity.position; const h = home() || me
  const trip = world.walkTicks(me, L) + world.walkTicks(L, h) + 1200 + world.homeMargin(world.walkTicks(L, h))
  if (!overnight && trip > world.ticksUntilNight(bot)) { log('forage', `${raw}: the ${L.biome} ${Math.round(L.d)}b off is too far for the daylight left`); lastCut = { raw, at: Date.now() }; return false }
  log('forage', `${raw}: searched out round home - to the ${L.biome} ${Math.round(L.d)}b off, where it grows`)
  // (THE LOOKS OF EARLIER VISITS ARE NOT MADE AGAIN: the second visit went from the same arrival round the same spots, and the land was given up
  //  half seen. Every record of the plant's: the next sample of the same sea, 96b along, is another record and the same coast; audit)
  const seenBefore = (((mem.get().plantLandTried || {})[raw]) || []).flatMap(t => t.looked || [])
  const to = s.water ? shoreOf(L) : L
  if (!to) { log('forage', `${raw}: no shore known by the ${L.biome} at ${L.x},${L.z}`); return false } // (counted as an empty trip: called cut short, it was picked again every round; audit)
  await packMeals(bot, raw)
  const r = await move.travel(bot, { x: to.x, y: Math.floor(me.y), z: to.z }, { range: 16, shouldStop: ctx.shouldStop, label: 'to the ' + L.biome, anyY: true })
  if (!r.ok) { lastCut = { raw, at: Date.now() }; return false } // (the walk failed or was stopped: no search of the land)
  const count = counter(s); const before = count(bot); let cut = null
  const pick = () => gather().pickPlants(bot, s.blocks, s.drops, n, Object.assign({}, ctx, { label: raw, noExplore: true, sight: true, noTurnBack: overnight, onCut: w => { cut = w }, filter: s.filter ? b => s.filter(bot, b) : null, force: !!s.force })).catch(() => false)
  await pick()
  // (a FULL first look - not cut by a call, the night, a hurt: only then is an empty land an empty visit; audit 76 LOW)
  const looked0 = !stopped(ctx)
  // (THE LAND WALKED, not one look from where the walk ended: a meadow is hundreds of blocks of grass with a patch of a
  //  flower here and there, and one look - 48 blocks round the arrival - found no allium, the day's 600-block walk for
  //  nothing and the land half given up, 2026-11-15 11:29. A player looks round the land: up to LAND_HOPS more spots OF ITS
  //  OWN BIOME in sight, LAND_HOP apart and from the spots already looked at, the nearest first - each only while the day
  //  still covers the walk there and the walk home from it)
  const grows = nm => Object.keys(COUNTRY).some(p => s.blocks.test(p) && COUNTRY[p].test(nm)) // (any land the plant grows in)
  const looked = [{ x: bot.entity.position.x, z: bot.entity.position.z }] // (looks MADE: a walk the dusk ended is no look; audit)
  const arrived = looked[0]
  // (and never a land already given up - two empty visits: landLead's own rule)
  const givenUp = () => (((mem.get().plantLandTried || {})[raw]) || []).filter(t => (t.n || 1) >= 2)
  const HOP = s.water ? SEA_HOP : LAND_HOP; const SPAN = s.water ? SEA_SPAN : LAND_SPAN
  for (let hop = 0; hop < LAND_HOPS && count(bot) - before < n; hop++) { // (a sea: cutKelp goes from bank to bank itself where it sees kelp, the hops along the coast where it sees none)
    if (stopped(ctx) || cut) break
    // (no voluntary walk with a shooter on us: the meadow's pillager camp took hp 20 -> 17 before any hop, 11:29; audit 67(a))
    if (gather().shooterOnUs()) { log('forage', `${raw}: a shooter in sight - no more looking round the ${L.biome}`); break }
    let spots = []
    try {
      const seen = gather().sampleBiomes(bot, { low: !!s.water }); spots = seen.filter(([nm]) => grows(nm)).map(([, p]) => p)
      if (s.water) { const sea = spots; spots = seen.filter(([nm, p]) => !SEA_RE.test(nm) && sea.some(q => world.dist2(p, q) <= 48)).map(([, p]) => p) } // (dry ground with the sea beside it)
    } catch {}
    const me2 = bot.entity.position
    // (never into someone's camp for a flower; audit F67-1)
    const gu = givenUp()
    const next = spots.filter(p => !move.inForeign(p) && world.dist2(arrived, p) <= SPAN && !gu.some(t => world.dist2(t, p) < 64) && looked.concat(seenBefore).every(q => world.dist2(q, p) >= HOP)).sort((a, b) => world.dist2(a, me2) - world.dist2(b, me2))[0]
    // (each stop said: the 13:14 meadow ended its look with no line - no spot, or no daylight, or none of its land in sight;
    //  2026-11-15. Evidence only)
    if (!next) { log('forage', `${raw}: no more of the ${L.biome} in sight to look round (${spots.length} of its spots sampled, ${looked.length} looked at and ${seenBefore.length} on earlier visits, ${spots.filter(p => world.dist2(arrived, p) > SPAN).length} past ${SPAN} of the arrival, ${spots.filter(p => gu.some(t => world.dist2(t, p) < 64)).length} in a land given up)`); break }
    if (world.walkTicks(me2, next) + (overnight ? 0 : world.walkTicks(next, h) + world.homeMargin(world.walkTicks(next, h))) > world.ticksUntilNight(bot)) { log('forage', `${raw}: more of the ${L.biome} at ${Math.round(next.x)},${Math.round(next.z)} - no daylight for it and the walk home`); break }
    log('forage', `${raw}: none in sight here - on to more of the ${L.biome} at ${Math.round(next.x)},${Math.round(next.z)} (look ${hop + 2} of ${LAND_HOPS + 1})`)
    const r2 = await move.travel(bot, next, { range: 8, shouldStop: ctx.shouldStop, label: 'round the ' + L.biome, anyY: true })
    if (!r2.ok) break
    await pick()
    if (!stopped(ctx) && !cut) looked.push({ x: next.x, z: next.z })
  }
  // (AND WHAT ELSE THE BUILD IS SHORT OF STANDS IN SIGHT: the plains hold tulips, bluets and daisies alike - picked while here,
  //  not a day's walk again for each; the director's ctx.beside)
  if (ctx.beside && !stopped(ctx) && !gather().shooterOnUs()) await ctx.beside(raw).catch(e => log('forage', `picking what else is here threw: ${e.message}`))
  // (THE LAND'S OWN GRASS, the meal on it where the look found too few - a land's flowers grow where its ground says)
  if (count(bot) - before < n && !stopped(ctx) && gardenable(raw) && inv.count(bot, 'bone_meal') + inv.count(bot, 'bone') > 0) {
    log('forage', `${raw}: ${count(bot) - before} of ${n} found round the ${L.biome} - the bone meal on its own grass`)
    await growFlowers(bot, raw, n - (count(bot) - before), Object.assign({}, ctx, { at: bot.entity.position.floored(), away: true })).catch(() => 0)
  }
  const got = count(bot) - before
  if (got > 0) { noteTrip(raw, got, null, { searched: true }); log('forage', `${raw}: +${got} in the ${L.biome}`); return true }
  // (nor is one that saw the kelp, at any look, with the body unfit for the water or the pack full; audit)
  // (A LOOK CUT SHORT IS NO VISIT: the record is the land's for good - two empty visits give it up - and a call two seconds
  //  into the first look counted as one; the hops after a full first look still count (a dusk that ends them))
  if (!looked0 || cut) { log('forage', `${raw}: the look round the ${L.biome} at ${L.x},${L.z} was cut short - not counted as a visit`); return false }
  let n2 = 1; const spotsSeen = looked.map(q => ({ x: Math.round(q.x), z: Math.round(q.z) }))
  mem.update(m => { m.plantLandTried = m.plantLandTried || {}; const list = m.plantLandTried[raw] = m.plantLandTried[raw] || []; const t = list.find(q => world.dist2(q, L) < 64); if (t) { t.n = (t.n || 1) + 1; n2 = t.n; if (!t.biome && L.biome) t.biome = L.biome; t.looked = (t.looked || []).concat(spotsSeen).slice(-12) } else list.push({ x: L.x, z: L.z, n: 1, biome: L.biome || null, looked: spotsSeen }) })
  log('forage', `${raw}: none in the ${L.biome} at ${L.x},${L.z}${n2 >= 2 ? ' - not this land again' : ' - once more another day'}`)
  return false
}

// ---- tools -------------------------------------------------------------------------------------------------
// THE EXPEDITION'S LOOK ROUND A PLANT'S LAND (director's expedition task): landTrip from where the bot stands, overnight
async function landSearch (bot, raw, n, L, ctx = {}) {
  const s = spec(raw)
  if (s && s.kind === 'dig') { const b = inv.count(bot, s.drops); const r = await digTrip(bot, raw, s, n, Object.assign({}, ctx, { here: true })); const got = inv.count(bot, s.drops) - b; if (got > 0) { noteTrip(raw, got, 'expedition'); spotOut(raw, L, 0) } return r === true || got > 0 }
  if (s && s.kind === 'honey') { const b = inv.count(bot, 'honeycomb'); await honeyTrip(bot, n, ctx); const got = inv.count(bot, 'honeycomb') - b; if (got > 0) { noteTrip(raw, got, 'expedition'); spotOut(raw, L, 0) } return got > 0 }
  if (!s || s.kind !== 'plant') return false
  const at = bot.entity.position
  const ok = await landTrip(bot, raw, s, n, Object.assign({}, L, { d: world.dist2(at, L) }), ctx, { overnight: true }); if (ok) spotOut(raw, L, 0) // (the spot has given: its count of trips for nothing starts anew)
  spotsGone(bot, raw, s)
  return ok
}
// A SPOT WITH NONE OF IT LEFT STANDING IS NO SPOT: the look round a land goes nowhere by the record, so nothing forgot one there (pickPlants forgets only what it walked
// to itself) - picked out, or gone before we came, it stayed the nearest one seen and the next expedition's as well, three times over. Only where the ground is loaded,
// all of the 24 round it that one record stands for; a plant there that was not to be had keeps it, and its count (audit 313)
function spotsGone (bot, raw, s) {
  const V = require('vec3').Vec3; const kind = spotKey(raw)
  for (const p of ((mem.get().resources || {})[kind] || []).slice()) {
    if (world.dist2(p, bot.entity.position) > 128 || [[0, 0], [24, 0], [-24, 0], [0, 24], [0, -24]].some(([x, z]) => !world.at(bot, p.x + x, p.y, p.z + z))) continue
    if (world.findBlocks(bot, s.blocks, { maxDistance: 32, count: 1, point: new V(p.x, p.y, p.z) }).length) continue
    gather().forgetResource(kind, p); log('forage', `${raw}: none left standing at ${Math.round(p.x)},${Math.round(p.z)} - that spot forgotten`)
  }
}

function shearsHeld (bot) { return inv.items(bot).find(i => i.name === 'shears' && inv.durabilityLeft(bot, i) > 2) || null }
// shears: two iron ingots (the bank's first) - the one tool every job here but digging needs
async function ensureShears (bot, ctx, pairs = 1) {
  if (shearsHeld(bot)) { if (mem.get().shearsWorn) mem.set('shearsWorn', false); return true }
  // (a pair at a time until a good one: the chest holds the worn pairs too, and the first out was the worn one - audit 2026-10-03)
  for (let i = 0; i < 4 && !shearsHeld(bot) && base().bankCount('shears') > 0; i++) { if (!await base().withdraw(bot, 'shears', 1).catch(() => 0)) break }
  // (a spent pair is thrown away as it comes out, as a player bins a worn tool: banked again, the worn pairs piled up ahead
  //  of the good one and the four-pair reach stopped finding it; audit)
  for (const it of inv.items(bot).filter(i => i.name === 'shears' && inv.durabilityLeft(bot, i) <= 2)) await bot.tossStack(it).catch(() => {})
  // (the bank's pair, out and spent: no shears at all to the iron plan - the director makes a pair; audit)
  if (!shearsHeld(bot) && inv.has(bot, 'shears') && !mem.get().shearsWorn) { mem.set('shearsWorn', true); log('forage', 'the banked shears are worn out - a new pair wanted') }
  // (ctx.held: OF WHAT THE STOCK HOLDS OR NOT AT ALL - the banked pair may be a worn one, out and thrown away, and the craft then went down the mine for two iron,
  //  2026-12-23 15:32, 12s of it before the hideout's call: no errand for a trip that sets out; audit)
  if (!shearsHeld(bot) && ctx && ctx.held) {
    const short = 2 - inv.count(bot, 'iron_ingot')
    if (short > 0 && base().bankCount('iron_ingot') >= short) await base().withdraw(bot, 'iron_ingot', short).catch(() => 0)
    if (inv.count(bot, 'iron_ingot') >= 2) await craft().craftItem(bot, 'shears', 1, { held: true, noWithdraw: true }).catch(() => false)
    return !!shearsHeld(bot)
  }
  if (!shearsHeld(bot)) await craft().ensure(bot, 'shears', inv.count(bot, 'shears') + pairs, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)
  // (the pairs wanted are all-or-nothing to the craft: 2-5 ingots and a failed iron run made none - one pair, as before; audit)
  if (!shearsHeld(bot) && pairs > 1) await craft().ensure(bot, 'shears', inv.count(bot, 'shears') + 1, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)
  if (!shearsHeld(bot)) { log('forage', 'no shears and none to be made (two iron ingots) - the shears work waits'); return false }
  return true
}
// a tool of a kind: held, banked, else a stone one made (wooden when there is no stone)
async function ensureTool (bot, kind, ctx) {
  if (inv.bestTool(bot, kind, 4)) return true
  for (const t of ['iron', 'stone', 'wooden']) { const n = t + '_' + kind; if (base().bankCount(n) > 0) { await base().withdraw(bot, n, 1).catch(() => 0); if (inv.bestTool(bot, kind, 4)) return true } }
  for (const t of ['stone', 'wooden']) { if (await craft().ensure(bot, t + '_' + kind, inv.count(bot, t + '_' + kind) + 1, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)) break }
  return !!inv.bestTool(bot, kind, 4)
}

// ---- shears work: leaves, grass, ferns, vines --------------------------------------------------------------
// The same protection as every dig (a finished build block is never cut), with the shears in hand - act.dig picks the
// "best tool" for leaves, a hoe, and a hoe's leaves drop saplings, not leaves.
async function shearBlock (bot, b) {
  if (!b || move.isProtected(b, 'dig')) return false
  // (never a leaf the body stands on: a leaves trip walked over a crown onto three old dirt blocks of ours, sheared the
  //  leaves it had walked in on and stood there 7 minutes with a 4-block drop all round, 2026-10-06. gather.standingOn: the
  //  hitbox's own, not only the centre's)
  if (gather().standingOn(bot).some(c => c.x === b.position.x && c.y === b.position.y && c.z === b.position.z)) return false
  const sh = shearsHeld(bot)
  if (!sh) return false
  try {
    if (!bot.heldItem || bot.heldItem.name !== 'shears') await bot.equip(sh, 'hand')
    await bot.dig(b, true)
  } catch { return false }
  const after = world.at(bot, b.position.x, b.position.y, b.position.z)
  return !after || after.name !== b.name
}
// A leaf a player standing on the ground can reach: ground to stand on within a step of its column, up to four below it
// (the crown of a tall tree is not walked at - the pathfinder climbed toward it and gave up, 20s a leaf)
// (FROM THE GROUND, not from the crown: a stand on a leaf is the tree's own canopy, a floor no walk gets up onto - an acacia's
//  flat crown read every leaf of it as one a step from a stand, and the shear trip walked at them one by one: twelve look-at
//  walks of ~10s each, standing still under the canopy, 2 minutes of a 5-minute trip, 2026-11-15 13:28-13:31. The crown's
//  leaves are the crown climb's and the station's - shearCrown, shearStation)
function fromGround (bot, p) {
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 0; dy <= 4; dy++) {
    const x = p.x + dx; const y = p.y - dy; const z = p.z + dz
    if (!world.standable(bot, x, y, z)) continue
    const f = world.at(bot, x, y - 1, z)
    if (f && /_leaves$/.test(f.name)) continue
    return true
  }
  return false
}
// THE CROWN, A PLAYER'S WAY: leaves are mostly out of reach from the ground - a crown is 40-60 leaves and the ground sees
// the bottom layer: two oak_leaves trips brought 69 and 2 toward a build that wants 1934 (2026-09-29..10-03). Up the
// tree's own trunk column instead - the bottom log dug, stepped into, a filler under the feet each level (towerUp, the
// chop's own climb), every natural leaf of the kind in reach sheared at each level BEFORE the log over the head is dug
// (the logs above keep the crown from decaying while we work), then down our own pillar from the top and the drops picked
// up. The trunk's logs come home too. Returns the leaves got, or -1 when the tree could not be got to.
const LEAF_LOG = { azalea: 'oak', flowering_azalea: 'oak' } // (an azalea tree's trunk is oak)
const logNameFor = s => (LEAF_LOG[s.drops.replace(/_leaves$/, '')] || s.drops.replace(/_leaves$/, '')) + '_log'
// (an azalea's trunk is an oak's, and an oak on record is next to never an azalea: every plain oak round home read as a place of its leaves, five trips for two of them, none, 2026-12-23 and 24)
const treeHidden = s => s.drops.replace(/_leaves$/, '') in LEAF_LOG
const logReFor = s => new RegExp('^' + logNameFor(s) + '$')
function crownLeaves (bot, top, re) {
  return world.findBlocks(bot, re, { maxDistance: 3.6, count: 80, point: top, filter: b => !persistent(b) }).length
}
async function shearCrown (bot, basePos, s, target, ctx = {}) {
  const leafRe = s.blocks; const logRe = logReFor(s)
  const before = inv.count(bot, s.drops)
  // the column: the trunk's logs, bottom up
  let topY = basePos.y
  for (let dy = 1; dy < 16; dy++) { const b = world.at(bot, basePos.x, basePos.y + dy, basePos.z); if (b && logRe.test(b.name)) topY = basePos.y + dy; else break }
  const r = await move.goTo(bot, new goals.GoalNear(basePos.x, basePos.y, basePos.z, 2), { timeoutMs: 40000, place: false, label: 'to the tree', shouldStop: ctx.shouldStop })
  if (!r.ok && !act.reach(bot, basePos, 4.5)) return -1
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const shearHere = async () => {
    const here = world.findBlocks(bot, leafRe, { maxDistance: 4.5, count: 60, point: eye(), filter: b => !persistent(b) && gather().outOfZones(b) })
    for (const b of here) {
      if (inv.count(bot, s.drops) >= target || stopped(ctx) || inv.freeSlots(bot) < 1) return // (a full pack: the leaves would fall to the ground; audit B3)
      if (act.reach(bot, b.position, 4.5)) await shearBlock(bot, b)
    }
  }
  await shearHere()
  // into the stump column: the bottom log dug, stepped into
  const pillar = []
  if (inv.count(bot, s.drops) < target && !stopped(ctx) && topY - basePos.y >= 1) {
    const b0 = world.at(bot, basePos.x, basePos.y, basePos.z)
    if (b0 && logRe.test(b0.name)) await act.dig(bot, basePos, { timeoutMs: 15000 }).catch(() => false)
    const c0 = world.at(bot, basePos.x, basePos.y, basePos.z)
    if (c0 && world.isAirish(c0)) await move.goTo(bot, new goals.GoalBlock(basePos.x, basePos.y, basePos.z), { timeoutMs: 8000, place: false, label: 'into the stump' })
    const f = bot.entity.position.floored()
    if (f.x === basePos.x && f.z === basePos.z) {
      // up: the head's cells cleared (a log dug, a leaf sheared), a filler under the feet, the crown sheared at each level
      for (let i = 0; i < 12 && inv.count(bot, s.drops) < target && !stopped(ctx) && inv.freeSlots(bot) >= 1; i++) {
        // (a hostile about: down at once, the descent's way - aloft in an open column is no place to meet it)
        if (reflex.hostiles(12).some(h => h.e.name !== 'bat')) break
        const y0 = Math.floor(bot.entity.position.y)
        if (y0 + 2 >= topY) break // (the top log stays over the head - it holds the crown up for the last shear, dug after it; the crown's top layer is still in reach; audit B1)
        for (const dy of [1, 2]) {
          const h = world.at(bot, basePos.x, y0 + dy, basePos.z)
          if (h && logRe.test(h.name)) await act.dig(bot, new Vec3(basePos.x, y0 + dy, basePos.z), { timeoutMs: 15000, noWalk: true }).catch(() => false)
          else if (h && world.LEAF_RE.test(h.name) && !persistent(h)) await shearBlock(bot, h) // (any leaf: another tree's ends the climb otherwise; audit B4)
        }
        if (!await gather().towerUp(bot, { onPlaced: c => pillar.push(c) })) break
        await shearHere()
      }
      await shearHere()
      // the trunk's last logs over the head, now the crown is in the pack
      for (let y = Math.floor(bot.entity.position.y) + 1; y <= topY; y++) { const h = world.at(bot, basePos.x, y, basePos.z); if (h && logRe.test(h.name) && act.reach(bot, h.position, act.ARM)) await act.dig(bot, h.position, { timeoutMs: 15000, noWalk: true, reachMax: act.ARM }).catch(() => false) }
      // down our own pillar, from the top (the chop's way: never a drop beside the body)
      // (THE TRUNK COLUMN IS OURS - fellTree's rule: it held this tree's logs a minute ago, so filler in it now is our pillar
      //  whatever the ledger missed - a lost block left the bot stranded up an open column; audit B2)
      const FILL = require('./build').FILLER_ITEMS
      const ours = c => pillar.some(q => q.x === c.x && q.y === c.y && q.z === c.z) ||
        (c.x === basePos.x && c.z === basePos.z && c.y >= basePos.y && c.y <= topY && (b => !!b && FILL.test(b.name))(world.at(bot, c.x, c.y, c.z)))
      // (THE descent - gather.climbDownPillar: the block the body stands on, the hitbox's own, each drop checked)
      await gather().climbDownPillar(bot, ours, { max: 20, onDug: c => { const pi = pillar.findIndex(q => q.x === c.x && q.y === c.y && q.z === c.z); if (pi >= 0) pillar.splice(pi, 1) } })
      if (pillar.length) log('forage', `${pillar.length} pillar block(s) left in the trunk column at ${basePos.x},${basePos.z}${gather().downWhy() ? ' - ' + gather().downWhy() : ''}`)
      // (never handed on from up there: the reflexes' escape comes down blocks of ours (move.escapeUp); said here so the
      //  next walk's stall has its cause in the log)
      await gather().landed(bot)
      if (Math.floor(bot.entity.position.y + 0.01) > basePos.y + world.SAFE_DROP) log('forage', `still ${Math.floor(bot.entity.position.y + 0.01) - basePos.y} up the trunk column at ${basePos.x},${basePos.z} after the crown`)
    }
  }
  await act.collectDrops(bot, { radius: 7, maxMs: 8000 })
  const got = inv.count(bot, s.drops) - before
  log('forage', `sheared the crown of the tree at ${move.fmt(basePos)}: +${got} ${s.drops}`)
  return got
}
// A STATION UNDER THE CROWN, WHATEVER THE TREE'S SHAPE: the trunk climb reads a crown only over the trunk's straight top -
// an acacia's bends off it, a dark oak's and a jungle tree's spread past it - and every acacia trip was the ground's few
// low leaves: 22 acacia_leaves in three hours of trips toward the castle's 425, no crown ever climbed, 2026-11-15. A player
// stands a pillar up under the canopy, shears what the arm reaches and comes down: a ground column (the real ground -
// groundY reads through leaves and logs) beside or under the crown's leaves, open to the top (air, or a leaf of the kind -
// sheared on the way up), its top the height whose eye reaches the most leaves for the fewest blocks of tower. Wild leaves
// only, outside the zones; a dozen in reach or no station
const STATION_REACH = 4.4; const STATION_RISE = 10; const STATION_MIN = 12
let stationMs = 0 // (the last crownStation's time: the station line says it - body first; audit 74(e))
function crownStation (bot, s, skip) {
  const t0 = Date.now()
  try { return crownStationInner(bot, s, skip) } finally { stationMs = Date.now() - t0; if (stationMs > 20) log('forage', `crown station search: ${stationMs}ms`) }
}
function crownStationInner (bot, s, skip) {
  const me = bot.entity.position
  const leaves = world.findBlocks(bot, s.blocks, { maxDistance: 24, count: 160, filter: b => !persistent(b) && gather().outOfZones(b) }).map(b => b.position)
  if (leaves.length < STATION_MIN) return null
  const cols = new Map()
  for (const q of leaves) for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) { const x = q.x + dx; const z = q.z + dz; const k = x + ',' + z; if (!cols.has(k) && !skip.has(k)) cols.set(k, { x, z }) }
  const near = [...cols.values()].sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z)).slice(0, 60)
  const open = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && (world.isAirish(b) || (s.blocks.test(b.name) && !persistent(b))) }
  let best = null
  for (const c of near) {
    const gy = world.groundY(bot, c.x, c.z, Math.floor(me.y) + 16)
    if (gy == null || Math.abs(gy + 1 - me.y) > 12) continue
    const g = world.at(bot, c.x, gy, c.z); if (!g || !world.isSolid(g) || world.isWaterBlock(g)) continue
    // (the column itself out of the zones and anyone's camp: a wild tree stands beside a base or a farm, and a leaf outside it
    //  says nothing of the column a block over; audit F74-1)
    const foot = new Vec3(c.x, gy + 1, c.z)
    if (move.inForeign(foot) || !gather().outOfZones({ position: foot })) continue
    if (!open(c.x, gy + 1, c.z) || !open(c.x, gy + 2, c.z)) continue
    for (let t = gy + 1; t <= gy + 1 + STATION_RISE; t++) {
      if (!open(c.x, t + 2, c.z)) break // (the jump's room over the head at this top: up to here the column is open)
      const ex = c.x + 0.5; const ey = t + 1.62; const ez = c.z + 0.5
      let n = 0; for (const q of leaves) if ((q.x + 0.5 - ex) ** 2 + (q.y + 0.5 - ey) ** 2 + (q.z + 0.5 - ez) ** 2 <= STATION_REACH * STATION_REACH) n++
      const score = n - (t - gy - 1) * 1.5
      if (n >= STATION_MIN && (!best || score > best.score)) best = { x: c.x, z: c.z, y: gy + 1, top: t, n, score }
    }
  }
  return best
}
// Up the station's column, the crown sheared from its top, and down our own pillar (shearCrown's descent). Returns the
// leaves got, or -1 when the column's foot could not be got to
async function shearStation (bot, st, s, target, ctx = {}) {
  const before = inv.count(bot, s.drops)
  const r = await move.goTo(bot, new goals.GoalBlock(st.x, st.y, st.z), { timeoutMs: 30000, place: false, dig: false, label: 'to a station under the crown', shouldStop: ctx.shouldStop }) // (the foot is a stand read off the world: no dug way through the leaves we came for or a wall by the tree; audit F74-2)
  const f0 = bot.entity.position.floored()
  if (!r.ok && !(f0.x === st.x && f0.z === st.z)) return -1
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const threat = () => reflex.hostiles(12).some(h => h.e.name !== 'bat')
  let fled = false
  const shearHere = async () => {
    const here = world.findBlocks(bot, s.blocks, { maxDistance: STATION_REACH + 0.1, count: 80, point: eye(), filter: b => !persistent(b) && gather().outOfZones(b) })
    for (const b of here) {
      if (inv.count(bot, s.drops) >= target || stopped(ctx) || inv.freeSlots(bot) < 1) return // (a full pack: the leaves would fall)
      // (a hostile come up while the crown is sheared - the long part, the body still and high on a one-block column: down
      //  at once; audit F74-3)
      if (threat()) { fled = true; return }
      if (act.reach(bot, b.position, 4.5)) await shearBlock(bot, b)
    }
  }
  const pillar = []
  for (let i = 0; i < STATION_RISE + 1 && Math.floor(bot.entity.position.y + 0.01) < st.top && inv.count(bot, s.drops) < target && !stopped(ctx); i++) {
    if (threat()) { fled = true; break } // (aloft in an open column is no place to meet one)
    const y0 = Math.floor(bot.entity.position.y + 0.01)
    for (const dy of [1, 2]) { const h = world.at(bot, st.x, y0 + dy, st.z); if (h && s.blocks.test(h.name) && !persistent(h)) await shearBlock(bot, h) } // (the column's own leaves: the way up)
    if (!await gather().towerUp(bot, { onPlaced: c => pillar.push(c) })) break
  }
  if (!fled) await shearHere()
  const ours = c => pillar.some(q => q.x === c.x && q.y === c.y && q.z === c.z)
  if (pillar.length) await gather().climbDownPillar(bot, ours, { max: STATION_RISE + 4, onDug: c => { const pi = pillar.findIndex(q => q.x === c.x && q.y === c.y && q.z === c.z); if (pi >= 0) pillar.splice(pi, 1) } })
  if (pillar.length) log('forage', `${pillar.length} pillar block(s) left in the station column at ${st.x},${st.z}${gather().downWhy() ? ' - ' + gather().downWhy() : ''}`)
  await gather().landed(bot)
  await act.collectDrops(bot, { radius: 7, maxMs: 8000 })
  const got = inv.count(bot, s.drops) - before
  log('forage', `sheared from a station under the crown at ${st.x},${st.y},${st.z} (top y${st.top}, ${st.n} leaves in its reach, found in ${stationMs}ms${fled ? ', down early - a hostile near' : ''}): +${got} ${s.drops}`)
  return got
}
// The nearest wild tree of the leaves' kind with a crown worth the climb (a dozen of its leaves round the trunk's top)
// A lead with nothing of its kind left round it, read from where we stand: every corner of its 16-block ground loaded (an
// unloaded chunk reads null), and no block of the kind in it - any at all, unfiltered (a crown's leaves high over a stand
// still mean the tree is there; the trip's own filter judges them on arrival)
const LEAD_LOOK = 16
function leadGoneFromHere (bot, s, p) {
  for (const [dx, dz] of [[0, 0], [LEAD_LOOK, LEAD_LOOK], [-LEAD_LOOK, LEAD_LOOK], [LEAD_LOOK, -LEAD_LOOK], [-LEAD_LOOK, -LEAD_LOOK]]) if (!world.at(bot, p.x + dx, p.y, p.z + dz)) return false
  try { return !world.findBlocks(bot, s.blocks, { maxDistance: LEAD_LOOK, count: 1, point: new Vec3(p.x, p.y, p.z) }).length } catch { return false }
}
// FORGET A DEAD LEAD - the one rule, from here and on arrival: the leaves' memory goes; the WOOD's only when no log of its
// tree is within LEAD_LOOK either - a crown the trip itself sheared bare leaves its trunk standing, still the wood's lead
// (the lead may be the log memory's own: the fallback above; audit F48-1)
function forgetLead (bot, s, label, p) {
  gather().forgetResource(label, p)
  if (!s.leaves) return
  let logs = true; try { logs = world.findBlocks(bot, logReFor(s), { maxDistance: LEAD_LOOK, count: 1, point: new Vec3(p.x, p.y, p.z) }).length > 0 } catch {}
  if (!logs) gather().forgetResource(logNameFor(s), p)
}
function crownTree (bot, s, skip) {
  const logRe = logReFor(s)
  const me = bot.entity.position; const seen = new Set()
  const logs = world.findBlocks(bot, logRe, { maxDistance: 64, count: 60, filter: b => gather().outOfZones(b) }) // (wild trees only: the orchard's are grown for logs, and its zone refuses the climb's digs)
  const out = []
  for (const b of logs) {
    const bp = gather().trunkBase(bot, b); const k = key(bp)
    if (seen.has(k) || skip.has(k)) continue
    seen.add(k)
    if (Math.abs(bp.y - me.y) > 12 || !gather().isNaturalTree(bot, bp)) continue
    let top = bp; for (let dy = 1; dy < 16; dy++) { const t = world.at(bot, bp.x, bp.y + dy, bp.z); if (t && logRe.test(t.name)) top = t.position; else break }
    if (crownLeaves(bot, top, s.blocks) < 12) continue
    out.push(bp)
  }
  return out.sort((a, b) => world.dist3(a, me) - world.dist3(b, me))[0] || null
}
// Walk to the nearest, cut everything in reach from there, pick up, again. Leaves: a tree's own (never persistent -
// placed leaves are someone's hedge): the crown climbed (shearCrown) while a tree with one is in sight; else from the ground.
async function shearTrip (bot, s, n, ctx = {}) {
  if (!await ensureShears(bot, ctx)) return 'blocked'
  // (the SPARES for the trip's leaves out of the chest before it leaves home - a pair is ~238 cuts: the one pair taken broke
  //  in the forest with four more in the chest, the trip tried to make new ones out there and ended at dusk, 2026-10-04)
  // (by the CUTS left in the pairs, not by the pairs: a nearly spent pair out of the chest counted as one, it broke 22 leaves
  //  into a 229-leaf trip, and the new pair's two ingots sent the bot to dig a new mine 150b off, 2026-10-07 01:43. At home:
  //  the bank's pairs first, then new pairs made here - two ingots each, three at most a trip)
  if (s.leaves) {
    const cutsLeft = () => inv.items(bot).filter(i => i.name === 'shears').reduce((t, i) => t + Math.max(0, Math.min(inv.durabilityLeft(bot, i), 1e6) - 2), 0)
    for (let i = 0; i < 6 && cutsLeft() < n && base().bankCount('shears') > 0; i++) { if (!await base().withdraw(bot, 'shears', 1).catch(() => 0)) break }
    for (const it of inv.items(bot).filter(i => i.name === 'shears' && inv.durabilityLeft(bot, i) <= 2)) await bot.tossStack(it).catch(() => {})
    if (cutsLeft() < n && base().distHome(bot) < 64) {
      const pair = (world.data(bot).itemsByName.shears || {}).maxDurability || 238
      // (SPARES ONLY FROM FREE INGOTS: pack and bank less the gear's share (ctx.ironKeep - the director's gearIronKeep; none
      //  given, none free), and never a gather - with too few, ensure falls through to an iron mine trip for a spare. The
      //  one pair ensureShears makes when none is held stays as it was; audit)
      const free = Math.max(0, inv.count(bot, 'iron_ingot') + base().bankCount('iron_ingot') - (() => { const k = ctx.ironKeep && ctx.ironKeep(); return Number.isFinite(k) ? k : Infinity })())
      const more = Math.min(3, Math.ceil((n - cutsLeft()) / (pair - 2)), Math.floor(free / 2))
      if (more > 0) {
        const before = inv.count(bot, 'shears')
        await craft().ensure(bot, 'shears', before + more, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)
        log('forage', `spare shears for ${n} ${s.drops}: ${inv.count(bot, 'shears') - before} of ${more} made at home (${cutsLeft()} cuts in the pack, ${free} ingots free of the gear's)`)
      } else log('forage', `spare shears for ${n} ${s.drops}: none made - ${free} ingots free of the gear's (${cutsLeft()} cuts in the pack)`)
    }
  }
  const label = typeof s.drops === 'string' ? s.drops : 'grass'
  const target = inv.count(bot, s.drops) + n
  const startCount = inv.count(bot, s.drops)
  const skip = new Set()
  const t0 = Date.now(); let empty = 0; let lastKnown = null
  const crownSkip = new Set() // (trees climbed, or that could not be got to: once a trip)
  const farSkip = new Set() // (seen past a short walk and not got to: once a trip - gather.exploreTo)
  const stationSkip = new Set() // (station columns stood on, or not got to: once a trip)
  let noCrown = false
  let forgot = 0 // (dead spots forgotten this trip: each is the search making progress, not an empty look)
  const ok = b => gather().outOfZones(b) && !skip.has(key(b.position)) && !world.isWaterBlock(world.at(bot, b.position.x, b.position.y + 1, b.position.z)) && (!s.leaves || (!persistent(b) && fromGround(bot, b.position)))
  while (inv.count(bot, s.drops) < target) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (stopped(ctx)) return false
    if (Date.now() - t0 > 15 * 60000) { log('forage', `shearing ${label}: 15 min budget spent`); break }
    await reflex.waitClear()
    if (inv.freeSlots(bot) <= 1) { await base().makeRoom(bot, 3); if (inv.freeSlots(bot) <= 1) return inv.count(bot, s.drops) >= target || 'cut' }
    // (the pairs the trip's leaves wear out, in one iron run: a pair is ~238 cuts, and 2 ingots a run made a 3-minute detour
    //  for every 160-240 leaves of a 1600-leaf shortfall, 2026-10-04; three at most)
    // (worn out out there with no iron in the pack: the trip ends - never a mine dug from wherever the leaves were for two
    //  ingots; the spares are made at home before the next trip)
    if (!shearsHeld(bot) && base().distHome(bot) >= 64 && inv.count(bot, 'iron_ingot') < 2) { log('forage', `the shears wore out ${Math.round(base().distHome(bot))}b from home with no iron in the pack - the trip ends here`); return inv.count(bot, s.drops) >= target || 'cut' }
    if (!shearsHeld(bot) && !await ensureShears(bot, ctx, s.leaves ? Math.max(1, Math.min(3, Math.ceil((target - inv.count(bot, s.drops)) / 230))) : 1)) return inv.count(bot, s.drops) >= target || 'cut'
    if (s.leaves && !noCrown) {
      const tree = crownTree(bot, s, crownSkip)
      // (no crown over a straight trunk: a station under whatever crown is in sight - crownStation)
      const st = tree ? null : crownStation(bot, s, stationSkip)
      if (st) { stationSkip.add(st.x + ',' + st.z); empty = 0; if (await shearStation(bot, st, s, target, ctx) > 0) gather().noteResource(label, new Vec3(st.x, st.y, st.z)); continue }
      if (!tree) noCrown = true // (the scan is dear: once none, the ground's way for the rest of the trip; audit B5)
      else { crownSkip.add(key(tree)); empty = 0; if (await shearCrown(bot, tree, s, target, ctx) > 0) gather().noteResource(label, tree); continue } // (a grove that gave leaves: the next trip's lead)
    }
    const cands = world.findBlocks(bot, s.blocks, { maxDistance: 40, count: 48, filter: ok })
    if (!cands.length) {
      if (++empty > 3) { log('forage', `no ${label} to shear around here`); break }
      noCrown = false // (a walk to new ground: its trees looked at again)
      // (leaves grow on the trees remembered: a leaf spot is noted only once sheared, and the trip with none noted round this
      //  home explored across a lake and came back empty - "a trip for nothing" - with eight oaks remembered 80-130b off,
      //  2026-10-03. The nearest remembered tree of the kind, then the explore)
      // (a lead past the ground just searched: the nearest spot noted - a few leaves sheared by the farm once, 7b off - sent the
      //  trip exploring the other way, 93b south, with the forest it had worked a minute before 116b north, 2026-10-04)
      const me0 = bot.entity.position; const away = p => world.dist2(p, me0) > 40
      const known = gather().knownResource(label, me0, { filter: away, maxFromHome: knownReach(label) }) || (s.leaves && !treeHidden(s) ? gather().knownResource(logNameFor(s), me0, { filter: p => away(p) && !move.inZone(p, 2) }) : null) // (never the orchard's: the crown climb leaves zone trees alone; audit)
      if (known && known !== lastKnown && world.dist2(known, bot.entity.position) > 40) {
        lastKnown = known
        // (READ FROM HERE FIRST: a lead in the chunks already loaded is looked at before it is walked to - nothing of the kind
        //  within 16 of it is the arrival's own verdict, given now. Both evening leaf trips walked 65b to x,y,z - grass,
        //  the leaves gone - and stalled out the dusk there; the forget on arrival never came, the walk never arrived,
        //  2026-11-15 07:25/07:34; audit. Only with all of that ground loaded: a radius half in unloaded chunks counts short)
        if (leadGoneFromHere(bot, s, known)) {
          forgetLead(bot, s, label, known)
          log('forage', `nothing to shear at the ${label} spot ${move.fmt(known)} any more (seen from ${Math.round(world.dist2(known, bot.entity.position))}b) - forgotten, no walk`)
          forgot++; empty--
          continue
        }
        const r = await move.travel(bot, known, { range: 8, shouldStop: ctx.shouldStop, label: 'to ' + label })
        // (THERE, and nothing: a spot that was - a few leaves sheared once by the farm - forgotten, or the next trip walks to it
        //  again; two such near home sent a leaves trip back and forth between them for nothing, the forest 116b north,
        //  2026-10-04. A tree spot the same: its tree is gone)
        if (r && r.ok && !world.findBlocks(bot, s.blocks, { maxDistance: 16, count: 1, filter: ok }).length && !(s.leaves && crownTree(bot, s, crownSkip))) {
          forgetLead(bot, s, label, known)
          log('forage', `nothing to shear at the ${label} spot ${move.fmt(known)} any more - forgotten`)
          // (not an empty look: counted as one, three dead spots ended the trip before the forest was tried and the trip
          //  counted "for nothing" - two such and the leaves would be shut as searched out, 2026-10-04)
          forgot++; empty--
        }
      } else await gather().exploreTo(bot, x => s.blocks.test(x.name), { shouldStop: ctx.shouldStop, label, legs: 2, skip: farSkip, accept: b => ok(b) })
      continue
    }
    empty = 0
    const b0 = cands[0]
    gather().noteResource(label, b0.position)
    if (!act.reach(bot, b0.position, 4.4)) {
      const goal = b0.boundingBox === 'block' ? new goals.GoalLookAtBlock(b0.position, bot.world, { reach: 4 }) : new goals.GoalNear(b0.position.x, b0.position.y, b0.position.z, 2)
      const r = await move.goTo(bot, goal, { timeoutMs: 20000, place: false, label: 'to ' + label })
      if (!r.ok && !act.reach(bot, b0.position, 4.6)) { skip.add(key(b0.position)); continue }
    }
    // everything in reach from here, nearest first
    const here = world.findBlocks(bot, s.blocks, { maxDistance: 4.5, count: 40, point: bot.entity.position.offset(0, 1.6, 0), filter: ok })
    let cut = 0
    for (const b of here) {
      if (inv.count(bot, s.drops) + cut >= target || stopped(ctx)) break
      if (!act.reach(bot, b.position, 4.5)) continue
      if (await shearBlock(bot, b)) cut++; else skip.add(key(b.position))
    }
    if (!cut) skip.add(key(b0.position))
    await act.collectDrops(bot, { radius: 6, maxMs: 6000 })
  }
  // (a trip that only cleared dead spots from memory found nothing because it looked at nothing new: no search - the next one starts from the real leads; 2026-10-04)
  if (inv.count(bot, s.drops) < target && forgot > 0 && inv.count(bot, s.drops) <= startCount) return 'cut'
  return inv.count(bot, s.drops) >= target
}

// ---- dug: snow (a shovel's snowballs), moss --------------------------------------------------------------
async function digTrip (bot, raw, s, n, ctx) {
  if (s.tool && !await ensureTool(bot, s.tool, ctx)) { log('forage', `${raw}: no ${s.tool} to be had`); return 'blocked' }
  // (ONE IS ENOUGH, a few for a slip: a meal on it at home gives some twenty more, and the 50 of the whole build led the body from the first 13, near the cave's mouth, down
  //  thirty blocks to where it drowned, 2026-12-23 22:21. With no meal to be had all of them, as before)
  // (nor with no ground for a bed by this home: four a trip for good, the cave walked to again and again; audit)
  if (raw === 'moss_block' && !mossBed(bot) && !bedNowhere() && mealAtHand(bot) >= GARDEN_MEALS) { n = Math.min(n, MOSS_SEED); log('forage', `moss_block: ${n} of it - the bed by home grows the rest`) }
  return gather().mine(bot, raw, { blocks: s.blocks, tool: s.tool, tier: 0 }, n, ctx)
}

// ---- honeycomb ---------------------------------------------------------------------------------------------
// A wild bee nest full of honey (level 5 - the bees fill it over a day of flowers), shears on it, and a campfire under it
// first so the bees stay calm: a player's way, and the one that does not end in a swarm stinging us to poison. The
// campfire stays - the nest is a honey source for the next trip too. Only wild nests: a beehive is someone's.
async function honeyTrip (bot, n, ctx = {}) {
  if (!await ensureShears(bot, ctx)) return 'blocked'
  const target = inv.count(bot, 'honeycomb') + n
  const skip = new Set()
  let looked = 0; let unripe = 0
  while (inv.count(bot, 'honeycomb') < target && looked < 4) {
    if (stopped(ctx)) return false
    await reflex.waitClear()
    const seen = (await world.scanBlocks(bot, /^bee_nest$/, { maxDistance: world.sightReach(bot), count: 24, filter: b => gather().outOfZones(b) && !skip.has(key(b.position)) }))
      .sort((a, b) => world.dist3(a.position, bot.entity.position) - world.dist3(b.position, bot.entity.position))
    for (const b of seen) nestRead(bot, b)
    const nests = seen.filter(b => honeyLevel(b) >= 5 || !nestDead(b.position)) // (the empty one by home, in sight from the door, ended every trip as "none full yet"; audit)
    const full = nests.filter(b => honeyLevel(b) >= 5)
    if (nests.length) gather().noteResource('bee_nest', nests[0].position)
    if (!full.length) {
      looked++
      if (nests.length) { unripe = nests.length; break }
      const known = gather().knownResource('bee_nest', bot.entity.position, { maxFromHome: knownReach('honeycomb') })
      if (known && looked === 1 && world.dist2(known, bot.entity.position) > 40) {
        const tr = await move.travel(bot, known, { range: 8, shouldStop: ctx.shouldStop, label: 'to the bee nest' })
        if (tr && tr.ok && !world.findBlocks(bot, /^bee_nest$/, { maxDistance: 24, count: 1 }).length) { gather().forgetResource('bee_nest', known); log('forage', `no bee nest left at ${move.fmt(known)} - forgotten`) } // (or it is priced and walked to again)
      }
      else await gather().explore(bot, x => x.name === 'bee_nest', { shouldStop: ctx.shouldStop, label: 'bee nests', legs: 2, accept: b => gather().outOfZones(b) })
      continue
    }
    const nest = full[0]
    if (!await harvestNest(bot, nest, ctx)) skip.add(key(nest.position))
  }
  if (inv.count(bot, 'honeycomb') >= target) return true
  // nests, none full yet: nothing to take today - shut until one is seen full (the survey watches the nests)
  if (unripe) { log('forage', `${unripe} bee nest(s) in sight, none full of honey yet`); return 'waiting' }
  return false
}
// A NEST WHOSE BEES ARE GONE IS NO SOURCE: its honey as last read, and the days since on which it was looked at by day and had not risen. Three of them, and nothing waits for it nor walks to it till it rises
// again: the nest by home stood empty from its last cut on, no bee within 48 of it by day, and five blocks of copper waited for its wax for good, 2026-12-25
const NEST_DEAD = 3
const nestDead = p => (((mem.get().nests || {})[key(p)] || {}).days || 0) >= NEST_DEAD
function nestRead (bot, b) {
  const k = key(b.position); const lvl = honeyLevel(b); const d = dayNow(bot); const e = (mem.get().nests || {})[k]
  if (e && e.lvl === lvl && (lvl >= 5 || e.days >= NEST_DEAD || e.last === d || world.phase(bot) !== 'day')) return
  const days = e && e.lvl === lvl ? e.days + 1 : 0
  mem.update(m => {
    m.nests = m.nests || {}; m.nests[k] = { lvl, days, last: d }
    for (const p of ((m.resources || {}).bee_nest || [])) if (world.dist2(p, b.position) < 24) { if (days >= NEST_DEAD) p.dead = true; else if (e && e.lvl !== lvl) delete p.dead }
  })
  if (days === NEST_DEAD) log('forage', `the bee nest at ${move.fmt(b.position)}: its honey has stood at ${lvl} on ${days + 1} days - no source till it rises again`)
}
// THE NEST BY HOME, EACH TIME IT IS FULL: three combs a go and the bees fill it again in minutes - a source like the cane bed and the herd, not a
// trip. As a trip it was never picked: a candle wants string as well, so the comb alone opened no cell, and a full nest hung 35 from the door with 53
// combs wanted, 2026-12-23. The nests round home by the palette's quick scan, once a minute; their honey as the world has it now
const NEST_R = 64; const NEST_MS = 60000
let nestMemo = { at: 0, list: [] }
function ripeNest (bot) {
  const h = home(); if (!h || !bot.entity) return null
  if (Date.now() - nestMemo.at > NEST_MS) { let l = []; try { l = world.findBlocks(bot, /^bee_nest$/, { maxDistance: NEST_R, count: 12, point: new Vec3(h.x, h.y, h.z) }).map(b => b.position) } catch {} nestMemo = { at: Date.now(), list: l } }
  const me = bot.entity.position
  const seen = nestMemo.list.map(p => world.at(bot, p.x, p.y, p.z)).filter(b => b && b.name === 'bee_nest'); for (const b of seen) nestRead(bot, b)
  return seen.filter(b => honeyLevel(b) >= 5 && gather().outOfZones(b)).sort((a, b) => world.dist3(a.position, me) - world.dist3(b.position, me))[0] || null
}
// (one hangs by home, full or not: its combs come of themselves, no trip for them)
function nestByHome (bot) { ripeNest(bot); if (nestMemo.list.some(p => !nestDead(p))) return true; const h = home(); return !!h && !!gather().knownResource('bee_nest', h, { filter: p => world.dist2(p, h) <= NEST_R }) }
async function harvestHoney (bot, ctx = {}) {
  const nest = ripeNest(bot); if (!nest) return false
  // (ROOM FIRST, at the chests: the shears, the campfire and the combs - with a full pack the campfire never came out of the bank and the nest read
  //  as "no room for a campfire", or the honey was cut and the combs lay there; audit)
  const p = nest.position; const lit = [1, 2, 3, 4, 5].some(dy => { const b = world.at(bot, p.x, p.y - dy, p.z); return !!b && /campfire$/.test(b.name) })
  const slots = (shearsHeld(bot) ? 0 : 1) + (lit || inv.has(bot, 'campfire') ? 0 : 1) + (inv.items(bot).some(i => i.name === 'honeycomb' && i.count + 3 <= (i.stackSize || 64)) ? 0 : 1)
  if (inv.freeSlots(bot) < slots) await base().makeRoom(bot, slots).catch(() => false)
  if (stopped(ctx) || !await ensureShears(bot, ctx) || stopped(ctx)) return false
  return harvestNest(bot, nest, ctx)
}
// (THE FIRE GOES WITH THE CUT: alight it hurts what flies into it. No proof that it emptied the nest by home: that one filled some twenty times on 2026-12-23 with the fire two under it. Which fires are ours is
//  kept in memory.nestFires: one left by a death or a dig that failed is taken away after the next cut there; audit)
const fires = () => mem.get().nestFires || []
const fireGone = f => mem.set('nestFires', fires().filter(q => key(q) !== key(f)))
async function harvestNest (bot, nest, ctx) {
  const smoke = await smokeUnder(bot, nest, ctx)
  try { return await cutNest(bot, nest, ctx, smoke) } finally {
    if (smoke && smoke.x != null && bot.health > 0) {
      const b = world.at(bot, smoke.x, smoke.y, smoke.z)
      if (b && /campfire$/.test(b.name) && !await act.dig(bot, smoke, { force: true, timeoutMs: 6000 }).catch(() => false)) log('forage', `the campfire under the bee nest at ${move.fmt(nest.position)} would not come away - left there`)
      else if (b) fireGone(smoke)
    }
  }
}
async function cutNest (bot, nest, ctx, smoke) {
  if (!smoke) { log('forage', `no room for a campfire under the bee nest at ${move.fmt(nest.position)} - left alone (the bees would swarm)`); return false }
  // (FROM THE GROUND UNDER IT, where the combs fall: from the hillside the nearest stand was the nest's own top - sheared, and the three combs lay
  //  four blocks down past an edge no walk takes, +0, 2026-12-23 10:23. Not under it, over the campfire, and the honey stays in it for the next time)
  const p = nest.position; const below = () => Math.floor(bot.entity.position.y) < p.y
  const goal = new goals.GoalLookAtBlock(p, bot.world, { reach: 4 }); const sees = goal.isEnd.bind(goal); goal.isEnd = n => n.y < p.y && !(n.x === p.x && n.z === p.z) && sees(n)
  const r = await move.goTo(bot, goal, { timeoutMs: 30000, place: false, label: 'to the bee nest' })
  if ((!r.ok && !act.reach(bot, p, 4.5)) || !below()) { log('forage', `no stand on the ground by the bee nest at ${move.fmt(p)} (${r.why || 'over it'}) - the honey left in it`); return false }
  const sh = shearsHeld(bot)
  if (!sh) return false
  if (!inv.fits(bot, 'honeycomb')) { log('forage', 'no room in the pack for the combs - the nest is left full'); return false } // (cut, the honey is gone and the combs lie there; audit)
  const before = inv.count(bot, 'honeycomb')
  const lay = new Set(Object.values(bot.entities).filter(e => e && e.name === 'item').map(e => e.id)) // (what lay about before the cut is no comb of ours: no walk down a slope for it; audit)
  // (act.useOn: the one right-click on a block - never sneaking, verified by the nest's honey level)
  if (!await act.useOn(bot, nest.position, 'shears', { accept: b => honeyLevel(b) < 5, noWalk: true, timeoutMs: 6000 })) log('forage', `the shears did not take the honey off the nest at ${move.fmt(nest.position)}`)
  // THE COMBS, WHERE THE SERVER SAYS THEY ARE, till they are in the pack: +0 four times in ten, the last with the wait for a drop to leave its block
  // live, and the body ended beside the nest or on it (2026-12-23 10:23, 11:24, 11:34, 12:09). An item's place is told once a second: one walk to the
  // last one told and called out of reach was the end of it. Seen first, then after them again at each new word; what was told goes in the log
  const got = () => inv.count(bot, 'honeycomb') - before; const told = []; const t0 = Date.now(); const f1 = v => v.toFixed(1)
  // (OURS FROM WHERE THEY FELL, wherever they roll: off the nest's slope, 109.4 to 101.0 in a second, they were past the ten blocks looked at - "none", +0, both
  //  times the body stood at its edge, 2026-12-23 13:55 and 14:49)
  const ours = new Set()
  const combs = () => Object.values(bot.entities).filter(e => { if (!e || e.name !== 'item' || !e.position || e.isValid === false) return false; if (!ours.has(e.id) && !lay.has(e.id) && world.dist3(e.position, p) < 10) ours.add(e.id); return ours.has(e.id) })
  const note = () => { const s = combs().map(e => `${f1(e.position.x)},${f1(e.position.y)},${f1(e.position.z)}`).join(' ') || 'none'; const n = got(); if (!told.length || told[told.length - 1].s !== s || told[told.length - 1].n !== n) told.push({ s, n, t: Date.now() - t0 }) }
  // (WHO TOOK THEM, by the server's own word, and where they were every quarter second of the first four: seen 0.1 from the body at 0.0s, nowhere at 2.8s, and none in
  //  the pack, 2026-12-23 13:55. The log only)
  const taken = (who, e) => { if (e && ours.has(e.id)) told.push({ s: `taken by ${who === bot.entity ? 'me' : (who && (who.username || who.name)) || '?'}`, n: got(), t: Date.now() - t0 }) }
  bot.on('playerCollect', taken); const trace = setInterval(() => { if (Date.now() - t0 < 4000) note() }, 250)
  try {
    while (!combs().length && got() <= 0 && Date.now() - t0 < 2000 && !stopped(ctx)) await move.sleep(50)
    note()
    for (let go = 0; go < 3 && got() <= 0 && Date.now() - t0 < 30000 && !stopped(ctx); go++) {
      if (go) await move.sleep(1100)
      note(); if (!combs().length || got() > 0) break // (or in the pack while we waited)
      // (rolled away from the first try: at rest first, then down to it - the pickup looks eight blocks round and six down. At rest: no new word for longer
      //  than the second between two of them - half a second was the pause in the middle of its fall; audit)
      const me = bot.entity.position; const c = combs().sort((a, b) => world.dist3(a.position, me) - world.dist3(b.position, me))[0]
      let q = c.position.clone(); let still = Date.now()
      while (go && c.isValid !== false && got() <= 0 && Date.now() - still < 1200 && Date.now() - t0 < 10000 && !stopped(ctx)) { await move.sleep(50); if (world.dist3(c.position, q) > 0.1) { q = c.position.clone(); still = Date.now() } }
      note(); if (got() > 0) break
      // (under the open sky and on nobody's ground only: a hole it fell into is no walk for three combs; audit)
      const at = { x: Math.floor(c.position.x), y: Math.floor(c.position.y), z: Math.floor(c.position.z) }
      if (go && c.isValid !== false && !stopped(ctx) && (world.dist3(c.position, me) > 7 || Math.abs(c.position.y - me.y) > 5) && world.openSky(bot, at, { throughTrees: true }) && !move.inForeign(at)) await move.goTo(bot, new goals.GoalNear(at.x, at.y, at.z, 2), { timeoutMs: 15000, place: false, dig: false, shouldStop: ctx.shouldStop, label: 'down to the honeycomb' }).catch(() => null)
      await act.collectDrops(bot, { radius: 8, maxMs: 6000, again: go > 0 }); note()
    }
  } finally { clearInterval(trace); bot.removeListener('playerCollect', taken) }
  // (past where home keeps the ground loaded its bees stand still: not the next trip's nest while there is another)
  if (got() > 0) spotOut('honeycomb', p, 0)
  if (got() > 0) { const h = home(); if (h && world.dist2(p, h) > NEST_R) mem.update(m => { for (const q of ((m.resources || {}).bee_nest || [])) if (world.dist2(q, p) < 24) q.cut = dayNow(bot) }) }
  log('forage', `sheared the bee nest at ${move.fmt(nest.position)}: +${got()} honeycomb (${told.map(o => `${f1(o.t / 1000)}s ${o.s} +${o.n}`).join(' | ')}; me at ${f1(bot.entity.position.x)},${f1(bot.entity.position.y)},${f1(bot.entity.position.z)})`)
  return got() > 0
}
// A lit campfire within five blocks under the nest, the air between clear (a leaf stops the smoke): there already,
// or put down on the ground below.
async function smokeUnder (bot, nest, ctx) {
  const p = nest.position
  let ground = null
  for (let dy = 1; dy <= 6; dy++) {
    const b = world.at(bot, p.x, p.y - dy, p.z)
    if (!b) return false
    // (one that is out gives no smoke: away with it, and a lit one there)
    if (/campfire$/.test(b.name)) { const at = { x: p.x, y: p.y - dy, z: p.z }; if (String(props(b).lit) !== 'false') return dy <= 5 && (fires().some(q => key(q) === key(at)) ? at : true); if (dy < 2 || !await act.dig(bot, at, { force: true, timeoutMs: 6000 }).catch(() => false)) return false; ground = { x: p.x, y: p.y - dy, z: p.z }; break }
    if (world.isAirish(b)) continue
    if (dy >= 2 && world.isSolid(b)) ground = { x: p.x, y: p.y - dy + 1, z: p.z }
    break
  }
  if (!ground || p.y - ground.y > 5 || move.inZone(ground, 1)) return false
  if (!inv.has(bot, 'campfire') && !await craft().ensure(bot, 'campfire', 1, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)) return false
  const ok = await act.place(bot, ground, 'campfire', { faceHint: [[0, -1, 0]] })
  if (ok) mem.set('nestFires', fires().filter(q => key(q) !== key(ground)).concat([ground]))
  if (ok) log('forage', `campfire under the bee nest at ${move.fmt(p)} (the smoke keeps the bees calm)`)
  return ok ? ground : false // (where: mine, and mine to take away)
}

// ---- obsidian ---------------------------------------------------------------------------------------------
// Only a diamond pickaxe takes it. A still lava pool's top is quenched: water poured on the rim beside it (never on us),
// the bucket filled again, and the obsidian THAT POUR made taken - cells remembered (mem.obsidianMade), nothing else.
// "Any obsidian in the open" was a player's nether portal frame too (the portal block has no hitbox, so the frame shows
// air beside it) - one dig breaks a portal, and every frame in sight reopened the trip (audit, 2026-09-27). Natural
// obsidian cannot be told from placed obsidian by the block alone, so none is taken. The obsidian with lava beside or
// under it waits (act.dig refuses it too - the hole it leaves must not drain the pool onto us).
// A pool is SHALLOW (solid ground under the lava) and under the open sky: over a deep pool the new obsidian has lava
// under it and act.dig never takes it - the ledger filled with cells no trip could take, and the same lake reopened the
// trip every sighting (audit R4); a cave's lava lake has air over it too, and the bot walked into caves for it (R5,
// 2026-09-27). Only a cell act.dig will take (world.holdsBackLava - its own rule) goes in the ledger; it is dug with
// force (obsidian is not natural terrain - world.NATURAL_RE - but the ledger proves this cell ours) from a solid
// neighbour, never standing on it.
const cellKey = p => `${p.x},${p.y},${p.z}`
// (aged out after a day - an unloaded pool's cells lived for ever - and never a cell inside a zone: our pour made it, but
//  a zone that came later is someone's ground now; audit #10)
const MADE_TTL_MS = 24 * 3600000
function madeCells () { const now = Date.now(); return (mem.get().obsidianMade || []).filter(p => (p.at && now - p.at < MADE_TTL_MS) && !move.inZone(p, 1) && !move.inForeign(p)) }
function noteMade (cells) { if (cells.length) mem.update(m => { m.obsidianMade = (m.obsidianMade || []).filter(p => p.at && Date.now() - p.at < MADE_TTL_MS).concat(cells.map(p => ({ x: p.x, y: p.y, z: p.z, at: Date.now() }))).slice(-64) }) }
function forgetMade (gone) { const ks = new Set(gone.map(cellKey)); if (ks.size) mem.update(m => { m.obsidianMade = (m.obsidianMade || []).filter(p => !ks.has(cellKey(p))) }) }
// still, shallow lava under the open sky, outside every zone: a pool our pour can set and we can take
function quenchable (bot, b) {
  const p = b.position
  return still(b) && gather().outOfZones(b) && world.isAirish(world.at(bot, p.x, p.y + 1, p.z)) && world.isSolid(world.at(bot, p.x, p.y - 1, p.z)) && world.openSky(bot, p)
}
// obsidian of ours act.dig will take: nothing held back (lava beside, over, or one or two under)
function obsidianTakeable (bot, p) { return !world.holdsBackLava(bot, p) }
// Where to stand to dig p: beside it (feet level with it, or on the neighbour block with feet one up), a floor that is
// not p, no lava within a step - nearest first.
function digStand (bot, p) {
  const me = bot.entity.position
  const out = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const dy of [0, 1]) {
    const q = { x: p.x + dx, y: p.y + dy, z: p.z + dz }
    if (world.standable(bot, q.x, q.y, q.z) && !world.lavaNear(bot, q, 1)) out.push(q)
  }
  return out.sort((a, b) => world.dist3(a, me) - world.dist3(b, me))[0] || null
}
function standsOn (bot, p) { const f = world.feetPos(bot); return f.x === p.x && f.z === p.z && f.y - 1 === p.y }
async function digObsidian (bot, p, ctx) {
  const st = digStand(bot, p)
  if (!st) { log('forage', `obsidian at ${move.fmt(p)}: no solid ground beside it to dig it from`); return false }
  const f = world.feetPos(bot)
  if (f.x !== st.x || f.y !== st.y || f.z !== st.z) {
    const g = await move.goTo(bot, new goals.GoalBlock(st.x, st.y, st.z), { timeoutMs: 30000, shouldStop: ctx.shouldStop, label: 'beside the obsidian' })
    if (!g.ok) return false
  }
  if (standsOn(bot, p) || !act.reach(bot, p, 4.3)) return false
  return act.dig(bot, p, { force: true, noWalk: true, timeoutMs: 40000 })
}
async function obsidianTrip (bot, n, ctx = {}) {
  if (inv.toolTier(bot, 'pickaxe') < 4 && !await craft().ensure(bot, 'diamond_pickaxe', 1, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)) { log('forage', 'obsidian: no diamond pickaxe to be had'); return 'blocked' }
  const target = inv.count(bot, 'obsidian') + n
  poured = []
  let walked = false; let dry = false // (dry: no pour left to try - one more look at what the pours have freed, then home)
  for (let round = 0; round < 8 && inv.count(bot, 'obsidian') < target; round++) {
    if (stopped(ctx)) return false
    // ours no longer there (taken, or someone else's pick): forgotten; an unloaded one waits
    { const known = new Set(madeCells().map(cellKey)); const late = new Map(poured.filter(p => { const b = world.at(bot, p.x, p.y, p.z); return b && b.name === 'obsidian' && !known.has(cellKey(p)) }).map(p => [cellKey(p), p])); noteMade([...late.values()]) }
    const cells = madeCells().map(p => ({ p, b: world.at(bot, p.x, p.y, p.z) }))
    forgetMade(cells.filter(c => c.b && c.b.name !== 'obsidian').map(c => c.p))
    const me = bot.entity.position
    const ready = cells.filter(c => c.b && c.b.name === 'obsidian' && obsidianTakeable(bot, c.p)).map(c => c.p).sort((a, b) => world.dist3(a, me) - world.dist3(b, me))
    for (const p of ready) {
      if (inv.count(bot, 'obsidian') >= target || stopped(ctx)) break
      if (await digObsidian(bot, p, ctx)) { forgetMade([p]); await act.collectDrops(bot, { radius: 4, maxMs: 4000 }) }
    }
    if (inv.count(bot, 'obsidian') >= target || dry) break
    // (what an earlier trip left behind, out of view: there first - a pool with no rim left to pour from still has the obsidian made of it)
    const far = !ready.length && !walked && cells.filter(c => !c.b && world.dist2(c.p, home() || c.p) <= LAVA_FROM_HOME).map(c => c.p).sort((a, b) => world.dist3(a, me) - world.dist3(b, me))[0]
    if (far) {
      walked = true; await quenchWater(bot, ctx); if (stopped(ctx)) return false // (the bucket is at home: what is left there may not be enough, and the pour comes next)
      log('forage', `obsidian: to what is left of what I made at ${move.fmt(far)}, ${Math.round(world.dist2(far, me))}b off`)
      await move.travel(bot, far, { range: 6, shouldStop: ctx.shouldStop, label: 'to the obsidian I made', maxMs: 240000 })
      continue
    }
    dry = !await quench(bot, ctx)
  }
  return inv.count(bot, 'obsidian') >= target
}
// Still lava cells round a pool cell: the snapshot a pour is judged against (a cell of it obsidian afterwards is ours).
function stillLavaAround (bot, L, r = 4) {
  const out = []
  for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) for (const dy of [0, -1]) {
    const b = world.at(bot, L.x + dx, L.y + dy, L.z + dz)
    if (b && still(b)) out.push({ x: L.x + dx, y: L.y + dy, z: L.z + dz })
  }
  return out
}
// Where a still pool cell is quenched from: a rim to pour on and the stand two out from it, on the ground, no lava within two, the cells between open (stray water there runs back
// at us and over the pour; a block there takes the pour itself). None of those: any other ground two to four off the rim, as high as it or up to three over it, with a clear line to its
// top - a pool in a hollow of a hillside has a bank round it and nowhere the two straight out: 8 lava cells left in view of the bot and "0 with a rim", 2026-12-24
function seesTop (bot, st, rim) {
  const e = { x: st.x + 0.5, y: st.y + 1.62, z: st.z + 0.5 }; const d = { x: rim.x + 0.5 - e.x, y: rim.y + 1 - e.y, z: rim.z + 0.5 - e.z }; const len = Math.hypot(d.x, d.y, d.z)
  if (len > 4.2) return false
  for (let t = 0; t < len - 0.05; t += 0.1) { const b = world.at(bot, Math.floor(e.x + d.x * t / len), Math.floor(e.y + d.y * t / len), Math.floor(e.z + d.z * t / len)); if (!b || !/^(air|cave_air|void_air)$/.test(b.name)) return false }
  return true
}
function quenchStands (bot, L) {
  const out = []; const rims = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const rim = { x: L.x + dx, y: L.y, z: L.z + dz }
    const rb = world.at(bot, rim.x, rim.y, rim.z); const over = world.at(bot, rim.x, rim.y + 1, rim.z)
    if (!rb || !world.isSolid(rb) || !over || !world.isAirish(over)) continue
    rims.push(rim)
    const st = { x: rim.x + dx * 2, y: rim.y + 1, z: rim.z + dz * 2 }
    if (!world.standable(bot, st.x, st.y, st.z) || world.lavaNear(bot, st, 2)) continue
    if (![1, 2].every(dy => world.isAirish(world.at(bot, rim.x + dx, rim.y + dy, rim.z + dz)))) continue
    out.push({ rim, st })
  }
  const wide = []
  for (const rim of rims) {
    for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = 1; dy <= 4; dy++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) < 2) continue
      const st = { x: rim.x + dx, y: rim.y + dy, z: rim.z + dz }
      if (world.standable(bot, st.x, st.y, st.z) && seesTop(bot, st, rim) && !world.lavaNear(bot, st, 2)) wide.push({ rim, st })
    }
  }
  const me = bot.entity.position
  // (OVER THE WATER FIRST: on a stand level with the rim it reaches the feet and carries the body off, up to five blocks in three seconds, the bucket left behind; one higher stays dry. Then the
  //  straight ones, then the rest; audit 362)
  // (and of each a plain rim before one that makes the water a bubble column)
  const bubbles = o => { const b = world.at(bot, o.rim.x, o.rim.y, o.rim.z); return b && /^(magma_block|soul_sand)$/.test(b.name) ? 1 : 0 }
  const near = l => l.sort((a, b) => bubbles(a) - bubbles(b) || world.dist3(a.st, me) - world.dist3(b.st, me))
  const dry = near(wide.filter(o => o.st.y > o.rim.y + 1)).slice(0, 2)
  out.sort((a, b) => bubbles(a) - bubbles(b))
  return dry.concat(out, out.length ? [] : near(wide.filter(o => o.st.y === o.rim.y + 1))).slice(0, dry.length + (out.length || 3))
}
let poured = [] // the still lava round this trip's pours: what of it is obsidian now is ours, also what the last of the water set after the count
const poolMissed = new Map() // "x,z" of a remembered pool -> the day it gave nothing to a quench
// The water for a pour, in the pack: the bucket from home's chests, or made there, and filled on the way
async function quenchWater (bot, ctx) {
  if (inv.has(bot, 'water_bucket')) return true
  if (!inv.has(bot, 'bucket') && !await craft().ensure(bot, 'bucket', 1, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)) { log('forage', 'obsidian: no bucket to carry water to the lava'); return false }
  return fillBucket(bot, ctx)
}
async function quench (bot, ctx) {
  if (!await quenchWater(bot, ctx)) return false
  const here = await quenchHere(bot, ctx); if (here !== null || stopped(ctx)) return !!here
  // (NONE OF THOSE IN SIGHT: THE POOL ON RECORD, as the furnaces' lava is fetched. Looked for from the door alone, a diamond pickaxe in the pack, the trip was over in a third of a second with a
  //  pool known 215b off, 2026-12-24)
  const known = gather().knownResource('lava_pool', bot.entity.position, { maxFromHome: LAVA_FROM_HOME, filter: p => world.dist2(p, bot.entity.position) > 24 && poolMissed.get(p.x + ',' + p.z) !== dayNow(bot) })
  if (!known) return false
  log('forage', `obsidian: to the lava pool I know at ${move.fmt(known)}, ${Math.round(world.dist2(known, bot.entity.position))}b off`)
  const r = await move.travel(bot, known, { range: 8, shouldStop: ctx.shouldStop, label: 'to the lava pool', maxMs: 240000 })
  if (stopped(ctx) || (!r.ok && world.dist2(bot.entity.position, known) > 24)) return false
  const there = await quenchHere(bot, ctx)
  if (!there && !stopped(ctx)) poolMissed.set(known.x + ',' + known.z, dayNow(bot))
  return !!there
}
// The pools in sight of here -> true: obsidian made; false: called off; null: none of them would do
async function quenchHere (bot, ctx) {
  // (one deadline on the whole attempt: six pools, four rims each, at 40s a walk was 16 minutes at worst - R5)
  const deadline = Date.now() + 4 * 60000
  // a still lava cell open to the air, and beside it a solid rim block with air over it that we can stand back from
  const inSight = await world.scanBlocks(bot, /^lava$/, { maxDistance: world.sightReach(bot), count: 40, filter: b => quenchable(bot, b) })
  inSight.sort((a, b) => world.dist3(a.position, bot.entity.position) - world.dist3(b.position, bot.entity.position))
  const pools = [] // (the six nearest cells were all of one pool with no way to stand by it. A cell at a time, the body's loop between: the wider look is thousands of reads)
  for (const L of inSight) { if (pools.length >= 6 || stopped(ctx)) break; if (quenchStands(bot, L.position).length) pools.push(L); await new Promise(r => setImmediate(r)) }
  for (const L of pools) {
    const none = new Set() // (rims whose water set nothing: from another stand it runs the same way)
    for (const { rim, st } of quenchStands(bot, L.position)) {
      if (none.has(cellKey(rim))) continue
      if (stopped(ctx)) return false
      if (!still(world.at(bot, L.position.x, L.position.y, L.position.z))) break // (an earlier pour set it: no water for nothing)
      if (deadline - Date.now() < 5000) { log('forage', 'obsidian: 4 minutes at the lava pools and none quenched - giving up this trip'); return false }
      const g = await move.goTo(bot, new goals.GoalBlock(st.x, st.y, st.z), { timeoutMs: Math.min(40000, deadline - Date.now()), shouldStop: ctx.shouldStop, label: 'beside the lava pool' })
      if (!g.ok) continue
      const src = { x: rim.x, y: rim.y + 1, z: rim.z }
      const before = stillLavaAround(bot, L.position, 8); poured = poured.concat(before)
      if (!await act.pour(bot, src, 'water_bucket', { plans: [{ off: [0, -1, 0] }], accept: b => world.isLiquidWater(b) && Number(props(b).level || 0) === 0, noWalk: true })) { log('forage', `could not pour the water on the rim of the lava pool at ${move.fmt(L.position)}`); continue }
      // the water runs over the pool: the pool cell turning to obsidian is the sign, a deadline on the wait
      const Lp = L.position
      // (AND ON OVER THE REST OF IT: taken back at the first cell set, a pour made one obsidian, four times of five - till none more has set for a second; audit 362)
      const isSet = p => { const b = world.at(bot, p.x, p.y, p.z); return !!b && b.name === 'obsidian' }
      for (let t0 = Date.now(), n = 0, at = t0; Date.now() - t0 < 6000;) { const k = before.filter(isSet).length; if (k > n) { n = k; at = Date.now() } if ((isSet(Lp) && Date.now() - at > 1000) || world.dist2(bot.entity.position, { x: st.x + 0.5, z: st.z + 0.5 }) > 0.8) break; await sleep(100) } // (carried off by it: the bucket now, while it is in reach)
      // the water back (a still source left there floods the pit we dig)
      let back = await act.fill(bot, src, { noWalk: true })
      if (!back && inv.has(bot, 'bucket') && !stopped(ctx) && (await move.goTo(bot, new goals.GoalBlock(st.x, st.y, st.z), { timeoutMs: 15000, shouldStop: ctx.shouldStop, label: 'back to the water I poured' })).ok) back = await act.fill(bot, src, { noWalk: true })
      // (AND RUN OFF, before the look at what can be taken: the ground beside it still wet is no stand, and all of a pour was passed over; audit 362)
      const wet = () => { for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++) for (const dy of [-1, 0]) { const b = world.at(bot, src.x + dx, src.y + dy, src.z + dz); if (world.isLiquidWater(b) && Number(props(b).level || 0) > 0) return true } return false }
      if (back) for (const t0 = Date.now(); Date.now() - t0 < 5000 && !stopped(ctx) && wet();) await sleep(250)
      const made = before.filter(p => { const b = world.at(bot, p.x, p.y, p.z); return b && b.name === 'obsidian' })
      // (only what act.dig will take is ours to count: a cell over the deeper lava is obsidian nobody can take. But ALL of it is noted: what lay beside lava at its own pour is free once the
      //  next has set that - of 11 made in five pours 3 were taken, the bot went home one short, and six more stood free there, never noted, 2026-12-24 12:47)
      const mine = made.filter(p => obsidianTakeable(bot, p)); if (!made.length) none.add(cellKey(rim))
      noteMade(made)
      log('forage', `${made.length ? `quenched the lava pool at ${move.fmt(Lp)}: ${made.length} obsidian made, ${mine.length} of it takeable` : `poured water by the lava pool at ${move.fmt(Lp)} but none of it set`}${back ? '' : ` - the water source at ${move.fmt(src)} could not be taken back up`}`)
      if (mine.length || madeCells().some(p => isSet(p) && obsidianTakeable(bot, p))) return true // (an earlier pour's too, free now that this one set what lay beside it)
      if (!inv.has(bot, 'water_bucket')) return false // (the water is left where it ran: no second pour to try with)
    }
  }
  // (which of the two it was: no pool at all, or pools whose every rim failed - one line said "none in sight" for both)
  log('forage', inSight.length ? `${inSight.length} still lava cell(s) in sight, ${pools.length} with a rim to stand back from - none quenched` : 'no lava pool in sight to quench (still, shallow lava under the open sky)')
  return null
}
// Water buckets: the empty buckets held, filled. A few are carried, not one and not seven: with the only still water
// down in the mine a trip is ~5 minutes, and one bucket a trip was six trips for the castle's six water cells, 2026-09-29.
// Up to three (the bank's first, then made - 3 iron each, kept for good: the pour empties them back for the next trip).
const FILL_BUCKETS = 3
async function fillTrip (bot, n, ctx = {}) {
  const want = Math.max(1, Math.min(n, FILL_BUCKETS))
  if (inv.count(bot, 'bucket') < want && base().bankCount('bucket') > 0) await base().withdraw(bot, 'bucket', want - inv.count(bot, 'bucket')).catch(() => 0)
  // (the first is made whatever it takes; the spares only of ingots already held - never the iron the kit's shield or the
  //  armour is waiting on, and no mining for a convenience; audit)
  if (!inv.has(bot, 'bucket')) await craft().ensure(bot, 'bucket', 1, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)
  while (inv.count(bot, 'bucket') < want && inv.count(bot, 'iron_ingot') >= 3) { if (!await craft().ensure(bot, 'bucket', inv.count(bot, 'bucket') + 1, Object.assign({}, ctx, { noWithdraw: true })).catch(() => false)) break }
  if (!inv.has(bot, 'bucket')) { log('forage', 'no bucket and none to be made (three iron ingots)'); return 'blocked' }
  let filled = 0
  while (filled < n && inv.has(bot, 'bucket')) {
    if (stopped(ctx) || !await fillBucket(bot, ctx)) break
    filled++
  }
  return filled > 0
}
// (THE NEAREST BY THE WALK, and the walk is travel's: over the ground, never a shaft down to a lake seen through the hill. One that is not reached is
//  passed over for the next, and none is on record that was never stood at)
const FILL_SPOTS = 3
const waterUnreached = [] // { x, z, day } (for the day: a walk that failed for a fight, a shut way or the dusk says nothing of tomorrow; audit)
async function fillBucket (bot, ctx) {
  const missed = p => waterUnreached.some(q => q.day === dayNow(bot) && world.dist2(p, q) < 16)
  // (open sky only: the flooded shaft in the mine meant a 17-19 block dive and a swim up enclosed water - the geometry of the 03:54 drowning; audit)
  // (the air over it first: it rules out all of a sea but its top)
  const ok = b => world.isAirish(world.at(bot, b.position.x, b.position.y + 1, b.position.z)) && Number(props(b).level || 0) === 0 && gather().outOfZones(b) && !missed(b.position) && !move.inForeign(b.position) && world.openSky(bot, { x: b.position.x, y: b.position.y + 1, z: b.position.z })
  const walk = p => world.walkTicks(bot.entity.position, p)
  for (let i = 0; i < FILL_SPOTS && !stopped(ctx); i++) {
    // (one of each 8 by 8, the nearest twenty were all of one lake - and of each the cell nearest me: the search reads a section corner by corner, the first cell
    //  it met was as good as any out in the lake; audit)
    const cols = new Map(); const from = bot.entity.position.clone()
    await world.scanBlocks(bot, /^water$/, { maxDistance: world.sightReach(bot), count: 20, filter: b => { const p = b.position; const c = (p.x >> 3) + ',' + (p.z >> 3); const d = world.dist3(p, from); const had = cols.get(c); if ((had && had.d <= d) || !ok(b)) return false; cols.set(c, { p, d }); return !had } })
    const near = [...cols.values()].map(v => v.p)
    // (none in sight - the trip began at the mine's mouth: the nearest REMEMBERED open water, the lava's and the trees' way; audit)
    const k = near.length ? null : gather().knownResource('open_water', bot.entity.position, { filter: p => !missed(p) })
    const w = near.sort((a, b) => walk(a) - walk(b))[0] || k
    if (!w) break
    if (k) log('forage', `no open water in sight - to the one I know at ${move.fmt(k)}`)
    if (!act.reach(bot, w, 4)) {
      const r = await move.travel(bot, { x: w.x, y: w.y + 1, z: w.z }, { range: 2, label: 'to water', maxMs: 150000, shouldStop: ctx.shouldStop }).catch(() => null)
      if (stopped(ctx)) return false
      if (!act.reach(bot, w, 4)) { log('forage', `the water at ${move.fmt(w)} not reached (${(r && r.why) || 'no way'}) - another`); if (r && r.why === 'died') return false; waterUnreached.push({ x: w.x, z: w.z, day: dayNow(bot) }); gather().forgetResource('open_water', w); continue }
    }
    // (act.fill: the one bucket fill, true only when the pack holds the water)
    if (await act.fill(bot, w, { noWalk: true })) { gather().noteResource('open_water', w); return true }
    if (stopped(ctx)) return false
    waterUnreached.push({ x: w.x, z: w.z, day: dayNow(bot) }); gather().forgetResource('open_water', w)
  }
  log('forage', 'no still water to fill a bucket at'); return false
}

// ---- lava for the furnaces ----------------------------------------------------------------------------------
// A lava bucket burns for a hundred smelts - a coal for eight - and the coal trips brought five a go while the castle's
// bricks and stone sat cold in the chest (2026-09-28). An empty bucket is filled at a still lava SOURCE and carried home
// to the furnaces (smelt.putFuel takes it; the empty bucket comes back out of the fuel slot). Nothing here ever pours
// or places lava: the only use of the bucket is the fill.
// WHERE TO FILL FROM, the obsidian quench's rules: a solid RIM beside the source at the lava's own level, two air cells
// over the rim (the look at the lava passes over it), and the stand one further out - on the rim's level, never on the
// rim itself and never lower than the lava's surface (a stand below the surface is a stand the lava can run down to).
// The stand is standable, has no lava within one, and sees the sky (no walk into a cave for fuel - the obsidian trip's
// lesson, R5). None of the source, the rim or the stand in a zone, under a zone, or under the build: the pool under
// the base or the castle is never touched (taking its source can open a flow nobody is watching).
// Pure over world.at (no walking, no awaits): the offline test drives it with a fake world.
const LAVA_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]
function offLimits (p) { return !!(move.inZone(p, 2) || move.underZone(p, 2) || move.underBuild(p)) }
function lavaSource (bot, b) {
  if (!b || !still(b)) return false
  const p = b.position
  return !offLimits(p) && world.isAirish(world.at(bot, p.x, p.y + 1, p.z))
}
function lavaStands (bot, L) {
  const out = []
  for (const [dx, dz] of LAVA_DIRS) {
    const rim = { x: L.x + dx, y: L.y, z: L.z + dz }
    if (!world.isSolid(world.at(bot, rim.x, rim.y, rim.z))) continue
    if (![1, 2].every(dy => world.isAirish(world.at(bot, rim.x, rim.y + dy, rim.z)))) continue
    const stand = { x: rim.x + dx, y: L.y + 1, z: rim.z + dz }
    if (!world.standable(bot, stand.x, stand.y, stand.z) || world.lavaNear(bot, stand, 1) || !world.openSky(bot, stand)) continue
    if (offLimits(rim) || offLimits(stand)) continue
    out.push({ rim, stand })
  }
  return out
}
// Sources whose stand the walk could not reach: not tried again this run (else every fuel decision re-walked at them
// and spent its four minutes before the coal).
const lavaUnreached = new Set()
// Every fill site in sight: { lava, rim, stand, sky }, the open-sky pools first, then the nearest stand.
async function lavaSites (bot, skip = new Set()) {
  const me = bot.entity.position
  const found = await world.scanBlocks(bot, /^lava$/, { maxDistance: world.sightReach(bot), count: 60, filter: b => !skip.has(key(b.position)) && !lavaUnreached.has(key(b.position)) && lavaSource(bot, b) }).catch(() => [])
  const out = []
  for (const b of found) {
    const L = { x: b.position.x, y: b.position.y, z: b.position.z }
    const sky = world.openSky(bot, L)
    for (const s of lavaStands(bot, L)) out.push(Object.assign({ lava: L, sky }, s))
  }
  return out.sort((a, b) => (b.sky - a.sky) || world.dist3(a.stand, me) - world.dist3(b.stand, me))
}
// Empty buckets in the pack, up to `want`: the bank's first, else ONE made from iron already smelted (three ingots, pack
// or bank) - never an iron trip for it; the fuel trip is not worth one.
async function emptyBuckets (bot, want, ctx = {}) {
  if (inv.count(bot, 'bucket') < want && base().bankCount('bucket') > 0) await base().withdraw(bot, 'bucket', want - inv.count(bot, 'bucket')).catch(() => 0)
  if (!inv.has(bot, 'bucket') && inv.count(bot, 'iron_ingot') + base().bankCount('iron_ingot') >= 3) await craft().ensure(bot, 'bucket', 1, Object.assign({}, ctx, { noWithdraw: false })).catch(() => false)
  return Math.min(want, inv.count(bot, 'bucket'))
}
// (how far from home a remembered pool is still a fuel trip: a hundred smelts a bucket is worth a longer walk than
//  coal's five - the pools round this home lie about 200 out; 2026-09-28)
const LAVA_FROM_HOME = 240
// Could a lava trip go now: an empty bucket held, banked or makeable from smelted iron (no walk, no scan).
function bucketsAvailable (bot) {
  const n = inv.count(bot, 'bucket') + base().bankCount('bucket')
  return n > 0 ? n : (inv.count(bot, 'iron_ingot') + base().bankCount('iron_ingot') >= 3 ? 1 : 0)
}
// A pool in sight now, or one remembered from before (gather's resource memory, near home).
async function lavaKnown (bot) {
  if (gather().knownResource('lava_pool', bot.entity.position, { maxFromHome: LAVA_FROM_HOME })) return true
  const s = (await lavaSites(bot))[0]
  if (s) gather().noteResource('lava_pool', s.lava)
  return !!s
}
// Fill up to `buckets` empty buckets with lava. Returns the lava buckets gained. One deadline on the whole trip (the
// quench's four minutes); each walk to a stand bounded by it; each fill verified by the lava bucket in the pack.
async function lavaFuel (bot, buckets, ctx = {}) {
  const had = inv.count(bot, 'lava_bucket')
  const got = () => inv.count(bot, 'lava_bucket') - had
  const n = await emptyBuckets(bot, Math.max(1, buckets), ctx)
  if (!n) { log('forage', 'lava for the furnaces: no empty bucket and none to be made (three iron ingots)'); return 0 }
  const deadline = Date.now() + 4 * 60000
  const skip = new Set()
  let travelled = false
  let why = null
  while (got() < n) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (stopped(ctx)) { why = 'stopped'; break }
    if (deadline - Date.now() < 5000) { why = '4 minutes spent'; break }
    if (!inv.has(bot, 'bucket')) { why = 'no empty bucket left'; break }
    await reflex.waitClear()
    const sites = await lavaSites(bot, skip)
    if (!sites.length) {
      // none in sight: the pool remembered, once (the walk bounded by the trip's own deadline)
      const known = !travelled && gather().knownResource('lava_pool', bot.entity.position, { maxFromHome: LAVA_FROM_HOME })
      if (known && world.dist2(known, bot.entity.position) > 24) {
        travelled = true
        await move.travel(bot, known, { range: 8, shouldStop: ctx.shouldStop, label: 'to the lava pool', maxMs: Math.max(5000, deadline - Date.now() - 60000) })
        continue
      }
      if (known && !got()) gather().forgetResource('lava_pool', known)
      why = 'no still lava in sight with safe ground to fill from'
      break
    }
    const s = sites[0]
    skip.add(key(s.lava)) // (one try a source: filled it is gone, refused it is not tried again this trip)
    gather().noteResource('lava_pool', s.lava)
    const f = world.feetPos(bot)
    if (f.x !== s.stand.x || f.y !== s.stand.y || f.z !== s.stand.z) {
      const g = await move.goTo(bot, new goals.GoalBlock(s.stand.x, s.stand.y, s.stand.z), { timeoutMs: Math.max(3000, Math.min(40000, deadline - Date.now())), shouldStop: ctx.shouldStop, dig: false, place: false, label: 'beside the lava' }) // (no dig, no bridge near a lava pool: a planner step there can open a flow or set the body over it - a pool on open ground is walked to, or skipped; audit)
      if (!g.ok) { if (!stopped(ctx)) lavaUnreached.add(key(s.lava)); log('forage', `lava for the furnaces: could not reach the stand at ${move.fmt(s.stand)} (${g.why})`); continue }
    }
    // (the ground re-read on arrival: the walk may have changed it, or lava come near the stand since the scan)
    if (world.lavaNear(bot, world.feetPos(bot), 1) || !still(world.at(bot, s.lava.x, s.lava.y, s.lava.z))) { log('forage', `lava for the furnaces: the source at ${move.fmt(s.lava)} is no longer safe to fill from`); continue }
    const before = inv.count(bot, 'lava_bucket')
    const ok = await act.fill(bot, s.lava, { liquid: 'lava', noWalk: true })
    // (the lava bucket out of the hand at once: held, any click on a plain face places it - audit)
    if (ok) { const t = inv.bestTool(bot, 'pickaxe', 1) || inv.bestWeapon(bot) || inv.items(bot).find(i => !/bucket$/.test(i.name)); if (t) await bot.equip(t, 'hand').catch(() => {}); else await bot.unequip('hand').catch(() => {}) }
    if (ok && inv.count(bot, 'lava_bucket') > before) log('forage', `filled a lava bucket at ${move.fmt(s.lava)} (${got()} of ${n})`)
    else log('forage', `lava for the furnaces: the bucket did not fill at ${move.fmt(s.lava)}`)
  }
  log('forage', `lava for the furnaces: ${got()} of ${n} bucket(s) filled${why && got() < n ? ' - ' + why : ''}`)
  return Math.max(0, got())
}

// ---- handwork on a placed block -----------------------------------------------------------------------------
// A cell by us to work a block in: open, on solid ground, not ours to keep clear (the door step, the bed, the
// mine's stairs - move.utilitySpotOK), in reach from where we stand.
function benchSpot (bot) {
  const me = bot.entity.position.floored()
  const spots = []
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const dy of [0, -1, 1]) {
    if (Math.abs(dx) + Math.abs(dz) < 1) continue
    const p = { x: me.x + dx, y: me.y + dy, z: me.z + dz }
    const c = world.at(bot, p.x, p.y, p.z); const below = world.at(bot, p.x, p.y - 1, p.z)
    if (!c || !world.isAirish(c) || !below || !world.isSolid(below) || act.inBody(bot, p) || !act.reach(bot, p, 4)) continue
    if (!move.utilitySpotOK(p, { temporary: true })) continue
    spots.push(Object.assign(p, { d: Math.abs(dx) + Math.abs(dz) + Math.abs(dy) }))
  }
  return spots.sort((a, b) => a.d - b.d)[0] || null
}
// Place the input, use the tool on it, take it back up - n times at one spot. The inventory says what came of it.
// A click that changed nothing twice running on a fresh block is the click itself not working here (2026-09-28: an
// axe under a worn shield, 634 clicks over seven hours) - the run stops, and the same work under the same conditions
// (tool, off-hand) is not tried again; any change of them (another tool, the off-hand emptied, a restart) opens it.
const deadWork = new Map() // label -> conditions key
function stoppedWork () { return [...deadWork.entries()].map(([label, key]) => ({ work: label, stoppedWith: key })) }
function workKey (bot, t) { const o = bot.inventory && bot.inventory.slots[45]; return (t ? t.name : '-') + '|' + (o ? o.name : '-') }
async function workBlocks (bot, { input, tool, becomes, out, n, shouldStop, label }) {
  const t0 = await tool()
  if (deadWork.has(label) && deadWork.get(label) === workKey(bot, t0)) return 0
  deadWork.delete(label)
  let dead = 0
  const spot = benchSpot(bot)
  if (!spot) { log('forage', `${label}: no open ground by me to work on`); return 0 }
  const zone = move.inZone(spot, 0)
  const before = inv.count(bot, out)
  let tries = 0
  for (let i = 0; i < n && tries < n + 3; i++, tries++) {
    if (shouldStop && shouldStop()) break
    const it = inv.items(bot).filter(x => input(x.name)).sort((a, b) => b.count - a.count)[0]
    if (!it) break
    const cur = bot.blockAt(new Vec3(spot.x, spot.y, spot.z))
    if (!cur || !world.isAirish(cur)) break
    if (!await act.place(bot, spot, it.name, { faceHint: [[0, -1, 0]], noWalk: true })) break
    const t = await tool()
    let ok = false
    // (act.useOn: never sneaking - a raw click while the edge guard held sneak carved nothing, "+0", 2026-09-27)
    if (t) ok = await act.useOn(bot, spot, t.name, { accept: b => becomes.test(b.name), noWalk: true, timeoutMs: 4000 })
    // taken back up either way: our own block never stays standing in the yard
    if (!await act.dig(bot, spot, { force: true, noWalk: true, allowZones: zone ? [zone.label] : [] })) { log('forage', `${label}: could not take the block back up at ${move.fmt(spot)}`); break }
    if (!ok) {
      log('forage', `${label}: the ${it.name} did not change`); i--
      if (!t) break
      if (++dead >= 2) { deadWork.set(label, workKey(bot, t)); log('forage', `${label}: ${dead} clicks running changed nothing - the ${t.name} does not work here; not tried again until the tool or the off-hand changes`); break }
    } else dead = 0
  }
  await act.collectDrops(bot, { radius: 4, maxMs: 4000 })
  const made = inv.count(bot, out) - before
  if (made > 0) log('forage', `${label}: ${made} ${typeof out === 'string' ? out : 'made'}`)
  return Math.max(0, made)
}
// An axe on a log strips it (any species - the builder takes any: materials.woodFamilyAlt)
// (exact wood: only the node's own species - stripped_spruce_log of spruce logs)
// (only: this very log, whatever the build's own wood rule - craft.ensure asks for one by name)
async function strip (bot, n, { shouldStop, node, only = false } = {}) {
  const axe = () => inv.bestTool(bot, 'axe', 1)
  if (!axe() && !await ensureTool(bot, 'axe', { shouldStop })) { log('forage', 'strip: no axe'); return 0 }
  const exact = node && (only || mats().exactWood()) && mats().speciesOf(node)
  const input = exact ? nm => nm === exact + '_log' : nm => mats().LOG_ANY.test(nm)
  const out = exact ? new RegExp('^stripped_' + exact + '_log$') : mats().STRIPPED_LOG
  return workBlocks(bot, { input, tool: async () => axe(), becomes: /^stripped_/, out, n, shouldStop, label: 'stripping logs' })
}
// Shears on a pumpkin carve a face in it (and drop its seeds)
async function carve (bot, n, { shouldStop } = {}) {
  if (!await ensureShears(bot, { shouldStop })) return 0
  return workBlocks(bot, { input: nm => nm === 'pumpkin', tool: async () => shearsHeld(bot), becomes: /^carved_pumpkin$/, out: 'carved_pumpkin', n, shouldStop, label: 'carving pumpkins' })
}

// ---- concrete: the powder set in water ----------------------------------------------------------------------
// A still, one-deep water cell by the shore: the powder placed INTO it (against the shore block beside it) sets at
// once; mined back up, it drops in water a step deep, and the pond fills the cell again. Near home first.
const shoreUnreached = [] // (shores the walk did not get to: the next nearest is tried, these not again this run - nor the pond's next cell, 8 round; a sighting of one opens nothing either: shoreAt's rule; audit)
function shoreAt (bot, b) {
  if (!b || b.name !== 'water' || Number(props(b).level || 0) !== 0) return null
  const p = b.position
  if (shoreUnreached.some(q => world.dist3(q, p) <= 8)) return null
  if (!gather().outOfZones(b) || !world.isAirish(world.at(bot, p.x, p.y + 1, p.z)) || !world.isSolid(world.at(bot, p.x, p.y - 1, p.z))) return null
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const s = world.at(bot, p.x + dx, p.y, p.z + dz)
    // (UNDER THE OPEN SKY, trees aside: the nearest pool to home was a cave's, 12 of rock over it, the walk to it refused every time
    //  and the white concrete never set, 2026-12-23)
    if (s && world.isSolid(s) && world.standable(bot, p.x + dx, p.y + 1, p.z + dz) && world.openSky(bot, { x: p.x + dx, y: p.y + 1, z: p.z + dz }, { throughTrees: true })) return { water: { x: p.x, y: p.y, z: p.z }, off: [dx, 0, dz] }
  }
  return null
}
async function harden (bot, node, n, { shouldStop } = {}) {
  const powder = node + '_powder'
  if (!inv.count(bot, powder)) return 0
  if (inv.toolTier(bot, 'pickaxe') < 1 && !await ensureTool(bot, 'pickaxe', { shouldStop })) { log('forage', 'concrete: no pickaxe to mine it back up'); return 0 }
  const h = home() || bot.entity.position
  const found = (await world.scanBlocks(bot, /^water$/, { maxDistance: world.sightReach(bot), count: 60, filter: b => !!shoreAt(bot, b) }))
    .sort((a, b) => world.dist3(a.position, h) - world.dist3(b.position, h))[0]
  if (!found) { noteTrip('water', 0, 'no still shallow water by a shore in sight', { searched: true }); return 0 }
  noteTrip('water', 1)
  const w = shoreAt(bot, found)
  const cell = w.water
  if (world.dist3(bot.entity.position, cell) > 5) {
    const r = await move.travel(bot, { x: cell.x + w.off[0], y: cell.y + 1, z: cell.z + w.off[2] }, { range: 2, shouldStop, label: 'to the water' })
    if (!r.ok && world.dist3(bot.entity.position, cell) > 5) {
      if ((shouldStop && shouldStop()) || !move.isVerdict(r)) return 0 // (a fight, a stop: no word on the way; audit)
      shoreUnreached.push(cell); log('forage', `the water at ${move.fmt(cell)} not got to (${r.why || 'no way'}) - another shore next time`); return 0
    }
  }
  gather().noteResource('open_water', cell) // (a shore's water is open water: remembered for the bucket fills - once got to: the cave's pool stood on record as one; audit)
  const before = inv.count(bot, node)
  let set = 0
  for (let i = 0; i < n; i++) {
    if (shouldStop && shouldStop()) break
    if (!inv.count(bot, powder)) break
    const placed = await act.place(bot, cell, powder, { faceHint: [w.off], accept: b => b.name === node || b.name === powder })
    if (!placed) break
    let b = null
    for (let k = 0; k < 8; k++) { b = bot.blockAt(new Vec3(cell.x, cell.y, cell.z)); if (b && b.name === node) break; await sleep(100) }
    const hard = !!b && b.name === node
    if (!await act.dig(bot, cell, { force: true })) break
    if (!hard) { log('forage', `the ${powder} did not set at ${move.fmt(cell)} - the water there is gone`); break }
    set++
    await sleep(400) // (the pond runs back into the cell)
  }
  await act.collectDrops(bot, { radius: 6, maxMs: 8000 })
  const made = inv.count(bot, node) - before
  log('forage', `set ${set} ${node} at the water at ${move.fmt(cell)}, ${made} in the pack`)
  return Math.max(0, made)
}

// ---- bone meal: the composter ---------------------------------------------------------------------------
// Bones first (a skeleton's, picked up at night: three meal each), then OUR composter (mem.composter): the tufts in one
// at a time until the seventh layer, a moment for it to set, and the meal out. Only the one we put down: "any composter
// within 24" was a player's, or a cell of a build (audit, 2026-09-27). Nothing to compost, nothing made or put down.
async function compost (bot, n, { shouldStop } = {}) {
  const before = inv.count(bot, 'bone_meal')
  const bones = inv.count(bot, 'bone')
  if (bones > 0) await craft().craftTimes(bot, 'bone_meal', Math.min(bones, Math.ceil(n / 3)), { shouldStop })
  const got = () => inv.count(bot, 'bone_meal') - before
  if (got() >= n) return got()
  const levelOf = b => Number(props(b).level || 0)
  const mine = mem.get().composter
  let bin = mine ? bot.blockAt(new Vec3(mine.x, mine.y, mine.z)) : null
  if (bin && bin.name !== 'composter') { bin = null; mem.set('composter', null) }
  // (the tufts first, then the seeds - each only past what the build and the farm want of it: materials.compostSpare)
  const spare = i => mats().compostSpare(bot, i.name) > 0
  const stuff = () => inv.items(bot).find(i => mats().COMPOSTABLE.test(i.name) && spare(i)) || inv.items(bot).find(spare) || null
  if (!stuff() && !(bin && levelOf(bin) >= 7)) { log('forage', 'composter: nothing in the pack to compost (sheared grass, ferns, kelp, sea grass) - no bone meal from it'); return got() }
  if (!bin) {
    if (!inv.has(bot, 'composter') && !await craft().ensure(bot, 'composter', 1, { shouldStop }).catch(() => false)) { log('forage', 'no composter and none made'); return got() }
    const spot = benchSpot(bot)
    if (!spot || !await act.place(bot, spot, 'composter', { faceHint: [[0, -1, 0]], noWalk: true })) { log('forage', 'nowhere to put the composter'); return got() }
    bin = bot.blockAt(new Vec3(spot.x, spot.y, spot.z))
    mem.set('composter', { x: spot.x, y: spot.y, z: spot.z })
    log('forage', `composter put down at ${move.fmt(spot)}`)
  }
  const pos = bin.position
  if (!act.reach(bot, pos, 4)) {
    const r = await move.goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 2), { timeoutMs: 30000, label: 'to the composter' })
    if (!r.ok) { log('forage', `composter: could not get to it at ${move.fmt(pos)}`); return got() }
  }
  const levelAt = () => levelOf(bot.blockAt(pos))
  // (THE NEXT LAYERS AS A PLAYER CLICKS THEM, two ticks apart, once the first went in - looked at, in hand, not sneaking: each asked and
  //  waited for alone was a third of a second, 641 seeds for the castle's tall grass near four minutes. Ten clicks that take nothing end it)
  const layers = async name => {
    let had = inv.count(bot, name); let idle = 0
    for (let i = 0; i < 64 && idle < 10; i++) {
      const b = bot.blockAt(pos)
      if ((shouldStop && shouldStop()) || reflex.active() || !b || levelOf(b) >= 7 || !act.reach(bot, pos, 4.4) || !bot.heldItem || bot.heldItem.name !== name) return
      if (mats().compostSpare(bot, name) < 1) return
      if (bot.getControlState('sneak')) return
      await bot.activateBlock(b, new Vec3(0, 1, 0), new Vec3(0.5, 1, 0.5)).catch(() => {})
      await sleep(100)
      const n = inv.count(bot, name); if (n < had) { had = n; idle = 0 } else idle++
    }
  }
  // the meal out: the composter used (with whatever is in hand), verified by its level dropping
  const empty = async () => { const ok = await act.useOn(bot, pos, null, { accept: b => levelOf(b) < 8, noWalk: true, timeoutMs: 3000 }); await act.collectDrops(bot, { radius: 3, maxMs: 3000 }); return ok }
  let why = null
  // (level 7 sets to 8 a second later - vanilla schedules it 20 ticks on: waited for as a condition with a deadline, not
  //  a 2000-turn guard that let a stuck composter hold the trip ~8 minutes - audit R17b, 2026-09-27)
  let sevenAt = 0
  for (let guard = 0; got() < n && guard < 2000; guard++) {
    if (shouldStop && shouldStop()) { why = 'stopped'; break }
    const lv = levelAt()
    // (one failed emptying ends the trip: out of reach or refused, the loop retried it 2000 times - audit #5)
    if (lv >= 8) { sevenAt = 0; if (!await empty()) { why = `could not empty it at ${move.fmt(pos)}`; break } continue }
    if (lv === 7) {
      if (!sevenAt) sevenAt = Date.now()
      if (Date.now() - sevenAt > 5000) { why = 'it stood at level 7 for 5s and never set'; break }
      await sleep(250); continue
    }
    sevenAt = 0
    const it = stuff()
    if (!it) { why = 'nothing left to compost'; break }
    const had = inv.count(bot, it.name)
    // (act.useOn: never sneaking - a sneaking click is no use, and the layers came to "+0", 2026-09-27)
    if (!await act.useOn(bot, pos, it.name, { accept: () => inv.count(bot, it.name) < had, noWalk: true, timeoutMs: 3000 })) { why = `the composter would not take the ${it.name}`; break }
    await layers(it.name)
  }
  if (levelAt() >= 8 && !/could not empty/.test(why || '')) await empty() // (not a second failed click after one)
  log('forage', `composter: ${got()} bone meal (level ${levelAt()} left in it${why ? '; ' + why : ''})`)
  return Math.max(0, got())
}

// ---- flowers grown: bone meal on grass ------------------------------------------------------------------
// GROWN, NOT ONLY FOUND: a player out of wild flowers round home bone-meals the grass by the house - the meal on a grass
// block sprouts its biome's own flowers round it. Only found, the red flowers round home were picked out and the trips
// 200b out came back empty: "red_flower: 2 trips found none - not again for 2 days", 64 short for the red carpets the
// castle's upper floors wait on, 2026-11-15 19:39-20:53 - with bones and the composter (compost) already the planner's
// meal. The ground: grass near home with air over it (vanilla grows nothing under a block), open to the sky, out of every
// zone by 8 (the build, the base, the farm, the orchard, the pen - the meal's spread reaches ~7 and a flower in the build's
// ground or on a sapling's spot is in the way; audit F89-3) and not someone else's (gather.outOfZones), in a biome that grows one of the kind
// (PLANT_BIOMES, vanilla's flowers by biome). A spot whose meal brings none of the kind GARDEN_DRY times running is no
// garden for it (the biome's mix there) - remembered per kind and home. The grass the meal raises is sheared for the
// composter while the shears last: the next meal's
const TUFT_RE = /^(short_grass|tall_grass|fern|large_fern)$/ // (what a meal raises on grass: cleared for the next meal)
// (everything a meal raises on the patch - its grass and every small flower: picked off it for the next meal's room)
const PATCH_CLEAR_RE = /^(short_grass|tall_grass|fern|large_fern|dandelion|poppy|azure_bluet|oxeye_daisy|cornflower|red_tulip|orange_tulip|white_tulip|pink_tulip|allium|lily_of_the_valley|blue_orchid)$/
const GARDEN_SPREAD = 3; const GARDEN_SPREAD_CELLS = (2 * GARDEN_SPREAD + 1) ** 2 // (the patch a meal grows on, read round a spot)
const GARDEN_R = 40; const GARDEN_DRY = 6; const GARDEN_MEALS = 16; const GARDEN_GRASS = 12
const tall = p => gather().TALL_FLOWER_RE.test(p) // (two high: no meal on grass grows it - copied off one that stands, gather.copyFlower)
function gardenNames (re) { return Object.keys(PLANT_BIOMES).filter(p => re.test(p) && !tall(p)) }
function biomeAt (bot, p) { try { const b = bot.registry.biomes && bot.registry.biomes[bot.world.getBiome(new Vec3(p.x, p.y + 1, p.z))]; return b && b.name ? b.name.replace(/^minecraft:/, '') : null } catch { return null } }
function dayNow (bot) { try { return require('./day').dayNo(bot) } catch { return 0 } }
function markDry (raw, at) { mem.update(m => { m.gardenDry = m.gardenDry || {}; const l = m.gardenDry[raw] = (m.gardenDry[raw] || []).filter(sameHome); l.push({ x: at.x, y: at.y, z: at.z, home: home() }); if (l.length > 40) l.shift() }) }
function gardenDry (raw) { return (((mem.get().gardenDry || {})[raw]) || []).filter(sameHome) }
// WHAT THE GROUND GROWS: a land's flowers by bone meal are its own flower feature. In plains it is laid out by a broad noise -
// the tulips (one of four at random) where it is low, else poppy, bluet, oxeye or cornflower a third of the time and dandelions
// the rest: one place grows one CLASS, never both. The meals' poppies round home said "no tulips here", and the white tulip's
// garden spent 16 meals on it twice, +0, 2026-11-16 01:14-01:22. Every flower a meal grew is noted at its spot (any raw's run);
// in plains a spot whose ground has grown 4+ of one class and none of the class of any of a raw's flowers is no garden for it.
// By class, never by name: a tulip spot with 4 tulips and no white one is a white tulip's ground all the same (3/4 to the
// fourth, 32%); and plains only - a flower forest or a meadow mixes its flowers in one place, its dry marks decide; audit F100-1
const PLAINS_FLORA = { red_tulip: 'tulip', orange_tulip: 'tulip', white_tulip: 'tulip', pink_tulip: 'tulip', poppy: 'other', azure_bluet: 'other', oxeye_daisy: 'other', cornflower: 'other', dandelion: 'other' }
function noteFlora (at, name) {
  mem.update(m => {
    const l = m.gardenFlora = (m.gardenFlora || []).filter(sameHome)
    let r = l.find(q => world.dist3(q, at) < 4)
    if (!r) { r = { x: at.x, y: at.y, z: at.z, home: home(), names: {} }; l.push(r); if (l.length > 40) l.shift() }
    r.names[name] = (r.names[name] || 0) + 1
  })
}
function floraWithout (bot, q, names) {
  const bm = biomeAt(bot, q); if (!bm || !/^(plains|sunflower_plains)$/.test(bm)) return false
  const want = new Set(names.map(n => PLAINS_FLORA[n]).filter(Boolean)); if (!want.size) return false
  return ((mem.get().gardenFlora || []).filter(sameHome)).some(r => {
    if (world.dist3(r, q) >= 8) return false
    let n = 0; let hit = false
    for (const [name, c] of Object.entries(r.names)) { const k = PLAINS_FLORA[name]; if (!k) continue; n += c; if (want.has(k)) hit = true }
    return n >= 4 && !hit
  })
}
function gardenNone (bot, raw, why) { mem.update(m => { m.gardenNone = m.gardenNone || {}; m.gardenNone[raw] = { day: dayNow(bot), home: home() } }); log('forage', `${raw}: no garden today - ${why}`) }
// (the meal at hand: the pack's and the bank's, bones (three each), the compost of both (a meal a COMPOST_PER_MEAL))
function mealAtHand (bot) {
  let bank = {}; try { bank = base().bankCounts() } catch {}
  const has = n => inv.count(bot, n) + (bank[n] || 0)
  return has('bone_meal') + 3 * has('bone') + Math.floor(mats().stock(bot, 'compostable') / mats().COMPOST_PER_MEAL)
}
// (the garden may grow this raw today: a flower of a land, meal at hand, and not found wanting today - the director's
//  "found none" hold is the wild's: the garden is another source)
// A FLOWER THE GARDEN GROWS, and the meal a trip to its land takes from the chests (only at home - the chests are its).
// The white tulip's expedition found none in the plains and walked on 657 blocks to the next, 2026-11-16 01:46:
// a plains grows its tulips by bone meal where its ground is the tulips', and the meals tell which ground it is in a few
// (noteFlora). landTrip gardens the land's own grass when the look round it found too few
function gardenable (raw) { const sp = spec(raw); return !!(sp && sp.kind === 'plant' && !sp.water && gardenNames(sp.blocks).length) }
async function packMeals (bot, raw) {
  if (!(gardenable(raw) || tall(raw)) || base().distHome(bot) > 24) return
  const have = () => inv.count(bot, 'bone_meal') + 3 * inv.count(bot, 'bone')
  if (have() < GARDEN_MEALS) await base().withdraw(bot, 'bone_meal', GARDEN_MEALS - have()).catch(() => 0)
  if (have() < GARDEN_MEALS) await base().withdraw(bot, 'bone', Math.ceil((GARDEN_MEALS - have()) / 3)).catch(() => 0)
}
// ---- an azalea's leaves: its bush grown to a tree by home -------------------------------------------------
// A BUSH AND A FEW BONE MEALS ARE AN AZALEA TREE - nine meals in twenty raise it - and its crown is the leaves: no lush cave ever seen, five trips round home for two of them brought none, and
// 15 bushes off the moss bed lay in the chests all the while, 2026-12-24. On soil by home out of every zone, open over it; the leaves are the shear trip's own, the trunk an oak's for the next chop
const LEAF_GROWN = /^(flowering_)?azalea_leaves$/
const BUSH_RE = /^(flowering_)?azalea$/
const CROWN_R = 5 // (the crown's three and the shearing round it)
function leafTree () { const t = mem.get().leafTree; return t && sameHome(t) ? t : null }
function bushAtHand (bot) { return ['azalea', 'flowering_azalea'].find(n => inv.count(bot, n) + base().bankCount(n) > 0) || null }
function leafTreeOpen (bot, raw) {
  const g = (mem.get().gardenNone || {})[raw]; if (g && g.day === dayNow(bot) && sameHome(g)) return false
  return !!leafTree() || (mealAtHand(bot) >= 1 && !!bushAtHand(bot))
}
function leafSpot (bot) {
  const open = p => { for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (let dy = 1; dy <= 7; dy++) { const b = world.at(bot, p.x + dx, p.y + dy, p.z + dz); if (!b || !world.isAirish(b)) return false } return true }
  // (asked of each spot as it is found: of the forty nearest, taken first and asked after, every one stood by our own orchard - "no open soil by home" with fifty past them, 2026-12-24)
  return require('./orchard').newSpots(bot, 1, { ok: p => !move.inZone(p, CROWN_R) && !require('./foreign').near(p, CROWN_R + 3) && open(p) })[0] || null
}
async function growLeafTree (bot, raw, n, ctx) {
  const start = inv.count(bot, raw); const got = () => inv.count(bot, raw) - start; const s = spec(raw)
  const none = why => { if (!stopped(ctx)) gardenNone(bot, raw, why); return got() }
  { const h = home(); if (!h || !world.at(bot, h.x, h.y - 1, h.z)) return got() } // (home not in view: no spot is no verdict)
  const crown = t => world.findBlocks(bot, s.blocks, { maxDistance: 9, count: 1, point: new Vec3(t.x, t.y + 4, t.z), filter: b => !persistent(b) && gather().outOfZones(b) }).length > 0
  let t = leafTree()
  if (t && !BUSH_RE.test((world.at(bot, t.x, t.y, t.z) || {}).name || '') && !crown(t)) { mem.set('leafTree', null); t = null } // (sheared bare, eaten or felled: another)
  if (!t) {
    const at = leafSpot(bot); if (!at) return none('no open soil by home for its tree')
    const bush = bushAtHand(bot); if (!bush) return none('no azalea to plant')
    if (inv.count(bot, bush) < 1) await base().withdraw(bot, bush, 1).catch(() => 0)
    if (!await mealFill(bot, GARDEN_MEALS, ctx)) return none('no bone meal for the azalea')
    if (stopped(ctx) || inv.count(bot, bush) < 1) return got()
    if (!await act.place(bot, at, bush)) return none(`the azalea would not go in at ${move.fmt(at)}`)
    t = Object.assign({}, at, { home: home() }); mem.set('leafTree', t)
    log('forage', `an azalea planted at ${move.fmt(at)} for its leaves`)
  }
  let meals = 0; const bushStands = () => BUSH_RE.test((world.at(bot, t.x, t.y, t.z) || {}).name || '')
  while (bushStands() && meals < GARDEN_MEALS && !stopped(ctx)) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    await reflex.waitClear()
    if (!await mealFill(bot, GARDEN_MEALS, ctx)) return none('the bone meal ran out')
    const had = inv.count(bot, 'bone_meal')
    if (!await act.useOn(bot, t, 'bone_meal', { accept: () => inv.count(bot, 'bone_meal') < had || !bushStands(), timeoutMs: 20000 })) return none('the azalea took no bone meal')
    meals++; await sleep(400)
  }
  if (stopped(ctx)) return got()
  if (bushStands()) { await act.dig(bot, t, { force: true, timeoutMs: 8000 }).catch(() => false); await act.collectDrops(bot, { radius: 4, maxMs: 3000 }).catch(() => 0); mem.set('leafTree', null); return none(`${meals} meals and no tree at ${move.fmt(t)}`) }
  if (meals) log('forage', `the azalea at ${move.fmt(t)} is a tree after ${meals} bone meal${meals === 1 ? '' : 's'}`)
  if (crown(t)) {
    if (world.dist2(bot.entity.position, t) > 6) await move.goTo(bot, new goals.GoalNear(t.x, t.y, t.z, 3), { timeoutMs: 40000, place: false, label: 'to the azalea tree', shouldStop: ctx.shouldStop })
    if (!stopped(ctx)) await shearTrip(bot, s, n - got(), ctx)
  }
  if (got() >= n || stopped(ctx)) return got()
  return none(`${got()} of ${n} off its tree`)
}
function gardenOpen (bot, raw) {
  if (LEAF_GROWN.test(raw)) return leafTreeOpen(bot, raw)
  if (MOSS_GROWN.test(raw)) return mossOpen(bot, raw)
  const sp = spec(raw); if (!sp || sp.kind !== 'plant' || !gardenable(raw)) return false
  const g = (mem.get().gardenNone || {})[raw]; if (g && g.day === dayNow(bot) && sameHome(g)) return false
  return mealAtHand(bot) >= 1
}
function gardenSpot (bot, re, raw, at = null) {
  const h = at || home(); if (!h) return null
  const names = gardenNames(re); const dry = gardenDry(raw)
  const airAt = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && b.name === 'air' }
  // (or the grass a meal raised - cleared in a moment: one meal covered every grass block round the spot with tufts, and the
  //  next pick found "no grass with air over it left near home" - one meal a day, +0, 2026-11-15 23:10)
  const openAt = (x, y, z) => airAt(x, y, z) || TUFT_RE.test((world.at(bot, x, y, z) || {}).name || '')
  const grows = p => { const bm = biomeAt(bot, p); return !!bm && names.some(n => PLANT_BIOMES[n].test(bm)) }
  const cands = world.findBlocks(bot, /^grass_block$/, { maxDistance: GARDEN_R, count: 160, point: new Vec3(h.x, h.y, h.z), filter: b => { const q = b.position; return openAt(q.x, q.y + 1, q.z) && openAt(q.x, q.y + 2, q.z) && !dry.some(d => world.dist2(d, q) < 8) && !floraWithout(bot, q, names) && !move.inZone(q, 8) && gather().outOfZones(b) && grows(q) && world.openSky(bot, { x: q.x, y: q.y + 1, z: q.z }) } })
  // (THE PATCH AS THE MEAL SPREADS: vanilla's walk from the block goes a few out and a step up or down each way - the grass
  //  round it on a slope is grass all the same. Read on its own level in a 5x5, the one garden near home - a grassy bank
  //  in a stony hillside - fell to 11 of 12 the morning after its first meal, two dandelions on it, and the next day had
  //  "no grass near home open to the sky" at all, 2026-11-15 23:31. Each column read once for every candidate)
  const seenCol = new Map()
  const openGrass = (x, y, z) => {
    const k = x + ',' + y + ',' + z; let v = seenCol.get(k)
    if (v === undefined) { v = false; for (let yy = y - 1; yy <= y + 1 && !v; yy++) { const n = world.at(bot, x, yy, z); if (n && n.name === 'grass_block' && openAt(x, yy + 1, z)) v = true } seenCol.set(k, v) }
    return v
  }
  let best = null; let bs = -Infinity; let topG = 0
  for (const b of cands) {
    const q = b.position; let g = 0
    if (GARDEN_SPREAD_CELLS * 4 - world.dist2(q, h) <= bs) continue // (no better than the best, however grassy)
    for (let dx = -GARDEN_SPREAD; dx <= GARDEN_SPREAD; dx++) for (let dz = -GARDEN_SPREAD; dz <= GARDEN_SPREAD; dz++) if (openGrass(q.x + dx, q.y, q.z + dz)) g++
    if (g > topG) topG = g
    if (g < GARDEN_GRASS) continue
    const sc = g * 4 - world.dist2(q, h)
    if (sc > bs) { bs = sc; best = { x: q.x, y: q.y, z: q.z } }
  }
  if (!best) log('forage', `${raw}: no garden spot - ${cands.length} grass block(s) round ${at ? 'here' : 'home'} open to the sky and out of the zones, the grassiest with ${topG} of the ${GARDEN_GRASS} open grass wanted round it`)
  return best
}
// (THE YIELD CREDITED WHATEVER ENDS THE RUN: thrown after growing some, the caller's catch read 0 and the flowers counted as
//  the wild's - the streak cleared; audit 89 LOW. One place: here, in a finally)
async function growFlowers (bot, raw, n, ctx = {}) {
  if (LEAF_GROWN.test(raw)) { const had = inv.count(bot, raw); try { return await growLeafTree(bot, raw, n, ctx) } finally { const g = inv.count(bot, raw) - had; if (ctx.onGrown && g > 0) ctx.onGrown(g) } }
  if (MOSS_GROWN.test(raw)) { const had = inv.count(bot, raw); try { return await growMoss(bot, raw, n, ctx) } finally { const g = inv.count(bot, raw) - had; if (ctx.onGrown && g > 0) ctx.onGrown(g) } }
  const sp = spec(raw); if (!sp || sp.kind !== 'plant' || sp.water) return 0 // (no bone meal on grass grows a kelp; audit)
  if (!gardenNames(sp.blocks).length) return 0
  const start = inv.count(bot, sp.drops)
  try { return await growInner(bot, raw, n, ctx, sp, start) } finally { const g = inv.count(bot, sp.drops) - start; if (ctx.onGrown && g > 0) ctx.onGrown(g) }
}
// (a meal in the pack for the garden's next go, for `n` meals' worth of work: the pack's, the chests', a bone's, the composter's)
async function mealFill (bot, n, ctx) {
  const meal = () => inv.count(bot, 'bone_meal')
  const comp = () => mats().held(bot, 'compostable')
  // (AWAY - a land's garden, days from home: the pack's bones only - never a walk to the chests, never a composter set down
  //  out there)
  if (ctx.away) { if (meal() < 1 && inv.count(bot, 'bone') > 0) await craft().craftTimes(bot, 'bone_meal', Math.min(inv.count(bot, 'bone'), Math.ceil(GARDEN_MEALS / 3)), { shouldStop: ctx.shouldStop }).catch(() => 0); return meal() > 0 }
  if (meal() < 1) await base().withdraw(bot, 'bone_meal', GARDEN_MEALS).catch(() => 0)
  if (meal() < 1 && inv.count(bot, 'bone') < 1) await base().withdraw(bot, 'bone', Math.ceil(GARDEN_MEALS / 3)).catch(() => 0)
  if (meal() < 1 && inv.count(bot, 'bone') < 1 && comp() < mats().COMPOST_PER_MEAL) await mats().withdrawPool(bot, 'compostable', Math.min(GARDEN_MEALS, n) * mats().COMPOST_PER_MEAL - comp()).catch(() => 0)
  if (meal() < 1 && (inv.count(bot, 'bone') > 0 || comp() >= mats().COMPOST_PER_MEAL)) await compost(bot, Math.min(GARDEN_MEALS, n), { shouldStop: ctx.shouldStop }).catch(() => 0)
  return meal() > 0
}
// ---- what moss grows: bone meal on a moss block -----------------------------------------------------------
// ONE MOSS BLOCK IS A MOSS BED: a meal on it turns the ground two or three round it - stone, dirt, grass - to moss, and six in ten of those columns sprout: grass, moss
// carpet, azaleas, one in 24 a flowering one. The castle's 15 flowering azaleas had no source at all - no lush cave ever seen, no land to ask for - and the moss trip was
// for the 50 blocks alone, 2026-12-23. By home, on natural ground out of every zone as the flower garden is; its middle block stays, the seed of the next time
// (memory mossGarden)
const MOSS_GROWN = /^(moss_block|azalea|flowering_azalea)$/
const MOSS_TAKES = /^(moss_block|grass_block|dirt|coarse_dirt|rooted_dirt|podzol|mycelium|mud|stone|granite|diorite|andesite|tuff|deepslate)$/
const MOSS_COVER = /^(short_grass|tall_grass|fern|large_fern|moss_carpet|azalea|flowering_azalea|dandelion|poppy|azure_bluet|oxeye_daisy|cornflower|red_tulip|orange_tulip|white_tulip|pink_tulip|allium|lily_of_the_valley|blue_orchid)$/
const MOSS_R = 3; const MOSS_SEED = 4
function bedKnown () { const g = mem.get().mossGarden; return !!g && sameHome(g) }
// (the last look found no ground for one by this home: growMoss looks again each day there is moss at hand)
function bedNowhere () { const g = mem.get().mossNoGround; return !!g && sameHome(g) }
// THE BED STANDS FOR THE CAVE only while it gives: with no meal to be had, or three runs on end that grew nothing, moss had no source at all; audit. (Asked at every plan:
// worked out anew every ten seconds, the time set first - the meal's own count asks the build)
let bedBot = null; let givesAt = 0; let gives = true
function bedGives () {
  if (!bedKnown()) return false
  if ((mem.get().mossGarden.none || 0) >= 3) return false
  const bot = bedBot
  if (bot && Date.now() - givesAt >= 10000) { givesAt = Date.now(); gives = mealAtHand(bot) >= 1 }
  return gives
}
// ONE MOSS BLOCK IS THE BED'S, while none is begun and one can be: the evening's crafts - mossy bricks, moss carpet - had the four fetched ones before the morning's bed
// (materials.scaffoldReserve: no stock to the planner; audit)
function mossSeed (bot) { return !bedKnown() && !bedNowhere() && inv.count(bot, 'moss_block') + base().bankCount('moss_block') > 0 && mealAtHand(bot) >= 1 ? 1 : 0 }
function mossBed (bot) { bedBot = bot; if (!bedKnown()) return null; const g = mem.get().mossGarden; const b = world.at(bot, g.x, g.y, g.z); if (b && b.name !== 'moss_block') { mem.set('mossGarden', null); return null } return { x: g.x, y: g.y, z: g.z } } // (not loaded: still there; gone: forgotten, the moss is fetched anew)
// A BED TO BEGIN: moss at hand, none begun, the build short of what grows on it. Before the builder's next step - 40 cells ask for moss, and the last block of it in a wall
// is the walk to the cave again
function bedDue (bot) { return inv.count(bot, 'moss_block') + base().bankCount('moss_block') > 0 && !mossBed(bot) && wanted(bot).some(r => MOSS_GROWN.test(r)) && mossOpen(bot, 'moss_block') }
function mossOpen (bot, raw) {
  const g = (mem.get().gardenNone || {})[raw]; if (g && g.day === dayNow(bot) && sameHome(g)) return false
  return mealAtHand(bot) >= 1 && (!!mossBed(bot) || inv.count(bot, 'moss_block') + base().bankCount('moss_block') > 0)
}
// (the ground for a new bed: the most columns a meal can turn, open over them, the nearest home)
// (in slices - stone and dirt are the whole hill, a tenth of a second at one go - and each column read once; never within 4 of someone's place: it spreads 3; audit)
async function mossSpot (bot) {
  const h = home(); if (!h) return null
  const airAt = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && (b.name === 'air' || TUFT_RE.test(b.name)) }
  const takes = (x, y, z) => { for (let yy = y - 1; yy <= y + 1; yy++) { const b = world.at(bot, x, yy, z); if (b && MOSS_TAKES.test(b.name) && airAt(x, yy + 1, z)) return true } return false }
  const cols = new Map(); const col = (x, y, z) => { const k = x + ',' + y + ',' + z; let v = cols.get(k); if (v === undefined) cols.set(k, (v = takes(x, y, z))); return v }
  const cands = await world.scanBlocks(bot, MOSS_TAKES, { maxDistance: GARDEN_R, count: 160, point: new Vec3(h.x, h.y, h.z), filter: b => { const q = b.position; return airAt(q.x, q.y + 1, q.z) && airAt(q.x, q.y + 2, q.z) && !move.inZone(q, 8) && gather().outOfZones(b) && !require('./foreign').near(q, 4) && world.openSky(bot, { x: q.x, y: q.y + 1, z: q.z }) } })
  let best = null; let bs = -Infinity; let sl = Date.now()
  for (const b of cands) {
    const q = b.position; let g = 0
    if ((2 * MOSS_R + 1) ** 2 * 4 - world.dist2(q, h) <= bs) continue // (no better than the best, however open)
    if (Date.now() - sl >= 8) { await new Promise(r => setImmediate(r)); sl = Date.now() }
    for (let dx = -MOSS_R; dx <= MOSS_R; dx++) for (let dz = -MOSS_R; dz <= MOSS_R; dz++) if (col(q.x + dx, q.y, q.z + dz)) g++
    const sc = g * 4 - world.dist2(q, h)
    if (g >= GARDEN_GRASS && sc > bs) { bs = sc; best = { x: q.x, y: q.y, z: q.z } }
  }
  return best
}
async function growMoss (bot, raw, n, ctx) {
  const start = inv.count(bot, raw); const got = () => inv.count(bot, raw) - start
  const none = why => { if (!stopped(ctx)) gardenNone(bot, raw, why); return got() }
  if (inv.freeSlots(bot) < 5) await base().makeRoom(bot, 5).catch(() => false) // (moss, its carpet, two azaleas, seeds)
  if (!await mealFill(bot, GARDEN_MEALS, ctx)) return none('no bone meal for the moss')
  let bed = mossBed(bot)
  if (!bed) {
    { const h = home(); if (!h || !world.at(bot, h.x, h.y - 1, h.z)) return got() } // (home not in view: no spot is no verdict; audit)
    const at = await mossSpot(bot); if (!at) mem.set('mossNoGround', { home: home() }); else if (mem.get().mossNoGround) mem.set('mossNoGround', null)
    if (!at) return none('no ground near home a moss bed could spread on')
    if (inv.count(bot, 'moss_block') < 1) await base().withdraw(bot, 'moss_block', 1).catch(() => 0)
    if (inv.count(bot, 'moss_block') < 1) return none('no moss block to begin with')
    if (stopped(ctx)) return got()
    const over = world.at(bot, at.x, at.y + 1, at.z); if (over && TUFT_RE.test(over.name)) await act.dig(bot, over.position, { timeoutMs: 8000 })
    const was = world.at(bot, at.x, at.y, at.z)
    if (!was || (was.name !== 'moss_block' && !await act.dig(bot, was.position, { timeoutMs: 15000 }))) return none(`the ground at ${move.fmt(at)} would not come out for the moss`)
    if (!await act.place(bot, at, 'moss_block')) return none(`the moss would not go in at ${move.fmt(at)}`)
    bed = at; mem.set('mossGarden', Object.assign({}, at, { home: home() }))
    log('forage', `a moss bed begun at ${move.fmt(at)}`)
  }
  const near = re => world.findBlocks(bot, re, { maxDistance: MOSS_R + 2, count: 80, point: new Vec3(bed.x, bed.y, bed.z), filter: b => gather().outOfZones(b) && !move.inZone(b.position, 2) })
  // (FORCED WHERE THE DIG'S NATURAL LIST LACKS IT - moss carpet, both azaleas: refused as "crafted", not one came off the bed, and the carpet over its middle ended the
  //  run at the first meals; audit. near() keeps out of every zone and place, and a place's own refusal is not forced)
  // (everything that stands on the bed off it: a meal turns and sprouts only columns open to the air. What is wanted is taken by the same hand)
  const clear = async () => { for (const b of near(MOSS_COVER)) { if (stopped(ctx)) return; await reflex.waitClear(); const c = world.at(bot, b.position.x, b.position.y, b.position.z); if (c && MOSS_COVER.test(c.name)) await act.dig(bot, c.position, { force: !world.NATURAL_RE.test(c.name), timeoutMs: 8000 }).catch(() => false) } await act.collectDrops(bot, { radius: MOSS_R + 3, maxMs: 6000 }) }
  // (the bed's moss, all but its middle: for the build's moss, and the ground under it is moss's again by the next meal)
  const cut = async () => { for (const b of near(/^moss_block$/)) { if (stopped(ctx) || got() >= n) break; const p = b.position; if (p.x === bed.x && p.y === bed.y && p.z === bed.z) continue; await reflex.waitClear(); await act.dig(bot, p, { timeoutMs: 8000 }).catch(() => false) } await act.collectDrops(bot, { radius: MOSS_R + 3, maxMs: 6000 }) }
  let meals = 0; let why = null
  await clear()
  while (got() < n && meals < GARDEN_MEALS && !stopped(ctx)) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    await reflex.waitClear()
    if (!await mealFill(bot, GARDEN_MEALS, ctx)) { why = 'the bone meal ran out'; break }
    const had = inv.count(bot, 'bone_meal')
    if (!await act.useOn(bot, bed, 'bone_meal', { accept: () => inv.count(bot, 'bone_meal') < had, timeoutMs: 20000 })) { why = 'the moss took no bone meal'; break }
    meals++; await sleep(400)
    await clear()
    if (raw === 'moss_block') await cut()
  }
  log('forage', `${raw}: +${got()} off the moss bed at ${move.fmt(bed)} with ${meals} bone meal${meals === 1 ? '' : 's'}${why ? ' (' + why + ')' : ''}`)
  // (the runs on end that gave nothing, on the bed's own record: bedGives)
  if (got() > 0 || !stopped(ctx)) mem.update(m => { if (m.mossGarden) m.mossGarden.none = got() > 0 ? 0 : (m.mossGarden.none || 0) + 1 })
  return got() > 0 ? got() : none(why || `${meals} meals on the moss grew none`)
}
async function growInner (bot, raw, n, ctx, sp, start) {
  const re = sp.blocks; const drops = sp.drops
  const got = () => inv.count(bot, drops) - start
  const meal = () => inv.count(bot, 'bone_meal')
  const comp = () => mats().held(bot, 'compostable')
  const fill = () => mealFill(bot, n, ctx)
  // (THE SPOT BEFORE THE MEAL: with the seeds there is meal every day, and a minute of composting for a land that grows none of it was the
  //  first thing done; audit. Only with home in view - unread, no spot is no verdict)
  { const h = home(); if (!ctx.away && h && world.at(bot, h.x, h.y - 1, h.z) && !gardenSpot(bot, re, raw, ctx.at)) { gardenNone(bot, raw, `no grass near home open to the sky, out of the zones, in a land that grows ${gardenNames(re).join('/')}`); return 0 } }
  if (!await fill()) { if (!stopped(ctx) && !ctx.away) gardenNone(bot, raw, 'no bone meal (no bones, too little to compost)'); return 0 }
  let spot = gardenSpot(bot, re, raw, ctx.at)
  if (!spot) { if (!ctx.away) gardenNone(bot, raw, `no grass near home open to the sky, out of the zones, in a land that grows ${gardenNames(re).join('/')}`); return 0 }
  const skip = new Set(); let dryRun = 0; let meals = 0; let sheared = 0; let why = null; let refused = 0; let clears = 0
  log('forage', `${raw}: growing it with bone meal on the grass at ${move.fmt(spot)} (${meal()} meal in the pack)`)
  while (got() < n && meals < GARDEN_MEALS) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (stopped(ctx)) break
    await reflex.waitClear()
    if (meal() < 1 && !await fill()) { why = 'the bone meal ran out'; break }
    const g = world.at(bot, spot.x, spot.y, spot.z); const a = world.at(bot, spot.x, spot.y + 1, spot.z)
    // (THE MEAL'S OWN GRASS on the spot: cut (the composter's, while the shears hold) or broken by hand - vanilla grows only
    //  under air; anything else there, or the grass block gone, is the next spot. A clear that fails is that spot passed (marked) and counts as a refusal - the re-pick would hand back the same spot)
    if (g && g.name === 'grass_block' && a && TUFT_RE.test(a.name)) {
      const shear = shearsHeld(bot) && comp() < 2 * mats().COMPOST_PER_MEAL && act.reach(bot, a.position, 4.3)
      // (a clear that does not stay cleared - a server that puts the tuft back - is a failed one: one clear a meal, two when the
      //  spot came tufted; audit F91-1)
      if (++clears <= 2 && (shear ? await shearBlock(bot, a) : await act.dig(bot, a.position, { timeoutMs: 15000 }))) { await act.collectDrops(bot, { radius: 3, maxMs: 1500 }); continue }
      clears = 0
      if (stopped(ctx)) break
      log('forage', `${raw}: the ${a.name} on the grass at ${move.fmt(spot)} would not clear - passed (marked)`); markDry(raw, spot)
      if (++refused >= 3) { why = 'three spots would not clear or take the meal'; break }
      spot = gardenSpot(bot, re, raw, ctx.at); if (!spot) { why = 'no other spot'; break } continue
    }
    if (!g || g.name !== 'grass_block' || !a || a.name !== 'air') { spot = gardenSpot(bot, re, raw, ctx.at); if (!spot) { why = 'no grass with air over it left near home'; break } continue }
    const had = meal(); const before = got()
    // (REFUSED - out of reach, or the server's no: that spot is marked and passed, three refusals end the run; the same spot
    //  every round would be a loop no hold stops, the garden being past the wild's; audit F89-1)
    if (!await act.useOn(bot, spot, 'bone_meal', { accept: () => meal() < had, timeoutMs: 20000 })) {
      if (stopped(ctx)) break
      log('forage', `${raw}: the bone meal would not go on the grass at ${move.fmt(spot)} - passed (marked)`); markDry(raw, spot)
      if (++refused >= 3) { why = 'the bone meal would not go on three spots'; break }
      spot = gardenSpot(bot, re, raw, ctx.at); if (!spot) { why = 'no other spot'; break } continue
    }
    meals++; clears = 0
    await sleep(250)
    // (what sprouted round it - vanilla's walk from the block reaches about 8 out)
    for (let i = 0; i < 24 && got() < n; i++) {
      if (stopped(ctx)) break
      const f = world.findBlocks(bot, re, { maxDistance: 10, count: 8, point: new Vec3(spot.x, spot.y + 1, spot.z), filter: b => !skip.has(key(b.position)) && gather().outOfZones(b) })[0]
      if (!f) break
      const b0 = inv.count(bot, drops)
      if (await act.dig(bot, f.position, { timeoutMs: 15000 })) { noteFlora(spot, f.name); await act.collectDrops(bot, { radius: 4, maxMs: 3000 }) }
      if (inv.count(bot, drops) <= b0) skip.add(key(f.position))
    }
    // (the grass it raised, for the composter: the next meal's - only while the pack is short of one and the shears hold)
    if (comp() < 2 * mats().COMPOST_PER_MEAL && shearsHeld(bot)) {
      for (let i = 0; i < 24 && comp() < 2 * mats().COMPOST_PER_MEAL; i++) {
        if (stopped(ctx)) break
        const t = world.findBlocks(bot, /^(short_grass|tall_grass)$/, { maxDistance: 6, count: 4, point: new Vec3(spot.x, spot.y + 1, spot.z), filter: b => !skip.has(key(b.position)) && gather().outOfZones(b) && act.reach(bot, b.position, 4.3) })[0]
        if (!t) break
        if (await shearBlock(bot, t)) { sheared++; await act.collectDrops(bot, { radius: 4, maxMs: 1500 }) } else skip.add(key(t.position))
      }
    }
    // (THE PATCH CLEARED FOR THE NEXT MEAL: a meal grows only on grass with air over it, and the first covered the patch with
    //  its own grass and the flowers not wanted - the spot's tuft alone was cleared, and the next five meals fell on a full
    //  patch: "6 meals on the grass at x,y,z grew none of it" twice, +2 grown with 16 bone meals, 2026-11-16 00:07.
    //  Picked off by hand from where it stands (in reach, instant to break), out to the meal's spread)
    // (THE GRASS WHATEVER THE PACK HOLDS: it drops nothing that needs a slot - a seed stacks, or lies. Stopped whole on a pack
    //  with one slot free, the white tulip's 16 meals fell on a patch still full of the last run's grass, +0, 2026-11-16 01:14.
    //  A flower only with room for it: a slot free, or its own stack in the pack)
    const roomFor = b => TUFT_RE.test(b.name) || inv.freeSlots(bot) >= 2 || inv.count(bot, b.name) > 0
    let cleared = 0
    for (let i = 0; i < 64; i++) {
      if (stopped(ctx)) break
      const t = world.findBlocks(bot, PATCH_CLEAR_RE, { maxDistance: GARDEN_SPREAD + 1, count: 4, point: new Vec3(spot.x, spot.y + 1, spot.z), filter: b => !skip.has(key(b.position)) && roomFor(b) && gather().outOfZones(b) && act.reach(bot, b.position, 4.3) })[0]
      if (!t) break
      if (await act.dig(bot, t.position, { timeoutMs: 4000, noWalk: true })) { cleared++; if (!TUFT_RE.test(t.name)) noteFlora(spot, t.name) } else skip.add(key(t.position))
    }
    if (cleared) await act.collectDrops(bot, { radius: GARDEN_SPREAD + 2, maxMs: 3000 })
    if (got() > before) { dryRun = 0; continue }
    if (++dryRun >= GARDEN_DRY) {
      const at = spot
      markDry(raw, at)
      log('forage', `${raw}: ${GARDEN_DRY} meals on the grass at ${move.fmt(at)} grew none of it - not a garden for it (marked)`)
      dryRun = 0; spot = gardenSpot(bot, re, raw, ctx.at); if (!spot) { why = 'every garden near home tried grew none of it'; break }
    }
  }
  log('forage', `${raw}: +${got()} grown with ${meals} bone meal${meals === 1 ? '' : 's'}${sheared ? `, ${sheared} grass sheared for the composter` : ''}${why ? ' (' + why + ')' : ''}`)
  // (NONE GROWN, NOT STOPPED: the garden is closed for the day whatever ended it - the one rule that ends a garden-only day;
  //  audit F89-1)
  if (got() <= 0 && !stopped(ctx) && !ctx.away) gardenNone(bot, raw, why || `${meals} meals grew none`)
  return Math.max(0, got())
}

// The planner's handwork (materials PREFER/ALTS `by`), for makeCrafts: returns the crafts made (units / the yield).
const HANDWORK = {
  strip: (bot, node, n, opts) => strip(bot, n, Object.assign({ node }, opts)),
  carve: (bot, node, n, opts) => carve(bot, n, opts),
  harden: (bot, node, n, opts) => harden(bot, node, n, opts),
  compost: (bot, node, n, opts) => compost(bot, n, opts)
}
async function process (bot, by, node, n, opts = {}) {
  const work = HANDWORK[by]
  if (!work) { log('forage', `no handwork "${by}" for ${node}`); return 0 }
  try { return await work(bot, node, n, opts) } catch (e) { log('forage', `${by} ${node} threw: ${e.message}`); return 0 }
}

module.exports = { nestLead, spotLead, mossBed, mossOpen, mossSeed, bedDue, ripeNest, nestByHome, harvestHoney, wanted, handMadeNear, knownReach, spotKey, spotsKnown, gardenable, packMeals, EXPEDITION_WALK, landLead, landOrLead, landUnseen, pastDaySearch, growsFar, farTrips, treesLead, farOut, spotOut, landSearch, tripWasCut, stoppedWork, lavaFuel, lavaSites, lavaSource, lavaStands, lavaKnown, bucketsAvailable, handles, spec, gather: gatherRaw, process, exhausted, exhaustedKinds, generation, seen, watch, sightMobs, noteTrip, strip, carve, harden, compost, shearBlock, ensureShears, shearsHeld, benchSpot, shoreAt, SEARCH_TRIPS, growFlowers, gardenOpen }
