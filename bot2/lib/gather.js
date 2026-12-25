'use strict'
// Getting raw materials out of the world: chop trees, dig surface blocks, take exposed ores.
// Large stone/ore quantities go to the mine (mining.js). Only visible blocks are targeted -
// the bot does not x-ray ores through solid rock.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const act = require('./act')
const climate = require('./climate')
const mem = require('./memory')
const reflex = require('./reflex')
const { log } = require('./log')

const mining = () => require('./mining')
const base = () => require('./base')

// Remember where resources were seen, so a later trip goes straight there.
function noteResource (kind, pos) { noteResources([[kind, pos]]) }
// Several sightings in ONE memory write: each mem.update writes the whole memory file synchronously, and a survey noting
// its twenty sightings one by one did that twenty times a leg, on the event loop (audit, 2026-09-27).
function noteResources (notes) {
  if (!notes.length) return
  mem.update(m => {
    m.resources = m.resources || {}
    for (const [kind, pos] of notes) {
      const list = m.resources[kind] || (m.resources[kind] = [])
      // (full: the spot furthest from home goes, not the oldest - a 2000-block trek's sightings pushed every tree near home
      //  out of the list, 2026-09-27)
      if (!list.some(p => world.dist2(p, pos) < 24)) {
        list.push({ x: pos.x, y: pos.y, z: pos.z, t: Date.now() })
        const home = m.home
        if (list.length > 12) { let far = 0; if (home) list.forEach((p, i) => { if (world.dist2(p, home) > world.dist2(list[far], home)) far = i }); list.splice(far, 1) }
      }
    }
  })
}
function forgetResource (kind, pos) {
  mem.update(m => { if (m.resources && m.resources[kind]) m.resources[kind] = m.resources[kind].filter(p => world.dist2(p, pos) >= 24) })
}
// maxFromHome: how far from home a remembered spot still counts (clay can lie 300 blocks out - trees do not)
function knownResource (kind, from, { maxFromHome = 200, filter = null } = {}) {
  const home = mem.get().home
  const list = ((mem.get().resources || {})[kind] || []).filter(p => !p.dead && (!home || world.dist2(p, home) < maxFromHome) && (!filter || filter(p))) // (dead: a nest whose bees are gone - forage.nestRead)
  if (!list.length) return null
  const me = from || home || { x: 0, z: 0 }
  // (counted in three dimensions when we know our height: flat, a deepslate 112 under home read as "9b" away - audit)
  const d = me.y != null ? (p => world.dist3(p, me)) : (p => world.dist2(p, me))
  return list.slice().sort((a, b) => d(a) - d(b))[0]
}

// Not in a protected zone - and not in the ground under one either: stone under the basilica was picked, refused by
// the dig, and picked again every 20s for minutes (2026-09-23). A zone's columns are off limits to the depth.
// (nor in someone else's place: the yard's oak at another player's base was felled, and a chop walked back in for it - foreign.js)
function outOfZones (b) { return !move.inZone(b.position, 2) && !move.inZone({ x: b.position.x, y: b.position.y + 12, z: b.position.z }, 1) && !foreignColumn(b.position) }
// (a tree is one thing: any of its trunk inside someone else's place keeps the whole tree out - the two logs under a
//  place's floor were taken from a tree whose top it refused, 2026-10-02)
function foreignColumn (p) { for (let dy = -2; dy <= 8; dy++) if (move.inForeign({ x: p.x, y: p.y + dy, z: p.z })) return true; return false }
// A tree the orchard grew: ours to cut (and replant). Every other zone keeps the axe out; the orchard's zone kept it out
// of its own trees too - "chop oak_log: no trees found" beside three grown ones, two sticks never made (2026-09-24).
function orchardTree (b) { const z = move.inZone(b.position, 0); return !!z && z.label === 'orchard' && !move.inZone(b.position, 2, ['orchard']) }
// (our own cane beds are a zone of ours - canefarm.js: the stalks on them are ours to cut, over the foot)
function ownCane (b) { return b.name === 'sugar_cane' && (move.inZone(b.position, 0) || {}).label === 'cane' && require('./canefarm').ownCane(b) }
function treeOK (b) { return outOfZones(b) || orchardTree(b) }

// ---- trees ------------------------------------------------------------------------------
function trunkBase (bot, b) {
  let p = b.position.clone()
  for (let i = 0; i < 20; i++) {
    const below = bot.blockAt(p.offset(0, -1, 0))
    if (!below || !world.LOG_RE.test(below.name)) break
    p = p.offset(0, -1, 0)
  }
  return p
}
function isNaturalTree (bot, basePos) {
  const soil = bot.blockAt(basePos.offset(0, -1, 0))
  if (!soil || !/^(dirt|grass_block|podzol|coarse_dirt|rooted_dirt|mud|moss_block|mycelium|snow_block)$/.test(soil.name)) return false
  // leaves somewhere above = a tree, not a log cabin
  for (let dy = 1; dy < 12; dy++) {
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
      const b = bot.blockAt(basePos.offset(dx, dy, dz)); if (b && world.LEAF_RE.test(b.name)) return true
    }
  }
  return false
}

// A wild tree's log, one the axe may take: out of every zone but the orchard's, on a natural trunk. THE rule the chop,
// the survey and forage's sighting of a searched-out species all judge by.
function wildTree (bot, b) { return treeOK(b) && isNaturalTree(bot, trunkBase(bot, b)) }

// How the last chop ended, for a caller that must tell "searched and none found" from "cut short" (forage.noteTrip: only
// a real search counts a species as searched out - audit R7, 2026-09-27). outcome: 'done' | 'none-found' (explored, no
// tree) | 'stopped' (shouldStop) | 'budget' (the 20 minutes spent - trees there, not got to). at: when it ended.
let lastChop = null
function lastChopOutcome () { return lastChop }
const WOOD_LOG_RE = /^(oak|spruce|birch|jungle|acacia|cherry|dark_oak|mangrove|pale_oak)_log$/
async function chop (bot, re, n, ctx = {}) {
  await new Promise(r => setImmediate(r)) // (a yield first: a craft chain looping back here never spins the body's event loop again; audit 2026-09-29)
  const itemName = String(re).replace(/^\/\^|\$\/$/g, '')
  const end = (outcome, r, extra) => { lastChop = Object.assign({ item: itemName, outcome, at: Date.now() }, extra); return r }
  const target = inv.count(bot, itemName) + n
  let emptyScans = 0
  const t0 = Date.now()
  // trunks this trip could not get to: not walked at again (a trunk over a 10-block drop at the plaza's corner was
  // walked at every 33s for 20 minutes, 2026-09-26)
  const unreachable = new Set(); const tk = p => `${p.x},${p.y},${p.z}`
  const landTried = new Set()
  let axeFailed = false
  // (ctx.orWood(species): ANOTHER WOOD DOES AS WELL - planks for a stick, a table, a tool. None of this one in sight and one of those is: the caller goes for it.
  //  Bare after a death the first sticks were spruce, and ten minutes were walked looking for it past every oak on the way, till night, 2026-12-24 03:44)
  const other = b => !!ctx.orWood && WOOD_LOG_RE.test(b.name) && !re.test(b.name) && ctx.orWood(b.name.replace(/_log$/, ''))
  const wanted = b => re.test(b.name) || other(b)
  let heldAt = 0; let heldIs = false; const heldNow = () => { if (ctx.heldWood && Date.now() - heldAt > 500) { heldAt = Date.now(); const h = ctx.heldWood(); heldIs = !!h && !re.test(h + '_log') } return heldIs } // (a leg of 2000 blocks ends when the pack has it)
  const otherWood = async () => {
    const held = ctx.heldWood && ctx.heldWood(); if (held && !re.test(held + '_log')) { log('gather', `no ${itemName} in sight, and ${held} enough in the pack - that does as well`); return { other: held } }
    if (!ctx.orWood) return null
    const o = (await world.scanBlocks(bot, WOOD_LOG_RE, { maxDistance: world.sightReach(bot), count: 40, filter: b => other(b) && wildTree(bot, b) })).sort((a, b) => world.dist3(a.position, bot.entity.position) - world.dist3(b.position, bot.entity.position))[0]
    if (!o) return null
    log('gather', `no ${itemName} in sight and ${o.name} is, ${Math.round(world.dist2(o.position, bot.entity.position))}b off - that does as well`)
    noteResource(o.name, o.position)
    return { other: o.name.replace(/_log$/, '') }
  }
  while (inv.count(bot, itemName) < target) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (ctx.shouldStop && ctx.shouldStop()) return end('stopped', false)
    if (Date.now() - t0 > 20 * 60000) { log('gather', `chop ${itemName}: 20 min budget spent`); return end('budget', false) }
    await reflex.waitClear()
    if (inv.freeSlots(bot) <= 1) await base().makeRoom(bot, 3)
    const logs = world.findBlocks(bot, re, { maxDistance: 64, count: 40, filter: b => treeOK(b) })
    let trunk = null
    for (const b of logs) {
      const bp = trunkBase(bot, b)
      if (Math.abs(bp.y - bot.entity.position.y) > 12) continue
      if (!isNaturalTree(bot, bp) || unreachable.has(tk(bp))) continue
      trunk = bp; break
    }
    if (!trunk) {
      // everything in sight before remembered spots or walking rings: the client holds every chunk the server sent
      // (~10 chunks round us), as a player sees them. A forest 150 blocks west of home was in view the whole time the
      // 64-block search said "no trees found" and the operator had to point it out (2026-09-24).
      if (emptyScans === 0) {
        const seen = (await world.scanBlocks(bot, re, { maxDistance: world.sightReach(bot), count: 40, filter: b => wildTree(bot, b) }))
          .sort((a, b) => world.dist3(a.position, bot.entity.position) - world.dist3(b.position, bot.entity.position))[0]
        // NONE IN SIGHT: every spot of it remembered inside what that scan looked over is no tree now - felled, or never a
        // wild one (the castle's own logs and a stray block by the site, noted before the zones held them). Forgotten here:
        // only a walk to a spot past 40 forgot one, so the two "spruce" 22 and 38 off home stood on record for weeks -
        // every boat and table was made of the scarcest wood, sent exploring 300b out for it, while birch grew 41 off and
        // a jungle boat was made on the way, 2026-11-16 04:16. Only spots whose block is loaded (the scan saw them)
        if (!seen) {
          const me0 = bot.entity.position; const far = world.sightReach(bot); let gone = 0
          mem.update(m => {
            const l = m.resources && m.resources[itemName]; if (!l) return
            const keep = l.filter(p => world.dist3(p, me0) > far || !bot.blockAt(new Vec3(p.x, p.y, p.z)))
            gone = l.length - keep.length; m.resources[itemName] = keep
          })
          if (gone) log('gather', `no wild ${itemName} in sight (${Math.round(far)}b) - ${gone} spot${gone === 1 ? '' : 's'} of it on record here forgotten`)
        }
        if (seen && world.dist2(seen.position, bot.entity.position) > 20) {
          noteResource(itemName, seen.position)
          log('gather', `no ${itemName} close by - the nearest in sight is at ${move.fmt(seen.position)} (${Math.round(world.dist2(seen.position, bot.entity.position))}b)`)
          emptyScans++
          const r = await move.travel(bot, seen.position, { range: 8, shouldStop: ctx.shouldStop, label: 'to trees' })
          if (r.ok) emptyScans = 0
          continue
        }
      }
      { const o = await otherWood(); if (o) return end('other-wood', false, o) }
      if (++emptyScans > 4) { log('gather', `chop ${itemName}: no trees found after exploring`); return end('none-found', false) }
      // (a species from a country of its own: the trees found there count however far out - the next trip goes straight to them)
      // (5000, not 2000: spruce remembered 2370-2430 out, round the old base, was left out and the expedition went 3750b to a
      //  grove by the biome lead - shot dead there by a pillager with 219 items, 2026-10-04. The nearest known first)
      const known = knownResource(itemName, bot.entity.position, SPECIES_BIOMES[itemName.replace(/_log$/, '')] ? { maxFromHome: 5000 } : undefined)
      if (known && world.dist2(known, bot.entity.position) > 40 && emptyScans === 1) {
        // (trees of a far country found on an expedition are remembered 2000b out: the same day's-trip rule as the land -
        //  too far today, and past a dawn start the next expedition goes to them)
        if (!ctx.expedition && SPECIES_BIOMES[itemName.replace(/_log$/, '')]) {
          const me = bot.entity.position; const home = mem.get().home || me
          const trip = chopTrip(me, known, home)
          // ROUND HOME FIRST, before days out to the nearest grove on record: what is on record is only where the bot has
          //  been, and the record (and the biome map's eight samples a kind) knew nothing of the country round home - three
          //  2400-block expeditions for spruce, the third finding more than the build needed (2026-10-04). Once in three days a
          //  species: the rings out to ~370 blocks, a few legs, then the far trip as before if none turned up
          const today = require('./day').dayNo(bot); const sw = (mem.get().localSweep || {})[itemName]
          if (trip > world.ticksUntilNight(bot) && (!sw || today - sw.day >= 3) && world.ticksUntilNight(bot) > 4000 && !require('./forage').exhausted(itemName)) { // (searched out round home already - forage's trips: that IS this sweep, not walked again)
            mem.update(m => { m.localSweep = m.localSweep || {}; m.localSweep[itemName] = { day: today } })
            log('gather', `the ${itemName} i know of is ${Math.round(world.dist2(known, me))}b off - looking round home first (out to ~370b)`)
            let foundHere = false
            for (let k = 0; k < 4; k++) {
              if ((ctx.shouldStop && ctx.shouldStop()) || world.ticksUntilNight(bot) < 3000) break
              await explore(bot, wanted, { shouldStop: () => !!((ctx.shouldStop && ctx.shouldStop()) || heldNow()), label: itemName, rings: 11, accept: b => outOfZones(b) && isNaturalTree(bot, trunkBase(bot, b)) })
              { const o = await otherWood(); if (o) return end('other-wood', false, o) }
              const near = await world.scanBlocks(bot, re, { maxDistance: world.sightReach(bot), count: 8, filter: b => wildTree(bot, b) })
              if (near.length) { noteResource(itemName, near[0].position); log('gather', `${itemName} round home after all: ${move.fmt(near[0].position)}`); foundHere = true; break }
            }
            // (none round home: the far trip is handed on now, the same round - left to the loop, the chop's budget could run out
            //  first and the expedition wait a round; audit)
            if (!foundHere && !(ctx.shouldStop && ctx.shouldStop())) { const me2 = bot.entity.position; log('gather', `no ${itemName} round home - the far trip it is`); return end('too-far', false, { land: { x: known.x, z: known.z, biome: 'known trees' }, trip: chopTrip(me2, known, home) }) }
            emptyScans = 0
            continue
          }
          if (trip > world.ticksUntilNight(bot)) { log('gather', `the ${itemName} i know of is ${Math.round(world.dist2(known, me))}b off - too far to go and come back today`); return end('too-far', false, { land: { x: known.x, z: known.z, biome: 'known trees' }, trip }) }
        }
        log('gather', `no ${itemName} here - heading to where i saw some at ${move.fmt(known)}`)
        const r = await move.travel(bot, known, { range: 8, shouldStop: ctx.shouldStop, label: 'to trees' })
        if (move.isVerdict(r)) forgetResource(itemName, known) // (busy or stopped says nothing of the trees)
      } else {
        let land = !known && emptyScans <= 2 ? speciesLand(itemName, bot.entity.position) : null
        const lead = !land && !known && emptyScans <= 2 ? climateLead(bot, itemName, bot.entity.position) : null
        if (lead && lead.d > 48) land = Object.assign(lead, { lead: true })
        if (land && landTried.has(tk(land))) land = null // (once a trip: a route that failed is not walked twice)
        if (land && land.d > 48) {
          landTried.add(tk(land))
          // there, some chopping and home again before dark - the one rule every day trip keeps (director.homeByDark). Too
          // far today is no "none here": not a searched trip (R7), and no rings round home instead - they cost the same
          // afternoon for nothing; the morning goes (audit 2026-09-27)
          const me = bot.entity.position; const home = mem.get().home || me
          const at = { x: land.x, y: me.y, z: land.z }
          const trip = chopTrip(me, at, home)
          // (an expedition - days out, the nights camped - has no day to fit: it goes on from wherever it stands)
          if (!ctx.expedition && trip > world.ticksUntilNight(bot)) { log('gather', `${land.lead ? 'the way to ' + itemName + ' country leads to' : itemName + ' grows in'} the ${land.biome} ${Math.round(land.d)}b off - too far to go and come back today`); return end('too-far', false, { land: { x: land.x, z: land.z, biome: land.biome, lead: !!land.lead }, trip }) }
          log('gather', land.lead ? `no ${itemName} country on record - heading for the ${land.biome} ${Math.round(land.d)}b off, the land nearest its climate` : `no ${itemName} round here - heading for the ${land.biome} ${Math.round(land.d)}b off, where it grows`)
          const r = await move.travel(bot, { x: land.x, y: Math.floor(me.y), z: land.z }, { range: 16, shouldStop: ctx.shouldStop, label: 'to the ' + land.biome, anyY: true })
          // (a route that failed today - no boat, a stuck path - says nothing of the land: only arriving and seeing none of
          //  it there proves the sample wrong - a snowy plain with no trees)
          // (a lead walked: the view from there, now - its country in sight goes on to it, the next check; none, and this trip
          //  ends: not "none here" (R7) while leads remain, the next trip starts from the next lead)
          if (r.ok && land.lead) { walkedLead(land); try { biomesAt = null; noteBiomes(bot) } catch {} if (!speciesLand(itemName, bot.entity.position)) return end('lead', false) }
          else if (r.ok) {
            const trees = await world.scanBlocks(bot, re, { maxDistance: world.sightReach(bot), count: 8, filter: b => wildTree(bot, b) })
            if (!trees.length) { log('gather', `the ${land.biome} here has no ${itemName} in sight - forgetting it`); forgetLand(land) } else noteResource(itemName, trees[0].position)
          }
        } else if (ctx.expedition) {
          // (out on an expedition: rings round a home days away are no search - none here, and the expedition decides.
          //  None in sight here means the spots remembered in sight are spent: forgotten, so the next trip searches for new
          //  country instead of walking back to a cleared grove - the second dark oak trip went back to the first one's,
          //  2026-09-29)
          const me0 = bot.entity.position; const far = world.sightReach(bot)
          mem.update(m => { if (m.resources && m.resources[itemName]) m.resources[itemName] = m.resources[itemName].filter(p => world.dist2(p, me0) > far) })
          log('gather', `no ${itemName} in sight here - the spots remembered round here are spent, forgotten`)
          return end('none-found', false)
        } else {
          // (a species with a country of its own and none of it on record: the rings go wider, like clay's)
          await explore(bot, wanted, { shouldStop: () => !!((ctx.shouldStop && ctx.shouldStop()) || heldNow()), label: itemName, rings: SPECIES_BIOMES[itemName.replace(/_log$/, '')] ? 9 : null, accept: b => outOfZones(b) && isNaturalTree(bot, trunkBase(bot, b)) })
        }
      }
      continue
    }
    emptyScans = 0
    noteResource(itemName, trunk)
    // (the axe worn out mid-chop: a new one from the pack before the next tree - the tools rule runs only between tasks;
    //  craft.keepTool. Latched only on a failed make: a stone axe is 131 logs and an expedition's chop fells more)
    if (!axeFailed && !await keepAxe(bot, { shouldStop: ctx.shouldStop, stack: ctx.stack })) axeFailed = true
    // (an orchard tree's spot is the orchard planter's to fill - orchard.plant: a spruce only in a square)
    const inOrchard = !!move.inZone(trunk, 0)
    const got = await fellTree(bot, trunk, re, { leaves: !!ctx.leaves, allowZones: inOrchard ? ['orchard'] : [], shouldStop: ctx.shouldStop, replant: !inOrchard })
    if (!got) { unreachable.add(tk(trunk)); await move.sleep(300) }
  }
  return end('done', true)
}

// opts.leaves: clear the tree's own leaves too (they drop the saplings the orchard grows from; wild leaves left to decay
// drop them after we have gone). opts.allowZones: the orchard's trees stand in its zone.
// A MEGA TREE (a 2x2 trunk) felled the way a player does, from INSIDE it: up one column - the log over the head dug, a
// filler under the feet (towerUp) - to the top, walled in on three sides by the other trunks the whole way; then down,
// each level's three neighbour logs taken before the filler under the feet is dug and the body drops one. One pillar,
// taken away on the way down, never a drop beside the body deeper than a step. Four 30-high pillars beside the trunk was
// the other way, and a 30-block fall at the top of each (audit 2026-09-28). `corner` is the square's low corner.
// THE COLUMN CLIMBED is any of the four (the corner while its foot is a log), and the climb goes to the top of the
// SQUARE, not of that column: a felling that stopped part way left its pillar in the corner and three trunks standing -
// 66-75 logs of each mega spruce, four squares, the orchard reading them as gone for good (2026-09-29..10-06). Each stop
// says why. `leaves`: the natural crown within reach taken on the way down (a mega crown's leaves are the squares' next
// saplings).
const MEGA_SPAN = 40 // (a mega spruce runs past 30)
function megaTop (bot, corner, re) {
  let top = -1
  for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) for (let y = corner.y; y <= corner.y + MEGA_SPAN; y++) { const b = world.at(bot, corner.x + dx, y, corner.z + dz); if (b && re.test(b.name)) top = Math.max(top, y) }
  return top
}
async function fellMega (bot, corner, re, { allowZones = [], shouldStop, leaves = false } = {}) {
  const zones = allowZones.concat(['orchard'])
  const FILL = require('./build').FILLER_ITEMS // (THE scaffold list: filler in the square's trunk columns is our own pillar)
  const before = inv.count(bot, b => re.test(b))
  const cols = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([dx, dz]) => ({ x: corner.x + dx, z: corner.z + dz }))
  const isLog = (x, y, z) => { const b = world.at(bot, x, y, z); return !!b && re.test(b.name) }
  const misses = {} // why each failed dig failed (one line at the end)
  const dig = async p => { const ok = await act.dig(bot, new Vec3(p.x, p.y, p.z), { timeoutMs: 12000, noWalk: true, reachMax: act.ARM, allowZones: zones }).catch(() => false); if (!ok) { const w = act.lastDigWhy() || '?'; misses[w] = (misses[w] || 0) + 1 } return ok }
  const y0 = corner.y
  // the column to climb: its foot two cells a log, open (leaf litter, a tuft: dug), or our own filler - never a sapling's
  const footOK = c => [0, 1].every(dy => { const b = world.at(bot, c.x, y0 + dy, c.z); return !!b && (re.test(b.name) || FILL.test(b.name) || (world.isAirish(b) && !/_sapling$/.test(b.name))) })
  const logFoot = c => isLog(c.x, y0, c.z) ? 0 : 1
  const entry = cols.filter(footOK).sort((a, b) => logFoot(a) - logFoot(b) || (b.x === corner.x && b.z === corner.z) - (a.x === corner.x && a.z === corner.z))[0]
  if (!entry) { log('gather', `mega tree at ${move.fmt(corner)}: no column of it to climb (saplings or another block at the foot of each)`); return { got: 0, stranded: false } }
  // (a pickaxe for our own pillar on the way down: worn out at the top, the pillar's andesite went by hand - 7.5s a block -
  //  and the descent read the cell it had just dug as "air under me" and stranded at y141, 2026-10-07 04:21. BEFORE the way in: a chest's walk for one, or the pickup of the
  //  table it was made on, leads out of the trunk - and the climb went up from wherever that ended, beside the column; audit)
  await require('./craft').keepTool(bot, 'pickaxe', { minUses: inv.TOOL_JOB_USES, shouldStop }).catch(() => false)
  // in: the column's two lowest cells out, and step into it
  const r = await move.goTo(bot, new goals.GoalNear(entry.x, y0, entry.z, 2), { timeoutMs: 40000, label: 'to tree', shouldStop })
  if (!r.ok) return { got: 0, stranded: false }
  for (const dy of [1, 0]) { const b = world.at(bot, entry.x, y0 + dy, entry.z); if (b && !/^(air|cave_air)$/.test(b.name)) await dig({ x: entry.x, y: y0 + dy, z: entry.z }) }
  await move.goTo(bot, new goals.GoalBlock(entry.x, y0, entry.z), { timeoutMs: 8000, place: false, label: 'into the trunk' })
  if (Math.floor(bot.entity.position.x) !== entry.x || Math.floor(bot.entity.position.z) !== entry.z) { log('gather', `could not step into the trunk at ${move.fmt({ x: entry.x, y: y0, z: entry.z })}`); return { got: 0, stranded: false } }
  const pillar = []
  let upWhy = null; let downWhy = null
  // UP: to two under the square's top log (its last level in reach of the way down) - the column's own logs, our old
  // pillar and the crown's leaves over the head dug on the way. NEVER THROUGH OPEN AIR: each rise only with a block or a
  // log beside the column at the new feet height or the one over it - a 1-wide pillar 25 high with nothing round it is a
  // knockback's fall (audit 2026-10-06); stopped there, the way down takes what it reaches
  const walled = fy => [fy + 1, fy + 2].some(y => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => { const b = world.at(bot, entry.x + dx, y, entry.z + dz); return !!b && b.boundingBox === 'block' && !world.LEAF_RE.test(b.name) }))
  const top = megaTop(bot, corner, re)
  let peak = y0
  for (let guard = 0; guard < MEGA_SPAN + 4; guard++) {
    if (shouldStop && shouldStop()) { upWhy = 'stopped'; break }
    await landed(bot) // (every height read off a body standing - never mid-jump)
    const fy = Math.floor(bot.entity.position.y + 0.01)
    peak = Math.max(peak, fy)
    if (fy + 2 >= top) break
    const over = world.at(bot, entry.x, fy + 2, entry.z)
    if (!over) { upWhy = 'unloaded over the head'; break }
    if (!world.isAirish(over)) {
      if (!(re.test(over.name) || FILL.test(over.name) || world.LEAF_RE.test(over.name))) { upWhy = `${over.name} over the head at y${fy + 2}`; break }
      if (!await dig({ x: entry.x, y: fy + 2, z: entry.z })) { upWhy = `the ${over.name} over the head would not come out (${act.lastDigWhy() || '?'})`; break }
    }
    if (!walled(fy)) { upWhy = `open air round the column at y${fy + 1}-${fy + 2}`; break }
    if (!await towerUp(bot, { allowZones: zones, onPlaced: c => pillar.push(c) })) { upWhy = `no tower: ${towerWhy || '?'}`; break }
  }
  // DOWN: each level's logs round the column (feet and head height and one over), the crown's leaves within reach when
  // saplings are wanted, then our own filler under the feet
  const ours = c => pillar.some(q => q.x === c.x && q.y === c.y && q.z === c.z)
  const crown = b => { try { const pr = b.getProperties(); return pr.persistent === false || pr.persistent === 'false' } catch { return false } }
  let leafN = 0
  for (let guard = 0; guard < MEGA_SPAN + 4; guard++) {
    await landed(bot)
    const fy = Math.floor(bot.entity.position.y + 0.01)
    peak = Math.max(peak, fy)
    // (up to four over the feet - all the arm reaches: a climb stopped low for open air still takes a square's low logs, and
    //  orchard.trunkLog reads a square as grown only with a log that low)
    for (const dy of [4, 3, 2, 1, 0]) for (const c of cols) if (isLog(c.x, fy + dy, c.z) && act.reach(bot, { x: c.x, y: fy + dy, z: c.z }, act.ARM)) await dig({ x: c.x, y: fy + dy, z: c.z })
    if (leaves) {
      const lv = world.findBlocks(bot, world.LEAF_RE, { maxDistance: 4.5, count: 60, point: bot.entity.position.offset(0, 1.6, 0), filter: b => crown(b) && b.position.x >= corner.x - 4 && b.position.x <= corner.x + 5 && b.position.z >= corner.z - 4 && b.position.z <= corner.z + 5 })
      for (const b of lv) if (act.reach(bot, b.position, act.ARM) && await act.dig(bot, b.position, { timeoutMs: 3000, noWalk: true, reachMax: act.ARM, allowZones: zones }).catch(() => false)) leafN++
    }
    // (the block the body stands ON - the centre's, else the one the hitbox rests on: a body half over a neighbour's block
    //  read "air under me" - standingOn)
    const under = standingOn(bot)[0] || { x: Math.floor(bot.entity.position.x), y: fy - 1, z: Math.floor(bot.entity.position.z) }
    if (!ours(under)) { if (under.y >= y0) { const b = world.at(bot, under.x, under.y, under.z); downWhy = `not over my pillar at y${under.y} (${b ? b.name : '?'} under me, at ${under.x},${under.z})` } break }
    if (!await dig(under)) { downWhy = `the pillar under me at y${under.y} would not come out (${act.lastDigWhy() || '?'})`; break }
    // (the drop itself waited for - the height, not the ground flag: read the tick after the dig, onGround was still the
    //  old block's and the next read found "air under me" a block up; audit 2026-10-07)
    { const t0 = Date.now(); while (Math.floor(bot.entity.position.y + 0.01) >= fy && Date.now() - t0 < 1500) await move.sleep(50) }
    await landed(bot)
    pillar.splice(pillar.findIndex(q => q.x === under.x && q.y === under.y && q.z === under.z), 1)
  }
  // STILL UP THERE (the way down broke - walked off the pillar, a dig refused): down over whatever of ours or the tree's is
  // under the feet - our pillar, filler in the square's columns, the tree's own logs - each drop checked (climbDownPillar).
  // Never handed to the next walk from the top: the harvest walked on from a 20-high pillar (audit 2026-10-06)
  let stranded = false
  await landed(bot)
  if (Math.floor(bot.entity.position.y + 0.01) > y0 + world.SAFE_DROP) {
    const inSquare = c => cols.some(q => q.x === c.x && q.z === c.z) && c.y >= y0
    // (and the crown's own leaves round the square: stood on them, they rot - dug down through, each drop checked)
    const inCrown = c => c.x >= corner.x - 4 && c.x <= corner.x + 5 && c.z >= corner.z - 4 && c.z <= corner.z + 5 && c.y >= y0
    const crownLeaf = b => { if (!b || !world.LEAF_RE.test(b.name)) return false; try { const pr = b.getProperties(); return pr.persistent === false || pr.persistent === 'false' } catch { return false } }
    const squareOurs = c => ours(c) || (inSquare(c) && (b => !!b && (FILL.test(b.name) || re.test(b.name)))(world.at(bot, c.x, c.y, c.z)))
    const onDug = c => { const i = pillar.findIndex(q => q.x === c.x && q.y === c.y && q.z === c.z); if (i >= 0) pillar.splice(i, 1) }
    // (the crown's leaves dug only onto a real landing - rotting leaves read as air; where there is none under the leaves,
    //  over onto the square's own columns (our pillar, its log stubs) beside, and down those - three moves at most)
    for (let k = 0; k < 3; k++) {
      await climbDownPillar(bot, c => squareOurs(c) || (inCrown(c) && crownLeaf(world.at(bot, c.x, c.y, c.z))), { allowZones: zones, onDug, leavesAir: true })
      await landed(bot)
      if (Math.floor(bot.entity.position.y + 0.01) <= y0 + world.SAFE_DROP) break
      const me = bot.entity.position; const fy = Math.floor(me.y + 0.01)
      let to = null
      for (const c of cols) for (const dy of [0, -1]) {
        if (to) break
        const q = { x: c.x, y: fy + dy, z: c.z }
        if (Math.abs(q.x - Math.floor(me.x)) + Math.abs(q.z - Math.floor(me.z)) !== 1) continue
        if (world.standable(bot, q.x, q.y, q.z) && squareOurs({ x: q.x, y: q.y - 1, z: q.z })) to = q
      }
      if (!to) break
      log('gather', `mega tree at ${move.fmt(corner)}: no landing under the crown here - over to the square's column at ${move.fmt(to)}`)
      const r = await move.goTo(bot, new goals.GoalBlock(to.x, to.y, to.z), { timeoutMs: 6000, stuckMs: 3000, dig: false, place: false, label: 'onto the column' }).catch(() => null)
      if (!r || !r.ok) break
    }
    await landed(bot)
    stranded = Math.floor(bot.entity.position.y + 0.01) > y0 + world.SAFE_DROP
  }
  // the ground level last (the neighbours' stumps), then what fell
  if (!stranded) {
    for (const dy of [1, 0]) for (const c of cols) if (isLog(c.x, y0 + dy, c.z) && act.reach(bot, { x: c.x, y: y0 + dy, z: c.z }, act.ARM)) await dig({ x: c.x, y: y0 + dy, z: c.z })
    await act.collectDrops(bot, { radius: 8, maxMs: leafN ? 10000 : 5000 }).catch(() => {})
  }
  const got = inv.count(bot, b => re.test(b)) - before
  const left = cols.reduce((n, c) => { let k = 0; for (let y = y0; y <= y0 + MEGA_SPAN; y++) if (isLog(c.x, y, c.z)) k++; return n + k }, 0)
  const missed = Object.entries(misses).map(([w, n]) => `${n}x ${w}`).join('; ')
  log('gather', `felled a mega tree at ${move.fmt(corner)} from inside (climbed ${entry.x},${entry.z} to feet y${peak}, the square's top log y${top}): +${got} logs${leafN ? `, ${leafN} leaves` : ''}${left ? `, ${left} left standing` : ''}${pillar.length ? `, ${pillar.length} pillar block(s) left` : ''}${upWhy ? ` - the climb stopped: ${upWhy}` : ''}${downWhy ? ` - the way down stopped: ${downWhy}` : ''}${missed ? ` - digs missed: ${missed}` : ''}${stranded ? ` - STRANDED at y${Math.floor(bot.entity.position.y)}, ${Math.floor(bot.entity.position.y) - y0} over the foot` : ''}`)
  return { got, stranded }
}
let lastDownWhy = null // (why the last climbDownPillar stopped short, for its caller to say)
// A body standing, not in a jump or a fall (act.grounded - the dig's own rule), within a deadline
async function landed (bot, maxMs = 1500) { const t = Date.now(); while (!act.grounded(bot) && Date.now() - t < maxMs) await move.sleep(50) }
// THE BLOCKS THE BODY STANDS ON: the one under its centre first, then any other the hitbox (0.3 each side) rests on - solid
// ones only. A body half over a pillar's edge stands on its neighbour's block, and the cell under the centre is air.
function standingOn (bot) {
  const p = bot.entity.position; const fy = Math.floor(p.y - 0.01)
  const cells = [{ x: Math.floor(p.x), z: Math.floor(p.z) }]
  for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) { const c = { x: Math.floor(p.x + dx), z: Math.floor(p.z + dz) }; if (!cells.some(q => q.x === c.x && q.z === c.z)) cells.push(c) }
  return cells.map(c => ({ x: c.x, y: fy, z: c.z })).filter(c => world.isSolid(world.at(bot, c.x, c.y, c.z)))
}
// DOWN A PILLAR FROM ON TOP, a player's way: the block under the feet dug, a drop of one onto the next, while `ours(cell)`
// says the block under the feet is ours to take - never one whose dig drops the body further than SAFE_DROP, nor onto
// lava or into water. THE one descent: the orchard's tree pillars and the litter's climbs (build.descendPillar keeps the
// build's own cell checks). `onDug(cell)`: each block taken. Returns the blocks taken.
// (`force`: the escape's - a seeded block the body stands on because it towered it; survival outranks inferred ownership)
// (`leavesAir`: the landing read with natural leaves far from a log as air - a felled crown rots, and a leaf 1-3 under the
//  one dug is no landing: the next to go, the 17-block void again (audit 2026-10-07). A leaf within ROT_SAFE of a log, a
//  persistent one, or any other solid block is a landing)
const ROT_SAFE = 4
function rottingLeaf (b) { if (!b || !world.LEAF_RE.test(b.name)) return false; let pr = {}; try { pr = b.getProperties() || {} } catch {} return (pr.persistent === false || pr.persistent === 'false') && !(Number(pr.distance) <= ROT_SAFE) }
function landingFall (bot, p, leavesAir) {
  if (!leavesAir) return act.fallBelow(bot, p)
  let k = 1
  for (; k <= 64; k++) { const b = world.at(bot, p.x, p.y - k, p.z); if (!b || world.isLavaBlock(b)) return Infinity; if (world.isWaterBlock(b)) return 0; if (b.boundingBox === 'block' && !rottingLeaf(b)) break }
  return k
}
// (`onLevel()`: the caller's work at each level before the block under the feet goes - the litter's column beside the tower,
//  taken as the body comes down past it)
// (`own`: the builder's own pillar standing in a cell of the build - act.dig's opt-out, its caller's guards keep finished cells)
async function climbDownPillar (bot, ours, { allowZones = [], onDug = null, max = 48, force = false, own = false, leavesAir = false, onLevel = null } = {}) {
  let n = 0; lastDownWhy = null
  for (let guard = 0; guard < max; guard++) {
    await landed(bot)
    if (onLevel) await onLevel().catch(() => {})
    const under = standingOn(bot).find(c => ours(c))
    if (!under) break
    { const fall = landingFall(bot, under, leavesAir); const bl = world.at(bot, under.x, under.y - 1, under.z); if (fall > world.SAFE_DROP || !bl || world.isLavaBlock(bl) || world.isWaterBlock(bl)) { lastDownWhy = `a ${fall}-block drop${leavesAir ? ' (rotting leaves read as air)' : ''} (or lava/water) under ${under.x},${under.y},${under.z}`; break } }
    if (!await act.dig(bot, new Vec3(under.x, under.y, under.z), { noWalk: true, timeoutMs: 6000, allowZones, force, own }).catch(() => false)) { lastDownWhy = `${(world.at(bot, under.x, under.y, under.z) || {}).name || '?'} at ${under.x},${under.y},${under.z} would not dig: ${act.lastDigWhy() || '?'}`; break }
    // (the drop waited for by height, not the ground flag - read the tick after a dig it is still the old block's)
    { const t0 = Date.now(); while (Math.floor(bot.entity.position.y + 0.01) > under.y && Date.now() - t0 < 1500) await move.sleep(50) }
    n++; if (onDug) onDug(under)
  }
  return n
}
// AN AXE IN THE PACK before each tree: one worn out part way through a trip, every log after it went by hand - 15s a log
// with a block of andesite in the hand, 2026-10-06 (craft.keepTool: a new one from the pack, or the bank near home).
// THE rule the chop and the orchard's harvest both keep.
async function keepAxe (bot, { shouldStop, stack = null } = {}) {
  if (inv.bestTool(bot, 'axe', 1)) return true
  return require('./craft').keepTool(bot, 'axe', { minUses: 1, shouldStop, stack })
}

// (replant: false - the orchard's own spots: its planter puts each species where it yields most, a spruce only in a square)
async function fellTree (bot, basePos, re, { leaves = false, allowZones = [], shouldStop, replant = true } = {}) {
  const before = inv.count(bot, b => re.test(b))
  const pillar = [] // (the blocks towered up to reach the top logs: taken down again after)
  const tFell = Date.now() // (and the planner's own stepping stones round this trunk from now on: reflex.plannerPlacedSince)
  // stand next to the trunk
  const r = await move.goTo(bot, new goals.GoalNear(basePos.x, basePos.y, basePos.z, 2), { timeoutMs: 40000, label: 'to tree', shouldStop })
  if (!r.ok) return false
  // the column, bottom up; then neighbouring trunks (2x2 trees)
  const column = []
  for (let dy = 0; dy < 36; dy++) { // (a mega spruce's trunk runs past 24)
    const b = bot.blockAt(basePos.offset(0, dy, 0))
    if (!b || !re.test(b.name)) { if (dy > 0) break; else continue }
    column.push(b.position)
  }
  for (const p of column) {
    if (p.y - bot.entity.position.y > 4.5) {
      // step into the stump column to reach higher logs
      const below = bot.blockAt(new Vec3(basePos.x, basePos.y, basePos.z))
      if (below && world.isAirish(below) && (Math.floor(bot.entity.position.x) !== basePos.x || Math.floor(bot.entity.position.z) !== basePos.z)) { // (its column by both: north or south of the trunk read as in it, 2026-12-22)
        await move.goTo(bot, new goals.GoalBlock(basePos.x, basePos.y, basePos.z), { timeoutMs: 8000, place: false, label: 'into stump' })
      }
      if (p.y - bot.entity.position.y > 5.2) {
        // tower one block under ourselves to reach
        if (!await towerUp(bot, { allowZones: allowZones.concat(['orchard']), onPlaced: c => pillar.push(c) })) break
      }
    }
    await act.dig(bot, p, { timeoutMs: 15000, allowZones })
  }
  // THE PILLAR DOWN FROM ON TOP, straight after the last log - a player's way: stand on it, dig the block under the feet,
  // drop one onto the next, to the ground. From the stump a 10-high pillar top is out of reach, and the walk to reach it
  // towered a second pillar beside it (audit 2026-09-28). Only while the cell under the feet is ours.
  // (the planner's stepping stones round this trunk count as ours too - a walk to a high log raised them)
  for (const q of reflex.plannerPlacedSince(tFell)) if (Math.abs(q.x - basePos.x) <= 2 && Math.abs(q.z - basePos.z) <= 2 && !pillar.some(c => c.x === q.x && c.y === q.y && c.z === q.z)) pillar.push({ x: q.x, y: q.y, z: q.z })
  {
    const ours = c => pillar.some(q => q.x === c.x && q.y === c.y && q.z === c.z)
    for (let guard = 0; guard < 40 && pillar.length; guard++) {
      const me = bot.entity.position; const under = { x: Math.floor(me.x), y: Math.floor(me.y - 0.01), z: Math.floor(me.z) }
      if (!ours(under)) break
      if (!await act.dig(bot, under, { timeoutMs: 6000, noWalk: true, allowZones: allowZones.concat(['orchard']) }).catch(() => false)) break
      const t0 = Date.now(); while (!bot.entity.onGround && Date.now() - t0 < 1500) await move.sleep(50)
      pillar.splice(pillar.findIndex(q => q.x === under.x && q.y === under.y && q.z === under.z), 1)
    }
  }
  // (the trunk gone, its whole crown is borrowed footing - every natural leaf of it decays within seconds: stood on it,
  //  the bot fell 7 blocks when one rotted away, 2026-09-28. Down to the stump, on real ground, before anything else)
  {
    const me = bot.entity.position; const fl = world.at(bot, me.x, Math.floor(me.y - 0.01), me.z)
    let natural = false; try { const pr = fl && /_leaves$/.test(fl.name) ? fl.getProperties() : null; natural = !!pr && (pr.persistent === false || pr.persistent === 'false') } catch {}
    if (natural) {
      log('gather', 'standing on the crown of the felled tree - down to the stump first')
      await move.goTo(bot, new goals.GoalNear(basePos.x, basePos.y, basePos.z, 1), { timeoutMs: 12000, place: false, label: 'off the crown' })
    }
  }
  // (what is left of it - the bot walked off before it came down (a log's dig walks it onto the crown), or the ledger
  //  missed a block. THE TRUNK COLUMN IS OURS: it held this tree's logs a minute ago, so any filler standing in it now
  //  is our pillar whatever the ledger says - swept from the ground beside the stump, top down. Left standing, the
  //  bottom block filled the trunk cell and the orchard dropped the spot: 7 spots on 2026-09-28)
  const FILL = require('./build').FILLER_ITEMS // (THE scaffold list)
  const topY = column.length ? column[column.length - 1].y : basePos.y
  const sweep = pillar.slice()
  for (let y = basePos.y; y <= topY; y++) if (!sweep.some(c => c.x === basePos.x && c.y === y && c.z === basePos.z)) sweep.push({ x: basePos.x, y, z: basePos.z })
  const standing = () => sweep.filter(c => { const b = world.at(bot, c.x, c.y, c.z); return b && world.isSolid(b) && FILL.test(b.name) }).sort((a, b) => b.y - a.y)
  let left = standing()
  if (left.length && left.some(c => !act.reach(bot, c, act.ARM))) {
    await move.goTo(bot, new goals.GoalNear(basePos.x, basePos.y, basePos.z, 2), { timeoutMs: 15000, place: false, allowZones: allowZones.concat(['orchard']), label: 'to the pillar' })
  }
  for (const c of left) {
    if (act.reach(bot, c, act.ARM)) await act.dig(bot, c, { timeoutMs: 6000, noWalk: true, reachMax: act.ARM, allowZones: allowZones.concat(['orchard']) }).catch(() => false)
  }
  left = standing()
  if (left.length) log('gather', `${left.length} pillar block${left.length > 1 ? 's' : ''} left at ${left[0].x},${left[0].z} (y${left[left.length - 1].y}-${left[0].y}) - out of reach from the ground`)
  if (leaves && column.length) {
    // the crown within reach, from where we stand: natural leaves only (persistent ones are someone's build)
    const top = column[column.length - 1]
    const lv = world.findBlocks(bot, world.LEAF_RE, { maxDistance: 4.5, count: 80, point: bot.entity.position.offset(0, 1.6, 0),
      filter: b => { try { return !b.getProperties().persistent && world.dist3(b.position, top) <= 4 } catch { return false } } })
    let n = 0
    for (const b of lv) { if (act.reach(bot, b.position, act.ARM) && await act.dig(bot, b.position, { timeoutMs: 3000, noWalk: true, reachMax: act.ARM, allowZones })) n++ }
    if (n) log('gather', `cleared ${n} leaves for saplings`)
  }
  // come back down if we climbed
  await act.collectDrops(bot, { radius: 7, maxMs: 10000 })
  // replant
  const sap = inv.items(bot).find(i => i.name.endsWith('_sapling') && basePos && i.name.startsWith(String(re).replace(/^\/\^|_log\$\/$/g, '')))
  if (sap && replant) {
    const soil = bot.blockAt(basePos.offset(0, -1, 0)); const cell = bot.blockAt(basePos)
    if (soil && /^(dirt|grass_block|podzol|coarse_dirt|rooted_dirt)$/.test(soil.name) && cell && world.isAirish(cell)) await act.place(bot, basePos, sap.name, { faceHint: [[0, -1, 0]], allowZones })
  }
  const got = inv.count(bot, b => re.test(b)) - before
  if (got > 0) log('gather', `felled a tree at ${move.fmt(basePos)}: +${got} logs`)
  return got > 0
}

// Jump and place a filler block under our feet.
// allowZones: the zones the pillar may stand in; builder: only the builder's own pillars may put a block in a cell of
// the build (placed or not) - an escape may climb out inside the build's zone, never into its cells (audit 2026-09-28). onPlaced(cell): the caller's ledger of
// the pillar it raised, to take it down again (the chop digs its own; an orchard kept its dirt pillars for ever).
// (a tower in our own mine, under its entrance - climbing out of the shaft - is the mine's, not litter: out of sight, dug back
//  through on the next way down; noted, a 40-high column in the shaft filled the tidy's count and nothing could reach it,
//  2026-09-28)
function inMineShaft (bot, p) {
  const m = mem.get().mine
  return !!(m && m.entrance && p.y < m.entrance.y - 1 && require('./mining').inOwnMine(bot))
}
let lastPillar = null
let towerWhy = null // (why the last towerUp did not rise: the builder says it)
async function towerUp (bot, { allowZones = [], onPlaced = null, builder = false, item = null, protectedOk = false, comesDown = false } = {}) {
  // (item: the block to put under us instead of filler - the escape's tower through an unplaced cell of the build puts that
  //  cell's own block, the builder's placing from below; move.escapeUp)
  const filler = item ? inv.items(bot).find(i => i.name === item) : inv.items(bot).find(i => require('./build').FILLER_ITEMS.test(i.name)) // (THE scaffold list)
  towerWhy = null
  if (!filler) { towerWhy = 'no filler in the pack'; return false }
  // (the column read off a body STANDING: read mid-air, the cell the block goes in is the wrong one - landed first, a
  //  deadline on the attempt; audit 2026-10-06, a scaffold column left with gaps)
  await landed(bot, 800)
  const y0 = Math.floor(bot.entity.position.y + 0.01)
  const above = world.at(bot, bot.entity.position.x, y0 + 2, bot.entity.position.z)
  if (!above || !world.isAirish(above)) { towerWhy = `no head room - ${above ? above.name : 'unloaded'} at y${y0 + 2}`; return false }
  // THE COLUMN we stand on, taken before the jump, and the body centred on it first, crouched (a crouch never walks off an
  // edge): jumped from 0.3 off a column's edge beside a pit, the place went to the column the body had drifted over -
  // air - and it came down ten blocks, hp 20 -> 12, felling an orchard tree (2026-09-28)
  const x0 = Math.floor(bot.entity.position.x); const z0 = Math.floor(bot.entity.position.z)
  try { bot.pathfinder.setGoal(null) } catch {} // (the tower owns the body now: a planner's left-over goal kept the body moving)
  const off = () => Math.hypot(bot.entity.position.x - (x0 + 0.5), bot.entity.position.z - (z0 + 0.5))
  try {
    await bot.equip(filler, 'hand')
    if (off() > 0.2) {
      bot.setControlState('sneak', true)
      const t1 = Date.now()
      while (off() > 0.2 && Date.now() - t1 < 1500) {
        const p = bot.entity.position
        await bot.look(Math.atan2(-((x0 + 0.5) - p.x), -((z0 + 0.5) - p.z)), 0, true)
        // (a nudge that eases off near the centre: held on to 0.2 it overshot and left the body moving for the jump)
        bot.setControlState('forward', off() >= 0.25)
        await move.sleep(50)
      }
      bot.setControlState('forward', false); bot.setControlState('sneak', false)
      if (off() > 0.3 || Math.floor(bot.entity.position.x) !== x0 || Math.floor(bot.entity.position.z) !== z0) { towerWhy = 'could not centre on the column'; return false } // (could not centre: no jump)
    }
    // (still before the jump - the real protection: 0.04 a tick across is ~0.3 of a block by the apex, over a column's
    //  edge from a start 0.2 off; settled, a straight-up jump comes down where it left - audit 2026-09-28)
    for (let k = 0; k < 10 && Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) >= 0.01; k++) await bot.waitForTicks(1)
    // (still moving after the wait: no jump at all - the wait running out and jumping anyway drifted it into the same pit
    //  a second time, 2026-09-28 04:51)
    if (Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) >= 0.01) { towerWhy = 'still moving - no jump'; return false }
    // (the cell the block goes into - the column's own, at y0 - is checked before the jump: between the jump's apex and the
    //  place no time is to spare)
    const cellB = world.at(bot, x0, y0, z0); const zn = move.inZone({ x: x0, y: y0, z: z0 })
    // (SURVIVAL'S TOWER - protectedOk - may put its filler into a cell of the build still unbuilt: the climb out of a pocket
    //  sealed in the castle's roof rose from an unbuilt jukebox cell (none in stock), and "no tower - a cell of the build"
    //  kept the bot there; 2026-11-15 03:31. Litter till it comes down (below), and the builder reads the cell undone, digs
    //  the filler and places its block. Only a job's cell, open - never a hole's last face or a placed block's cell)
    const unbuiltCell = () => { try { const jb = require('./build').getJob(); const c = jb && jb.index && jb.index.get(`${x0},${y0},${z0}`); return !!c && !c.clear && !!cellB && world.isAirish(cellB) && !require('./build').holeFaceAt({ x: x0, y: y0, z: z0 }) } catch { return false } }
    if (!builder && cellB && move.isProtected(cellB, 'fill') && !(protectedOk && unbuiltCell())) { log('gather', `no tower at ${x0},${y0},${z0} - a cell of the build`); return false }
    // (the builder's towers never in the finished build's walking space - its stairs, ladders, corridors: designwalk.js; an
    //  escape's tower is survival's - and only then: protectedOk, move's climb-out when escapeUrgent and the surfacing climb;
    //  every other tower - a calm escape, the forager's, the litter climb - is refused it; audit 2026-10-07)
    // (comesDown: the builder's way - taken back before it leaves, never left standing in that space; build.wayFor)
    if ((builder && !comesDown) || (!builder && !protectedOk)) { let wp = false; try { wp = require('./build').walkProtected({ x: x0, y: y0, z: z0 }) } catch {} if (wp) { towerWhy = 'the castle\'s own walking space'; return false } }
    if (zn && !allowZones.includes('*') && !allowZones.includes(zn.label)) { log('gather', `no tower at ${x0},${y0},${z0} - inside the ${zn.label}`); return false }
    // (A BLOCK THAT IS USED WHEN CLICKED under the column - a trapdoor, a door, a chest (act.USE_REF_RE, the placing's own
    //  list): the tower's click on it from a body standing USES it, vanilla's use before place - the castle roof's finished
    //  trapdoor floor under a sealed pocket swung open at the first tower jump and the body dropped through it, 2026-11-15
    //  03:49:35; audit F28-5. Sneaking, the block goes in on it: the crouch down and held before the jump (act.sneakDown -
    //  the server's word, two ticks), let go after the place)
    const usedOnClick = (() => { try { const bl = bot.blockAt(new Vec3(x0, y0 - 1, z0)); return !!bl && act.USE_REF_RE.test(bl.name) } catch { return false } })()
    if (usedOnClick && !await act.sneakDown(bot)) { bot.setControlState('sneak', false); towerWhy = 'could not crouch for a place on a block that opens when clicked'; return false }
    await bot.look(bot.entity.yaw, -Math.PI / 2, true)
    bot.setControlState('jump', true)
    // THE PLACE GOES IN ON THE WAY UP, the tick the feet clear the cell: the server refuses a block into a cell the body is
    // still in, and a jump is above it ~6 ticks (y+1.0 at tick 3, apex 1.25, back through 1.0 at tick 8). Waited for on a
    // 30ms poll to y+1.05 and placed through an unforced look (a tick more), the packet went in falling - 67 of 95 tower
    // failures were "refused, the block is still air" from a jump that peaked at y+1.17 (2026-10-04)
    const g0 = bot.entity.onGround; let yMax = bot.entity.position.y
    const t0 = Date.now()
    while (bot.entity.position.y <= y0 + 1.0 && Date.now() - t0 < 800) { await bot.waitForTicks(1); yMax = Math.max(yMax, bot.entity.position.y) }
    const yAt = bot.entity.position.y; const vyAt = bot.entity.velocity.y
    bot.setControlState('jump', false) // (take-off is past; held through the place's reply it jumped again off the new block)
    // (drifted off the column mid-jump: no place onto a column it is not over - a backstop only: a body whose centre is
    //  past the edge comes down in the next column whatever we do; the settle above is what keeps it over its own)
    if (Math.floor(bot.entity.position.x) !== x0 || Math.floor(bot.entity.position.z) !== z0) { if (usedOnClick) bot.setControlState('sneak', false); towerWhy = 'drifted off the column in the jump'; await move.sleep(300); return false }
    const below = bot.blockAt(new Vec3(x0, y0 - 1, z0))
    let placeErr = null
    // (forceLook: the look straight down is already set - an unforced look waits a tick for the server, a tick of the fall)
    if (below && yAt > y0 + 1.0) await bot._placeBlockWithOptions(below, new Vec3(0, 1, 0), { swingArm: 'right', forceLook: true }).catch(e => { placeErr = e && e.message })
    else if (below) placeErr = 'the jump never cleared the cell'
    if (usedOnClick) bot.setControlState('sneak', false)
    const jumpNote = `jump: onGround ${g0}, placed at y${yAt.toFixed(2)} vy ${vyAt.toFixed(2)}, peak y${yMax.toFixed(2)} in ${Date.now() - t0}ms`
    // LANDED, then read: "up" is a body STANDING a block up (act.grounded), never one still in the jump - read at a fixed
    // 300ms, the jump's apex (y0+1.2) passed for a tower whose block never went in, and a felling counted a pillar block
    // that was air: "not over my pillar ... (air under me)" at the top of a mega spruce, 2026-10-06 21:17
    await move.sleep(150)
    { const tl = Date.now(); while (!act.grounded(bot) && Date.now() - tl < 1200) await move.sleep(50) }
    // (every tower block but the builder's is litter until it comes down: the one ledger - litter.js. Read AFTER the
    //  settle, and a body standing a block up counts as the block's word: read straight after placeBlock - which can
    //  settle before the server's update lands - the ledger lost 3 of 9 orchard pillar blocks, and nothing took them
    //  down: the trunk cells filled with cobblestone and the spots were dropped, 2026-09-28)
    const up = act.grounded(bot) && Math.floor(bot.entity.position.y + 0.01) >= y0 + 1
    { const nb = world.at(bot, x0, y0, z0); if (up || (nb && world.isSolid(nb))) { lastPillar = { x: x0, y: y0, z: z0 }; if (onPlaced) onPlaced(lastPillar); if (!builder && !inMineShaft(bot, lastPillar)) require('./litter').note(bot, lastPillar, filler.name) } }
    if (!up) towerWhy = `the block did not go in (under me ${below ? below.name : '?'} at y${y0 - 1}, cell y${y0} ${(world.at(bot, x0, y0, z0) || {}).name || '?'}${placeErr ? ', ' + placeErr : ''}; feet y${bot.entity.position.y.toFixed(2)}; ${jumpNote})`
    return up
  } catch (e) { towerWhy = `threw: ${e && e.message}`; bot.setControlState('jump', false); bot.setControlState('forward', false); bot.setControlState('sneak', false); return false }
}

// ---- surface blocks and exposed ores ------------------------------------------------------
// THE rule for a block worth going to - the scan here, the far look, the explore's "found some" test and the survey
// all use it. With the explore on a looser rule (any sand in sight: the waterline, buried) every leg ended at once on
// sand this scan refuses, and "no reachable sand around" left the glass panes - and the house - waiting (2026-09-23).
// THE HOME GROUNDS: the safehouse, its furnace bank (rings out to 12 from the room) and the farm by it - the surface
// there is the base, not a quarry. The nearest dirt to a bot at home is its own yard: scaffold dirt and the farm's own
// hole-filling were dug from beside the farm until a pit 12 x 10 and 7 deep lay against the plot, the terrace and the
// furnace bank gone into it (2026-09-24). Underground (a mine under the yard) is not the surface.
function onGrounds (p) {
  const home = mem.get().home
  if (!home || p.y < home.y - 6) return false
  const hp = mem.get().hutPlan
  const i = hp && hp.interior ? hp.interior : { x1: home.x - 2, x2: home.x + 2, z1: home.z - 2, z2: home.z + 2 }
  const R = 2 * require('./hut').BANK_RINGS + 1 // the furnace bank's last ring and a step past it
  if (p.x >= i.x1 - R && p.x <= i.x2 + R && p.z >= i.z1 - R && p.z <= i.z2 + R) return true
  const f = mem.get().farm
  const a = f && require('./farm').area ? require('./farm').area(f) : null
  return !!a && p.x >= a.x1 - 2 && p.x <= a.x2 + 2 && p.z >= a.z1 - 2 && p.z <= a.z2 + 2
}

function takeable (bot, b) {
  // (the moss bed's middle stays: the seed of the next time - with the meal out, the moss trip's own scan finds it, the nearest there is; audit)
  if (b.name === 'moss_block') { const g = require('./memory').get().mossGarden; if (g && g.x === b.position.x && g.y === b.position.y && g.z === b.position.z) return false }
  return outOfZones(b) && !onGrounds(b.position) && world.hasAirNeighbour(bot, b.position) &&
    (!/^(dirt|grass_block|sand|gravel)$/.test(b.name) || (world.isAirish(world.at(bot, b.position.x, b.position.y + 1, b.position.z)) && !world.lavaNear(bot, b.position, 2))) &&
    // (sand, gravel and clay live beside water: for them the rule is dry standing ground, not dry neighbours)
    // (no block with water beside or over it - sand included: a sand pit dug under the water line at the river filled
    //  with falling water and the bot drowned in it, 2026-09-23; clay has its own skill)
    // (refined: water beside it at its own level is only the shore - taking the beach's top layer leaves a puddle;
    //  water over it or beside it a level up is what pours into the hole. The strict rule left no sand on any beach)
    !world.waterNear(bot, b.position, 1, 1, 1) && !world.isWaterBlock(world.at(bot, b.position.x, b.position.y + 1, b.position.z)) &&
    (!world.waterNear(bot, b.position, 1, 0, 0) || /^(sand|gravel|red_sand)$/.test(b.name)) && !world.lavaNear(bot, b.position, 1) && standableNear(bot, b.position)
}

// What a player notices on the way: sand, gravel and clay in view, remembered where it can be taken (the gather's own
// rules), so a later need walks straight there instead of searching. 150 blocks of forest round the Nordic site had
// no sand while the trek there had passed beaches (2026-09-23). Called after each travel leg; runs in the background,
// in slices, one survey at a time.
// ---- the lie of the land: which biomes lie where ----------------------------------------------------------
// A wood the build needs exactly grows only in its own country: no ring round a savanna home ever finds spruce, and a
// castle waited on 535 spruce logs with none on record (2026-09-27). The survey notes the biomes of the chunks in view as
// it walks - the client holds them, as a player sees the land change - and a chop with none of its species in sight or
// memory heads for the nearest country it grows in.
const SPECIES_BIOMES = {
  spruce: /^(taiga|snowy_taiga|old_growth_pine_taiga|old_growth_spruce_taiga|grove|windswept_forest|windswept_hills|snowy_plains)$/,
  birch: /^(birch_forest|old_growth_birch_forest|forest|meadow)$/,
  jungle: /^(jungle|sparse_jungle|bamboo_jungle)$/,
  acacia: /^(savanna|savanna_plateau|windswept_savanna)$/,
  dark_oak: /^dark_forest$/,
  cherry: /^cherry_grove$/,
  mangrove: /^mangrove_swamp$/,
  pale_oak: /^pale_garden$/
}
const CHOP_TICKS = 2400 // (two minutes at the trees: a trip's worth)
// THE DAYLIGHT A FAR WOOD'S TRIP TAKES, there, chopped and home with the margin - one sum for the chop's own refusal and the director's choice of the trip
// (tripFitsDay): with a minute's work there and two here, a grove 400b off was chosen and then "too far today", and went out as an expedition with its nights; audit
function chopTrip (me, at, home) { const back = world.walkTicks(at, home); return world.walkTicks(me, at) + back + CHOP_TICKS + world.homeMargin(back) }
// (asked of trees on record past sight, of a species with a country of its own - the chop's own test)
function chopAsks (raw, me, at) { return !!SPECIES_BIOMES[raw.replace(/_log$/, '')] && world.dist2(at, me) > 40 }
const BIOME_SPOTS = 8 // per biome: the nearest to home kept
let biomesAt = null
// the biome at the ground every 32 blocks out to sight (loaded columns only): [[name, Vec3 over the ground]]
// (low: from a cliff top too - the ground scan ends 16 under the feet, and the sea below the cliff was no sample at all; audit)
function sampleBiomes (bot, { low = false } = {}) {
  const me = bot.entity.position
  const reg = bot.registry; const R = Math.min(world.sightReach(bot) || 96, 192)
  const seen = []
  for (let dx = -R; dx <= R; dx += 32) {
    for (let dz = -R; dz <= R; dz += 32) {
      const x = Math.floor(me.x) + dx; const z = Math.floor(me.z) + dz
      if (!bot.world.getColumnAt(new Vec3(x, 0, z))) continue // (not loaded: getBiome answers 0, a real biome's id)
      // (at the ground, where the trees are: at the bot's height a hill's column is rock, and 3D biomes there are caves)
      let gy = world.groundY(bot, x, z, Math.floor(me.y) + 48)
      if (gy == null && low) gy = world.groundY(bot, x, z, Math.floor(me.y) - 16)
      if (gy == null) continue
      const p = new Vec3(x, gy + 1, z)
      const b = reg.biomes && reg.biomes[bot.world.getBiome(p)]
      if (b && b.name) seen.push([b.name.replace(/^minecraft:/, ''), p])
    }
  }
  return seen
}
function noteBiomes (bot) {
  const me = bot.entity.position
  if (me.y < 55 || (biomesAt && world.dist2(biomesAt, me) < 48)) return // (underground: cave biomes; unmoved: nothing new)
  biomesAt = { x: me.x, z: me.z }
  const seen = sampleBiomes(bot)
  const has = mem.get().biomes || {}; const home = mem.get().home
  // (new to the list, and one a full list would keep - else it goes straight out again, and the whole memory file is
  //  written on the event loop for nothing, every leg of a long walk)
  const keeps = (list, p) => list.length < BIOME_SPOTS || spreadEvict(list.concat([p]), home) !== list.length
  { const had = new Set(mem.get().landSeen || []); const add = [...new Set(seen.map(([, p]) => seenCell(p.x, p.z)))].filter(c => !had.has(c)); if (add.length) mem.update(m => { m.landSeen = (m.landSeen || []).concat(add) }) }
  // (AND WHAT LAND EACH CELL IS, one name a cell - the lists below keep eight spots a biome, and a search for a desert had 32 warm ones to set out from of all
  //  the warm country ever walked: countryLead. [name, x, z] of the sample nearest the cell's middle: the middle itself can lie in the sea or a river, and a lead that
  //  is not reached three times ends the whole expedition; audit)
  { const kinds = mem.get().landKinds || {}; const add = {}; const off = p => { const m = SEEN_CELL; const f = v => ((v % m) + m) % m - m / 2; return Math.hypot(f(p.x), f(p.z)) }
    for (const [n, p] of seen) { const c = seenCell(p.x, p.z); if (kinds[c] || climate.NO_CLIMATE.test(n)) continue; const o = off(p); if (!add[c] || o < add[c].o) add[c] = { o, v: [n, p.x, p.z] } }
    if (Object.keys(add).length) mem.update(m => { m.landKinds = m.landKinds || {}; for (const c in add) m.landKinds[c] = add[c].v }) }
  // (and the bare rock and the stony shores, no climate's but the lie of the land's own signs - climate.js: one a cell too, the lists below keep eight of each)
  { const had = mem.get().landSigns || {}; const add = {}; for (const [n, p] of seen) { const c = seenCell(p.x, p.z); if (!had[c] && !add[c] && climate.NO_CLIMATE.test(n) && climate.tellsLie(n)) add[c] = [n, p.x, p.z] }
    if (Object.keys(add).length) mem.update(m => { m.landSigns = Object.assign(m.landSigns || {}, add) }) }
  const fresh = seen.filter(([n, p]) => { const list = has[n] || []; return !list.some(q => world.dist2(q, p) < 96) && keeps(list, p) })
  if (!fresh.length) return
  const before = new Set(Object.keys(has).filter(n => has[n].length)) // (names, now: `has` IS the list the update grows)
  const added = new Set()
  mem.update(m => {
    m.biomes = m.biomes || {}
    for (const [n, p] of fresh) {
      const list = m.biomes[n] || (m.biomes[n] = [])
      if (list.some(q => world.dist2(q, p) < 96)) continue
      list.push({ x: p.x, z: p.z }); added.add(n)
      if (list.length > BIOME_SPOTS) list.splice(spreadEvict(list, m.home), 1)
    }
  })
  const novel = [...added].filter(n => !before.has(n))
  if (novel.length) log('gather', `new country in view: ${novel.join(', ')}`)
}
function lookRound (bot) { biomesAt = null; noteBiomes(bot) } // (where a lead ends: the view from here, now)
// A full biome list keeps a SPREAD, not the nearest: the spot nearest home stays (speciesLand walks to it), and the one
// crowding its neighbours closest goes - the list holding only the nearest eight refused every sighting further out, and
// the climate leads (which walk to the frontier) could never step past a few hundred blocks (audit 2026-09-28)
function spreadEvict (list, home) {
  let keep = -1
  if (home) list.forEach((q, i) => { if (keep < 0 || world.dist2(q, home) < world.dist2(list[keep], home)) keep = i })
  let worst = -1; let worstD = Infinity
  list.forEach((q, i) => {
    if (i === keep) return
    let nn = Infinity; list.forEach((r, j) => { if (j !== i) nn = Math.min(nn, world.dist2(q, r)) })
    if (nn < worstD || (nn === worstD && i > worst)) { worst = i; worstD = nn }
  })
  return worst
}
// The nearest remembered land a species grows in, from `from` (null: none known, or the species grows anywhere - oak)
function speciesLand (itemName, from) {
  const re = SPECIES_BIOMES[String(itemName).replace(/_(log|wood)$/, '')]
  if (!re) return null
  let best = null
  for (const [n, list] of Object.entries(mem.get().biomes || {})) {
    if (!re.test(n)) continue
    for (const q of list) { const d = world.dist2(q, from); if (!best || d < best.d) best = { x: q.x, z: q.z, biome: n, d } }
  }
  return best
}
// None of its country on record: the land nearest its CLIMATE. The world lays biomes out by temperature - taiga borders
// the cool forests, not a jungle - so the coolest land seen is the way towards spruce, and a trip there sees 160b further
// on; each one a step down the gradient till the country itself is in view. Water's biomes (rivers, shores, the sea)
// carry no climate of their own; a spot once walked to is not a lead again (2026-09-28: the home is jungle and savanna
// for 430b round, the one cool land a birch forest 410b west)
// (peaks and slopes neither: bare rock and snow, a climb not a walk - frozen peaks would outrank every forest by
//  temperature and send the bot up a cliff; audit 2026-09-28)
const NO_CLIMATE = /river|ocean|beach|shore|swamp|peaks|slopes|caves|deep_dark/ // (caves: a cave mouth in the sample - lush caves would outrank the birch forests; 2026-09-28)
function climateLead (bot, itemName, from) {
  const re = SPECIES_BIOMES[String(itemName).replace(/_(log|wood)$/, '')]
  const byName = (bot.registry && bot.registry.biomesByName) || {}
  const temp = n => { const b = byName[n] || byName['minecraft:' + n]; return b && typeof b.temperature === 'number' ? b.temperature : null }
  if (!re) return null
  const own = Object.keys(byName).map(n => n.replace(/^minecraft:/, '')).filter(n => re.test(n)).map(temp).filter(t => t != null)
  if (!own.length) return null
  const target = own.reduce((a, b) => a + b, 0) / own.length
  const walked = mem.get().climateLeads || []
  // (ties - every spot of one forest scores alike - go to the frontier, furthest from home: the nearest won a random walk
  //  among equals, not a descent; and one inside what the survey already sees opens nothing new - audit 2026-09-28)
  const home = mem.get().home || from; const seen = Math.min(world.sightReach(bot) || 96, 192)
  let best = null
  for (const [n, list] of Object.entries(mem.get().biomes || {})) {
    const t = temp(n); if (t == null || NO_CLIMATE.test(n)) continue
    const score = Math.abs(t - target)
    for (const q of list) {
      if (walked.some(w => world.dist2(w, q) < 96)) continue
      const d = world.dist2(q, from); if (d < seen) continue
      const out = world.dist2(q, home)
      if (!best || score < best.score - 1e-9 || (Math.abs(score - best.score) < 1e-9 && out > best.out)) best = { x: q.x, z: q.z, biome: n, d, out, score }
    }
  }
  return best
}
// COUNTRY NEVER SEEN, for whatever grows in it: where, by the lands seen, its climate is likeliest to lie (climate.js), by the walk there and home; what a
// lead is worth is what comes into view from it. WHAT HAS BEEN SEEN is kept by 128-block cells (landSeen: noteBiomes) - the lists by biome keep
// eight spots each and forget the rest. From before it was kept: those spots, the searches' trails, the noted sources, the ground round home
const SEEN_CELL = 128
const seenCell = (x, z) => `${Math.floor(x / SEEN_CELL)},${Math.floor(z / SEEN_CELL)}`
// (every cell known, by its key: seen, noted, searched, the ground round home)
function landKnown (home) {
  const m = mem.get(); const seen = new Set(m.landSeen || []); const round = p => { for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) seen.add(seenCell(p.x + i * SEEN_CELL, p.z + j * SEEN_CELL)) }
  for (const l of Object.values(m.biomes || {})) for (const p of l) seen.add(seenCell(p.x, p.z))
  for (const l of Object.values(m.resources || {})) if (Array.isArray(l)) for (const p of l) if (p && p.x != null) seen.add(seenCell(p.x, p.z))
  for (const l of Object.values(m.exploreTrail || {})) for (const p of l) round(p)
  ;(m.climateLeads || []).forEach(round); for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) round({ x: home.x + i * SEEN_CELL, z: home.z + j * SEEN_CELL })
  return seen
}
// (THE CELLS THAT WOULD COME INTO VIEW AT q, the 192 a look round takes in: asked 256 off, a coast stood on the day before was "open" three ways still, and the
//  search set out for it again, 1233 blocks, 2026-12-24 03:14)
function opensAt (q, seen) {
  let open = 0
  for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) { const x = (Math.floor(q.x / SEEN_CELL) + i + 0.5) * SEEN_CELL; const z = (Math.floor(q.z / SEEN_CELL) + j + 0.5) * SEEN_CELL; if (Math.hypot(x - q.x, z - q.z) <= 1.5 * SEEN_CELL && !seen.has(seenCell(x, z))) open++ }
  return open
}
function leadOpens (q) { return opensAt(q, landKnown(mem.get().home || q)) }
// (LOOK_TICKS: a search's own time beside its walk - without it the least chance next door outranked a better one a day off)
const LOOK_TICKS = 9600
function countryLead (bot, re, from, not = [], reach = Infinity) {
  const m = mem.get(); const home = m.home || from
  const names = Object.keys((bot.registry && bot.registry.biomesByName) || {}).map(n => n.replace(/^minecraft:/, ''))
  const own = climate.wants(names.filter(n => re.test(n))); if (!own.length) return null
  const seen = landKnown(home); const past = (m.climateLeads || []).concat(not)
  const lands = Object.values(m.landKinds || {}); for (const [n, l] of Object.entries(m.biomes || {})) for (const p of l) lands.push([n, p.x, p.z])
  const lie = own.some(o => o.lie) ? climate.lieField(lands.concat(Object.values(m.landSigns || {}))) : null
  const at = climate.fieldOf(lands); const G = climate.GRID; const R = Math.ceil(Math.min(reach / world.walkTicks({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }), 6000) / G); const hx = Math.round(home.x / G); const hz = Math.round(home.z / G)
  let best = null
  for (let i = -R; i <= R; i++) {
    for (let j = -R; j <= R; j++) {
      const q = { x: (hx + i) * G, y: from.y, z: (hz + j) * G }; const back = world.walkTicks(q, home)
      if (back > reach || past.some(w => world.dist2(w, q) < 2 * SEEN_CELL)) continue
      const open = opensAt(q, seen); if (!open) continue // (all round it seen already: nothing comes into view there)
      const walk = world.walkTicks(from, q) + back + LOOK_TICKS; let p = 0
      for (const o of own) {
        const c = climate.chance(at, q.x, q.z, o.bands)
        if (c <= p || (best && walk / (c * open + 1e-6) >= best.rank)) continue // (the lie only lowers it: not asked where the climate alone has lost)
        p = Math.max(p, o.lie ? c * climate.lieChance(lie, q.x, q.z, o.lie) : c)
      }
      const rank = walk / (p * open + 1e-6)
      if (!best || rank < best.rank) best = { x: q.x, y: from.y, z: q.z, biome: 'unseen country', d: world.dist2(q, from), back, open, chance: p, rank, lead: true, overnight: true }
    }
  }
  return best
}
// (is all the country a day's search round home looks at - explore's widest ring - on record as seen? In a new place it is not, and what grows in a land not met yet may stand just past the hill; audit 348)
const HOME_LOOK = 160
function homeCountrySeen () {
  const home = mem.get().home; if (!home) return false
  // (what was really seen: landKnown counts the ground round home as known, for a lead's worth)
  const m = mem.get(); const seen = new Set(m.landSeen || []); for (const l of Object.values(m.biomes || {})) for (const p of l) seen.add(seenCell(p.x, p.z))
  for (let x = home.x - HOME_LOOK; x <= home.x + HOME_LOOK; x += SEEN_CELL / 2) for (let z = home.z - HOME_LOOK; z <= home.z + HOME_LOOK; z += SEEN_CELL / 2) if (!seen.has(seenCell(x, z))) return false
  return true
}
function walkedLead (spot) { mem.update(m => { (m.climateLeads = m.climateLeads || []).push({ x: spot.x, z: spot.z }); if (m.climateLeads.length > 32) m.climateLeads.shift() }) }
function forgetLand (spot) {
  mem.update(m => { for (const list of Object.values(m.biomes || {})) { const i = list.findIndex(q => q.x === spot.x && q.z === spot.z); if (i >= 0) list.splice(i, 1) } })
}

const SURVEY = [
  { kind: 'sand', re: /^sand$/, ok: (bot, b) => takeable(bot, b) },
  { kind: 'gravel', re: /^gravel$/, ok: (bot, b) => takeable(bot, b) },
  { kind: 'clay', re: /^clay$/, ok: (bot, b) => require('./clay').claySought(bot, b.position) },
  // woods, by species (noted under the log's own name): a forest 150 blocks past the site was never looked at while
  // the searches round home found nothing (2026-09-24)
  { kind: null, re: /^(oak|spruce|birch|jungle|acacia|cherry|dark_oak|mangrove|pale_oak)_log$/, names: 9, ok: (bot, b) => wildTree(bot, b) },
  // lava a bucket can be filled at safely, seen on any trip: the fuel trip only looked when it had a bucket in hand, so a
  // pool passed on the way to clay or iron was never on record (2026-09-28). The forager's own tests - a still source, a
  // safe stand beside it; the sky column first, one read that turns a cave lake away before the stand tests (audit)
  { kind: 'lava_pool', re: /^lava$/, ok: (bot, b) => { const f = require('./forage'); return world.openSky(bot, { x: b.position.x, y: b.position.y + 1, z: b.position.z }) && f.lavaSource(bot, b) && f.lavaStands(bot, b).length > 0 } },
  // open water a bucket is filled at - still, under the sky, out of every zone (never the farm's): lakes and rivers noted
  // in passing, so a fill from the mine's mouth has somewhere to go (audit 2026-09-29)
  { kind: 'open_water', re: /^water$/, ok: (bot, b) => { let lv = 0; try { lv = Number(b.getProperties().level || 0) } catch {} return lv === 0 && outOfZones(b) && world.isAirish(world.at(bot, b.position.x, b.position.y + 1, b.position.z)) && world.openSky(bot, { x: b.position.x, y: b.position.y + 1, z: b.position.z }) } }
]
let surveying = false
function survey (bot) {
  if (surveying || !bot.entity) return
  surveying = true
  const run = async () => {
    try { noteBiomes(bot) } catch {}
    const notes = []
    for (const s of SURVEY) {
      // the nearest of EACH kind the pattern covers (woods by species): one hit a scan noted only whichever tree stood
      // nearest - a whole trek past spruce and dark oak put neither on record (2026-09-27). Judged in the scan, and only a
      // block NEARER than the best of its name so far (the nearest 60 logs of a one-species forest hid every other species
      // behind it, each judged a natural tree first - audit, 2026-09-27). "The first of a name in section order" was not the
      // nearest (audit R16, 2026-09-27): the nearest per name is read off the scan's distance order.
      const me = bot.entity.position.floored()
      const best = new Map()
      const d2 = p => (p.x - me.x) ** 2 + (p.y - me.y) ** 2 + (p.z - me.z) ** 2
      const nearer = x => { const d = d2(x.position); if (best.has(x.name) && d >= best.get(x.name)) return false; if (!s.ok(bot, x)) return false; best.set(x.name, d); return true }
      const hits = await world.scanBlocks(bot, s.re, { maxDistance: 48, count: 16 * (s.names || 1), filter: nearer })
      const had = new Set()
      for (const b of hits) if (!had.has(b.name)) { had.add(b.name); notes.push([s.kind || b.name, b.position]) }
    }
    // a source searched out round home (forage: acacia leaves, a bee nest full of honey, still water by a shore) seen on
    // the way opens again - the survey looks for exactly those, so it costs nothing while nothing is searched out
    const f = require('./forage'); const w = f.watch(bot)
    f.sightMobs(bot)
    if (w) {
      // (one of each kind noted, or a meadow's grass is every hit and the cactus behind it none)
      const kinds = new Map()
      const hits = await world.scanBlocks(bot, w.re, { maxDistance: 48, count: 32, filter: x => {
        if (!w.open(x, kinds) || !outOfZones(x)) return false // (a kind noted already asks nothing more of its thousand tufts; audit)
        for (const k of w.noted(bot, x, kinds)) kinds.set(k, x.position)
        return w.sighted(bot, x).length > 0
      } })
      // (a searched-out class or nest seen again: noted under the name its trip and its price read, too - open again with no spot known, it
      //  was searched for blind; audit)
      for (const b of hits) { const s = w.sighted(bot, b); notes.push([b.name, b.position]); for (const r of s) if (f.spotKey(r) !== b.name && f.knownReach(r) > 200) notes.push([f.spotKey(r), b.position]); f.seen(s) }
      for (const [k, p] of kinds) { notes.push([k, p]); log('gather', `${k} seen at ${move.fmt(p)} - the build is short of it: noted`) }
    }
    noteResources(notes)
  }
  run().catch(() => {}).finally(() => { surveying = false })
}

async function mine (bot, itemName, g, n, ctx = {}) {
  const target = inv.count(bot, itemName) + n
  // big stone/ore orders go underground
  if ((itemName === 'cobblestone' && n > 24) || g.ore) {
    const r = await mining().mineFor(bot, itemName, target, ctx)
    if (r || !g.ore || g.web) return inv.count(bot, itemName) >= target || r // (webs: the mine's trip or nothing - no surface scan for them)
  }
  let emptyScans = 0
  const t0 = Date.now()
  const refused = new Set() // blocks that would not dig this call: never the same one twice
  const triedKnown = new Set() // remembered spots walked to this call
  let atKnown = null // the remembered spot we just walked to: nothing takeable there now means forget it
  while (inv.count(bot, itemName) < target) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (ctx.shouldStop && ctx.shouldStop()) return false
    if (Date.now() - t0 > 15 * 60000) return false
    await reflex.waitClear()
    if (inv.freeSlots(bot) <= 1) await base().makeRoom(bot, 3)
    const me = bot.entity.position
    const cands = await world.scanBlocks(bot, g.blocks, {
      maxDistance: 40,
      // loose ground is mostly buried: the nearest 30 dirt blocks were all underground and the surface never
      // came up - look at more of them
      count: /^(dirt|sand|gravel|clay_ball)$/.test(itemName) ? 160 : 30,
      // (surface blocks at or above our feet: digging down into pits found a lava pocket under the castle)
      // (loose ground blocks only with their top open to the sky-side air - the surface, not the bottom of a pit -
      //  and no lava within 2: a pit dug toward a lava pocket killed the bot. Judged by the block, never by our
      //  own height: standing on the castle wall the old rule rejected every dirt block on the ground)
      filter: b => takeable(bot, b) && Math.abs(b.position.y - me.y) < 20
    })
    if (!cands.length) {
      log('gather', `no exposed ${itemName} within reach of standable ground nearby`)
      if (atKnown) { forgetResource(itemName, atKnown); log('gather', `the ${itemName} remembered at ${move.fmt(atKnown)} is gone - forgotten`); atKnown = null }
      if (itemName === 'cobblestone' || g.ore) return mining().mineFor(bot, itemName, target, ctx)
      // (the far and the remembered ones on the near scan's own level rule: 20 above or below at most. Deeper is under the
      //  ground - a walk to it is the planner's shaft straight down (see craft.GATHER's deepslate); a pickaxe's block there
      //  is the mine's, anything else is left)
      const level = p => Math.abs(p.y - me.y) < 20
      // some further out (explore stops as soon as any is in sight, the scan above only looks 40 blocks):
      // walk over to the nearest and look again from there
      const far = (await world.scanBlocks(bot, g.blocks, { maxDistance: 128, count: 12, filter: b => takeable(bot, b) && level(b.position) }))
        .sort((a, b) => world.dist3(a.position, me) - world.dist3(b.position, me))[0]
      if (far && world.dist3(far.position, me) > 30 && emptyScans < 3) {
        emptyScans++
        log('gather', `${itemName} at ${move.fmt(far.position)} - going there`)
        await move.travel(bot, far.position, { range: 6, shouldStop: ctx.shouldStop, label: 'to ' + itemName })
        continue
      }
      // some seen before (dug here, or noticed on a walk): go back to it
      const known = knownResource(itemName, me, { filter: level, maxFromHome: require('./forage').knownReach(itemName) }) // (moss, snow: as far as its trip is priced; the rest 200)
      if (!known && g.tool === 'pickaxe') { const deep = knownResource(itemName, me); if (deep) { log('gather', `${itemName} known only underground (${move.fmt(deep)}) - the mine's way down, never a shaft`); return mining().mineFor(bot, itemName, target, ctx) } }
      if (known && !triedKnown.has(`${known.x},${known.z}`)) {
        triedKnown.add(`${known.x},${known.z}`)
        log('gather', `${itemName} remembered at ${move.fmt(known)} (${Math.round(world.dist2(known, me))}b) - going there`)
        await move.travel(bot, known, { range: 6, shouldStop: ctx.shouldStop, label: 'to ' + itemName })
        atKnown = known
        continue
      }
      // (ctx.here - AN EXPEDITION AT THE PATCH: explore's rings lie round HOME, days off; from here they walked the body half the way back with the trip
      //  still "out", and the next dawn sent it to the patch again. Nothing takeable here: the spot is off the record, whatever the reason; audit)
      if (ctx.here) {
        const at = knownResource(itemName, me, { maxFromHome: Infinity, filter: p => world.dist2(p, me) < 32 })
        if (at) { forgetResource(itemName, at); log('gather', `${itemName} remembered at ${move.fmt(at)}: none to be taken from the ground here (y${Math.floor(me.y)})${level(at) ? '' : ' - too far under or over it'} - forgotten`) }
        return false
      }
      if (++emptyScans > 4) { log('gather', `no reachable ${itemName} around`); return false }
      // sand and gravel lie where water meets land (beaches, river banks): a player walks to the shore to look, not in
      // rings - 150 blocks of forest round the Nordic site had none, the rings never reached the coast (2026-09-23)
      if (/^(sand|gravel)$/.test(itemName) && await toShore(bot, itemName, ctx)) continue
      await explore(bot, b => g.blocks.test(b.name), { shouldStop: ctx.shouldStop, label: itemName, accept: b => takeable(bot, b) })
      continue
    }
    emptyScans = 0
    atKnown = null
    const b = cands.find(c => !refused.has(`${c.position.x},${c.position.y},${c.position.z}`))
    if (!b) { log('gather', `every ${itemName} in reach refused to dig`); return false }
    noteResource(itemName, b.position)
    if (!inv.canHarvest(bot, b)) { log('gather', `can't harvest ${b.name} with my tools`); return false }
    const ok = await act.dig(bot, b.position, { timeoutMs: 20000 })
    if (ok) await act.collectDrops(bot, { radius: 5, maxMs: 5000 })
    else { refused.add(`${b.position.x},${b.position.y},${b.position.z}`); log('gather', `couldn't dig ${b.name} at ${move.fmt(b.position)}`) }
  }
  return true
}

// Flowers and the like: walk up, break, pick up. `itemName` is what the plant drops (counted in the pack; a
// RegExp when any of several will do - poppy, red tulip or rose bush for red dye).
// ctx.filter(b): which of the plants to take (a ripe cocoa pod, a cactus's top segment); ctx.force: a plant the dig's
// natural list lacks (cocoa, sea pickles, azaleas) - still never in a zone (outOfZones) nor a finished build cell (act.dig)
const PLANT_FROM_HOME = 1200 // (the plants' remembered patches: as far as their lands go - forage.LAND_FAR)
// A SHOOTER ON US: no voluntary walk then - the meadow's pillager camp took hp 20 -> 17 before any hop (audit 67(a)). One
// test for the land's hops (forage.landTrip) and the walk over to a plant in sight
function shooterOnUs () { return reflex.hostiles(24).some(x => reflex.shoots(x.e) && reflex.canSee(x.e)) }
// A FLOWER TWO HIGH IS COPIED, NOT GROWN: no meal on grass ever raises one, and each meal on one that stands drops another of it. One rose bush and eleven meals
// are the castle's twelve - 16 meals went on the grass by home for them, +0, and the search went out for twelve bushes with no meal in the pack,
// 2026-12-24 02:57. Up to `n` copies off the one at `b`; what came
const TALL_FLOWER_RE = /^(rose_bush|lilac|peony|sunflower)$/
async function copyFlower (bot, b, n, ctx) {
  const have = () => inv.count(bot, b.name); const meal = () => inv.count(bot, 'bone_meal'); const had = have(); let dry = 0; let meals = 0
  while (have() - had < n && dry < 2 && !(ctx.shouldStop && ctx.shouldStop())) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    await reflex.waitClear()
    if (meal() < 1 && inv.count(bot, 'bone') > 0) await require('./craft').craftTimes(bot, 'bone_meal', Math.min(inv.count(bot, 'bone'), Math.ceil((n - have() + had) / 3)), { shouldStop: ctx.shouldStop }).catch(() => 0)
    const m0 = meal(); const h0 = have(); if (m0 < 1) break
    if (!await act.useOn(bot, b.position, 'bone_meal', { accept: () => meal() < m0, timeoutMs: 15000 })) break
    meals++; await act.collectDrops(bot, { radius: 4, maxMs: 2500 })
    if (have() > h0) dry = 0; else dry++
  }
  if (meals) log('gather', `${b.name} at ${move.fmt(b.position)}: +${have() - had} off it with ${meals} bone meal${meals === 1 ? '' : 's'}`)
  return have() - had
}
async function pickPlants (bot, re, itemName, n, ctx = {}) {
  if (itemName === 'kelp') return require('./clay').cutKelp(bot, n, ctx) // (off a bank, in the water: its own way)
  if (itemName === 'sea_pickle') return require('./clay').divePickles(bot, n, ctx)
  const label = typeof itemName === 'string' ? itemName : ctx.label || (re.source.replace(/^\^\(?|\)?\$$/g, '').split('|')[0] + ' and the like')
  // (the red flowers' spots were stored as 'red flowers' before the label came from the pattern: still read, 2026-09-27)
  const legacy = typeof itemName !== 'string' && re.test('poppy') ? 'red flowers' : null
  const take = ctx.filter || (() => true)
  const target = inv.count(bot, itemName) + n
  let empty = 0
  const skip = new Set()
  let justForgot = false // (a spot just forgotten: the next remembered one is walked to this same trip; audit)
  let wentTo = null // (the remembered spot walked to: none there now - picked out - is forgotten, so the next nearest is the next lead)
  let farFails = 0 // (walks over to a plant in sight that failed: two, and the rest of this look is the 48 ring; audit 79 LOW 1)
  while (inv.count(bot, itemName) < target) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (ctx.shouldStop && ctx.shouldStop()) return false
    await reflex.waitClear()
    // (liquid water only: a waterlogged plant is a plant - every wild sea pickle is waterlogged, and the old test hid them
    //  all, 2026-09-27)
    // (ctx.sight - A LAND LOOKED ROUND TAKES IN ALL IT SEES: the far land's look searched 48 blocks round each stop while the
    //  chunks stood loaded three times that far - two meadows walked 600 and 776 blocks for, "no allium" from a 48-block
    //  ring each, 2026-11-15. Out to what is loaded (128 at most), in slices - body first. Past 24 (the walk-over) only a plant
    //  under the open sky (trees aside) is "in sight": the sphere runs through stone, and a walk to a cave's plant is a fall
    //  into the cave (the 14:11 bamboo hunt; audit F79-2). One past a short walk is walked to first - the dig's own 20s
    //  reach walk is for the plant beside us)
    const pf = x => (outOfZones(x) || ownCane(x)) && !skip.has(x.position.toString()) && !world.isLiquidWater(x) && take(x)
    const R = ctx.sight && farFails < 2 ? Math.max(48, Math.min(world.sightReach(bot) || 48, 128)) : 48
    const me0 = bot.entity.position
    const pfFar = x => pf(x) && (world.dist3(x.position, me0) <= 24 || world.openSky(bot, x.position, { throughTrees: true }))
    const b = (R > 48 ? await world.scanBlocks(bot, re, { maxDistance: R, count: 24, filter: pfFar }) : world.findBlocks(bot, re, { maxDistance: 48, count: 24, filter: pf }))[0]
    if (b && R > 48 && world.dist3(b.position, bot.entity.position) > 24) {
      // (no voluntary walk with a shooter on us - the hops' rule, here too: meadow 2 lies 30b from a pillager camp; audit F79-1)
      if (shooterOnUs()) { log('gather', `${label} in sight at ${move.fmt(b.position)} - a shooter in sight, no walk over`); return false }
      log('gather', `${label} in sight ${Math.round(world.dist3(b.position, bot.entity.position))}b off at ${move.fmt(b.position)} - walking over`)
      const tw = await move.travel(bot, b.position, { range: 3, shouldStop: ctx.shouldStop, label: 'to the ' + label, anyY: true })
      if (!tw || !tw.ok) { skip.add(b.position.toString()); farFails++; continue }
    }
    if (!b) {
      // (a remembered patch arrived at with none left to pick is forgotten: the nearest picked-out spot round home was walked to
      //  again and again while a sunflower plain's patch 270b out waited, 2026-10-04)
      // (only when none of the kind stands there at all - a regrowing plant not takeable yet, a cocoa pod unripe, keeps its spot; audit)
      if (wentTo && world.dist2(wentTo, bot.entity.position) < 24 && !world.findBlocks(bot, re, { maxDistance: 24, count: 1, point: new Vec3(wentTo.x, bot.entity.position.y, wentTo.z) }).length) { forgetResource(label, wentTo); if (legacy) forgetResource(legacy, wentTo); log('gather', `no ${label} left at ${wentTo.x},${wentTo.z} - forgotten`); wentTo = null; justForgot = true }
      if (++empty > 3 || ctx.noExplore) { log('gather', `no ${label} to pick around here${ctx.sight ? ` (looked ${R}b round, ${skip.size} passed over)` : ''}`); return false } // (noExplore: a trip to a far land - its rings round home are no search of it)
      // (a patch found in its own land, past 200b - the bluets of a sunflower plain 270b out - is still the patch to go back to:
      //  forgotten at 200, every next trip searched the picked-out ground round home and came back empty, 2026-10-04; the
      //  director's day fit prices the same spot, PLANT_FROM_HOME)
      const known = knownResource(label, bot.entity.position, { maxFromHome: PLANT_FROM_HOME }) || (legacy && knownResource(legacy, bot.entity.position, { maxFromHome: PLANT_FROM_HOME }))
      if (known && (empty === 1 || justForgot) && world.dist2(known, bot.entity.position) > 40) { justForgot = false; const tr = await move.travel(bot, known, { range: 8, shouldStop: ctx.shouldStop, label: 'to ' + label }); if (tr && tr.ok) wentTo = known }
      else await exploreTo(bot, x => re.test(x.name), { shouldStop: ctx.shouldStop, label, legs: 2, skip, accept: x => outOfZones(x) && take(x) && !world.isLiquidWater(x) })
      continue
    }
    empty = 0
    noteResource(label, b.position)
    // (its copies first, itself last - and left standing when the meals ran out with more than itself still wanted: the next trip's)
    const more = target - inv.count(bot, itemName) - 1
    if (more > 0 && TALL_FLOWER_RE.test(b.name)) { const came = await copyFlower(bot, b, more, ctx); if (came > 0 && came < more) { skip.add(b.position.toString()); for (const dy of [-1, 1]) skip.add(b.position.offset(0, dy, 0).toString()); continue } }
    const before = inv.count(bot, itemName)
    // (ctx.cut: a plant that drops itself to shears alone - a dead bush, a fern - is cut by the caller's own way)
    if (ctx.cut ? await ctx.cut(b) : await act.dig(bot, b.position, { timeoutMs: 15000, force: !!ctx.force, allowZones: ownCane(b) ? ['cane'] : [] })) await act.collectDrops(bot, { radius: 4, maxMs: 4000 })
    if (inv.count(bot, itemName) <= before) skip.add(b.position.toString())
  }
  return true
}

// Walk to surface water not looked at yet for `kind` (open sky over it, near the home's height): the shore is where
// sand and gravel show. Remembered per kind so each trip looks somewhere new. False when there is no such water.
async function toShore (bot, kind, ctx = {}) {
  const home = mem.get().home || bot.entity.position
  const key = 'shoreScouted_' + kind
  const seen = mem.get()[key] || []
  let next = 0
  const water = (await world.scanBlocks(bot, /^water$/, { maxDistance: 128, count: 40, filter: b => {
    if (b.position.y < home.y - 30 || (++next & 3)) return false // cheap first: height, and every 4th hit only
    return world.isAirish(world.at(bot, b.position.x, b.position.y + 1, b.position.z)) && world.openSky(bot, b.position) && outOfZones(b) && !seen.some(q => world.dist2(q, b.position) < 40)
  } })).filter(b => world.dist2(b.position, bot.entity.position) > 24)
  // nothing new in view (a coast 160 blocks off is out of the loaded chunks from home): go back to the shore looked at
  // longest ago - what it holds may be takeable now (the dig rule changed, a day's growth, other light)
  let w = water.length ? water[0].position : null
  if (!w && seen.length) { w = seen[0]; mem.update(m => { m[key] = (m[key] || []).slice(1) }) }
  if (!w) return false
  mem.update(m => { m[key] = (m[key] || []).concat([{ x: w.x, y: w.y, z: w.z }]).slice(-30) })
  log('gather', `no ${kind} in sight - heading to the water's edge at ${move.fmt(w)} to look`)
  await move.travel(bot, w, { range: 6, shouldStop: ctx.shouldStop, label: 'to the shore', maxMs: 3 * 60000 })
  return true
}

function standableNear (bot, p) {
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -2; dy <= 1; dy++) {
    if (world.standable(bot, p.x + dx, p.y + dy, p.z + dz)) return true
  }
  return false
}

// WHERE EACH SEARCH HAS LOOKED, by label: points along the walks, kept while what was seen there still holds - animals
// wander back in, blocks stay put. The next leg goes to the nearest point of the rings round home not looked at lately,
// from where we stand: a fixed spiral round home sent each leg back across the ground just searched (eleven legs, four
// bed trips, not a sheep - 2026-10-03). COVER is under what a walk sees (blocks scanned to 64, animals in view further).
// (animals: what a Paper/Spigot server shows of them - 48 by default; blocks: findMatching's scan reaches 64)
const coverOf = label => label === 'animals' ? 48 : 64
const trailFresh = label => label === 'animals' ? 40 * 60000 : 6 * 3600000
function noteTrail (label, p) {
  mem.update(m => {
    const tr = m.exploreTrail = m.exploreTrail || {}
    for (const k of Object.keys(tr)) { const l = tr[k]; if (!l.length || Date.now() - l[l.length - 1].t > trailFresh(k)) delete tr[k] } // (a search long done)
    const l = (tr[label] = (tr[label] || []).filter(q => Date.now() - q.t < trailFresh(label)))
    l.push({ x: Math.round(p.x), z: Math.round(p.z), t: Date.now() })
    if (l.length > 300) l.splice(0, l.length - 300)
  })
}
function nextSearchPoint (bot, home, label, ringCount) {
  const me = bot.entity.position
  const COVER = coverOf(label)
  const trail = (((mem.get().exploreTrail || {})[label]) || []).filter(q => Date.now() - q.t < trailFresh(label))
  let best = null; let bestScore = Infinity
  for (let k = 0; k < ringCount; k++) {
    const r = COVER + 32 * k // (the first ring just past what is in view from home)
    const n = Math.max(8, Math.round(2 * Math.PI * r / COVER)) // (points about COVER apart round the ring)
    for (let i = 0; i < n; i++) {
      const a = 2 * Math.PI * i / n
      const p = { x: home.x + Math.cos(a) * r, z: home.z + Math.sin(a) * r }
      const d = Math.hypot(p.x - me.x, p.z - me.z)
      if (move.inZone({ x: Math.floor(p.x), y: Math.floor(home.y), z: Math.floor(p.z) })) continue // (inside the build is no ground to look at: two walks into the castle for a cow, 105s, 2026-12-23)
      if (d < COVER - 1 || trail.some(q => Math.hypot(q.x - p.x, q.z - p.z) < COVER - 1)) continue // (-1: a ring point exactly COVER off is new ground, not a rounding toss-up)
      const score = d + 0.5 * r // (the nearest new ground, held toward home: the search grows outward, not off in a line)
      if (score < bestScore) { bestScore = score; best = { x: Math.round(p.x), z: Math.round(p.z), r } }
    }
  }
  return best
}

// Walk to the nearest ground this search has not looked at lately (rings round home, or here) until a match shows up.
async function explore (bot, match, { shouldStop, label = 'resources', legs = 4, accept = null, rings = null } = {}) {
  const home = mem.get().home || bot.entity.position
  mem.update(m => { m.exploreStep = (m.exploreStep || 0) + 1 })
  const step = mem.get().exploreStep
  // stay within ~150b of home (far trips cost more than they find) - animals in a hunted-out area are
  // the exception: they never respawn, so the search has to go wider; so is clay (rings: 9, out to ~300b)
  const ringCount = rings || (label === 'animals' ? 7 : 4)
  noteTrail(label, bot.entity.position) // (here is looked at: the caller found nothing in sight)
  const pt = nextSearchPoint(bot, home, label, ringCount)
  // (every ring point looked at lately: the old spiral, which at least turns to a new heading each call)
  const radius = pt ? pt.r : 48 + 32 * (step % ringCount)
  const ang = step * 2.4
  const dest = pt ? { x: pt.x, y: Math.round(bot.entity.position.y), z: pt.z } : { x: Math.round(home.x + Math.cos(ang) * radius), y: Math.round(bot.entity.position.y), z: Math.round(home.z + Math.sin(ang) * radius) }
  log('gather', `exploring for ${label} toward ${move.fmt(dest)} (radius ${radius}${pt ? ', new ground' : ', all looked at lately'})`)
  const t0 = Date.now()
  let lastNoted = bot.entity.position.clone()
  // (the walk polls stop() constantly: the look-around runs in the background, one at a time, at most every 2s, and
  //  stop() reads what the last one saw)
  let scannedAt = 0; let seen = null; let scanning = false
  const sighted = () => {
    if (!scanning && Date.now() - scannedAt > 2000) {
      scanning = true
      findMatching(bot, match, accept).then(r => { seen = r }, () => {}).finally(() => { scanning = false; scannedAt = Date.now() })
    }
    return seen
  }
  const along = () => { // (the walk itself is the looking: a point every 24 blocks)
    const p = bot.entity.position
    if (Math.hypot(p.x - lastNoted.x, p.z - lastNoted.z) > 24) { lastNoted = p.clone(); noteTrail(label, p) }
  }
  const stop = () => { along(); return (shouldStop && shouldStop()) || Date.now() - t0 > 3 * 60000 || !!sighted() }
  let last = null
  for (let i = 0; i < legs; i++) {
    const found = await findMatching(bot, match, accept)
    if (found) return found
    last = await move.travel(bot, dest, { range: 10, shouldStop: stop, label: 'explore', maxMs: 90000, anyY: true })
    if (last.ok || last.why === 'stopped') break
  }
  // (the point aimed at counts as looked at, reached or not - one across water we cannot cross is not the next leg again -
  //  unless the walk was cut short by a find or the caller: then only the ground walked counts; audit 2026-10-03)
  const cutShort = last && last.why === 'stopped' && Date.now() - t0 <= 3 * 60000
  if (!cutShort) noteTrail(label, dest)
  return findMatching(bot, match, accept)
}
// WHAT THE SEARCH SAW IS WALKED TO. explore ends at the first match within its sight (64), the pickers look 40 and 48 round
// them: a plant between the two ended the walk, was not there for the picker, and was "found" again on the spot until the
// tries ran out - three cane stalks 50-53b off, the day's one seed trip over in 18s, 2026-12-23; 40 such in the log, 21 of
// them poppies. Past a short walk only what stands under the open sky, trees aside (pickPlants' own rule: a cave's plant is
// a fall into the cave). skip: the caller's set of places no walk got to
async function exploreTo (bot, match, { accept = () => true, skip = new Set(), ...opts } = {}) {
  const b = await explore(bot, match, { ...opts, accept: x => !skip.has(x.position.toString()) && accept(x) && (world.dist3(x.position, bot.entity.position) <= 24 || world.openSky(bot, x.position, { throughTrees: true })) })
  const stop = () => !!(opts.shouldStop && opts.shouldStop())
  if (!b || world.dist3(b.position, bot.entity.position) <= 24 || stop()) return b
  if (shooterOnUs()) { log('gather', `${opts.label} in sight at ${move.fmt(b.position)} - a shooter in sight, no walk over`); return b } // (pickPlants' rule)
  log('gather', `${opts.label} in sight ${Math.round(world.dist3(b.position, bot.entity.position))}b off at ${move.fmt(b.position)} - walking over`)
  const r = await move.travel(bot, b.position, { range: 8, shouldStop: opts.shouldStop, label: 'to the ' + opts.label, maxMs: 90000, anyY: true })
  // (THERE is the pickers' sight of it, not the walk's word: a goal by x,z is met on the cliff over the plant, and one that ran
  //  out of time may stand beside it. Not there: the whole patch, or its next stalk costs the same walk again.
  //  Cut short on the way - dusk, a hurt: the spot is the next trip's lead)
  if (world.dist3(b.position, bot.entity.position) <= 32 || stop()) { noteResource(opts.label, b.position); return b }
  log('gather', `${opts.label} at ${move.fmt(b.position)}: not got to (${(r && r.why) || 'no walk'}), ${Math.round(world.dist3(b.position, bot.entity.position))}b off still - passed over`)
  skip.add(b.position.toString())
  for (const q of world.findBlocks(bot, new RegExp('^' + b.name + '$'), { maxDistance: 8, count: 64, point: b.position })) skip.add(q.position.toString())
  return b
}
async function findMatching (bot, match, accept) {
  const names = Object.values(world.data(bot).blocksByName).filter(b => match({ name: b.name })).map(b => b.name)
  if (!names.length) return null
  const found = await world.scanBlocks(bot, new RegExp('^(' + names.join('|') + ')$'), { maxDistance: 64, count: accept ? 24 : 1 })
  if (!accept) return found[0] || null
  // only what the caller would actually take (the castle's own oak logs "found" a tree and ended every search)
  for (const b of found) if (accept(b)) return b
  return null
}

module.exports = { homeCountrySeen, TALL_FLOWER_RE, chopTrip, chopAsks, shooterOnUs, sampleBiomes, trunkBase, isNaturalTree, towerWhy: () => towerWhy, fellMega, megaTop, keepAxe, climbDownPillar, standingOn, landed, downWhy: () => lastDownWhy, noteBiomes, lookRound, leadOpens, countryLead, walkedLead, speciesLand, climateLead, SPECIES_BIOMES, onGrounds, treeOK, wildTree, lastChopOutcome, outOfZones, chop, mine, explore, exploreTo, towerUp, noteResource, noteResources, forgetResource, knownResource, fellTree, pickPlants, survey, takeable }
