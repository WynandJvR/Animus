'use strict'
// Minecraft 26.2 + 26.3 support ahead of the npm releases (the live server moved to 26.2 on 2026-09-22;
// minecraft-data 3.117.0 stops at 26.1). Overlays the pc 26.2 data from upstream's `pc_26_2`
// branch onto the installed minecraft-data and adds 26.2 wherever the libraries list 26.1.
// 26.3 (protocol 777): installs the committed home-made data set in ./mc263 (built by tools/mc263/build-data.js from the
// 26.2 data + ViaVersion's 26.2->26.3 changes) as pc/26.3, the 26.3 wire types minecraft-protocol needs
// (mc263/lib/nmp-types.js) and the 26.3 packet meanings for mineflayer (mc263/lib/mineflayer-compat.js), and adds 26.3
// wherever the libraries list 26.2. Both versions resolve after one run.
// Re-run after every npm install in bot2/ (idempotent). Delete once minecraft-data/mineflayer ship 26.2/26.3.
//   node patch-mc262.js [dataCloneDir]
const fs = require('fs')
const path = require('path')
const cp = require('child_process')

const nm = path.join(__dirname, 'node_modules')
const pkg = path.join(nm, 'minecraft-data')
const data = path.join(pkg, 'minecraft-data', 'data')

function fetchData (dir) {
  if (fs.existsSync(path.join(dir, 'data', 'pc', '26.2', 'protocol.json'))) return dir
  console.log('[mc262] fetching pc_26_2 data from PrismarineJS/minecraft-data')
  fs.rmSync(dir, { recursive: true, force: true })
  const git = (...a) => cp.execFileSync('git', a, { stdio: 'inherit', env: Object.assign({}, process.env, { MSYS_NO_PATHCONV: '1' }) })
  git('clone', '-q', '--depth', '1', '--filter=blob:none', '--sparse', '-b', 'pc_26_2', 'https://github.com/PrismarineJS/minecraft-data.git', dir)
  git('-C', dir, 'sparse-checkout', 'set', '--no-cone', '/data/pc/26.2/', '/data/pc/common/', '/data/dataPaths.json', '/data/pc/1.20.3/windows.json')
  return dir
}

// --quiet (the panel runs this on every Start): only what was CHANGED is said, a run with nothing to do says nothing
const QUIET = process.argv.includes('--quiet')
const say = (...a) => { if (!QUIET) console.log(...a) }
function patchData (srcDir) {
  const have = JSON.parse(fs.readFileSync(path.join(data, 'dataPaths.json'), 'utf8'))
  if (have.pc['26.2'] && fs.existsSync(path.join(data, 'pc', '26.2', 'protocol.json'))) { say('[mc262] minecraft-data already has 26.2'); return }
  const src = fetchData(srcDir) // (fetched only when it is needed: a Start with the data in place needs neither git nor the network)
  fs.cpSync(path.join(src, 'data/pc/26.2'), path.join(data, 'pc/26.2'), { recursive: true })
  fs.mkdirSync(path.join(data, 'pc/1.20.3'), { recursive: true })
  fs.copyFileSync(path.join(src, 'data/pc/1.20.3/windows.json'), path.join(data, 'pc/1.20.3/windows.json'))
  for (const f of ['features.json', 'protocolVersions.json', 'versions.json']) fs.copyFileSync(path.join(src, 'data/pc/common', f), path.join(data, 'pc/common', f))
  have.pc['26.2'] = JSON.parse(fs.readFileSync(path.join(src, 'data/dataPaths.json'), 'utf8')).pc['26.2']
  fs.writeFileSync(path.join(data, 'dataPaths.json'), JSON.stringify(have, null, 2))
  cp.execFileSync(process.execPath, [path.join(pkg, 'bin', 'generate_data.js')], { cwd: pkg, stdio: 'inherit' })
  console.log('[mc262] minecraft-data patched')
}

// 26.3: the committed data set in ./mc263 becomes pc/26.3; the common version lists keep 26.2 and gain 26.3
const MC263 = path.join(__dirname, 'mc263')
function patchData263 () {
  const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'))
  const writeIfChanged = (f, s) => { if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') === s) return false; fs.writeFileSync(f, s); return true }
  let changed = false
  const dst = path.join(data, 'pc', '26.3')
  fs.mkdirSync(dst, { recursive: true })
  for (const f of fs.readdirSync(MC263).filter(f => f.endsWith('.json') && f !== 'dataPaths.json')) {
    changed = writeIfChanged(path.join(dst, f), fs.readFileSync(path.join(MC263, f), 'utf8')) || changed
  }
  // protocolVersions: the mc263 list is upstream's 26.3 list (a superset); keep any installed entry it lacks
  const pvFile = path.join(data, 'pc', 'common', 'protocolVersions.json')
  const pv = readJson(path.join(MC263, 'common', 'protocolVersions.json'))
  const keys = new Set(pv.map(x => JSON.stringify(x)))
  for (const x of readJson(pvFile)) if (!keys.has(JSON.stringify(x))) pv.push(x)
  changed = writeIfChanged(pvFile, JSON.stringify(pv, null, 2)) || changed
  const vFile = path.join(data, 'pc', 'common', 'versions.json')
  const v = readJson(vFile)
  for (const x of readJson(path.join(MC263, 'common', 'versions.json'))) if (!v.includes(x)) v.push(x)
  changed = writeIfChanged(vFile, JSON.stringify(v, null, 2)) || changed
  const have = readJson(path.join(data, 'dataPaths.json'))
  const entry = readJson(path.join(MC263, 'dataPaths.json'))
  if (JSON.stringify(have.pc['26.3']) !== JSON.stringify(entry)) {
    have.pc['26.3'] = entry
    fs.writeFileSync(path.join(data, 'dataPaths.json'), JSON.stringify(have, null, 2))
    changed = true
  }
  if (!changed && fs.readFileSync(path.join(pkg, 'data.js'), 'utf8').includes("'26.3'")) { say('[mc263] minecraft-data already has 26.3'); return }
  cp.execFileSync(process.execPath, [path.join(pkg, 'bin', 'generate_data.js')], { cwd: pkg, stdio: 'inherit' })
  console.log('[mc263] minecraft-data patched')
}

// 26.3 code files: copied next to the library code that loads them (every installed copy of the library)
const FILES = [
  ['minecraft-protocol/src/datatypes/mc263-types.js', 'lib/nmp-types.js'],
  ['mineflayer/lib/mc263compat.js', 'lib/mineflayer-compat.js']
]
function copyFiles () {
  for (const [f, src] of FILES) {
    const lib = f.split('/')[0]
    const dirs = [path.join(nm, lib), ...fs.readdirSync(nm).map(d => path.join(nm, d, 'node_modules', lib))].filter(p => fs.existsSync(p))
    if (!dirs.length) throw new Error('[mc263] not installed: ' + lib)
    const body = fs.readFileSync(path.join(MC263, src), 'utf8')
    for (const d of dirs) {
      const p = path.join(d, f.slice(lib.length + 1))
      if (fs.existsSync(p) && fs.readFileSync(p, 'utf8') === body) continue
      fs.writeFileSync(p, body)
      console.log('[mc263] wrote', path.relative(nm, p))
    }
  }
}

// the libraries gate on version lists: 26.2 goes wherever 26.1 is listed, 26.3 wherever 26.2 is.
// [file, from, to, done]: an edit is skipped when its file already contains `done` (default: `to`)
const EDITS = [
  ['prismarine-chunk/src/index.js', "26.1: require('./pc/1.18/chunk')\n", "26.1: require('./pc/1.18/chunk'),\n    26.2: require('./pc/1.18/chunk')\n", '26.2: require'],
  ['prismarine-chunk/src/index.js', "26.2: require('./pc/1.18/chunk')\n", "26.2: require('./pc/1.18/chunk'),\n    26.3: require('./pc/1.18/chunk')\n", '26.3: require'],
  ['prismarine-physics/lib/features.json', /"26\.1"\]/g, '"26.1", "26.2"]', '"26.2"'],
  ['prismarine-physics/lib/features.json', /"26\.2"\]/g, '"26.2", "26.3"]', '"26.3"'],
  // (an OPEN TRAPDOOR OVER A LADDER, facing as it does, is climbed - vanilla since 1.9 and still in 26.3 (LivingEntity
  //  onClimbable, trapdoorUsableAsLadder); the library lists it to 1.20 only, so the client fell where the server climbs - the
  //  castle's shaft hatch, 2026-11-14. The physics, the planner (move.js) and the walk model (rooms.js) one reading:
  //  world.climbableTrapdoor)
  ['prismarine-physics/lib/features.json', '"Trapdoors placed directly above ladders become climbable",\n    "versions": ["1.9", "1.10", "1.11", "1.12", "1.13", "1.14", "1.15", "1.16", "1.17", "1.18", "1.19", "1.20"]', '"Trapdoors placed directly above ladders become climbable",\n    "versions": ["1.9", "1.10", "1.11", "1.12", "1.13", "1.14", "1.15", "1.16", "1.17", "1.18", "1.19", "1.20", "1.21", "26.1", "26.2", "26.3"]'],
  ['mineflayer/lib/version.js', "'26.1']", "'26.1', '26.2']", "'26.2'"],
  ['mineflayer/lib/version.js', "'26.2']", "'26.2', '26.3']", "'26.3'"],
  ['minecraft-protocol/src/version.js', "'26.1']", "'26.1', '26.2']", "'26.2'"],
  ['minecraft-protocol/src/version.js', "'26.2']", "'26.2', '26.3']", "'26.3'"],
  // 26.3 wire types (entity movement steps, position paths, BitSet masks) for the protocol compiler (mc263/lib/nmp-types.js)
  ['minecraft-protocol/src/transforms/serializer.js', "    compiler.addTypes(require('../datatypes/compiler-minecraft'))\n", "    compiler.addTypes(require('../datatypes/compiler-minecraft'))\n    compiler.addTypes(require('../datatypes/mc263-types')) // 26.3 wire types (bot2 patch-mc262.js)\n"],
  // 26.3 packet meanings (dig action numbers, punch, animate ids), installed before any plugin listens (mc263/lib/mineflayer-compat.js)
  ['mineflayer/lib/loader.js', '    bot.supportFeature = bot.registry.supportFeature\n', "    bot.supportFeature = bot.registry.supportFeature\n    if (versionData['>=']('26.3')) require('./mc263compat')(bot) // 26.3 packet meanings (bot2 patch-mc262.js)\n"],
  // the 26.3 teleport accept carries the position the client ends up at (older versions' serializers ignore the extra fields)
  ['mineflayer/lib/plugins/physics.js', "      bot._client.write('teleport_confirm', { teleportId: packet.teleportId })\n", "      bot._client.write('teleport_confirm', { teleportId: packet.teleportId, x: pos.x, y: pos.y, z: pos.z, yaw: newYaw, pitch: newPitch }) // 26.3: + where we end up\n"],
  // ...and nothing after it: a 26.3 server takes the position from the accept. The position_look older clients send on top is a
  // second position inside one client tick, which 26.3 answers with a kick ("invalid_player_movement": at most one position
  // per tick, the tick closed by the client's tick_end - Paper 26.3 handleMovePlayer; ViaBackwards 26.3->26.2 swallows it too)
  ['mineflayer/lib/plugins/physics.js', "    // After death/respawn, delay the forced position_look response.\n", "    if (bot._client.__mc263compat) { // 26.3: the accept carried the position - no move packet on top (bot2 patch-mc262.js)\n      const oldPos = new Vec3(lastSent.x, lastSent.y, lastSent.z)\n      lastSent.x = pos.x\n      lastSent.y = pos.y\n      lastSent.z = pos.z\n      lastSent.yaw = newYaw\n      lastSent.pitch = newPitch\n      lastSent.onGround = bot.entity.onGround\n      lastSent.flags = { onGround: bot.entity.onGround, hasHorizontalCollision: undefined }\n      respawnTimer = 0\n      shouldUsePhysics = true\n      bot.jumpTicks = 0\n      lastSentYaw = bot.entity.yaw\n      lastSentPitch = bot.entity.pitch\n      bot.emit('move', oldPos)\n      bot.emit('forcedMove')\n      return\n    }\n\n    // After death/respawn, delay the forced position_look response.\n", '26.3: the accept carried the position'],
  // the client's tick end, every tick in play: mineflayer never sent it, and a 26.3 server counts positions per client tick -
  // without it the SECOND position packet of the session is the kick. Sent even when the tick's listeners threw (finally):
  // a tick left open makes the next tick's position the second one. 'clientTick' just before it: a sender with its own clock
  // (the boat ride) hands its packets to the tick instead of writing between two of them
  ['mineflayer/lib/plugins/physics.js', "  function tickPhysics (now) {\n", "  function tickPhysics (now) {\n    try {\n      tickPhysicsBody(now)\n      if (bot._client.__mc263compat && bot._client.state === 'play') bot.emit('clientTick') // what must go out INSIDE this tick (bot2 boat.js)\n    } finally {\n      if (bot._client.__mc263compat && bot._client.state === 'play') bot._client.write('tick_end', {}) // 26.3: closes the client tick (bot2 patch-mc262.js)\n    }\n  }\n\n  function tickPhysicsBody (now) {\n", 'function tickPhysicsBody'],
  // mineflayer keeps ONE stateId, the last one seen on any window. A 26.2 server keeps sending player-
  // inventory (window 0) slot updates while a crafting table is open, so every table click went out with
  // window 0's stateId, the server answered each with a full resync, the resync reset the cursor the
  // craft loop thought it held, and sticks landed as planks: no table recipe ever completed. Track it per window.
  ['mineflayer/lib/plugins/inventory.js', 'const listener = packet => { stateId = packet.stateId }', 'const listener = packet => { stateId = packet.stateId; stateIds[packet.windowId] = packet.stateId } // 26.2 per-window stateId'],
  ['mineflayer/lib/plugins/inventory.js', '  let stateId = -1\n', '  let stateId = -1\n  const stateIds = {}\n'],
  ['mineflayer/lib/plugins/inventory.js', '        windowId: window.id,\n        stateId,\n        slot,', '        windowId: window.id,\n        stateId: stateIds[window.id] ?? stateId,\n        slot,'],
  // a modern server says "you got out" as the vehicle's passenger list WITHOUT us (set_passengers boat []); mineflayer
  // only knew the old "vehicle -1" form, kept bot.vehicle set, and the bot "drove" a boat it had left, 15 minutes at
  // sea until a drowned killed it (2026-09-23, traced with bot2 `boatout`)
  ['mineflayer/lib/plugins/entities.js', "        bot.vehicle = bot.entities[entityId]\n        bot.emit('mount')\n      }\n    }\n", "        bot.vehicle = bot.entities[entityId]\n        bot.emit('mount')\n      }\n    } else if (bot.vehicle && bot.vehicle.id === entityId) { const v = bot.vehicle; bot.vehicle = null; bot.emit('dismount', v) } // 26.2 dismount\n"],
  // (not 26.2-specific) a .schem's int properties were read as the number itself, not its place in the value list: a
  // list that starts at 1 came out one higher - acacia leaves distance=7 read as cherry leaves, 4 candles as a white
  // candle (the castle schematic, 2026-09-27)
  // a registry entry that arrives WITHOUT data (the entry form allows it; minecraft-protocol itself sends packs:[], so
  // this is a guard, not the cause of the empty biome - that was prismarine-block's static lookup, below): the merge threw
  // on the missing element - the static biome of the same name stands in
  ['prismarine-registry/lib/pc/transforms.js', "    const equivalent = staticData.biomesByName[name]\n    return Object.assign(biome.element, {", "    const equivalent = staticData.biomesByName[name]\n    if (!biome.element) biome.element = {} // known-pack entry: no data sent, the static biome stands in\n    return Object.assign(biome.element, {"],
  // ...and the blocks looked their biome up in the STATIC data of the version (its ids are not the server's: id 29 read ""),
  // through a table captured at load that the server's registry later replaces - the live registry, read at lookup time
  ['prismarine-block/index.js', "  return provider(registry, { Biome: require('prismarine-biome')(version), version })", "  return provider(registry, { Biome: require('prismarine-biome')(registry), version }) // the live registry: the server's biome ids"],
  ['prismarine-biome/index.js', "  const biomes = registry.biomes\n  return function Biome (id) {\n    return biomes?.[id] || { ...emptyBiome, id }", "  return function Biome (id) {\n    return registry.biomes?.[id] || { ...emptyBiome, id } // (read now: the server's registry replaces the table after load)"],
  // MINING FATIGUE III AND IV TEN TIMES TOO SLOW: 0.0027 and 0.00081, where this server digs at 0.3^level - grass 8.3 s and dirt 6.9 s with a stone shovel, measured 2026-12-24 16:07 (0.027). The planner
  // prices its digs with it. The same figure as bot.digTime's (main.js)
  ['prismarine-block/index.js', "      case 3: return 0.0027\n      default: return 8.1E-4\n", "      case 3: return 0.027 // (0.3 ** level: bot2)\n      default: return 0.0081\n"],
  ['prismarine-schematic/lib/states.js', "  if (value === 'true') return 0\n", "  if (state.values && state.values.includes(value)) return state.values.indexOf(value) // int lists start at 1\n  if (value === 'true') return 0\n"],
  // pathfinder: a gate/door opened on the way (useOne) shifts the next "place" off the list - undefined when it was the
  // last - and left `placing` set: every physics tick after read placingBlock.y and threw, 20 a second, the body frozen
  // (2026-09-29, the sheep pen's gate). Placing ends when there is nothing left to place.
  ['mineflayer-pathfinder/index.js', "          lockUseBlock.release()\n          placingBlock = nextPoint.toPlace.shift()\n", "          lockUseBlock.release()\n          placingBlock = nextPoint.toPlace.shift()\n          if (!placingBlock) placing = false // (the last one: nothing left to place)\n"],
  ['mineflayer-pathfinder/index.js', "      const block = stateMovements.getScaffoldingItem()\n", "      if (!placingBlock) { placing = false; return } // (nothing to place: never read .y of nothing)\n      const block = stateMovements.getScaffoldingItem()\n"],
  // ...and ANY throw in the pathfinder's tick costs a path reset, never the reflexes: it is a physicsTick listener attached
  // before bot2's, and a listener that throws ends the emit - the edge guard, the creeper hold, air, fight and eat never
  // ran for the two minutes above (audit). bot2 counts 'path_error' (move.js)
  // (a gate or door the path opens refused the click: upstream said it only on the console - retried every tick, the body
  //  stopped, unseen. bot2 logs 'path_use_error' and the watchdog alarms on a streak at one spot; audit)
  ['mineflayer-pathfinder/index.js', "          console.error(err)\n", "          bot.emit('path_use_error', { pos: placingBlock ? { x: placingBlock.x, y: placingBlock.y, z: placingBlock.z } : null, err })\n"],
  ['mineflayer-pathfinder/index.js', "  function monitorMovement () {\n", "  function monitorMovement () { try { monitorMovement0() } catch (e) { try { resetPath('path_error') } catch {} bot.emit('path_error', e) } } // (bot2: a throw is one reset)\n  function monitorMovement0 () {\n"],
  // THE STEP ONLY A SPRINT JUMP MAKES, at a belly under the sprint's 18 (movementsFor): the walker tries line and jump in its own
  // simulation and with none of them passing holds NO key - a diagonal step up past a leaf at head height, food 15 and 16, stood
  // still 35s two evenings running on the way home from the mine, reset and planned the same step again, 2026-12-23 02:03 and
  // 02:14. One sprint jump costs next to nothing; its own simulation still has to land it
  ['mineflayer-pathfinder/index.js', "      bot.setControlState('jump', true)\n      bot.setControlState('sprint', false)\n    } else {\n      bot.setControlState('forward', false)\n", "      bot.setControlState('jump', true)\n      bot.setControlState('sprint', false)\n    } else if (!stateMovements.allowSprinting && bot.food > 6 && physics.canSprintJump(path)) { // (bot2: only a sprint jump makes this step)\n      bot.setControlState('jump', true)\n      bot.setControlState('sprint', true)\n    } else {\n      bot.setControlState('forward', false)\n"],
  // A WAYPOINT ON WHAT THE BODY WALKS THROUGH: postProcessPath stands each node on top of the block in its feet cell, read raw
  // from the world - an OPEN trapdoor or a door, which the movements walk through (non-physical: bot2's movementsFor), was
  // stood on: the waypoint one block over the floor and pulled toward the plate, the body jumped into the plate for it -
  // "stuck x3, next node <x.703125,y,z.5>", a trap at the castle's east passage twice a day, 2026-10-07. A feet block
  // the movements call non-physical is no floor: the block under it is (the upstream fallback). One rule - the movements'
  // own verdict, never a list of names (castlewalktest counts the class)
  // THE WAY BACK AFTER A PLACE OUTLIVED THE PATH: placing a block under a node beside it (LOSWhenPlacingBlocks), the
  // pathfinder walks back to the node's centre - returningPos - and every tick until it gets there it does nothing else:
  // no plan, no goal, forward held toward it. resetPath (a new goal, setGoal(null), a stuck reset) never cleared it, so a
  // return the body could not make - the server pinned it a step short - held the body 11 minutes: every walk "stuck x3,
  // next -, 0 nodes", the escape acting on a frozen body, until a relog, 2026-10-07 14:45. A reset abandons the return
  ['mineflayer-pathfinder/index.js', "    placing = false\n    pathUpdated = false\n", "    placing = false\n    returningPos = null // (bot2: a reset abandons the walk back to a placed node - it held every walk after it)\n    pathUpdated = false\n"],
  // ...and THE RETURN ITSELF NEVER ARRIVED ON A LOW FLOOR: moveToBlock judged "centred" by the 3D distance to the node, whose
  // y is the cell's - on a bottom slab the feet stand 0.5 under it, the distance never fell under 0.2, and the forward key
  // was held at the node's middle for good (the 14:45 body stood on a spruce slab, y 125.50 against a node at 126). The
  // centring it is for is across the floor: judged on x and z
  ['mineflayer-pathfinder/index.js', "    if (bot.entity.position.distanceSquared(targetPos) > minDistanceSq) {\n", "    if ((bot.entity.position.x - targetPos.x) ** 2 + (bot.entity.position.z - targetPos.z) ** 2 > minDistanceSq) { // (bot2: centred across the floor - a slab's feet stand under the node's y)\n"],
  ['mineflayer-pathfinder/index.js', "      let np = getPositionOnTopOf(b)\n", "      let np = (b && b.shapes.length && stateMovements && (() => { try { return stateMovements.getBlock(b.position, 0, 0, 0).physical === false } catch { return false } })()) ? null : getPositionOnTopOf(b) // (bot2: a block the movements walk through is no floor)\n"],
  // A STEP PRICES ITS CELL ONCE: getMoveForward added exclusionStep(blockC) itself and then safeOrBreak(blockC), whose
  // first line adds it again - every cell a straight step goes into was priced twice, so each "dear, not refused" price of
  // 50 or more (a remembered trap 50, a fall's takeoff 60, the pen 50, a crown leaf 70) was a wall to the planner while the
  // walk model - one price a cell - walked it: legs noPath along ways the search found, "the walks and the model disagree"
  // (a ladder cell's fall price, 2026-11-15 00:24). The explicit one stays where safeOrBreak(blockC) is skipped (a gate
  // opened on the way)
  ['mineflayer-pathfinder/lib/movements.js', "    let cost = 1 // move cost\n    cost += this.exclusionStep(blockC)\n", "    let cost = 1 // move cost\n    if (this.canOpenDoors && blockC.openable && blockC.shapes && blockC.shapes.length !== 0) cost += this.exclusionStep(blockC) // (bot2 patch-mc262.js: priced ONCE - safeOrBreak(blockC) below prices it on every other step)\n", 'priced ONCE - safeOrBreak(blockC)'],
  // THE START ON A SLAB, by the body, never by the ground flag: the planner starts a body standing on a block shorter than
  //  a cell (a bottom slab, a trapdoor) one cell up, on top of it - only while bot.entity.onGround reads true. mineflayer
  //  reads it false a tick at a time standing still on a slab ("ground flag corrected to TRUE" - body.js), and the start
  //  fell INTO the slab's own cell: every move from there a bridge onto the cell under it (air - nothing to click) or a
  //  drop - noPath, the partial path walked off the ledge's lip, 8 blocks, the slab row by the chimney campfires,
  //  2026-11-15 02:16:57 ("gave up (noPath x3) ... onGround false; next node x,y"). The feet resting on a top
  //  of ANY of the block's shapes is standing on it - a stair's low step too (its high one tops the cell; audit F24-1)
  ['mineflayer-pathfinder/index.js', "      const offset = (b && dy > 0.001 && bot.entity.onGround && !stateMovements.emptyBlocks.has(b.type)) ? 1 : 0\n", "      const offset = (b && dy > 0.001 && (bot.entity.onGround || (b.shapes && b.shapes.some(s => Math.abs(dy - s[4]) < 0.002))) && !stateMovements.emptyBlocks.has(b.type)) ? 1 : 0 // (bot2 patch-mc262.js: the feet on a top of the block's own stand on it, whatever the ground flag)\n", 'the feet on a top of the block\'s own stand on it'],
  // A LADDER ENTERED FROM THE SIDE ALONG ITS PLATE: climbing up, the path's point in a ladder cell is the plate's own top
  //  (getPositionOnTopOf - 0.297 in from the plate's wall): the body is steered INTO the plate, to press on it and climb.
  //  From below, or square at the plate, it does; from a side PARALLEL to the plate - a doorway beside the shaft - the body
  //  lines up on the plate's line before the cell and stops on the plate's end, and jumps there for ever: the castle's
  //  south shaft, "couldn't reach the step in front of the door at x,y,z", the body at z .7 = the plate end
  //  plus its half width, 2026-11-15 02:33-02:40. The FIRST point of a ladder column is where the body may stand beside
  //  the plate (its inner face + the half width + 0.02), at the cell's floor as a descent's point is; the points above it
  //  keep the plate's top - the press that climbs
  ['mineflayer-pathfinder/index.js', "      if (np === null) np = getPositionOnTopOf(bot.blockAt(new Vec3(curPoint.x, curPoint.y - 1, curPoint.z)))\n      if (np) {\n", "      if (np === null) np = getPositionOnTopOf(bot.blockAt(new Vec3(curPoint.x, curPoint.y - 1, curPoint.z)))\n      if (np && b && b.type === ladderId && b.shapes.length === 1) { // (bot2 patch-mc262.js: a ladder column's first point beside its plate, never on it)\n        const pv = i > 0 ? path[i - 1] : bot.entity.position\n        if (Math.floor(pv.x) !== b.position.x || Math.floor(pv.z) !== b.position.z) {\n          const sh = b.shapes[0]; const fx = sh[3] - sh[0] < 1; const fz = sh[5] - sh[2] < 1\n          const at = (lo, hi) => lo === 0 ? hi + 0.32 : hi === 1 ? lo - 0.32 : 0.5\n          np = new Vec3(b.position.x + (fx ? at(sh[0], sh[3]) : 0.5), b.position.y, b.position.z + (fz ? at(sh[2], sh[5]) : 0.5))\n        }\n      }\n      if (np) {\n", 'first point beside its plate, never on it'],
  // (AND ITS HATCH - an open trapdoor over the ladder, climbed as the ladder (movements' climbable, world.climbableTrapdoor): come
  //  onto from the floor beside it, the shaft's first cell is the hatch's, and its point was the ladder's top under it, 0.297 in.
  //  AND THE PRESS IS THE CLIMB'S ALONE - from BELOW in the column: "in the column already" was read off the body's cell, and a
  //  body leaning over the shaft from the floor beside it is in that cell with its feet above it. The next replan (several a
  //  second) put the point back on the plate, no step or jump of the physics' own check got there, every key let go: 67s over
  //  the hatch and a climb-out at the castle's west shaft, 2026-12-22 20:52)
  ['mineflayer-pathfinder/index.js', "if (np && b && b.type === ladderId && b.shapes.length === 1) {", "if (np && b && b.shapes.length === 1 && (b.type === ladderId || (/_trapdoor$/.test(b.name) && !!stateMovements && stateMovements.getBlock(b.position, 0, 0, 0).climbable))) {"],
  ['mineflayer-pathfinder/index.js', "        if (Math.floor(pv.x) !== b.position.x || Math.floor(pv.z) !== b.position.z) {\n", "        if (Math.floor(pv.x) !== b.position.x || Math.floor(pv.z) !== b.position.z || pv.y >= b.position.y) { // (from below alone it is the climb's press)\n"],
  // THE ROUTE HANDED OUT IS A COPY, never the search's own cells: a search longer than a tick hands out its best route so far,
  //  postProcessPath moves that route's points onto the blocks' tops and middles IN PLACE - and the points were the cells the
  //  search still had open. The goal cell seen but not yet taken (a dear last step: beside a campfire, 30) had its
  //  coordinates moved off the goal: never the end again, the whole site searched, "noPath", from the start - every walk to
  //  the west shaft's landing timed out, 41s on the ladder, 2026-12-22 21:43. 7 castle walks replayed: 5 found, 7 with this
  ['mineflayer-pathfinder/lib/astar.js', "    path.push(node.data)\n", "    path.push(Object.assign(Object.create(Object.getPrototypeOf(node.data)), node.data)) // (bot2 patch-mc262.js: a copy - the path is tidied in place)\n"],
  // A CORNER ROUNDED IN A CURRENT: the walker aims straight at its next point, and a diagonal one round a rock corner puts only
  //  the free side's share of the stroke that way, the rest into the rock: 0.02 a tick swimming, half of it 0.011, against the
  //  current's 0.014 - the body bobbed in one place 59s and the pocket's webs were given up, 2026-12-23 12:24. Afloat and against
  //  rock on one side: the whole stroke along the free side till the body is past the corner (0.2 off the point's middle = its
  //  half width inside the column), then straight at the point as ever. (Rock is what stands at the head's height: a bank one high is climbed by the push
  //  against it - steered off that push, a pool's far bank was never got onto, 0 of 18 where it had been 18; audit)
  ['mineflayer-pathfinder/index.js', "    bot.look(Math.atan2(-dx, -dz), 0)\n    bot.setControlState('forward', true)\n    bot.setControlState('jump', false)\n", "    if (bot.entity.isInWater) { // (bot2 patch-mc262.js: round a corner afloat - along the free side while the other is against rock)\n      const rock = (x, z) => { const w = bot.blockAt(new Vec3(x, p.y + 1, z), false); return !!w && w.boundingBox === 'block' }\n      const sx = Math.abs(dx) > 0.2 && [-0.29, 0.29].some(o => rock(p.x + Math.sign(dx) * 0.35, p.z + o))\n      const sz = Math.abs(dz) > 0.2 && [-0.29, 0.29].some(o => rock(p.x + o, p.z + Math.sign(dz) * 0.35))\n      if (sz && !sx && Math.abs(dx) > 0.2) dz = 0\n      else if (sx && !sz && Math.abs(dz) > 0.2) dx = 0\n    }\n    bot.look(Math.atan2(-dx, -dz), 0)\n    bot.setControlState('forward', true)\n    bot.setControlState('jump', false)\n", '(bot2 patch-mc262.js: round a corner afloat'],
  // GoalLookAtBlock's reach was measured to the wrong end: from the feet to a point 1.6 OVER the block, where the eye is 1.6
  //  over the FEET. A log 3 to 5 over the feet, in a player's reach, was never "reached" - the walk towered for a stand
  //  above it and ran its 20s out, three times in one spruce morning, the log then dug in 0.8s - and a block 4 or 5 below
  //  was "reached" from out of reach. And its faces were read from the node's corner: beside a block at eye height, on its
  //  east or south, no face at all. 2026-12-22
  ['mineflayer-pathfinder/lib/goals.js', "    if (node.distanceTo(this.pos.offset(0, this.entityHeight, 0)) > this.reach) return false\n", "    if (node.distanceTo(this.pos.offset(0, 0.5 - this.entityHeight, 0)) > this.reach) return false // (bot2 patch-mc262.js: the eye to the block's middle)\n"],
  ['mineflayer-pathfinder/lib/goals.js', "    const dx = node.x - (this.pos.x + 0.5)\n    const dy = node.y + this.entityHeight - (this.pos.y + 0.5) // -0.5 because the bot position is calculated from the block position that is inside its feet so 0.5 - 1 = -0.5\n    const dz = node.z - (this.pos.z + 0.5)\n    // Check y first then x and z\n", "    const dx = node.x - this.pos.x // (bot2 patch-mc262.js: the node's middle to the block's - half a block off, one side of every block had no face)\n    const dy = node.y + this.entityHeight - (this.pos.y + 0.5) // -0.5 because the bot position is calculated from the block position that is inside its feet so 0.5 - 1 = -0.5\n    const dz = node.z - this.pos.z\n    // Check y first then x and z\n"],
  // pathfinder's fullStop SET the body on the middle of its cell, whatever stood there: into a bamboo stalk or a dripstone in the cell (the server
  //  refuses, sets it back, the next stop does it again: "PINNED", 40s of a jungle on 2026-12-24; 375 of 1173 server corrections had the client at
  //  exactly .5,.5), and off a ledge the body stood on by a corner - 11 blocks down out of a jungle's edge, no key held, 01:16 that night. Only where
  //  the way there is clear of every block's shape, and where a body on the ground still has ground under it; else it stays where it stands
  ['mineflayer-pathfinder/index.js', "    if (Math.abs(bot.entity.position.x - blockX) > 0.2) { bot.entity.position.x = blockX }\n    if (Math.abs(bot.entity.position.z - blockZ) > 0.2) { bot.entity.position.z = blockZ }\n", "    // (bot2 patch-mc262.js: only through free space, and never off the ground the body stands on)\n    const pos = bot.entity.position\n    const touches = (x1, x2, z1, z2, y1, y2, held) => { // (held: not what the body is in already - out of it is a way too)\n      for (let x = Math.floor(x1); x <= Math.floor(x2); x++) for (let z = Math.floor(z1); z <= Math.floor(z2); z++) for (let y = Math.floor(y1) - 1; y <= Math.floor(y2); y++) { // (a cell lower: a fence is 1.5 high)\n        const b = bot.blockAt(new Vec3(x, y, z), false)\n        if (!b) return true\n        for (const s of b.shapes || []) if (x + s[0] < x2 && x + s[3] > x1 && z + s[2] < z2 && z + s[5] > z1 && y + s[1] < y2 && y + s[4] > y1 && !(held && held(x, y, z, s))) return true\n      }\n      return false\n    }\n    const E = 0.001; const R = 0.3 - E\n    const inIt = (x, y, z, s) => x + s[0] < pos.x + R && x + s[3] > pos.x - R && z + s[2] < pos.z + R && z + s[5] > pos.z - R && y + s[1] < pos.y + 1.8 - E && y + s[4] > pos.y + E\n    // (how far down the ground must be found: standing, a step; in the air over a ledge, a jump's height - and the first tick after the server has set the\n    //  body somewhere says \"not on the ground\" of one that stands: looked for, not taken from the flag alone)\n    const under = bot.entity.onGround ? 0.6 : touches(pos.x - R, pos.x + R, pos.z - R, pos.z + R, pos.y - 1.5, pos.y) ? 1.5 : 0\n    const mayStand = (x, z) => !touches(x - R, x + R, z - R, z + R, pos.y + E, pos.y + 1.8 - E) &&\n      !touches(Math.min(pos.x, x) - R, Math.max(pos.x, x) + R, Math.min(pos.z, z) - R, Math.max(pos.z, z) + R, pos.y + E, pos.y + 1.8 - E, inIt) &&\n      (!under || touches(x - R, x + R, z - R, z + R, pos.y - under, pos.y))\n    const offX = () => Math.abs(pos.x - blockX) > 0.2\n    const offZ = () => Math.abs(pos.z - blockZ) > 0.2\n    if (offX() && offZ() && mayStand(blockX, blockZ)) { pos.x = blockX; pos.z = blockZ }\n    if (offX() && mayStand(blockX, pos.z)) { pos.x = blockX }\n    if (offZ() && mayStand(pos.x, blockZ)) { pos.z = blockZ }\n    if (offX() && mayStand(blockX, pos.z)) { pos.x = blockX } // (free now that the other way is)\n"],
  // LEANING OUT OVER NOTHING the plan began in the air cell beside the ledge: a block asked for against nothing, refused, planned again. It begins on the cell
  //  that holds the body, its middle first
  ['mineflayer-pathfinder/index.js', "    let start\n    if (options.startMove) {\n", "    let start; let lean = null\n    if (options.startMove) {\n"],
  ['mineflayer-pathfinder/index.js', "      start = new Move(p.x, p.y + offset, p.z, movements.countScaffoldingItems(), 0)\n    }\n", "      start = new Move(p.x, p.y + offset, p.z, movements.countScaffoldingItems(), 0)\n      // (bot2 patch-mc262.js: LEANING OUT OVER NOTHING, held by the next cell's edge: the way begins on the cell that holds the body, its middle first. From the\n      //  air cell a block was asked for against nothing, refused, planned again, for good)\n      if (startPos === bot.entity.position && bot.entity.onGround && dy < 0.01) {\n        const has = (x, y, z) => { const q = bot.blockAt(new Vec3(x, y, z), false); return !q || (q.shapes || []).length > 0 }\n        if (!has(p.x, p.y - 1, p.z) && !has(p.x, p.y, p.z)) {\n          let best = Infinity\n          for (const ox of [-0.299, 0, 0.299]) for (const oz of [-0.299, 0, 0.299]) {\n            const x = Math.floor(startPos.x + ox); const z = Math.floor(startPos.z + oz); const d = Math.hypot(x + 0.5 - startPos.x, z + 0.5 - startPos.z)\n            if (d < best && has(x, p.y - 1, z) && !has(x, p.y, z) && !has(x, p.y + 1, z)) { best = d; lean = new Move(x, p.y, z, start.remainingBlocks, 0) }\n          }\n          if (lean) start = lean\n        }\n      }\n    }\n    const fromLean = path => { if (lean) path.unshift(new Move(lean.x, lean.y, lean.z, lean.remainingBlocks, 0)); return path }\n"],
  ['mineflayer-pathfinder/index.js', "    let result = astarContext.compute()\n", "    let result = astarContext.compute()\n    fromLean(result.path)\n"],
  ['mineflayer-pathfinder/index.js', "      result = astarContext.compute()\n      if (optimizePath)", "      result = astarContext.compute()\n      fromLean(result.path)\n      if (optimizePath)"],
  // A HALF ANSWER IS WALKED, NEVER BUILT; A FINISHED ONE OUTLIVES ITS OWN BLOCKS: a search runs 30 ms a tick and hands out its best way so far, and the body set off on it, digs and
  //  places and all. A block it laid or dug lies beside the path, the path is reset, the search begins again from nothing - so a long one never ended: 66 resets in one 45s leg, the same
  //  dirt laid and dug on the brick chimney, five minutes at dusk on 2026-12-24 (18:41-18:46), while the whole search finds the way round the west in 4400 nodes. So:
  //  - while it runs only free steps are taken, and none after the ground changed (thinkStill: it went back down from its own fresh block) - held with ground under the feet alone, treading water afloat;
  //  - a finished answer the body has walked away from is asked anew from here;
  //  - the finished way's own dig or block (ownChange) is no reset - it was found with that change in it; the nodes behind it are tidied when their turn comes (tidied);
  //  - a way cut short by the clock is followed to its end, and the next one asked for from there.
  //  Never under a reflex (hurried, move.bindBot): a flight takes the half answer
  ['mineflayer-pathfinder/index.js', "  let returningPos = null\n", "  let returningPos = null\n  // (bot2 patch-mc262.js: A HALF ANSWER IS WALKED, NEVER BUILT - see there)\n  let thinkStill = false; let wholeWay = false; let digAt = null; let heldAt = -Infinity\n  const ownChange = w => {\n    const at = (x, y, z) => w.position.x === x && w.position.y === y && w.position.z === z\n    if (digging && digAt && at(digAt.x, digAt.y, digAt.z)) return w.boundingBox === 'empty' && !w.getProperties().waterlogged && !/water|lava/.test(w.name)\n    return !!(placing && placingBlock && !placingBlock.useOne) && at(placingBlock.x + placingBlock.dx, placingBlock.y + placingBlock.dy, placingBlock.z + placingBlock.dz) && w.boundingBox === 'block'\n  }\n  const hurried = () => { try { return !!(bot.pathfinder.hurried && bot.pathfinder.hurried()) } catch { return false } }\n"],
  ['mineflayer-pathfinder/index.js', "    if (!stopPathing && path.length > 0) bot.emit('path_reset', reason)\n", "    if (!stopPathing && path.length > 0) bot.emit('path_reset', reason)\n    thinkStill = /^(block_updated|place_error|dig_error|left_the_way)$/.test(reason || '')\n"],
  ['mineflayer-pathfinder/index.js', "  bot.pathfinder.isBuilding = () => placing\n", "  bot.pathfinder.isBuilding = () => placing\n  bot.pathfinder.thinking = () => performance.now() - heldAt < 300 // (held until the search is done)\n"],
  ['mineflayer-pathfinder/index.js', "      const curPoint = path[i]\n", "      const curPoint = path[i]\n      if (curPoint.tidied) continue\n"],
  ['mineflayer-pathfinder/index.js', "      if (curPoint.toBreak.length > 0 || curPoint.toPlace.length > 0) break\n", "      if (curPoint.toBreak.length > 0 || curPoint.toPlace.length > 0) break\n      curPoint.tidied = true\n"],
  ['mineflayer-pathfinder/index.js', "    if (!oldBlock || !newBlock) return\n", "    if (!oldBlock || !newBlock) return\n    // (the way's own dig or block, the one it is at: it was found with that change in it)\n    if (wholeWay && !astartTimedout && ownChange(newBlock)) return\n"],
  ['mineflayer-pathfinder/index.js', "      results.path = postProcessPath(results.path)\n", "      results.path = postProcessPath(results.path)\n      // (the answer begins where the search began: walked away from it on the half answers, it is asked anew from here, standing)\n      if (results.status !== 'partial' && results.path.length && !thinkStill && !hurried() && bot.entity.onGround && !bot.entity.isInWater && Math.min(...results.path.map(n => bot.entity.position.distanceTo(n))) > 1.6) { resetPath('left_the_way', false); fullStop(); return }\n"],
  ['mineflayer-pathfinder/index.js', "      path = results.path\n      astartTimedout = results.status === 'partial'\n", "      path = results.path\n      astartTimedout = results.status === 'partial'; wholeWay = !astartTimedout\n"],
  ['mineflayer-pathfinder/index.js', "          path = results.path\n          astartTimedout = results.status === 'partial'\n", "          path = results.path\n          astartTimedout = results.status === 'partial'; wholeWay = !astartTimedout\n"],
  ['mineflayer-pathfinder/index.js', "    const p = bot.entity.position\n", "    const p = bot.entity.position\n    if (astartTimedout && astarContext && !digging && !placing && !hurried()) {\n      // (stood still only with ground under the feet: stopped in a jump it drops into the gap; afloat it treads water. Nothing is laid or dug meanwhile, wherever it is)\n      const wet = bot.entity.isInWater; const foot = bot.entity.onGround && !wet; const cut = nextPoint.toBreak.length > 0; const lay = nextPoint.toPlace.some(q => !q.useOne)\n      if (cut || lay || (thinkStill && foot)) {\n        heldAt = lastNodeTime = performance.now()\n        if (wet) { bot.clearControlStates(); bot.setControlState('jump', true) } else if (foot || lay) fullStop()\n        return\n      }\n    }\n"],
  ['mineflayer-pathfinder/index.js', "        digging = true\n        const b = nextPoint.toBreak.shift()\n", "        digging = true\n        const b = nextPoint.toBreak.shift(); digAt = b\n"],
  ['mineflayer-pathfinder/index.js', "\n    let dx = nextPoint.x - p.x\n", "\n    if (!nextPoint.tidied) { path = postProcessPath(path); nextPoint = path[0] } // (its digs and blocks are done: where the body stands on it is read now)\n    let dx = nextPoint.x - p.x\n"],
  ['mineflayer-pathfinder/index.js', "          stateGoal = null\n        }\n", "          stateGoal = null\n        } else if (!hurried()) pathUpdated = false // (the end of a way cut short by the clock: the next one is asked for from here)\n"]
]
function patchGates () {
  for (const [f, from, to, done] of EDITS) {
    const copies = [path.join(nm, f), ...fs.readdirSync(nm).map(d => path.join(nm, d, 'node_modules', f))].filter(p => fs.existsSync(p))
    if (!copies.length) throw new Error('[mc262] not installed: ' + f)
    for (const p of copies) {
      const s = fs.readFileSync(p, 'utf8')
      if (s.includes(done || to)) continue
      const t = s.replace(from, to)
      if (t === s) throw new Error('[mc262] pattern not found in ' + p)
      fs.writeFileSync(p, t)
      console.log('[mc262] patched', path.relative(nm, p))
    }
  }
}

patchData(process.argv.slice(2).find(a => !a.startsWith('--')) || path.join(__dirname, '.mc262-data'))
patchData263()
copyFiles()
patchGates()
for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}minecraft-data${path.sep}`)) delete require.cache[k]
if (!require(pkg)('26.2')) throw new Error('[mc262] minecraft-data still has no 26.2')
const v263 = require(pkg)('26.3')
if (!v263 || v263.version.version !== 777) throw new Error('[mc263] minecraft-data still has no 26.3')
say('[mc262] ok - 26.2 and 26.3 ready')
