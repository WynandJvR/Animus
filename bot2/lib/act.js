'use strict'
// Primitive world actions with the world re-read after each one: dig, place, pick up drops.
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const world = require('./world')
const inv = require('./inventory')
const move = require('./move')
const reflex = require('./reflex')
const { log } = require('./log')
const control = require('./control')

const sleep = ms => new Promise(r => setTimeout(r, ms))

// A container opened a few ms after we closed one never opens: the server sends no window and the open times out 20s
// later (every chest-open failure of 2026-09-27/28: "5ms since the last window", reach, lid, sneak and cats ruled out).
// There is no ack for a close to wait on, so the condition is the next thing observable - two server ticks since the
// close event. It costs nothing unless a close was that recent. THE one way to open a chest or a furnace.
let lastClose = 0; const watching = new WeakSet()
async function settleAfterClose (bot) {
  if (!watching.has(bot)) { watching.add(bot); bot.on('windowClose', () => { lastClose = Date.now() }) }
  if (Date.now() - lastClose < 100) await bot.waitForTicks(2)
}
async function openSettled (bot, block, how = 'openContainer') {
  await settleAfterClose(bot)
  return bot[how](block)
}

// THE ARM'S LENGTH, for one who asks from where he stands and digs with noWalk: the asking and the digging by one number. Asked at 4.5 and dug at the default 4.3, whatever lay between was "in reach" and never came down -
//  a target of the tidy, a felled tree's pillar and its top logs, leaves of a crown (2026-12-25)
const ARM = 4.5
function reach (bot, pos, r = 4.3) {
  const eye = bot.entity.position.offset(0, 1.62, 0)
  return eye.distanceTo(new Vec3(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5)) <= r
}

// Finished cells of our builds (the hut, the schematic) are never broken by any dig: the check lives HERE,
// in the one dig primitive, not in each caller (the night's dig-in reflex went straight through a finished
// castle wall, 2026-09). `own` is the builder replacing a wrong block in its own cell - the only opt-out.
const refusedAt = new Map() // pos key -> last log time (a caller retrying a protected block logs once a minute)
function guarded (bot, b, own) {
  const foreign = move.inForeign(b.position) // (someone else's place: no `own` reaches into it - foreign.js)
  if (!foreign && (own || !move.isProtected(b, 'dig'))) return false
  const k = `${b.position.x},${b.position.y},${b.position.z}`
  if (Date.now() - (refusedAt.get(k) || 0) > 60000) { refusedAt.set(k, Date.now()); log('act', `won't dig ${b.name} at ${k} - ${foreign ? "someone else's place" : 'a finished block of a build'}`) }
  return true
}

// The raw dig for callers that must not wait or walk (the reflexes: act.dig waits for the reflex to clear,
// which inside a reflex is forever). Same protection. True when the block there changed.
async function digBlock (bot, b, { own = false } = {}) {
  if (!b || guarded(bot, b, own)) return false
  try { await inv.equipFor(bot, b); await bot.dig(b, true) } catch { return false } // (bot.dig ends with the server's word: installServerDig)
  const after = world.at(bot, b.position.x, b.position.y, b.position.z)
  return !after || after.name !== b.name
}
// THE SERVER'S WORD ON A DIG. mineflayer's dig resolves on its OWN write of air into the client's world (digging.js
// finishDigging -> _updateBlockState), before the server has said anything: a dig the server refuses comes back as the block
// itself, sent before the server acknowledges the action (block_changed_ack, at the end of the tick that handled it). Read
// at once, the world showed the client's guess: the ladder cap "taken out" from the ladder at 18:29, and
// the teardown's two digs of it and the cobblestone over it at 18:33-18:34 "done" - all three back in the world at 18:40,
// nothing ever placed there (2026-10-07). So a dig's re-read waits for the server's acknowledgements of its start and its
// finish (one, when both go out in the same tick) - or a deadline, then reads what is there.
function digAcks (bot) {
  const c = bot._client; let n = 0; let wake = null
  const on = () => { n++; if (wake) wake() }
  c.on('acknowledge_player_digging', on)
  const stop = () => { c.removeListener('acknowledge_player_digging', on); wake = null }
  return {
    stop,
    count: () => n,
    async settle (need, ms = 1500) {
      if (n < need) {
        await new Promise(resolve => {
          const t = setTimeout(() => resolve(), ms)
          wake = () => { if (n >= need) { clearTimeout(t); resolve() } }
        })
      }
      const ok = n >= need; stop(); return ok
    }
  }
}
// EVERY DIG ENDS WITH THE SERVER'S WORD - bot.dig itself, the pathfinder's digs too. A finish the server finds too early is not refused aloud: it keeps the block, sends
// nothing but its acknowledgement, and the player's own client then puts back what it had taken out. mineflayer leaves its guess of air: on a stair dug by hand the planner
// walked into three blocks still standing, was held by the server at each and logged in anew twice, 2026-12-23 22:35. So the guess never reaches the world, and the dig is done
// when the server's change of the cell comes; acknowledged and nothing said, it is not dug, and the caller hears so
// (NEVER WRITTEN, not written and taken back: each write is a block change to everything listening - the pathfinder drops its path on one beside it, and with the stone back
//  in the cell planned the same dig again and began it before the word on the first: 12 digs for 6 blocks; audit)
const DIG_GRACE = 250 // (the change is sent before the acknowledgement of the same tick; a little over that for one behind it)
function installServerDig (bot) {
  let guess = null; const write = bot._updateBlockState; const key = p => `${p.x},${p.y},${p.z}`
  // (mineflayer's finishDigging is its only caller. Its dig ends on an air block told at the cell: told to that cell's own listeners, the world left as the server has it)
  bot._updateBlockState = (p, s) => {
    if (s !== 0) return write(p, s)
    guess = key(p); bot.emit(`blockUpdate:${p}`, bot.blockAt(p), { type: 0, stateId: 0, name: 'air', position: p })
  }
  const orig = bot.dig
  bot.dig = async (block, ...rest) => {
    if (!block || !block.position) return orig(block, ...rest)
    // (GONE ALREADY: the planner's path was made before the block went - air now, nothing for the server to say. Waited on, it read "did not break air" and the path was
    //  thrown away, 2026-12-23 23:30)
    { const now = bot.blockAt(block.position); if (/^(air|cave_air|void_air)$/.test((now || block).name)) return }
    const p = block.position; const gone = n => !!n && n.type !== block.type // (another BLOCK there: a new state of the same one - a leaf's distance - is no break; water let in is)
    let ms = 0; try { ms = bot.digTime(block) } catch {}
    const held = bot.heldItem ? bot.heldItem.name : 'nothing'; const need = acksFor(bot, block); const t0 = Date.now()
    const gap = bot.lastDigTime ? Math.round(performance.now() - bot.lastDigTime) + 'ms' : 'none' // (mineflayer's own mark of the last dig's end)
    const acks = digAcks(bot); guess = null
    try { await orig(block, ...rest) } catch (e) { acks.stop(); throw e }
    if (guess !== key(p)) { acks.stop(); return } // (it ended on the server's own change)
    guess = null; const t1 = Date.now()
    let said = gone(bot.blockAt(p)); let wake = null // (gone before our finish: the server let water in, which mineflayer does not end a dig on)
    const ev = `blockUpdate:${p}`; const on = (o, n) => { if (gone(n)) { said = true; if (wake) wake() } }
    bot.on(ev, on)
    const word = t => said ? Promise.resolve() : new Promise(resolve => { const h = setTimeout(resolve, t); wake = () => { clearTimeout(h); resolve() } })
    try {
      if (!said) await Promise.race([word(1600), acks.settle(need)])
      if (!said) await word(DIG_GRACE)
    } finally {
      bot.removeListener(ev, on); acks.stop()
      // (a path dropped while we waited, or by this very failure, left the pathfinder listening for the end of a dig that is over: heard at the NEXT dig's finish, it began
      //  another before the word on that one. Told once its own callbacks are through; nobody else listens)
      process.nextTick(() => bot.emit('diggingAborted', block))
    }
    if (said) return
    log('act', `the server did not break ${block.name} at ${move.fmt(p)}: dug ${t1 - t0}ms of ${ms}ms with ${held}, ${acks.count()} of ${need} acknowledged, begun ${gap} after the last dig, from ${bot.entity.position} ground ${bot.entity.onGround}`)
    throw new Error('the server did not break it')
  }
}
// (a start and a finish a tick or more apart: two acknowledgements; an instant break sends both at once - one)
function acksFor (bot, b) { let ms = 0; try { ms = bot.digTime(b) } catch {} return ms >= 100 ? 2 : 1 }

// Dig one block (walking into reach if needed). Refuses crafted blocks unless `force`, and finished build
// cells unless `own`. Returns true when the cell is verifiably no longer that block.
// Why dig would refuse a block (null: it would not) - the ONE list, asked by dig itself and by anything that queues digs
// ahead (the groundwork: a job it can never do loops for ever - audit #9, 2026-09-27)
function digRefusal (bot, b, { force = false, own = false, allowZones = [] } = {}) {
  if (move.inForeign(b.position)) return "someone else's place"
  if (!own && move.isProtected(b, 'dig')) return 'a finished cell of the build' // (pure: a scan asking must not log per cell)
  if (!force && !world.NATURAL_RE.test(b.name)) return `crafted ${b.name}`
  const z = move.inZone(b.position)
  if (z && !allowZones.includes(z.label) && !force) return `inside ${z.label}`
  if (b.hardness == null || b.hardness < 0) return 'unbreakable'
  // never open a block that holds back lava onto us - below too, and one further down: a dug block over lava is a hole we
  // drop into (the bot dug dirt for scaffold over a lava pocket at the castle and burned to death with its new iron gear)
  if (world.holdsBackLava(bot, b.position)) return 'lava beside or under it'
  return null
}
// (why the last dig() returned false - said by the callers that retry: a stray build block failed eight rounds unsaid; audit)
let lastDigWhy = null
async function dig (bot, pos, { force = false, own = false, allowZones = [], timeoutMs = 30000, noWalk = false, reachMax = 4.3 } = {}) {
  lastDigWhy = null
  let digErr = null // (what bot.dig last threw: said with the timeout - swallowed, a dig that never broke went unexplained)
  // (NO PLACE IS NO DIG DONE: handed the block and not where it is, it read no cell, "nothing there", and said true - the campfire under a bee nest was "taken away" and burned on, 2026-12-25)
  if (!pos || !Number.isFinite(pos.x + pos.y + pos.z)) { lastDigWhy = 'no place given'; log('act', `dig: no place given (${pos && pos.name ? pos.name : typeof pos}) - nothing dug`); return false }
  let b = world.at(bot, pos.x, pos.y, pos.z)
  // "done" means the cell holds nothing breakable. Grass/flowers have no collision box but they ARE
  // blocks: treating them as air made a seed-gathering loop spin on resolved promises and starve the
  // event loop for minutes (keep-alive timeout, 2026-09-14).
  // (liquid only: a waterlogged block - a sea pickle, a wet stair - IS a block; read as water, a wild pickle was "dug"
  //  without a swing, the route died and every reef sighting reopened it, 2026-09-27)
  const nothing = x => /^(air|cave_air|void_air)$/.test(x.name) || world.isLiquidWater(x) || world.isLavaBlock(x)
  // (A CELL NOT LOADED IS NOT EMPTY: it said "gone" of a block nobody could see, and the caller struck it off its list)
  const unread = () => { lastDigWhy = 'not loaded'; return false }
  if (!b) return unread()
  if (nothing(b)) return true
  if (guarded(bot, b, own)) { lastDigWhy = move.inForeign(b.position) ? "someone else's place" : 'a finished cell of the build'; return false } // (logs, rate-limited per cell)
  { const why = digRefusal(bot, b, { force, own, allowZones }); if (why) { lastDigWhy = why; if (why !== 'unbreakable') log('act', `won't dig ${b.name} at ${move.fmt(pos)} - ${why}`); return false } }
  const t0 = Date.now()
  const cancelled = control.token()
  let room = timeoutMs // (the caller's limit is for the tries; the block's own time comes on top, below)
  while (Date.now() - t0 < room) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (cancelled()) { lastDigWhy = 'stopped'; return false }
    await reflex.waitClear()
    b = world.at(bot, pos.x, pos.y, pos.z)
    if (!b) return unread()
    if (nothing(b)) return true
    if (guarded(bot, b, own)) { lastDigWhy = 'a finished cell of the build'; return false } // (the cell may have been finished while we waited)
    const tm = Date.now()
    if (!reach(bot, pos, reachMax) && noWalk) { lastDigWhy = 'out of reach (no walk)'; return false }
    if (!reach(bot, pos, reachMax)) {
      // a block without a full hitbox (grass, flowers, crops) never satisfies the look-at raycast
      // goal - the walk ran its whole 20s timeout for every tuft of grass
      const goal = b.boundingBox === 'block' ? new goals.GoalLookAtBlock(b.position, bot.world, { reach: 4 }) : new goals.GoalNear(pos.x, pos.y, pos.z, 2)
      const r = await move.goTo(bot, goal, { timeoutMs: 20000, allowZones, label: 'reach ' + b.name })
      if (!r.ok && !reach(bot, pos, 5)) { lastDigWhy = `no way within reach (${r.why || 'walk failed'})`; return false }
    }
    // never the block we stand on over a drop that hurts: the builder dug the "wrong" block out of a plaza cell with the
    // bot standing on it, over the slope, and it fell 21 blocks (2026-09-24). Step off first; nowhere to step, no dig.
    if (holdsUsUp(bot, pos) && fallBelow(bot, pos) > world.SAFE_DROP) {
      const off = stepOff(bot, pos)
      if (!off) { lastDigWhy = 'I stand on it over a drop'; log('act', `won't dig ${b.name} at ${move.fmt(pos)} - I stand on it over a ${fallBelow(bot, pos)}-block drop`); return false }
      await move.goTo(bot, new goals.GoalBlock(off.x, off.y, off.z), { timeoutMs: 8000, dig: false, place: false, label: 'off the block' })
      if (holdsUsUp(bot, pos)) { lastDigWhy = 'I stand on it'; return false }
      continue
    }
    // ON THE GROUND FIRST: a dig begun in the air is timed at five times as long (vanilla's off-ground penalty - the client
    // times it once, at the start), and the walk into reach often ends in a jump: logs a stone axe takes in 0.75s took
    // 3.75s, every one after a walk, 2026-10-06. The landing is a few ticks; on a ladder, a vine or in water none comes
    // (a deadline on this dig, never a wait before thinking)
    { const tl = Date.now(); while (!grounded(bot) && !noLanding(bot) && Date.now() - tl < 800) await sleep(50) }
    // ON A LADDER OR A VINE, HELD: a body on one with no key down slides down it (0.15 b/t) through the whole dig - off the
    //  ground the dig is timed at five times as long, and a player crouches to stay put. Pressed for the dig only (the walk
    //  is done), let go after; the edge guard leaves a crouch it did not press alone (reflex.setGuardSneak)
    const hold = climbing(bot) && !(bot.controlState && bot.controlState.sneak)
    if (hold) bot.setControlState('sneak', true)
    const td = Date.now()
    try {
      await inv.equipFor(bot, b)
      if (hold && !reach(bot, pos, reachMax)) { lastDigWhy = 'slid out of reach on the ladder'; continue } // (the walk again)
      // (A SLOW BLOCK HAS ITS OWN TIME: under an elder guardian's fatigue cobblestone takes 27 s, and one interrupted at the twentieth was never begun again inside a limit of 8)
      { const ms = bot.digTime ? bot.digTime(b) : 0; if (Number.isFinite(ms)) room = Math.max(room, timeoutMs + ms) }
      await bot.dig(b, true)
    } catch (e) {
      digErr = e && e.message
      if (reflex.active()) continue
      await sleep(200)
    } finally { if (hold) bot.setControlState('sneak', false) }
    const after = world.at(bot, pos.x, pos.y, pos.z)
    if (Date.now() - tm > 6000) log('act', `slow dig ${b.name} at ${move.fmt(pos)}: walk ${td - tm}ms, dig ${Date.now() - td}ms (holding ${bot.heldItem ? bot.heldItem.name : 'nothing'})`)
    if (!after) return unread()
    if (after.name !== b.name) return true
    // (the server put it back: said, with where the body was - the evidence of why; the loop tries again while time is left)
    if (!digErr) { const me = bot.entity.position; const feet = world.at(bot, Math.floor(me.x), Math.floor(me.y), Math.floor(me.z)); digErr = `the server put it back - dug from ${move.fmt(me)}, ${world.dist3(me.offset(0, 1.62, 0), { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 }).toFixed(1)}b off, ${grounded(bot) ? 'standing' : 'off the ground'}${feet ? ' in ' + feet.name : ''}`; log('act', `dig ${b.name} at ${move.fmt(pos)}: ${digErr}`) }
  }
  lastDigWhy = `it would not break in time${digErr ? ' (' + digErr + ')' : ''}`
  return false
}
// STANDING ON SOMETHING, as the dig timing reads it: physics' onGround, or a full block right under the feet (onGround
// flickers on stairs and slab edges). THE one rule - bot.digTime (main.js) times a dig by it, act.dig waits for it.
// (never a LADDER under the feet: its box is a plate on the wall, nothing a body stands on - a body hanging on a ladder
//  column at a whole-block height read "standing" on the ladder below it and its digs were timed on the ground, five times
//  too fast for the server, which put the blocks back; 2026-10-07)
function grounded (bot) {
  if (bot.vehicle) return false // (seated in a boat the server counts no ground: a dig from it takes five times as long)
  if (bot.entity.onGround) return true
  // (AT REST on it: a jump comes back through the top of the block it left, 0.024 over it and falling 0.23 a tick, and read "standing" there a tick early. The climb-out's own test asks the
  //  ground flag right after: false every time, its stop never taken, and the way out of a three-deep hole rose 16 blocks, then 16 more, then 16 more, 2026-12-24 16:08)
  const vy = bot.entity.velocity ? bot.entity.velocity.y : 0; if (Math.abs(vy) > 0.1) return false
  const p = bot.entity.position
  const under = bot.blockAt(p.offset(0, -0.05, 0))
  return !!(under && under.boundingBox === 'block' && !CLIMB_RE.test(under.name) && p.y - Math.floor(p.y) < 0.05)
}
const CLIMB_RE = /^(ladder|vine|twisting_vines(_plant)?|weeping_vines(_plant)?|cave_vines(_plant)?)$/
// on a ladder or a vine and off the ground: hanging on it
function climbing (bot) {
  if (bot.vehicle || grounded(bot)) return false
  const p = bot.entity.position; const f = world.at(bot, Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  return !!f && CLIMB_RE.test(f.name)
}
// where no landing comes: in water, on a ladder or a vine, in scaffolding, in a boat
function noLanding (bot) {
  if (bot.vehicle) return true
  const p = bot.entity.position; const f = world.at(bot, p.x, p.y, p.z)
  return world.isWaterBlock(f) || !!(f && /^(ladder|vine|scaffolding|twisting_vines(_plant)?|weeping_vines(_plant)?|cave_vines(_plant)?)$/.test(f.name))
}

// Would a block at `pos` leave the cell we stand in with no way out - every side shut at the feet or the head? (only a
// block beside us, at feet or head height, can do that; a way up needs blocks to climb on, so it doesn't count)
function sealsUsIn (bot, pos) {
  const f = bot.entity.position.floored()
  const beside = Math.abs(pos.x - f.x) + Math.abs(pos.z - f.z) === 1 && (pos.y === f.y || pos.y === f.y + 1)
  if (!beside) return false
  const shut = (x, y, z) => (x === pos.x && y === pos.y && z === pos.z) || world.isSolid(world.at(bot, x, y, z))
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => shut(f.x + dx, f.y, f.z + dz) || shut(f.x + dx, f.y + 1, f.z + dz))
}

// Is `pos` the only thing under our feet? (the cells the hitbox rests on, one below the feet)
function holdsUsUp (bot, pos) {
  const p = bot.entity.position; const fy = Math.floor(p.y - 0.01) // (the block the feet rest on: a full block or a slab's cell)
  if (pos.y !== fy) return false
  const under = []
  for (const x of [Math.floor(p.x - 0.3), Math.floor(p.x + 0.3)]) for (const z of [Math.floor(p.z - 0.3), Math.floor(p.z + 0.3)]) {
    if (!under.some(c => c.x === x && c.z === z)) under.push({ x, z })
  }
  if (!under.some(c => c.x === pos.x && c.z === pos.z)) return false
  return !under.some(c => !(c.x === pos.x && c.z === pos.z) && world.isSolid(world.at(bot, c.x, fy, c.z)))
}
// How far we would fall with `pos` gone: the air under it down to the next floor.
function fallBelow (bot, pos) {
  let k = 1
  for (; k <= 64; k++) { const b = world.at(bot, pos.x, pos.y - k, pos.z); if (!b || world.isLavaBlock(b)) return Infinity; if (world.isWaterBlock(b)) return 0; if (b.boundingBox === 'block') break }
  return k
}
// A neighbouring cell to stand on that is not over `pos`.
function stepOff (bot, pos) {
  const fy = pos.y + 1
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    for (const dy of [0, 1, -1]) { const x = pos.x + dx; const y = fy + dy; const z = pos.z + dz; if (world.standable(bot, x, y, z)) return { x, y, z } }
  }
  return null
}

// Blocks never clicked as the thing to place against: clicking them opens/uses them (a note block retunes, a lectern
// opens, a composter takes the item) - except by an attached thing that has no other face, SNEAKING (a candle on a fence
// gate, a pot on a trapdoor: vanilla places instead of using when the player sneaks) -
const USE_REF_RE = /chest|furnace|crafting_table|_bed$|_door$|_trapdoor$|_fence_gate$|^barrel$|shulker_box$|^note_block$|^jukebox$|^composter$|^lectern$|^loom$|^smoker$|^grindstone$|^stonecutter$|anvil$|^enchanting_table$|cauldron$|^hopper$|^dispenser$|^dropper$|^beehive$|^bee_nest$|^bell$|^crafter$|^cartography_table$|^smithing_table$|^fletching_table$|campfire$|_sign$|^cake$|candle_cake$/
// - or they are no face to build on (carpet, pot, lantern, ladder, button, candle)
// (a lantern anchored: `lantern$` also matched jack_o_lantern and sea_lantern - full cubes - and no face of either was
//  ever clicked; the castle's 41 jack o'lantern cells had nothing to build against, 2026-09-27. The same rule as
//  build.js's LANTERN_RE - keep the two in step; a sea lantern is a full block too)
const NO_FACE_RE = new RegExp('_carpet$|^flower_pot$|^potted_|' + world.LANTERN_RE.source + '|^ladder$|_button$|^lever$|candle$|^sea_pickle$') // (lanterns: world.LANTERN_RE)
const NO_REF_RE = new RegExp(USE_REF_RE.source + '|' + NO_FACE_RE.source)
// (A TRAPDOOR AGAINST A LANTERN: it hangs on nothing, only its facing is the clicked side's - and a trapdoor round a lantern on a ledge has no other block to be clicked on. Two of the castle's failed
//  13 and 14 times, "nothing to place against", 2026-12-24. What needs holding up never goes against one)
function refUsable (nb, sneaking = false, item = '') { return !!nb && world.isSolid(nb) && (!NO_FACE_RE.test(nb.name) || (/_trapdoor$/.test(item) && world.LANTERN_RE.test(nb.name))) && (sneaking || !USE_REF_RE.test(nb.name)) }
// A CARPET LIES ON ANYTHING BUT AIR, and what it lies on is clicked on its top: a string (the player's way to float one), a sign. Neither is a solid face, and a carpet over a sign was
// the castle's last block but four, "none clickable or supportable", 2026-12-24. The one reading: the placing's and build.refOk's. (A sign clicked standing opens: USE_REF_RE holds it, the crouch is made sure of)
function carpetBed (itemName, off, nb) { return /_carpet$/.test(itemName) && off[0] === 0 && off[1] === -1 && off[2] === 0 && !!nb && (nb.name === 'tripwire' || /_sign$/.test(nb.name)) }
// What a placing takes the place of (vanilla canBeReplaced): grass tufts, ferns, vines, a single snow layer. A flower is
// NOT one - the server keeps it and the placing fails.
const REPLACEABLE_RE = /^(short_grass|tall_grass|fern|large_fern|dead_bush|vine|glow_lichen|seagrass|tall_seagrass|leaf_litter|short_dry_grass|tall_dry_grass|bush|hanging_roots|snow)$/
// plants: they stand on soil (vanilla BushBlock mayPlaceOn: the dirt family; dry plants take sand and terracotta too)
const SOIL_PLANT_RE = /^(short_grass|fern|tall_grass|large_fern|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|sunflower|lilac|rose_bush|peony|pitcher_plant|sweet_berry_bush|pink_petals|wildflowers|bush|firefly_bush|open_eyeblossom|closed_eyeblossom|azalea|flowering_azalea|dead_bush|short_dry_grass|tall_dry_grass)$|_tulip$|_sapling$/
// What the server keeps in a cell a block is placed into - a torch, a flower, a sapling, a mushroom (only a tuft,
// REPLACEABLE_RE, gives way): off with it first, or every try "fails" ("the block is still dandelion" x4, 2026-10-03)
const clearsFirst = n => /(^|_)torch$/.test(n) || ((SOIL_PLANT_RE.test(n) || PLANT_RE.test(n) || /_mushroom$|_fungus$/.test(n)) && !REPLACEABLE_RE.test(n))
const PLANT_RE = /^(short_grass|tall_grass|fern|large_fern|snow|dead_bush|leaf_litter|vine|seagrass|short_dry_grass|tall_dry_grass|bush|firefly_bush|wildflowers|pink_petals|dandelion|poppy|.*_tulip|cornflower|azure_bluet|oxeye_daisy)$/

// Wait n physics ticks: a look set with force goes to the server on the next tick, and the server takes the
// facing of a stair/door from the rotation it last heard - the click must not overtake the look.
function ticks (bot, n = 2) {
  return new Promise(resolve => {
    let left = n
    const done = () => { clearTimeout(t); bot.removeListener('physicsTick', on); resolve() }
    const on = () => { if (--left <= 0) done() }
    const t = setTimeout(done, 80 * n + 100)
    bot.on('physicsTick', on)
  })
}

// THE SNEAK KEY DOWN AT THE CLICK - pressed, and STILL down two ticks on. A shift-click is only one while the key is
// down, and "pressed, then two ticks" is not that: of the hoe's three shift-clicks in one farm round two tilled (wear 0>2)
// and the third went out standing - "sneaking false" at the click, two player_input packets between the press and the
// block_place - and the shield took it, 2026-11-14 21:37. Something let go of every key in between (who: farm.useOn's
// trace says). The condition, not the wait: pressed again when it is up, till it has stayed down two ticks running - the
// look's two ticks are in them. false when it would not stay down a second (the caller clicks anyway and its report says)
// (OURS from the first tick: pressed through the controls even when held already - a crouch held is not always the
//  caller's: the edge guard's ledge crouch lets go when its want ends (the tower's jump leaves the ledge), and only a press
//  through the controls hands the key to the caller; audit F30-1)
async function sneakDown (bot) {
  const t0 = Date.now(); let n = 0
  bot.setControlState('sneak', true)
  while (n < 2 && Date.now() - t0 < 1000) {
    if (!bot.getControlState('sneak')) { bot.setControlState('sneak', true); n = 0 }
    await ticks(bot, 1)
    if (bot.getControlState('sneak')) n++; else n = 0
  }
  return n >= 2
}

// Does the player's hitbox (0.6 wide, 1.8 tall; a cell above too for a two-high thing) reach into the cell?
const CONNECTS_RE = /(_pane|_fence|_wall|iron_bars)$/
function inBody (bot, pos, tall = false) {
  const p = bot.entity.position; const e = 0.001
  const top = pos.y + (tall ? 2 : 1)
  return p.x + 0.3 > pos.x + e && p.x - 0.3 < pos.x + 1 - e && p.z + 0.3 > pos.z + e && p.z - 0.3 < pos.z + 1 - e && p.y + 1.8 > pos.y + e && p.y < top - e
}
// Step to the middle of the cell we stand in (off an edge that leans into the cell beside it).
// (SNEAKING, a tick at a time: at a walk a tick is 0.2 of a block and the body swung past the middle - it ended anywhere
//  within 0.3 of it; sneaking a tick is 0.065, the middle is met within `tol`, and a sneaking body leaves no edge. The key
//  goes back to what it was)
// (water: a wading cell counts too - feet in shallow water, a solid floor, head in air: the clay skill's stands are mostly
//  that, and a body drifted off their middle was out of act.dig's eye reach of a block planned from the middle; 2026-11-15)
async function centre (bot, tol = 0.12, { water = false } = {}) {
  let c = bot.entity.position.floored()
  const wades = q => { if (!water) return false; const fl = world.at(bot, q.x, q.y - 1, q.z); const ft = world.at(bot, q.x, q.y, q.z); const hd = world.at(bot, q.x, q.y + 1, q.z); return !!fl && !!ft && !!hd && world.isSolid(fl) && !world.DANGER_FLOOR_RE.test(fl.name) && world.isWaterBlock(ft) && world.isAirish(hd) }
  // (never onto a cell that is no stand - a fire, a fence top, air: centred over a lit campfire the body stood in it, 2026-10-07)
  // (on a slab or a stair the feet are inside the floor's own cell: the stand is the cell over it - world.standCell)
  if (!world.standable(bot, c.x, c.y, c.z) && !wades(c)) { c = world.standCell(bot); if (!world.standable(bot, c.x, c.y, c.z)) return }
  // (the ledge guard's crouch let go first - its own press only (reflex.holdNoSneak): read here as the key's state and put
  //  back after, the guard's crouch was a press with no owner - held, the body at a crawl, until some stop cleared it; audit
  //  R1-1. The guard presses again on its next tick if it still wants it)
  const letGo = reflex.holdNoSneak()
  const was = bot.getControlState('sneak')
  const t0 = Date.now()
  try {
    bot.setControlState('sneak', true)
    while (Date.now() - t0 < 1500) {
      const p = bot.entity.position
      const dx = c.x + 0.5 - p.x; const dz = c.z + 0.5 - p.z
      if (Math.hypot(dx, dz) < tol) break
      await bot.look(Math.atan2(-dx, -dz), 0, true).catch(() => {})
      bot.setControlState('forward', true)
      await ticks(bot, 1)
    }
  } finally { bot.setControlState('forward', false); bot.setControlState('sneak', was); letGo() }
}

// Place `itemName` into the empty cell `pos` against a solid neighbour. Verified by re-read.
//   faceHint: neighbour offsets [dx,dy,dz] to try, in order (the block at pos+offset is clicked)
//   plans:    [{ off:[dx,dy,dz], cy?, yaw? }] instead - an oriented placement (build.js): `cy` is the click
//             height on a SIDE face (>0.5 = the upper half: top slabs, upside-down stairs), `yaw` the direction
//             the player faces when it clicks (stairs and doors take their facing from it). The rotation is
//             set first and the click sent with forceLook 'ignore', so the server records the facing we chose.
//   accept:   block => bool - what counts as placed (default: the item's own block name; a torch item
//             becomes a wall_torch, a birch plank stands in for oak). The caller verifies the block STATE.
//   tall:     the thing is two blocks high (a door): never with our body in the cell above either.
//   twin:     [dx,dy,dz] the second cell the thing fills (a door's top [0,1,0], a bed's head): never our body in it.
//   useRefs:  (sneaking) a block that is used when clicked may be clicked - an attached thing's only face.
//   plan.pitch: the pitch to click with (a barrel facing up is placed looking down, a floor button looking down).
//   noWalk:   place from where we stand or not at all (a walk at a river's edge may go under the water)
//   fromReflex: the caller IS a reflex (climbing out of water, walling off a shooter). The reflex holds the body
//             until its action returns, so waiting for the reflex to clear - or walking, which waits the same way -
//             is waiting on ourselves: each such place hung 120s (the bot floated in a river for 8 minutes,
//             2026-09-22). Implies noWalk.
// (never a burning block into the body's own cells: a campfire is slab-high and goes in where we stand, the body lifted
//  onto it - the builder placed the castle's campfire under its own feet high on the wall and the bot burned there,
//  2026-09-30)
function hotInOurCell (bot, pos, itemName) {
  if (!world.HOT_RE.test(itemName)) return false
  const p = bot.entity.position; const fx = Math.floor(p.x); const fz = Math.floor(p.z); const fy = Math.floor(p.y + 0.01)
  const xs = [fx, Math.floor(p.x - 0.3), Math.floor(p.x + 0.3)]; const zs = [fz, Math.floor(p.z - 0.3), Math.floor(p.z + 0.3)]
  return xs.includes(pos.x) && zs.includes(pos.z) && (pos.y === fy || pos.y === fy + 1 || pos.y === fy - 1)
}
// (WHO LAST TOOK SOMETHING IN HAND: the caller of the last equips - a hand that changed between a place's equip and its click is named by
//  what changed it. Evidence only: dirt in hand 1.1s after stone_bricks was wanted, and nothing in the log says by whom, 2026-12-23)
const equips = new WeakMap()
function watchEquips (bot) {
  if (equips.has(bot) || typeof bot.equip !== 'function') return
  const last = []; equips.set(bot, last); const orig = bot.equip
  bot.equip = function (item, dest) {
    if (!dest || dest === 'hand') { last.push({ t: Date.now(), name: item && item.name, e: new Error() }); if (last.length > 3) last.shift() }
    return orig.apply(this, arguments)
  }
}
function lastEquips (bot) {
  return (equips.get(bot) || []).map(q => `${q.name} ${Date.now() - q.t}ms ago by ${String(q.e.stack).split('\n').slice(2, 4).map(l => l.trim().replace(/^at /, '').replace(/\(?[A-Za-z]:.*[\\/]/, '(')).join(' <- ')}`).join('; ') || 'none seen'
}
// (the cells a wrong block was said for - once each: evidence)
const wrongNoted = new Set()
function key3 (p) { return `${p.x},${p.y},${p.z}` }
async function place (bot, pos, itemName, { faceHint = null, plans = null, accept = null, allowZones = [], timeoutMs = 20000, sneak = true, tall = false, twin = null, useRefs = false, noWalk = false, tell = false, fromReflex = false, keepExit = false, spare = [], mayWalk = null } = {}) {
  if (fromReflex) noWalk = true
  watchEquips(bot)
  // (mayWalk: the caller's word before each walk of ours - no: said by the caller, and the block is not placed)
  // (tell: the caller wants the word when it is a walk that was not allowed - refused without one, a hole was walked to day after day and nothing said why it stayed open, 2026-12-25)
  const stay = label => { const no = noWalk || (!!mayWalk && !mayWalk(label)); if (no && tell) log('act', `place ${itemName} at ${move.fmt(pos)}: not from ${move.fmt(bot.entity.position)} without a walk (${label})`); return no }
  if (tall && !twin) twin = [0, 1, 0]
  const target = new Vec3(pos.x, pos.y, pos.z)
  if (hotInOurCell(bot, pos, itemName)) { log('act', `won't place ${itemName} at ${move.fmt(pos)} - it would burn under my own feet`); return false }
  if (move.inForeign(pos)) { log('act', `won't place ${itemName} at ${move.fmt(pos)} - someone else's place`); return false }
  const placed = accept || (b => b.name === itemName)
  const cur = bot.blockAt(target)
  if (cur && placed(cur)) return true
  // (every refusal says why: a yard hole failed four times running, "0 of 1 fixes done", the reason unsaid - 2026-10-02)
  if (cur && !world.isAirish(cur) && !world.isLiquidWater(cur) && !PLANT_RE.test(cur.name) && !REPLACEABLE_RE.test(cur.name)) { log('act', `place ${itemName} at ${move.fmt(pos)}: ${cur.name} is there`); return false }
  const item = inv.items(bot).find(i => i.name === itemName)
  if (!item) { log('act', `place ${itemName} at ${move.fmt(pos)}: none in the pack`); return false }
  // a torch in the cell takes no block (the server keeps the torch): off with it first. The mine's floor fill tried its
  // own tunnel torch every few seconds for an hour - "the block is still torch", no cobble mined, 2026-09-27
  // (and a flower, a sapling: clearsFirst - here when in reach already, and again after the walk into reach below)
  if (cur && clearsFirst(cur.name) && reach(bot, target, 4.5)) { await digBlock(bot, cur).catch(() => false) }
  const list = plans || (faceHint || [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]).map(off => ({ off }))
  const t0 = Date.now()
  const cancelled = control.token()
  let lastErr = null; let tries = 0
  while (Date.now() - t0 < timeoutMs && tries < 4) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    // (every refusal says why - these two did not, and five "the place itself failed" at the castle's y129-130 in two minutes
    //  left nothing to go on, 2026-10-07 16:10)
    if (cancelled()) { log('act', `place ${itemName} at ${move.fmt(pos)}: stopped - the task was cancelled (control epoch ${control.current()})`); return false }
    if (!fromReflex) await reflex.waitClear()
    { const now = bot.blockAt(target); if (now && placed(now)) return true }
    let ref = null; let face = null; let plan = null
    for (const p of list) {
      const [dx, dy, dz] = p.off
      const nb = bot.blockAt(target.offset(dx, dy, dz))
      if (refUsable(nb, useRefs && sneak, dy === 0 ? itemName : '') || (carpetBed(itemName, p.off, nb) && ((useRefs && sneak) || !USE_REF_RE.test(nb.name)))) { ref = nb; face = new Vec3(-dx, -dy, -dz); plan = p; break }
    }
    if (!ref) { log('act', `place ${itemName} at ${move.fmt(pos)}: nothing solid to place against`); return false }
    // don't place into our own body - the hitbox, not the cell our feet are counted in: a player at x=5.1 is
    // also in the cell at x=4, and the server refuses a block there ("the block is still water", 2026-09-22)
    // nor where a neighbour will GROW into us: a pane/fence/wall beside the new block reaches an arm across its own
    // cell toward it - a pane connected to its new log round the bot and the server pinned it there 10 minutes
    // (2026-09-23). Stand clear of those cells too.
    const grows = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => target.offset(dx, 0, dz)).filter(q => { const b = bot.blockAt(q); return b && CONNECTS_RE.test(b.name) })
    const second = twin && target.offset(twin[0], twin[1], twin[2])
    const clash = () => inBody(bot, pos) || (second && inBody(bot, second)) || grows.some(q => inBody(bot, q))
    if (clash()) {
      if (stay('step aside to place')) return false
      // (STEP ASIDE ONTO A CHOSEN CELL: a stand the world's own rule calls standable - a floor, never a fire, a fence top or
      //  a door - in a column clear of the block's cells, the nearest. The old "anywhere but this cell" goal was met with
      //  the head in the cell, the body went to centre() over a lit campfire's column and burned to death, 2026-10-07)
      const clashCols = [pos].concat(second ? [second] : [], grows)
      const clear = q => !clashCols.some(c0 => c0.x === q.x && c0.z === q.z && q.y <= c0.y && q.y + 1 >= c0.y)
      const me = bot.entity.position.floored(); let st = null; let sd = Infinity
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = -1; dy <= 1; dy++) {
        const q = { x: me.x + dx, y: me.y + dy, z: me.z + dz }
        if (!clear(q) || !world.standable(bot, q.x, q.y, q.z)) continue
        { const fb = world.at(bot, q.x, q.y, q.z); if (fb && world.HOT_RE.test(fb.name)) continue } // (never fire at the feet - it does not block the body; audit) // (standable: a solid floor right under - no drop)
        const d = Math.abs(dx) + Math.abs(dz) + Math.abs(dy); if (d < sd) { sd = d; st = q }
      }
      if (st) await move.goTo(bot, new goals.GoalBlock(st.x, st.y, st.z), { timeoutMs: 5000, dig: false, place: false, label: 'step aside to place' })
      if (clash()) await centre(bot)
      if (clash()) { log('act', `place ${itemName} at ${move.fmt(pos)}: I stand where it (or a pane/fence beside it) would be`); return false }
    }
    // the builder (keepExit): never the block that shuts the last way out of the cell we stand in - it filled a
    // cathedral wall round its own feet and the bot stood walled into a one-wide shaft, sky four blocks up and nothing
    // to climb on, for twenty minutes (2026-09-25). The bunker, the wall-in, the mine's seal mean to shut us in.
    if (keepExit && sealsUsIn(bot, pos)) {
      if (stay('out of the pocket')) return false
      const f = bot.entity.position.floored()
      await move.goTo(bot, new goals.GoalInvert(new goals.GoalNear(f.x, f.y, f.z, 1)), { timeoutMs: 6000, dig: false, place: false, label: 'out of the pocket' })
      if (sealsUsIn(bot, pos)) { log('act', `place ${itemName} at ${move.fmt(pos)}: it would wall me in - left for later`); return false }
    }
    if (!reach(bot, pos, 4.4)) {
      if (stay('reach to place')) return false
      const r = await move.goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), { timeoutMs: 20000, allowZones, label: 'reach to place', spare: [itemName].concat(spare || []) }) // (never the item it walks to place as a stepping stone: move.movementsFor - nor what the caller places next, spare)
      if (!r.ok && !reach(bot, pos, 4.8)) { log('act', `place ${itemName} at ${move.fmt(pos)}: could not get within reach (${r.why}) from ${move.fmt(bot.entity.position)}`); return false }
    }
    // (the flower out of the cell, now in reach - the walk came after the first look: a support placed from 6 blocks off
    //  never cleared its dandelion; audit R1)
    { const now = bot.blockAt(target); if (now && clearsFirst(now.name) && reach(bot, target, 4.8)) await digBlock(bot, now).catch(() => false) }
    // sneak:false is a promise the click goes out standing: held against the ledge crouch (reflex.holdNoSneak) - a chest
    // placed on a wall top went out sneaking and never paired with its twin (2026-09-27)
    const letGo = sneak ? () => {} : reflex.holdNoSneak(); let crouched = false // (the key as it was at the click: let go again by the time it is said)
    try {
      const held = inv.items(bot).find(i => i.name === itemName)
      if (!held) { log('act', `place ${itemName} at ${move.fmt(pos)}: none in the pack at the click - it was there before the walk into reach (${tries} tries so far)`); return false }
      // (in hand already - the next block of a run of the same: no equip round trip; ~0.5s a block went to placing, 2026-10-03)
      if (!bot.heldItem || bot.heldItem.name !== itemName) { const from = held.slot; await bot.equip(held, 'hand'); inv.heldCheck(bot, itemName, from, 'place') }
      // (THE HAND READ AGAIN AT THE CLICK: the look before it takes ticks, and the server places from the hand as it is then - stone_bricks
      //  equipped after a walk that had laid dirt went in as dirt, 2026-12-23 03:12. Changed: the next try takes it in hand again)
      const inHand = () => { const h = bot.heldItem; if (h && h.name === itemName) return true; tries++; lastErr = `the hand changed to ${h ? h.name : 'nothing'} before the click`; log('act', `place ${itemName} at ${move.fmt(pos)}: ${lastErr} (hotbar ${bot.quickBarSlot}) - taking it in hand again; in hand last: ${lastEquips(bot)}`); return false }
      // (and a crouch some other holder pressed is let go too - the hold only stops the guard's own: audit #8)
      bot.setControlState('sneak', !!sneak)
      // (ON A BLOCK THAT IS USED WHEN CLICKED the crouch must be on the wire, not only asked for: a click ahead of it opens the trapdoor it was to build on. Asked AFTER the look, its two
      //  ticks the look's own: before it, whoever let go of the key during the look had the click go out standing. Not down after a second: no click)
      const used = sneak && USE_REF_RE.test(ref.name)
      const down = async () => { if (!used || await sneakDown(bot)) return true; tries++; lastErr = `the crouch would not hold for a click on the ${ref.name}`; return false }
      if (plan.yaw != null || plan.cy != null || plan.cx != null || plan.pitch != null) {
        // the cursor: the centre of the clicked face, or `cy` up a side face
        // (and `cx`, `cz` on a floor or a ceiling: the side of a door's cell it is clicked on is its hinge's)
        const delta = new Vec3(plan.cx != null && face.y !== 0 ? plan.cx : 0.5 + face.x * 0.5, plan.cy != null && face.y === 0 ? plan.cy : 0.5 + face.y * 0.5, plan.cz != null && face.y !== 0 ? plan.cz : 0.5 + face.z * 0.5)
        const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
        const d = ref.position.plus(delta).minus(eye)
        const yaw = plan.yaw != null ? plan.yaw : Math.atan2(-d.x, -d.z)
        await bot.look(yaw, plan.pitch != null ? plan.pitch : Math.atan2(d.y, Math.hypot(d.x, d.z)), true)
        if (!used) await ticks(bot, 2)
        if (!await down() || !inHand()) { await sleep(150); continue } // (whatever took it is still at it: a moment, or the four tries are gone in 0.3s; audit)
        crouched = !!bot.getControlState('sneak')
        await bot._placeBlockWithOptions(ref, face, { forceLook: 'ignore', delta, swingArm: 'right' })
      } else {
        await bot.lookAt(ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5))
        if (!await down() || !inHand()) { await sleep(150); continue } // (whatever took it is still at it: a moment, or the four tries are gone in 0.3s; audit)
        crouched = !!bot.getControlState('sneak')
        await bot.placeBlock(ref, face)
      }
    } catch (e) {
      // placeBlock often times out waiting for the update even when it landed
      lastErr = e.message
    } finally { if (sneak) bot.setControlState('sneak', false); letGo() }
    // (read first, then wait: the place call has mostly seen the server's update already - a fixed 150ms before every look was
    //  most of a block's placing time; a block that lands late is still caught by the later reads)
    for (let w = 0; w < 7; w++) {
      const after = bot.blockAt(target)
      if (w === 0 || (after && placed(after))) openedBy(bot, ref, `placing ${itemName}`, crouched)
      if (after && placed(after)) { try { const fg = require('./foreign'); const hand = require('./hand'); fg.noteOwn(target, after.name); hand.note(bot, target, after.name); if (twin) { const t2 = target.offset(twin[0], twin[1], twin[2]); const b2 = bot.blockAt(t2); if (b2) { fg.noteOwn(t2, b2.name); hand.note(bot, t2, b2.name) } } } catch {} return true } // (our own hand, both halves of a door or a bed - foreign.noteOwn)
      if (w < 6) await sleep(150)
    }
    // (ANOTHER BLOCK WENT IN - the server placed from a hand that is not the one we hold: said with the hotbar, evidence for
    //  which hand the server used. The castle's slab cell took cobblestone, then dirt, the client holding a log, then a
    //  chest, 2026-11-15 04:13; audit hypothesis (d), the held slot out of step with the server's)
    { const now = bot.blockAt(target); if (now && !placed(now) && !world.isAirish(now) && (!cur || now.name !== cur.name) && !wrongNoted.has(key3(target))) { wrongNoted.add(key3(target)); const hot = []; for (let s = 36; s < 45; s++) { const it = bot.inventory.slots[s]; if (it && it.name === now.name) hot.push(s - 36) } log('act', `place ${itemName} at ${move.fmt(pos)}: the server put ${now.name} there - my hand is hotbar ${bot.quickBarSlot} (${bot.heldItem ? bot.heldItem.name : 'empty'}), ${now.name} is in hotbar ${hot.length ? hot.join(',') : 'none'}; in hand last: ${lastEquips(bot)}`) } }
    // (AND OUT WITH IT, when it came from our own hand into an empty cell: the tries left went out against our own dirt - "the block is
    //  still dirt", 7s - and the cell was covered over with it in, 2026-12-23. Never the block that carries us; never the item asked for,
    //  standing another way than `accept` wants - the caller's to judge, and it would go in the same way again; and only with a try left to
    //  fill the cell: a wrong block in a wall is better than a hole; audit)
    if (!fromReflex && tries < 3 && Date.now() - t0 < timeoutMs && (!cur || world.isAirish(cur))) { const now = bot.blockAt(target); if (now && !placed(now) && now.name !== itemName && now.boundingBox === 'block' && bot.heldItem && bot.heldItem.name === now.name && !holdsUsUp(bot, pos) && reach(bot, target, 4.5)) await digBlock(bot, now).catch(() => false) }
    tries++
  }
  // (who stands in the cell: the server refuses a block where a body is, and says no more than "still air")
  const inIt = Object.values(bot.entities || {}).filter(e => { if (!e || !e.position || e.name === 'item' || e.name === 'experience_orb') return false; const w = (e.width || 0.6) / 2; const p = e.position; return p.x + w > target.x && p.x - w < target.x + 1 && p.z + w > target.z && p.z - w < target.z + 1 && p.y + (e.height || 1) > target.y && p.y < target.y + 1 }).map(e => e === bot.entity ? 'myself' : e.name || e.type || '?')
  log('act', `place ${itemName} at ${move.fmt(pos)} failed after ${tries} tries${lastErr ? ': ' + lastErr : ''}${inIt.length ? ` - in the cell: ${inIt.slice(0, 4).join(', ')}` : ''}`)
  return false
}

// Use `itemName` on the block at `pos` - a plant into a flower pot, a water bucket into a cauldron, one more candle onto
// candles (the server's use-item-on-block). Never sneaking: a sneaking use is a plain placing beside it. `accept` says
// when the block there has taken it. Verified by re-read.
// `face` 'up' or 'down': the face clicked (a top slab takes its second half on its underside).
// itemName null: the block itself is used, whatever is in hand (a full composter emptied of its bone meal).
// The one right-click on a block for every caller: a raw activateBlock while the edge guard held sneak was a sneaking
// click - shears on a pumpkin or a nest and a composter's layer came to "+0" (2026-09-27).
// A click that opened or shut what it was not meant to (a trapdoor under a pot or a pickle): said, with which click it was
function openedBy (bot, was, what, crouched) {
  try { if (!was || !/_trapdoor$|_fence_gate$/.test(was.name)) return; const now = bot.blockAt(was.position); const a = String(was.getProperties().open); const b = now && now.name === was.name ? String(now.getProperties().open) : a
    if (a !== b) log('act', `${what}: the click turned the ${was.name} at ${move.fmt(was.position)} open=${b} (sneak ${crouched})`) } catch {}
}
async function useOn (bot, pos, itemName, { accept, face = 'up', allowZones = [], timeoutMs = 15000, noWalk = false, yaw = null } = {}) {
  if (move.inForeign(pos)) { log('act', `won't use ${itemName} on ${move.fmt(pos)} - someone else's place`); return false } // (their composter, their bee nest: foreign.js)
  const target = new Vec3(pos.x, pos.y, pos.z)
  const t0 = Date.now()
  const cancelled = control.token()
  let lastErr = null; let tries = 0; let how = ''
  while (Date.now() - t0 < timeoutMs && tries < 3) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (cancelled()) return false
    await reflex.waitClear()
    const b = bot.blockAt(target)
    if (!b) return false
    if (accept(b)) return true
    if (!reach(bot, pos, 4.4)) {
      if (noWalk) { log('act', `use ${itemName || '(hand)'} on the block at ${move.fmt(pos)}: out of reach (and not to walk)`); return false }
      const r = await move.goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), { timeoutMs: 20000, allowZones, label: 'reach to use' })
      if (!r.ok && !reach(bot, pos, 4.8)) { log('act', `use ${itemName || '(hand)'} on the block at ${move.fmt(pos)}: could not get within reach (${r.why})`); return false }
    }
    const held = itemName ? inv.items(bot).find(i => i.name === itemName) : null
    if (itemName && !held) { log('act', `use ${itemName} on the block at ${move.fmt(pos)}: none in the pack`); return false }
    // (a use with no item is the block's own - never with a full bucket in the hand: a lava bucket held turns the click
    //  into a placing; audit 2026-09-28)
    if (!itemName && bot.heldItem && /_bucket$/.test(bot.heldItem.name)) await bot.unequip('hand').catch(() => {})
    // (the hold: the ledge crouch presses sneak again otherwise, between this let-go and the click - reflex.holdNoSneak)
    const letGo = reflex.holdNoSneak()
    const under = bot.blockAt(target.offset(0, -1, 0)); let crouched = false
    // (an axe with a shield worn: the server reads an unsneaking axe click as the shield's raise and strips nothing -
    //  vanilla AxeItem's blocking-intent rule; 634 dead clicks 2026-09-28. A player shift-clicks, and so do we. Only the
    //  tools the shield takes the click from - inv.shieldTakesClick: the axe, and since 26.3 the hoe and the shovel: a
    //  sneaking click skips the block's own use, which is what shears on a pumpkin and a composter's layer are)
    const secondary = inv.shieldTakesClick(bot, itemName, b)
    const wear = () => { const h = bot.heldItem; return h && h.maxDurability ? h.durabilityUsed || 0 : null }; let w0 = null
    try {
      if (held) await bot.equip(held, 'hand')
      w0 = wear(); bot.setControlState('sneak', secondary)
      const up = face !== 'down'
      // (`yaw`: the look the use takes its direction from - a fence gate opened turns to it - else straight at the face)
      const aim = target.offset(0.5, up ? 1 : 0, 0.5)
      if (yaw != null) { const e = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0); const d = aim.minus(e); await bot.look(yaw, Math.atan2(d.y, Math.hypot(d.x, d.z)), true) } else await bot.lookAt(aim, true)
      if (secondary) await sneakDown(bot); else await ticks(bot, 2) // (the look on the wire - and the key down with it)
      // (A CAULDRON TAKES THE BUCKET ITSELF - the one block that does: the full-bucket guard took it out of the hand before each click, and no
      //  cauldron of the castle was ever filled, 2026-12-24. Read again at the click: gone, the bucket would pour on what is there)
      const click = () => { crouched = !!bot.getControlState('sneak'); const go = () => bot.activateBlock(b, new Vec3(0, up ? 1 : -1, 0), new Vec3(0.5, up ? 1 : 0, 0.5)); if (yaw == null) return go()
        // (THE LOOK STAYS WHERE IT WAS PUT: activateBlock turns the head to the block's middle before it clicks, so a gate opened to that look and not to `yaw`, 2026-12-25)
        const look = bot.lookAt; const back = () => { if (bot.lookAt === hold) bot.lookAt = look }; const hold = async () => { back() }; bot.lookAt = hold
        return Promise.resolve(go()).finally(back) }
      const isPot = () => { const n = bot.blockAt(target); return !!n && /(^|_)cauldron$/.test(n.name) }
      if (/^(water|lava|powder_snow)_bucket$/.test(itemName || '') && isPot()) await reflex.pouring(click); else await click()
    } catch (e) { lastErr = e.message } finally { if (secondary) bot.setControlState('sneak', false); letGo() }
    for (let w = 0; w < 6; w++) {
      await sleep(150)
      const after = bot.blockAt(target)
      if (after && accept(after)) { openedBy(bot, under, `using ${itemName || '(hand)'} on ${after.name}`, crouched); return true }
    }
    openedBy(bot, under, `using ${itemName || '(hand)'} on ${b.name}, which did not take it`, crouched); how = ` (${face} face, ${crouched ? 'sneaking' : 'standing'}${w0 != null ? `, wear ${w0}>${wear()}` : ''})` // (a click spent on the trapdoor is one the pot or the pickle never got)
    tries++
  }
  log('act', `use ${itemName || '(hand)'} on the block at ${move.fmt(pos)} failed after ${tries} tries${lastErr ? ': ' + lastErr : ''}${how}`)
  return false
}

// Pour a bucket (`itemName`: water_bucket, lava_bucket) into the empty cell `pos`: a bucket is no block item - the
// server casts its own ray from the player's look and fills the cell in front of the face it hits (vanilla
// BucketItem.use), so the look goes to the centre of a solid neighbour's face toward the cell and the item is used.
// `plans` as place(); `accept` block => bool. Verified by re-read.
// The eye must be on the cell's side of that face: from behind it the ray meets another face first and the water lands
// somewhere else - inside the build, on the crops (2026-09-27). A face we stand behind is no plan.
async function pour (bot, pos, itemName, { plans, accept, allowZones = [], timeoutMs = 15000, noWalk = false, asAir = [], probe = false, into = false } = {}) {
  if (move.inForeign(pos)) { log('act', `won't pour ${itemName} at ${move.fmt(pos)} - someone else's place`); return false }
  const target = new Vec3(pos.x, pos.y, pos.z)
  const t0 = Date.now()
  const cancelled = control.token()
  let tries = 0
  // (NEVER A WATERLOGGABLE FACE: a bucket used on a wall, a fence, a slab fills THAT block - the water goes into it, not
  //  the cell beside it. The hub's well was poured against its own rim walls: each pour waterlogged a wall, the leak fix dug
  //  it out, the next pour did it again - every bucket spent, the well still dry, the walls redone, 2026-10-04)
  const loggable = b => { try { return b && Object.prototype.hasOwnProperty.call(b.getProperties() || {}, 'waterlogged') } catch { return false } }
  // (`into`: the water is for the block that stands in the cell - a trapdoor, a stair drawn wet: the look ends on that block itself, on the middle of one of its boxes, or of a box's top (over a tub's rim the top is all one sees). The bucket is the item's use, not a
  //  click on the block, so a trapdoor does not swing)
  const refs = () => into ? (b => b && loggable(b) ? (b.shapes || []).flatMap(s => [(s[1] + s[4]) / 2, s[4] - 0.01].map(y => ({ ref: b, at: target.offset((s[0] + s[3]) / 2, y, (s[2] + s[5]) / 2) }))) : [])(bot.blockAt(target)) : (plans || []).map(p => {
    const nb = bot.blockAt(target.offset(p.off[0], p.off[1], p.off[2]))
    return refUsable(nb) && !loggable(nb) ? { ref: nb, face: new Vec3(-p.off[0], -p.off[1], -p.off[2]) } : null
  }).filter(Boolean)
  const faceCentre = ({ ref, face, at }) => at || ref.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
  // the eye past the face's plane, on the cell's side
  const eyeAt = p => (p || bot.entity.position).offset(0, bot.entity.eyeHeight || 1.62, 0)
  const faced = (r, eye = eyeAt()) => {
    if (r.at) return true
    const c = faceCentre(r)
    return (eye.x - c.x) * r.face.x + (eye.y - c.y) * r.face.y + (eye.z - c.z) * r.face.z > 0.05
  }
  // THE BUCKET'S RAY, as the server casts it: cell by cell from the eye, 4.5 at most, through air and liquids only - the first block it meets
  // ends it, grass, a flower and a carpet too - and the water goes into the open cell before that one. { hit, prev }, or null for none in reach.
  // A rim wall between the eye and the well's floor took the water (waterlogged), twice a morning, every bucket spent and the well
  // still dry, 2026-10-05; a cane bed's source stood on the bank beside its trench, 2026-12-23 05:51
  // (every cell of the line, no samples: a corner it clips is the server's hit; audit)
  // (A THIN BLOCK ENDS IT ONLY WHERE IT STANDS: the server's ray goes by a block's outline. Read as a full cube, the open trapdoor before the
  //  forge's trough hid it from the room in front, over whose edge it is poured, and the only stands left were two inside that no walk gets to:
  //  30s a round and no water, 2026-12-24 09:43. Those whose outline is the shape they collide with alone - a fence's, a wall's, a carpet's is
  //  another - and cleared by a margin: a bucket that touches one fills it)
  const THIN_RE = /_trapdoor$|_door$|_slab$|_stairs$/; const CLEAR = 0.04
  const passes = (b, e, far) => /^(air|cave_air|void_air|water|lava|bubble_column)$/.test(b.name) || (THIN_RE.test(b.name) && !!(b.shapes && b.shapes.length) && !reflex.blocksLine(b, e, far, CLEAR))
  const tk = k => k.x + ',' + k.y + ',' + k.z
  const ray = (e, d, open = null) => {
    const len = d.norm(); if (len < 0.01) return null
    const o = [e.x, e.y, e.z]; const v = [d.x / len, d.y / len, d.z / len]; const c = o.map(Math.floor)
    const next = v.map((w, i) => w ? ((w > 0 ? c[i] + 1 : c[i]) - o[i]) / w : Infinity); const step = v.map(w => w ? Math.abs(1 / w) : Infinity)
    let prev = null; let t = 0; const far = e.offset(v[0] * 4.5, v[1] * 4.5, v[2] * 4.5)
    while (t <= 4.5) {
      const q = new Vec3(c[0], c[1], c[2]); const b = bot.blockAt(q); if (!b) return null
      if (!passes(b, e, far) && !(open && open.has(tk(q)))) return { hit: q, prev }
      prev = q
      const a = next[0] <= next[1] && next[0] <= next[2] ? 0 : next[1] <= next[2] ? 1 : 2
      t = next[a]; c[a] += Math.sign(v[a]); next[a] += step[a]
    }
    return null
  }
  // (a clear line to the face's centre: it ends on that block, out of the cell)
  const clear = (r, eye = eyeAt()) => { const h = ray(eye, faceCentre(r).minus(eye), new Set(into ? asAir : [tk(target), ...asAir])); return into ? !!h && h.hit.equals(target) : !!h && !!h.prev && h.prev.equals(target) && h.hit.equals(r.ref.position) }
  // WHERE THE WATER WILL GO, asked as the click is made, along the look as it is now: the line was judged from one place and the bucket
  // used from another, the body still coming off its walk
  const lands = () => { const y = bot.entity.yaw; const p = bot.entity.pitch; const h = ray(eyeAt(), new Vec3(-Math.sin(y) * Math.cos(p), Math.sin(p), -Math.cos(y) * Math.cos(p))); return into ? !!h && h.hit.equals(target) : !!h && !!h.prev && h.prev.equals(target) }
  // (a face whose look did not end in the cell is not asked for again from that stand: the same look ends the same way; audit)
  const missed = new Set(); const mk = (r, st) => tk(r.at || r.ref.position) + '@' + tk(st)
  // (no clear line from here: a stand near the cell that has one - walked to, nothing dug or placed; none, no pour at all and
  //  the bucket kept)
  // (the eye stands on the floor's own top: a slab's is half a block down; a wall's or a fence's 1.5 is no stand a walk ever
  //  steps up onto - the top of the well's rim wall was picked, "could not reach the stand ... (timeout)", 2026-10-05.
  //  Nearest first, a few of them: the caller walks to the next when one cannot be reached)
  const floorTop = world.floorTop // (the one rule: world.floorTop)
  const clearStands = () => {
    const me = bot.entity.position.floored(); const out = []
    for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -2; dy <= 3; dy++) {
      const st = new Vec3(target.x + dx, target.y + dy, target.z + dz)
      if ((!dx && !dz && dy <= 0 && dy > -2) || !world.standable(bot, st.x, st.y, st.z)) continue // (never with the feet or the head in it)
      const top = floorTop(bot.blockAt(st.offset(0, -1, 0))); if (top > 1.01) continue
      const eye = st.offset(0.5, top - 1 + (bot.entity.eyeHeight || 1.62), 0.5)
      if (eye.distanceTo(target.offset(0.5, 0.5, 0.5)) > 4.4) continue
      if (!refs().some(r => !missed.has(mk(r, st)) && faced(r, eye) && clear(r, eye))) continue
      out.push({ st, d: st.distanceTo(me) })
    }
    return out.sort((a, b) => a.d - b.d).slice(0, 3).map(o => o.st)
  }
  const clearStand = () => clearStands()[0] || null
  // (the PROBE: a stand with a clear line exists - with the cells in asAir taken as opened? build.placeCell asks before it opens a
  //  wall of the build for a pour boxed in by its own rim; nothing walked, nothing poured)
  if (probe) return !!(refs().find(r => faced(r) && clear(r)) || clearStand())
  while (Date.now() - t0 < timeoutMs && tries < 3) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (cancelled()) return false
    await reflex.waitClear()
    const cur = bot.blockAt(target)
    if (cur && accept(cur)) return true
    if (!inv.items(bot).some(i => i.name === itemName)) { log('act', `pour ${itemName} at ${move.fmt(pos)}: no ${itemName} in the pack - the bucket is empty`); return false }
    if (!refs().length) { log('act', `pour ${itemName} at ${move.fmt(pos)}: nothing solid to pour against`); return false }
    if (!reach(bot, pos, 4.4)) {
      if (noWalk) return false
      const r = await move.goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), { timeoutMs: 20000, allowZones, label: 'reach to pour' })
      if (!r.ok && !reach(bot, pos, 4.8)) return false
    }
    // (never from inside the cell: the ray starts in it - a step out of it first, to a stand with a clear line. Given up there, a cane bed's
    //  trench was dug, its water carried 128 blocks and not poured, because the last block dug was the one under the feet, 2026-12-23 05:37)
    const inside = inBody(bot, pos)
    if (inside && noWalk) { log('act', `pour ${itemName} at ${move.fmt(pos)}: I stand in the cell`); return false }
    const pickHere = () => { const st = bot.entity.position.floored(); return refs().find(r => !missed.has(mk(r, st)) && faced(r) && clear(r)) }
    let pick = inside ? null : pickHere()
    if (!pick) {
      const sts = noWalk ? [] : clearStands()
      if (!sts.length) { log('act', `pour ${itemName} at ${move.fmt(pos)}: no stand near it with a clear line to a face to pour against - the bucket kept`); return false }
      for (const st of sts) {
        if (cancelled()) return false
        const r = await move.goTo(bot, new goals.GoalBlock(st.x, st.y, st.z), { timeoutMs: 15000, stuckMs: 6000, dig: false, place: false, allowZones, label: 'to a clear line to pour' })
        if (!r.ok) { log('act', `pour ${itemName} at ${move.fmt(pos)}: could not reach the stand ${move.fmt(st)} with a clear line (${r.why})`); continue }
        pick = inBody(bot, pos) ? null : pickHere()
        if (pick) break
        log('act', `pour ${itemName} at ${move.fmt(pos)}: at ${move.fmt(st)} and still no clear line`)
      }
      if (!pick) { log('act', `pour ${itemName} at ${move.fmt(pos)}: none of ${sts.length} stand(s) with a clear line reached - the bucket kept`); return false }
    }
    const held = inv.items(bot).find(i => i.name === itemName)
    if (!held) { log('act', `pour ${itemName} at ${move.fmt(pos)}: the bucket is empty`); return false }
    const letGo = reflex.holdNoSneak() // (no crouch during the use: reflex.holdNoSneak)
    let off = false
    try {
      await reflex.pouring(async () => { // (the one click a full bucket is for: reflex's guard lets it through)
        await bot.equip(held, 'hand')
        bot.setControlState('sneak', false)
        for (let i = 0; i < 10; i++) { await bot.lookAt(faceCentre(pick), true); await ticks(bot, 2); off = !lands(); if (!off) break }
        if (off) return
        bot.activateItem()
        await sleep(100)
        bot.deactivateItem()
      })
    } catch {} finally { letGo() }
    if (off) { log('act', `pour ${itemName} at ${move.fmt(pos)}: from ${move.fmt(bot.entity.position)} the look does not end in it - not poured`); missed.add(mk(pick, bot.entity.position.floored())); tries++; continue }
    for (let w = 0; w < 6; w++) {
      await sleep(150)
      const after = bot.blockAt(target)
      if (after && accept(after)) return true
    }
    tries++
  }
  log('act', `pour ${itemName} at ${move.fmt(pos)} failed after ${tries} tries`)
  return false
}

// Fill an empty bucket at the still water `pos` (a source: vanilla's empty bucket takes SOURCE fluid only), looking at
// the water's surface. True when the pack holds one more water bucket than before - the one fill every gatherer uses
// (the forager's own right-click never checked it had filled, 2026-09-27).
// `liquid`: 'water' (the default) or 'lava' - a lava source fills the same way and the pack must show a lava bucket
// (the furnaces' fuel: one bucket smelts a hundred, 2026-09-28). The walk here is water's only: lava is never walked up
// to by this - its gatherer stands the bot on its own chosen ground first and passes noWalk.
async function fill (bot, pos, { allowZones = [], timeoutMs = 12000, noWalk = false, liquid = 'water' } = {}) {
  if (liquid !== 'water' && liquid !== 'lava') throw new Error(`fill: no bucket of ${liquid}`)
  if (move.inForeign(pos)) { log('act', `won't take the ${liquid} at ${move.fmt(pos)} - someone else's place`); return false }
  const full = liquid + '_bucket'
  if (liquid === 'lava') noWalk = true
  const target = new Vec3(pos.x, pos.y, pos.z)
  const t0 = Date.now()
  const cancelled = control.token()
  let tries = 0
  // (a source over magma or soul sand reads bubble_column: a bucket takes that up as the water it is. Not known, thirteen obsidian's water ran on over them, 2026-12-24 13:28)
  const still = w => { try { return !!w && (w.name === liquid || (liquid === 'water' && w.name === 'bubble_column')) && Number((w.getProperties() || {}).level || 0) === 0 } catch { return false } }
  while (Date.now() - t0 < timeoutMs && tries < 3) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    if (cancelled()) return false
    await reflex.waitClear()
    if (!still(bot.blockAt(target))) { log('act', `fill a bucket at ${move.fmt(pos)}: no still ${liquid} there`); return false }
    const empty = inv.items(bot).find(i => i.name === 'bucket')
    if (!empty) { log('act', `fill a bucket at ${move.fmt(pos)}: no empty bucket in the pack`); return false }
    if (!reach(bot, pos, 4.4)) {
      if (noWalk) return false
      const r = await move.goTo(bot, new goals.GoalNear(pos.x, pos.y + 1, pos.z, 2), { timeoutMs: 20000, allowZones, label: 'reach the water' })
      if (!r.ok && !reach(bot, pos, 4.8)) return false
    }
    const had = inv.count(bot, full)
    const letGo = reflex.holdNoSneak() // (no crouch during the use: reflex.holdNoSneak)
    try {
      await bot.equip(empty, 'hand')
      bot.setControlState('sneak', false)
      await bot.lookAt(target.offset(0.5, 0.85, 0.5), true)
      await ticks(bot, 2)
      bot.activateItem()
      await sleep(100)
      bot.deactivateItem()
    } catch {} finally { letGo() }
    for (let k = 0; k < 6; k++) { await sleep(150); if (inv.count(bot, full) > had) return true }
    tries++
  }
  log('act', `fill a bucket at ${move.fmt(pos)} failed after ${tries} tries`)
  return false
}

function droppedItems (bot, radius) {
  const me = bot.entity.position
  return Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(me) <= radius)
}

// Walk over dropped items near here. Skips drops in water/lava or far below.
// drops we could not reach stay skipped for a while across calls (a log stuck in the leaves was walked
// at after every single log of a tree)
const unreachableDrops = new Map() // entity id -> time given up
// WHERE A DROP COMES TO REST: the cell over the first floor below it, or the water's. A block just dug drops from its own height, and
// the pickup starts before it lands: walked to in the air, the planner climbed to it on dirt - over a cut stalk it dug the stalk's foot
// and stood the dirt in its place, 2026-12-23 04:28. (No floor within 6, or not loaded: as it is)
function landingOf (bot, p) {
  const x = Math.floor(p.x); const z = Math.floor(p.z)
  for (let y = Math.floor(p.y + 0.01); y > p.y - 7; y--) {
    const here = world.at(bot, x, y, z); const under = world.at(bot, x, y - 1, z)
    if (!here || !under) break
    if (here.boundingBox === 'block' || world.isWaterBlock(here) || world.isLavaBlock(here) || under.boundingBox === 'block') return { x: p.x, y, z: p.z }
  }
  return p
}
// (A DROP BORN INSIDE A BLOCK - a nest's combs, popped in the nest's own cell - is pushed out of a side and falls: read at once, its landing was the nest's top, the body
//  climbed up there past the edge the combs had gone over, and three honeycomb lay below until they were gone, 10:23, 11:24 and 11:34 on 2026-12-23. Waited for: out
//  of the block and still, three seconds at most (the server tells an item's place about once a second; audit). One lying ON a slab or a field is in that cell too, and no lower than its top)
function inBlock (bot, p) {
  const b = world.at(bot, p.x, p.y, p.z); if (!b || b.boundingBox !== 'block') return false
  const x = p.x - Math.floor(p.x); const y = p.y - Math.floor(p.y); const z = p.z - Math.floor(p.z)
  return (b.shapes || []).some(s => x > s[0] && x < s[3] && z > s[2] && z < s[5] && y >= s[1] && y < s[4] - 0.05)
}
async function outOfBlock (bot, d, cancelled) {
  if (!inBlock(bot, d.position)) return
  let last = d.position.clone(); let still = 0
  for (const t = Date.now(); Date.now() - t < 3000 && d.isValid !== false && !cancelled();) {
    await sleep(100)
    still = d.position.distanceTo(last) < 0.02 ? still + 1 : 0; last = d.position.clone()
    if (still >= 3 && !inBlock(bot, d.position)) return
  }
}
// (again: those given up a moment ago as well - the caller has waited for the server's next word of where they lie)
async function collectDrops (bot, { radius = 8, maxMs = 15000, only = null, again = false, dig = true, place = true } = {}) {
  const t0 = Date.now()
  let picked = 0
  const tried = new Set(); const walks = new Map()
  for (const [id, at] of unreachableDrops) if (Date.now() - at > 120000) unreachableDrops.delete(id)
  if (!again) for (const id of unreachableDrops.keys()) tried.add(id)
  const cancelled = control.token()
  while (Date.now() - t0 < maxMs && !cancelled()) {
    await new Promise(r => setImmediate(r)) // yield: never spin on resolved promises
    const me = bot.entity.position
    const drops = droppedItems(bot, radius).filter(e => !tried.has(e.id) && Math.abs(e.position.y - me.y) < 6 && (!only || only(e))) // (only: the drops asked for)
    if (!drops.length) break
    drops.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))
    const d = drops[0]
    tried.add(d.id)
    await outOfBlock(bot, d, cancelled)
    if (d.isValid === false) continue // (into the pack on its way down)
    const to = landingOf(bot, d.position)
    const cell = world.at(bot, to.x, to.y, to.z)
    if (cell && (world.isLavaBlock(cell))) continue
    // a drop floating in deep water is not worth a drowning (it sank there in the old runtime twice)
    if (cell && world.isWaterBlock(cell) && world.isWaterBlock(world.at(bot, to.x, to.y - 1, to.z))) continue
    const before = inv.items(bot).reduce((s, i) => s + i.count, 0)
    // (on a lit campfire: from beside it, the pack's reach is a block round the body - its own cell is no goal the planner may reach; audit)
    const w = await move.goTo(bot, new goals.GoalNear(to.x, to.y, to.z, world.hotBlock(cell) ? 1 : 0.5), { timeoutMs: 8000, stuckMs: 4000, label: 'pickup', dig, place })
    // (there: until it is in the pack, a second at most - a fresh drop cannot be taken for half of one, and called out of reach after a
    //  quarter it lay there two minutes. Drifted on in the water meanwhile: after it again, three walks a drop; audit)
    const has = () => inv.items(bot).reduce((s, i) => s + i.count, 0) > before
    for (const t = Date.now(); Date.now() - t < (w.ok ? 1000 : 250) && d.isValid !== false && !has() && !cancelled();) await sleep(50)
    if (d.isValid === false) await sleep(50) // (gone from the ground: the pack's word follows)
    if (has()) picked++
    else if (d.isValid) {
      const n = (walks.get(d.id) || 0) + 1; walks.set(d.id, n)
      if (w.ok && n < 3 && Math.hypot(d.position.x - to.x, d.position.z - to.z) > 1) tried.delete(d.id); else unreachableDrops.set(d.id, Date.now())
    }
  }
  return picked
}

module.exports = { ARM, installServerDig, centre, sneakDown, skippedDrop: id => unreachableDrops.has(id), SOIL_PLANT_RE, clearsFirst, lastDigWhy: () => lastDigWhy, grounded, settleAfterClose, openSettled, digRefusal, sealsUsIn, holdsUsUp, fallBelow, stepOff, dig, digBlock, place, useOn, pour, fill, collectDrops, droppedItems, reach, inBody, sleep, ticks, carpetBed, refUsable, PLANT_RE, NO_REF_RE, USE_REF_RE, NO_FACE_RE, REPLACEABLE_RE }
