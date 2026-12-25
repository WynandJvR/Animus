'use strict'
// Control API on the same port the Animus panel and the brain already use. /state keeps the
// fields the panel reads. /op/cmd is the operator console; /cmd is the brain (chat + looking).
const http = require('http')
const world = require('./world')
const inv = require('./inventory')
const mem = require('./memory')
const reflex = require('./reflex')
const { log, tail } = require('./log')

function send (res, code, body) {
  const s = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(code, { 'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json' })
  res.end(s)
}

// WHO MAY CALL: the panel, the brain, the supervisor and the scripts - programs on this machine, none of them a browser.
// The API has no password, so a web page must never reach it: with `Access-Control-Allow-Origin: *` on every answer, any
// site open in the operator's browser could read /state and /config (the server address, the account name, the operators,
// where the base is) and POST /op/cmd - a text/plain POST needs no preflight - to drive the body. So: no CORS header, a
// request a browser marks as coming from a page (Origin, or Sec-Fetch-Site other than "none") is refused, and the Host
// must be this machine's own name - a hostile domain re-pointed at 127.0.0.1 (DNS rebinding) arrives with ITS name there.
// (curl, Node's fetch and the panel's WebClient send neither header; bound to every interface the Host cannot be known)
function refusal (req, boundHost) {
  const h = req.headers || {}
  if (h.origin) return 'cross-origin request refused'
  const site = String(h['sec-fetch-site'] || '').toLowerCase()
  if (site && site !== 'none') return 'cross-origin request refused'
  const bound = String(boundHost || '').toLowerCase()
  if (bound === '0.0.0.0' || bound === '::' || bound === '') return null
  const host = String(h.host || '').toLowerCase().replace(/:\d+$/, '')
  if (host && !['127.0.0.1', 'localhost', '[::1]', bound, `[${bound}]`].includes(host)) return 'unknown Host refused'
  return null
}

function start ({ bot, port, host, director, commands, brainSettings, pov, chat }) {
  // (reqUrl: only the BRAIN's poll - /state?brain=1 - spends a held message's delivery budget; the GUI's polls must not)
  // THE STATUS CACHE: the castle's status is a pass over every cell (14k here, 42k on the cathedral) and the hut's 149 -
  // worked out on every /state call, and the panel polls it every second or two: the body's event loop paid for it
  // whether anyone read it or not (the audit, 2026-09-27). Recomputed only when a block changed in the build or round
  // home (blockUpdate there moves `worldGen`), and stamped with its age.
  let worldGen = 1; let cache = { key: null }
  bot.on('blockUpdate', (o, n) => {
    const q = (n && n.position) || (o && o.position); if (!q) return
    const j = require('./build').getJob(); const h = mem.get().home
    if ((j && j.box && q.x >= j.box.x1 - 2 && q.x <= j.box.x2 + 2 && q.z >= j.box.z1 - 2 && q.z <= j.box.z2 + 2) || (h && Math.abs(q.x - h.x) <= 16 && Math.abs(q.z - h.z) <= 16)) worldGen++
  })
  // (cells unknown till their chunk loads - but only a chunk over the build or home counts: every chunk of a trek bumped
  //  it, several a second, and the full pass was back on every poll; audit D)
  bot.on('chunkColumnLoad', (c) => {
    if (!c) return
    const j = require('./build').getJob(); const h = mem.get().home
    const over = (x1, z1, x2, z2) => c.x <= x2 && c.x + 15 >= x1 && c.z <= z2 && c.z + 15 >= z1
    if ((j && j.box && over(j.box.x1 - 2, j.box.z1 - 2, j.box.x2 + 2, j.box.z2 + 2)) || (h && over(h.x - 16, h.z - 16, h.x + 16, h.z + 16))) worldGen++
  })
  const statuses = () => {
    const b = require('./build'); const hut = require('./hut')
    const j = b.getJob(); const h = mem.get().home
    const key = `${worldGen}|${j ? j.name + '@' + j.origin.x + ',' + j.origin.z : ''}|${h ? h.x + ',' + h.z : ''}` // (a new job or home is a new count)
    if (cache.key === key) return cache
    let st = null; let hs = null; let shell = false
    try { st = b.getJob() ? buildSeen(b.cachedStatus(bot)) : null } catch {} // (build's own cache: one castle pass for everyone)
    try { hs = hut.status(bot); shell = hs ? hut.shellComplete(bot) : false } catch {}
    cache = { key, at: Date.now(), st, hs, shell }
    return cache
  }
  // THE COUNT AS LAST SEEN WHOLE: the build is counted off the loaded world, and out of sight of it every cell is unknown - a
  // castle three quarters up read "0 of 13849 (0%)" from 800 blocks off, to the panel and the brain alike (2026-12-22). A count
  // with nothing unknown is kept; one with the site out of sight answers with that, and says since when.
  const buildSeen = st => {
    const j = require('./build').getJob(); if (!st || !j) return st
    const at = `${j.name}@${j.origin.x},${j.origin.y},${j.origin.z}`; const seen = mem.get().buildSeen
    if (!st.unknown) { if (!seen || seen.at !== at || seen.done !== st.done || seen.total !== st.total) mem.set('buildSeen', { at, done: st.done, total: st.total, need: st.need, when: Date.now() }); return st }
    return seen && seen.at === at && seen.total === st.total && seen.done > st.done ? Object.assign({}, st, { done: seen.done, need: seen.need || st.need, lastSeen: seen.when }) : st
  }
  // the brain's goal: the operator's when one was set from the panel, else what the bot is actually doing - a fixed
  // "Build the castle" had it calling the spawn hub "this trash castle" for the whole trip there (2026-10-03)
  const derivedGoal = () => { const j = mem.get().build; return j && j.name ? `Build ${j.name.replace(/[-_]/g, ' ')} and stay alive.` : 'Stay alive and settle a home.' }
  const settingsNow = () => {
    return Object.assign({}, brainSettings, { goal: brainSettings.goal || derivedGoal() })
  }
  // one plain sentence of what it is doing and where it stands - asked "how many blocks until you get there" with
  // blocksFromBuildSite 1177 in the state JSON, the model answered "digging out of a hole" (2026-10-03): the facts a
  // player's question wants, said once in words instead of buried in the JSON
  const statusLine = (o) => {
    const bits = []
    if (o.activity) bits.push(`doing: ${o.activity.name}${o.activity.detail ? ' (' + o.activity.detail + ')' : ''}`)
    const w = o.whereAmI || {}; const bp = o.buildProgress
    if (bp) bits.push(`build: ${bp.name}, ${bp.blocksPlaced} of ${bp.blocksTotal} blocks placed`)
    if (w.blocksFromBuildSite != null) bits.push(w.atBuildSite ? 'at the build site' : `${w.blocksFromBuildSite} blocks from the build site`)
    if (w.blocksFromHome != null) bits.push(w.atHome ? 'at home' : `${w.blocksFromHome} blocks from home`)
    else bits.push('no home yet')
    // (distances, never coordinates: told these are the facts for "where are you", it would post the base's x/y/z to
    //  any stranger in public chat - audit 2026-10-03)
    bits.push(o.isDay ? 'daytime' : 'night', `health ${o.health}/20, food ${o.food}/20`)
    return bits.join('; ')
  }
  const state = (reqUrl = '') => {
    if (!bot.entity) return { name: bot.username, connected: false }
    const p = bot.entity.position
    const worn = inv.wornArmor(bot)
    const sc = statuses()
    const st = sc.st
    const act = director.info()
    const rf = reflex.info()
    return {
      name: bot.username,
      pos: { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10, z: Math.round(p.z * 10) / 10 },
      health: Math.round(bot.health * 10) / 10,
      food: bot.food,
      oxygen: bot.oxygenLevel,
      gameMode: bot.game ? bot.game.gameMode : null,
      dimension: bot.game ? bot.game.dimension : null,
      biome: (() => { try { const bl = bot.blockAt(p.offset(0, -1, 0)); return bl && bl.biome ? bl.biome.name : null } catch { return null } })(),
      timeOfDay: world.tod(bot),
      isDay: world.isDay(bot),
      isRaining: !!bot.isRaining,
      heldItem: bot.heldItem ? bot.heldItem.name : null,
      wearing: { head: worn.head ? worn.head.name : null, torso: worn.torso ? worn.torso.name : null, legs: worn.legs ? worn.legs.name : null, feet: worn.feet ? worn.feet.name : null },
      inventory: Object.entries(inv.counts(bot)).map(([k, v]) => `${k} x${v}`),
      players: Object.keys(bot.players || {}).filter(n => n !== bot.username),
      alone: Object.keys(bot.players || {}).filter(n => n !== bot.username).length === 0,
      threat: reflex.nearestThreat(),
      moving: !!(bot.pathfinder && bot.pathfinder.isMoving()),
      busy: !!act,
      activity: rf ? { name: 'reflex:' + rf.kind, detail: rf.detail || '', forSec: rf.forSec } : act,
      maneuver: rf ? { label: rf.kind, tier: 'SURVIVE' } : null,
      hold: null,
      goal: bot.pathfinder && bot.pathfinder.goal ? bot.pathfinder.goal.constructor.name : null,
      hazards: { underground: !world.openSky(bot, p.floored()), onFire: world.onFire(bot), inLava: world.inLava(bot), inWater: world.feetInWater(bot), drowning: world.headInWater(bot), onGround: bot.entity.onGround,
        // (a drop that hurts beside the feet: the deploy gate's lip test - a reconnect's resync on a wall top or the rim
        //  slope can put the body over it; audit 2026-09-28)
        lip: (() => { const fy = Math.floor(p.y + 0.01); return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => world.dropAt(bot, Math.floor(p.x) + dx + 0.5, fy, Math.floor(p.z) + dz + 0.5) > world.SAFE_DROP) })() },
      savedBuild: mem.get().build ? { name: mem.get().build.name, at: mem.get().build.origin, held: false } : null,
      // what the build is and what it waits on - the brain answered "how's the build" with "starting on the wood" while the
      // real want was 1100 cobblestone (2026-09-27): the numbers it may quote, straight from the builder and the director
      buildProgress: st ? {
        // (done/total: the panel's Build dialog reads them)
        name: st.name, blocksPlaced: st.done, blocksTotal: st.total, blocksWrongWayRound: st.wrongWayRound || 0, done: st.done, total: st.total, percent: Math.round(1000 * st.done / Math.max(1, st.total)) / 10,
        outOfSight: !!st.unknown, countedMinutesAgo: st.lastSeen ? Math.round((Date.now() - st.lastSeen) / 60000) : (st.unknown ? null : 0),
        topStillNeeded: Object.fromEntries(Object.entries(st.need || {}).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => [k.replace(/_/g, ' '), v])),
        materials: director.focus ? director.focus() : null,
        // handwork that stopped because its click did nothing (forage deadWork) - 234 cells waited seven hours on a silent
        // strip loop, and nothing here said so (audit 2026-09-28)
        stoppedWork: (() => { try { return require('./forage').stoppedWork() } catch { return [] } })()
      } : null,
      // where it is, in words the players use (distance to home and to the build site)
      whereAmI: (() => {
        const h = mem.get().home; const j = require('./build').getJob()
        const dh = h ? Math.round(world.dist2(p, h)) : null
        const site = j && j.box ? { x: (j.box.x1 + j.box.x2) / 2, z: (j.box.z1 + j.box.z2) / 2 } : null
        const ds = site ? Math.round(Math.hypot(p.x - site.x, p.z - site.z)) : null
        return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), blocksFromHome: dh, blocksFromBuildSite: ds, atHome: dh != null && dh < 12, atBuildSite: ds != null && ds < 30 }
      })(),
      // the base as it stands - what the brain answers "have you built your hut" from (with only the castle in its state it
      // answered every question about the base with the castle, 2026-09-27)
      base: (() => {
        try {
          const hs = sc.hs; const m = mem.get()
          const bedHeld = require('./inventory').items(bot).some(i => /_bed$/.test(i.name))
          // (where the bed is, and whether that is home: a field bed slept in on a trip is not "at home" - the audit)
          const bedAt = m.bed ? `placed at ${m.bed.x},${m.bed.y},${m.bed.z} (${m.home && world.dist2(m.bed, m.home) < 16 ? 'at home' : 'away from home'})` : null
          return {
            countedSecondsAgo: Math.round((Date.now() - sc.at) / 1000), // (as of the last block change: not a live count)
            hut: hs ? { blocksDone: hs.done, blocksTotal: hs.total, walledAndRoofed: sc.shell, complete: hs.done >= hs.total } : 'no hut planned (no home yet)',
            bed: bedAt || (bedHeld ? 'carried, not placed yet' : 'none'),
            chests: (m.chests || []).length, furnaces: (m.furnaces || []).length,
            farm: m.farm ? 'planted' : 'none', mine: m.mine ? { level: m.mine.level, blocksDug: m.mine.blocks } : 'none'
          }
        } catch { return null }
      })(),
      recent: director.recent ? director.recent() : [],
      checklist: null,
      progress: { stalled: false },
      stuck: null,
      home: mem.get().home,
      bed: mem.get().bed,
      mine: mem.get().mine ? { cursor: mem.get().mine.cursor, blocks: mem.get().mine.blocks } : null,
      bank: require('./base').bankCounts(),
      deaths: (mem.get().stats || {}).deaths || 0,
      paused: director.isPaused(),
      waypoints: [],
      unanswered: chat ? chat.pending(/[?&]brain=1(?:&|$)/.test(reqUrl || '')) : []
    }
  }

  const server = http.createServer((req, res) => {
    const url = req.url || ''
    const no = refusal(req, host)
    if (no) { req.resume(); return send(res, 403, no) }
    if (req.method === 'OPTIONS') return send(res, 204, '')
    if (req.method === 'GET' && url === '/health') return send(res, 200, { ok: true, spawned: !!bot.entity, connected: !!bot.entity, runtime: 'bot2' })
    if (req.method === 'GET' && (url === '/state' || url.startsWith('/state?'))) { try { const o = state(url); if (o.connected !== false) o.statusLine = statusLine(o); return send(res, 200, o) } catch (e) { return send(res, 500, 'error: ' + e.message) } }
    if (req.method === 'GET' && url === '/log') return send(res, 200, tail(40).join('\n'))
    // (the blocks as they stand round a point - read-only, for diagnosis: the blueprint is what should be there, this is what
    //  is. r at most 3, the non-air blocks with their states; 2026-09-29)
    if (req.method === 'GET' && url.startsWith('/blocks?')) {
      try {
        const q = new URLSearchParams(url.slice(8)); const x0 = Math.floor(+q.get('x')); const y0 = Math.floor(+q.get('y')); const z0 = Math.floor(+q.get('z')); const r = Math.min(3, Math.max(0, Math.floor(+(q.get('r') || 1))))
        if (![x0, y0, z0].every(Number.isFinite)) return send(res, 400, 'x, y, z wanted')
        const out = []
        for (let y = y0 - r; y <= y0 + r; y++) for (let z = z0 - r; z <= z0 + r; z++) for (let x = x0 - r; x <= x0 + r; x++) {
          const b = world.at(bot, x, y, z); if (!b || b.name === 'air' || b.name === 'cave_air') continue
          let props = {}; try { props = b.getProperties() || {} } catch {}
          out.push({ x, y, z, name: b.name, props })
        }
        return send(res, 200, out)
      } catch (e) { return send(res, 500, 'error: ' + e.message) }
    }
    // the planner's step cost at a cell, hook by hook (the site legs' options): a walk the planner refuses and the walk model
    // takes - "the walks and the model disagree" - is read live, never guessed. Read-only
    if (req.method === 'GET' && url.startsWith('/stepcost?')) {
      try {
        const q = new URLSearchParams(url.slice(10)); const x = Math.floor(+q.get('x')); const y = Math.floor(+q.get('y')); const z = Math.floor(+q.get('z'))
        if (![x, y, z].every(Number.isFinite)) return send(res, 400, 'x, y, z wanted')
        const m = require('./move').movementsFor(bot, { dig: false, place: false, allowZones: ['build', 'base'], placeCost: 12, sprint: false, edgeCost: 6 })
        const b = world.at(bot, x, y, z); if (!b) return send(res, 404, 'not loaded')
        const hooks = m.exclusionAreasStep.map((f, i) => { let v; try { v = f(b) } catch (e) { v = 'err ' + e.message } return { i, v, src: String(f).replace(/\s+/g, ' ').slice(0, 90) } }).filter(h => h.v !== 0)
        return send(res, 200, { cell: { x, y, z, name: b.name }, total: m.exclusionStep(b), hooks })
      } catch (e) { return send(res, 500, 'error: ' + e.message) }
    }
    if (req.method === 'GET' && url === '/chat') return send(res, 200, chat ? chat.tail().join('\n') : '')
    if (req.method === 'GET' && url === '/brain') return send(res, 200, { settings: settingsNow(), models: [brainSettings.model] })
    if (req.method === 'GET' && url === '/pov') { if (!bot.entity || !pov) return send(res, 503, { ok: false }); return pov.requestFrame(bot, f => send(res, 200, f)) }
    if (req.method === 'GET' && url === '/director') return send(res, 200, { on: true, runtime: 'bot2', task: director.info(), paused: director.isPaused() })
    if (req.method === 'GET' && url === '/config') {
      let saved = {}
      try { saved = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'config.json'), 'utf8')) } catch {}
      return send(res, 200, Object.assign({}, saved, { connected: !!bot.entity }))
    }
    if (req.method === 'POST') {
      let data = ''
      req.on('data', c => { data += c })
      req.on('end', async () => {
        let j = {}
        try { j = JSON.parse(data) } catch { j = { command: data } }
        if (url === '/brain') {
          if (j.model != null) brainSettings.model = String(j.model)
          // (the panel posts back whatever its goal box shows, the derived goal included: that, or an empty box, is no
          //  operator goal - else the first brain toggle would freeze today's build in as the goal for good)
          if (j.goal != null) { const g = String(j.goal).trim(); brainSettings.goal = g && g !== derivedGoal() ? g : null }
          if (j.enabled != null) { brainSettings.enabled = !!j.enabled; mem.set('brainEnabled', brainSettings.enabled) } // (kept across restarts: main.js)
          return send(res, 200, settingsNow())
        }
        if (url === '/config') {
          send(res, 200, { ok: true, reconnect: !!j.reconnect })
          // (where we stand as we go, and on what: a reconnect from beside the bed came back 63 blocks down in the mine under
          //  home, the server's "safe" place, 2026-10-02 - the logout's own footing is the evidence for the next one)
          if (j.reconnect) setTimeout(() => { let at = ''; try { const p = bot.entity.position; const w = require('./world'); const f = w.at(bot, Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)); const u = w.at(bot, Math.floor(p.x), Math.floor(p.y - 0.01), Math.floor(p.z)); at = ` at ${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)} feet ${f ? f.name : '?'} under ${u ? u.name : '?'} onGround ${bot.entity.onGround} sleeping ${!!bot.isSleeping}` } catch {} log('api', 'restart requested' + at); process.exit(0) }, 400)
          return
        }
        const line = String(j.command || '').trim()
        if (url === '/op/cmd') {
          try { const out = await commands.handle(line, { source: 'operator' }); if (!/^\s*blocks\b/i.test(line)) log('op', `${line} -> ${String(out).split('\n')[0].slice(0, 200)}`); return send(res, 200, out) } catch (e) { return send(res, 500, 'error: ' + e.message) }
        }
        if (url === '/cmd') {
          // the brain may talk and look; the director drives the body
          if (!/^(say|state|inventory|look|scan|entities)\b/i.test(line)) return send(res, 200, 'the director drives the body - you can say things')
          try {
            const out = await commands.handle(line, { source: 'brain' }) // (a reply marks its message answered in the chat gate)
            return send(res, 200, out)
          } catch (e) { return send(res, 500, 'error: ' + e.message) }
        }
        return send(res, 404, 'not found')
      })
      return
    }
    return send(res, 404, 'not found')
  })
  server.listen(port, host, () => log('api', `control API on http://${host}:${port}`))
  server.on('error', e => { log('api', 'server error: ' + e.message); if (e.code === 'EADDRINUSE') setTimeout(() => process.exit(1), 2000) })
  return server
}

module.exports = { start, refusal }
