'use strict'
// Names what holds the event loop: a worker watches the main thread's heartbeat and, once it has been stale for
// `ms`, pauses the main thread in the debugger and reports the stack it was caught in. Costs nothing until a stall -
// timing exported functions (main.js timeHeavy) misses the code after an await, and that is where the castle
// stalls were (2026-09-27: a 4.6s stall named no slow call).
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads')
const path = require('path')
// (WRITTEN BY THE WATCHER ITSELF, too: the stack went to the main thread to log - and the one freeze that never came back, on a sand
//  trip, took its stack with it when the supervisor killed it, 2026-12-23. With the frames' plain values: NaN, a count, a target)
const FILE = process.env.BOT2_STALL_FILE || path.join(process.env.BOT2_LOG_FILE ? path.dirname(path.resolve(process.env.BOT2_LOG_FILE)) : path.join(__dirname, '..', '..', 'logs'), 'stalls.log')
const MAX_BYTES = 512 * 1024
const LOOK_MS = 150 // the time one capture may spend looking INTO objects: the main thread stands still for it

if (!isMainThread && workerData && workerData.stallwatch) {
  const inspector = require('inspector')
  const fs = require('fs')
  const write = s => { try { if (fs.existsSync(FILE) && fs.statSync(FILE).size > MAX_BYTES) fs.renameSync(FILE, FILE + '.old') } catch {} try { fs.appendFileSync(FILE, s) } catch {} }
  const plain = v => v.unserializableValue || (v.type === 'function' ? null : v.type === 'object' && v.subtype !== 'null' ? `<${String(v.description || v.className || 'object').slice(0, 30)}>` : String(v.value).slice(0, 60)) // (NaN and Infinity come as unserializableValue)
  const beat = new Int32Array(workerData.sab)
  let last = Atomics.load(beat, 0); let lastAt = Date.now(); let caught = 0; let busy = false // (caught: the captures of this stall)
  const capture = () => {
    const s = new inspector.Session(); s.connectToMainThread()
    const post = (m, p) => new Promise((resolve, reject) => s.post(m, p || {}, (e, r) => e ? reject(e) : resolve(r)))
    const urls = new Map()
    s.on('Debugger.scriptParsed', ({ params }) => { if (params.url) urls.set(params.scriptId, params.url) })
    let ended = false
    // (the beat as the capture starts: the watcher below rewrites `last` the moment it moves - audit 2026-09-27)
    const beat0 = Atomics.load(beat, 0); const lastAt0 = lastAt
    // the pause never outlives the capture: a frozen bot in water drowns. Debugger.disable resumes and cancels a
    // pause still pending (the stall ended, no JS ran) - always before the disconnect (audit 2026-09-27)
    const done = async st => {
      if (ended) return; ended = true; clearInterval(deadline)
      try { await post('Debugger.disable') } catch {}
      try { s.disconnect() } catch {}
      busy = false; if (st) parentPort.postMessage(st)
    }
    // the deadline follows the stall, not a clock: a long native call (a big synchronous write) only takes the pause
    // when it returns, so wait while the beat is still frozen (capped at 30s); once it moves the pause lands with the
    // next tick - give it 1s, then cancel it (audit 2026-09-27)
    const t0 = Date.now(); let movedAt = 0
    const deadline = setInterval(() => {
      if (!movedAt && Atomics.load(beat, 0) !== beat0) movedAt = Date.now()
      if ((movedAt && Date.now() - movedAt > 1000) || Date.now() - t0 > 30000) done([`no capture (deadline, ${movedAt ? 'the stall ended' : '30s frozen'})`])
    }, 100)
    s.on('Debugger.paused', async ({ params }) => {
      const staleMs = Date.now() - lastAt0
      // the beat moved: the loop recovered before the pause landed, and this stack is whatever ran next - not the culprit
      const st = Atomics.load(beat, 0) !== beat0 ? ['stall ended before capture']
        : [`(${(staleMs / 1000).toFixed(1)}s in)`].concat(params.callFrames.slice(0, 14).map(f => `${f.functionName || '(anon)'} ${(urls.get(f.location.scriptId) || '?').replace(/^.*[\\/]/, '')}:${f.location.lineNumber + 1}`))
      // (the values of the first frames: read while it is held, a fraction of a second. NEVER with a preview of every value: a Map's or
      //  a Set's preview copies all its entries - ten frames with one of 245k held the main thread 46s, a 2s stall made into the
      //  supervisor's kill. A collection says its size; a plain object is looked into alone, while LOOK_MS lasts; audit)
      if (st.length > 1) {
        write(`[${new Date().toISOString()}] still for ${(staleMs / 1000).toFixed(1)}s: ${st.slice(1).join(' < ')}\n`) // (the stack first: safe whatever the reading does)
        let out = ''; const look0 = Date.now()
        const inside = async v => {
          if (v.type !== 'object' || v.subtype || !v.objectId || Date.now() - look0 > LOOK_MS) return plain(v)
          const r = await post('Runtime.callFunctionOn', { objectId: v.objectId, functionDeclaration: 'function () { return this }', generatePreview: true, silent: true }).catch(() => null)
          const pv = r && r.result && r.result.preview
          return pv ? '{' + pv.properties.slice(0, 6).map(q => q.name + ':' + q.value).join(' ') + '}' : plain(v)
        }
        for (const [k, f] of params.callFrames.slice(0, 30).entries()) {
          out += `  ${st[k + 1] || (f.functionName || '(anon)') + ' ' + (urls.get(f.location.scriptId) || '?').replace(/^.*[\\/]/, '') + ':' + (f.location.lineNumber + 1)}\n`
          for (const sc of k < 10 ? f.scopeChain.filter(c => c.type === 'local' || c.type === 'block').slice(0, 2) : []) {
            const r = await post('Runtime.getProperties', { objectId: sc.object.objectId, ownProperties: true }).catch(() => null)
            const v = []
            for (const q of ((r && r.result) || []).filter(q => q.value && q.value.type !== 'function').slice(0, 14)) v.push(`${q.name}=${await inside(q.value)}`)
            if (v.length) out += `      ${v.join(' ').slice(0, 600)}\n`
          }
        }
        write(out)
      }
      try { await post('Debugger.resume') } catch {}
      done(st)
    })
    post('Debugger.enable').then(() => post('Debugger.pause')).catch(e => done(['pause failed: ' + e.message]))
  }
  setInterval(() => {
    const b = Atomics.load(beat, 0)
    if (b !== last) { if (caught) write(`  (the loop came back within ${((Date.now() - lastAt) / 1000).toFixed(1)}s of its last beat)\n`); last = b; lastAt = Date.now(); caught = 0; return }
    // (once as it starts, once more past 8s: the second look tells a loop that turns in one place from a long job moving on)
    if (busy || caught >= 2 || Date.now() - lastAt < (caught ? 8000 : workerData.ms)) return
    busy = true; caught++; capture()
  }, 100)
}

// main thread: start the watcher; returns the heartbeat to call from a regular interval
function start (ms, onStack) {
  const sab = new SharedArrayBuffer(4); const beat = new Int32Array(sab)
  const w = new Worker(__filename, { workerData: { stallwatch: true, sab, ms } })
  w.on('message', onStack)
  w.on('error', () => {}) // (a broken watcher never takes the bot down)
  w.unref()
  return () => Atomics.add(beat, 0, 1)
}

module.exports = { start }
