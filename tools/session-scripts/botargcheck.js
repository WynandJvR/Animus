// a call that lacks the bot: every function whose first parameter is `bot`, called with a first argument that is no bot -
// a signature changed and one caller missed (build.js wayReaches, 2026-12-23: node --check and eslint both pass it).
// node botargcheck.js <root with lib/>   exit 1 when one is found
const fs = require('fs'); const path = require('path'); const lib = path.join(path.resolve(process.argv[2]), 'lib')
const OK = /^(bot|b|designBot|fake|globalBot)$/ // (globalBot: build.js, set by every way into it before it is read; the design's world and the walk model's stand-in are bots to what reads them)
let bad = 0
for (const f of fs.readdirSync(lib).filter(n => n.endsWith('.js'))) {
  const src = fs.readFileSync(path.join(lib, f), 'utf8'); const lines = src.split(/\r?\n/)
  const fns = new Set([...src.matchAll(/^(?:async )?function (\w+) \(bot\b/gm)].map(m => m[1]))
  const other = new Set([...src.matchAll(/^\s+(?:async )?function (\w+) \(|(?:const|let) (\w+) = (?:async )?(?:\w+|\([^)]*\)) =>/gm)].map(m => m[1] || m[2]))
  lines.forEach((l, i) => {
    const code = l.replace(/^\s*\/\/.*/, '').replace(/\s\/\/ .*/, '').replace(/\w+\(s\)/g, '') // ("3 dive(s)" in a log line is no call)
    for (const m of code.matchAll(/(?<![.\w'"`])(\w+)\(([^,()]*)/g)) {
      if (!fns.has(m[1]) || other.has(m[1]) || /function\s+$/.test(code.slice(0, m.index))) continue
      const a = m[2].trim(); if (OK.test(a)) continue
      bad++; console.log(`${f}:${i + 1} ${m[1]}(${a} ...) - no bot`)
    }
  })
}
console.log(bad ? `${bad} call(s) without the bot` : 'bot arguments OK'); process.exit(bad ? 1 : 0)
