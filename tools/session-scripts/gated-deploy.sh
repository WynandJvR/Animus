#!/bin/bash
# gated-deploy.sh [maxSec]: waits until the bot is on the surface (or inside the safehouse), not in water, within 20 of
# home, hp >= 14, not at night, no threat within 16, no reflex running, not paused; then snapshots the code and restarts it. Exits 2 if the gate never opens.
# (--paused-ok as 2nd arg: a bot paused on purpose - held off a task until new code is in - passes the gate on that one
#  count; every other check stands. A hand-rolled deploy round the pause skipped the underground check, 2026-09-28)
# (--stuck-ok: a body pinned where it stands - its own relog already put it back in the same cell - is not "away from home"
#  or "underground" in the sense those checks guard: hp, night, threat and the rest still stand)
S=$(cd "$(dirname "$0")" && pwd); lim=${1:-1800}; end=$((SECONDS+lim)); PAUSEDOK=$(echo " $* " | grep -q " --paused-ok " && echo 1 || echo 0); STUCKOK=$(echo " $* " | grep -q " --stuck-ok " && echo 1 || echo 0); NEAROK=$(echo " $* " | grep -qE " --near(-fight)?-ok " && echo 1 || echo 0); FIGHTOK=$(echo " $* " | grep -q " --near-fight-ok " && echo 1 || echo 0); HUTOK=$(echo " $* " | grep -q " --hut-ok " && echo 1 || echo 0); FAROK=$(echo " $* " | grep -q " --far-ok " && echo 1 || echo 0); [ $FAROK = 1 ] && NEAROK=1
# (--near-fight-ok: --near-ok, and a fight reflex holding the body at hp 18+ does not hold the deploy - the old code's chase
#  of pillagers below a 21-block cliff held the body (and every deploy, the fix for it among them) for good, 2026-10-04.
#  The threat check still stands unless the fight is the threat: an unreachable shooter at hp 18+ is not a reconnect risk)
# (--hut-ok: a threat outside while the bot stands at home inside the safehouse (within 4 of home) - a patrol camped round
#  the house held every deploy for 40 minutes, 2026-10-04; the rest stand)
# (--far-ok: a bot travelling between bases - on the surface, on its feet, by day, no threat - however far from home;
#  a trek of thousands of blocks held every fix for days, 2026-10-06)
# (--near-ok: the build site is the workday - within 64 of home, on the surface, passes the distance check; the rest stand.
#  Not more than 12 below home: the first one went out with the bot 54 below home in a ravine on a sheep hunt. Above it the
#  (and the arms for "at home" - 8 and 20 across - ask for home's height too: a mine 59 under the house read as home; audit)
#  castle's own floors are the workplace, and "underground" is only no open sky: a roof of the castle is no cave - 13 up held a whole day's gate, 2026-12-22 (on the ground, off any lip, still asked)
#  Held for "within 20" the fixes for a 117s-a-try door loop waited behind the gate while the bot worked the site, 2026-09-28)
# (the code is fingerprinted NOW: a reconnect loads bot2 from disk, so an edit saved while the gate is shut would ship
#  unaudited - it nearly did twice on 2026-09-28. Changed when the gate opens = refused; start the deploy again)
fp () { cat /c/mc-bot-lab/bot2/*.js /c/mc-bot-lab/bot2/lib/*.js | md5sum | cut -d' ' -f1; }
# (UNDER ITS FEET is the question: the body within 6 of a block of it - four blocks a castle cell hangs on, left standing 21b away, held a bot paused at home for its whole hold, 2026-12-23 21:13)
wayup () { curl -s -m 5 http://127.0.0.1:3001/state | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const m=JSON.parse(require('fs').readFileSync('C:/mc-bot-lab/bot2/memory.json','utf8'));let p=null;try{p=JSON.parse(s).pos}catch(e){}console.log((m.wayLaid||[]).some(q=>!p||Math.hypot(q.x+0.5-p.x,q.z+0.5-p.z)<6)?'yes':'no')}catch(e){console.log('no')}})"; }
gateup () {
  local c; for c in $(node -e "try{const m=JSON.parse(require('fs').readFileSync('C:/mc-bot-lab/bot2/memory.json','utf8'));for(const p of [m.pen,m.cowPen])if(p&&p.gate)console.log([p.gate.x,p.gate.y,p.gate.z].join(','))}catch(e){}"); do
    curl -s -m 5 -X POST -H 'Content-Type: application/json' -d "{\"command\":\"blocks ${c//,/ } ${c//,/ }\"}" http://127.0.0.1:3001/op/cmd | grep -q 'fence_gate.*"open":true' && { echo yes; return; }; done; echo no
}
FP0=$(fp); echo "code fingerprint $FP0 ($(git -C /c/mc-bot-lab rev-parse --short HEAD))"
# (two or more hostiles in the open within 24 (mobs' reach) hold it as well as one within 16: the patrol was 13 to 17 off when its fight began)
# (the body fit for a restart, asked in ONE place: when the gate opens, and AGAIN at the restart - the checks and the snapshot in between take ten seconds, and a patrol of pillagers walked up
#  in them: the reconnect came six seconds into the fight and the bot died of it, 115 items in a grave, 2026-12-24 11:32)
bodyfit () {
  st=$(curl -s -m 5 http://127.0.0.1:3001/state)
  # (A MOB UNDER THE FLOOR IS NO THREAT TO A RESTART: a skeleton in the hollow under the site, out of sight, held the bot paused at home for two minutes of the evening, 2026-12-24 10:03. All
  #  the hostiles about out of sight AND off the surface: let be; none told of, or one of them seen or above ground: the threat stands)
  mb=$(curl -s -m 5 -X POST -H 'Content-Type: application/json' -d '{"command":"mobs"}' http://127.0.0.1:3001/op/cmd)
  ok=$(node -e "try{const j=JSON.parse(process.argv[1]);const h=j.home;const d=h?Math.hypot(j.pos.x-h.x,j.pos.z-h.z):99;const dy=h?j.pos.y-h.y:0;const lvl=Math.abs(dy)<=12;const t=j.timeOfDay;const night=!(t>=1500&&t<11400);let below=false;let pack=false;try{const m=JSON.parse(process.argv[8]);pack=Array.isArray(m)&&m.filter(q=>q.surface).length>1;below=Array.isArray(m)&&m.length>0&&m.every(q=>q.seen===false&&q.surface===false)}catch(e){}const threat=j.threat&&(j.threat.dist==null||j.threat.dist<16)&&!below;const fightOk=process.argv[6]==='1'&&j.maneuver&&j.maneuver.label==='fight'&&j.health>=18&&j.threat&&j.threat.dist!=null&&j.threat.dist>=8;const reflex=!!j.maneuver&&!fightOk;const stuck=process.argv[3]==='1';const near=process.argv[4]==='1';const hut=process.argv[5]==='1';console.log((stuck||!j.hazards.underground||(d<8&&lvl)||(near&&d<64&&dy>=0))&&!j.hazards.inWater&&(stuck||(d<20&&lvl)||(near&&(process.argv[7]==='1'||(d<64&&dy>=-12&&dy<=40))&&j.hazards.onGround&&!j.hazards.lip))&&j.health>=14&&!night&&(!threat||(hut&&d<4)||fightOk)&&!reflex&&(!pack||(hut&&d<4))&&(!j.paused||process.argv[2]==='1')?'yes':'no')}catch(e){console.log('no')}" "$st" "$PAUSEDOK" "$STUCKOK" "$NEAROK" "$HUTOK" "$FIGHTOK" "$FAROK" "$mb")
}
while [ $SECONDS -lt $end ]; do
  bodyfit
  # (NOT WHILE AN ANIMAL IS BEING LED: a restart at the pen, the second cow just in, left the gate open behind it - both cows out,
  #  2026-12-23 02:39. The pens' tasks end within minutes)
  if [ "$ok" = yes ]; then echo "$st" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const a=JSON.parse(s).activity;process.exit(a&&/pen/i.test(a.name||'')?0:1)}catch(e){process.exit(1)}})" && ok=held; fi
  # (nor with a pen's gate standing open, whoever opened it: a lead begun from a castle round runs under another task's name. 4 minutes at most, as with a way: one that stays open does not hold the day's fixes; audit 2026-12-25)
  if [ "$ok" = yes ] && [ "$(gateup)" = yes ]; then GATE0=${GATE0:-$SECONDS}; [ $((SECONDS-GATE0)) -lt 240 ] && { sleep 3; continue; }; fi
  # (NOT WHILE A GRAVE IS FRESH: a death's items despawn 5 minutes after it, and a reconnect in that window costs the walk back
  #  its minutes - the gate opened 11s after a skeleton death in the mine (the respawn is at home, on the surface: every check
  #  passes), two deploys restarted the bot in the grave's minutes and the iron armour despawned, 2026-11-15 23:35. A death
  #  under 10 minutes old, not retrieved or given up, holds the gate. memory.json read only. Only a grave worth the
  #  minutes: a pack of dirt and stone tools held the fixes for four deaths in a night, 2026-12-23)
  if [ "$ok" = yes ]; then
    fresh=$(node -e "try{const m=JSON.parse(require('fs').readFileSync('C:/mc-bot-lab/bot2/memory.json','utf8'));const d=(m.deaths||[]).filter(x=>!x.retrieved&&!x.abandoned&&Date.now()-x.t<10*60000&&((x.valuable||[]).some(n=>!/^(stone|wooden)_/.test(n))||x.items>=64));console.log(d.length?'yes':'no')}catch(e){console.log('no')}")
    [ "$fresh" = yes ] && ok=held
  fi
  # (NOT WITH A WAY UNDER ITS FEET: a restart forgets the way it stands on - 8 blocks left standing at 21:45, 2 of them for the
  #  finish, 2026-12-22. Held while memory's wayLaid lists any, 4 minutes from the first held look at most: a leftover the
  #  bot cannot take down does not hold the day's fixes)
  if [ "$ok" = yes ]; then
    if [ "$(wayup)" = yes ]; then WAY0=${WAY0:-$SECONDS}; [ $((SECONDS-WAY0)) -lt 240 ] && { sleep 3; continue; }; fi
  fi
  if [ "$ok" = yes ]; then
    [ "$(fp)" = "$FP0" ] || { echo "REFUSED: bot2 changed while the gate was shut - what is on disk now is not what this deploy was started for"; exit 3; }
    cd /c/mc-bot-lab/bot2; for f in main.js lib/*.js; do node --no-lazy --check "$f" || { echo "SYNTAX FAIL $f"; exit 1; }; done
    # (and no undeclared name: a renamed variable throws only when its branch runs - node --check cannot see it; tools lint/)
    $S/lint/node_modules/.bin/eslint -c $S/lint/eslint.config.js --no-warn-ignored *.js lib/*.js || { echo "NO-UNDEF FAIL - see above"; exit 1; }
    NODE_PATH=/c/mc-bot-lab/bot2/node_modules node /c/mc-bot-lab/tools/session-scripts/xmodcheck.js /c/mc-bot-lab/bot2 > /dev/null || { echo "CROSS-MODULE NAME MISSING - run tools/session-scripts/xmodcheck.js"; exit 1; }
    # (and no call that lacks the bot: a signature changed and one caller missed passes both checks above, 2026-12-23)
    node /c/mc-bot-lab/tools/session-scripts/botargcheck.js /c/mc-bot-lab/bot2 || { echo "A CALL WITHOUT THE BOT - see above"; exit 1; }
    PREV=$(ls -dt $S/rollback/candidate-* 2>/dev/null | head -1)
    N=$S/rollback/candidate-$(date +%m%d-%H%M%S); mkdir -p $N; cp -r lib *.js command.gbnf config.json package.json $N/ 2>/dev/null; mkdir -p $N/schematics; cp schematics/hut.schem $N/schematics/ 2>/dev/null
    # (the walk library as patched, beside the code: patch-mc262.js edits it in node_modules, which a rollback of bot2 leaves as it is)
    mkdir -p $N/pathfinder-patched/lib; cp node_modules/mineflayer-pathfinder/index.js $N/pathfinder-patched/; cp node_modules/mineflayer-pathfinder/lib/*.js $N/pathfinder-patched/lib/
    # (the last three snapshots only - each is a whole copy of bot2: thirteen in a day were 439 files, 13MB)
    ls -dt $S/rollback/candidate-* 2>/dev/null | tail -n +4 | xargs -r rm -rf
    # (and once more right before the reconnect: the checks and the snapshot above take seconds, and an edit saved in them
    #  shipped with its fingerprint unchecked - the reconnect loads bot2 from disk; 2026-09-30, audit)
    # (THE LOCK: an edit saved between the last check and the reload - modules load from disk as the reconnect needs them -
    #  shipped unaudited, 2026-10-04. .deploying stands from here until the reload is done: nothing is saved into bot2 while
    #  it does; and the fingerprint is read again after - changed = said loudly, exit 4)
    echo "$$ $(date +%H:%M:%S)" > $S/.deploying; trap "rm -f $S/.deploying" EXIT
    [ "$(fp)" = "$FP0" ] || { echo "REFUSED: bot2 changed during the deploy's own checks - not restarting"; rm -rf "$N"; exit 3; }
    # (and a way begun during those seconds: down first, 45s at most - the 22:05 restart caught one just laid, 2026-12-22)
    for i in $(seq 1 15); do [ "$(wayup)" = yes ] || break; sleep 3; done
    [ "$(fp)" = "$FP0" ] || { echo "REFUSED: bot2 changed during the deploy's own checks - not restarting"; rm -rf "$N"; exit 3; }
    # (not fit any more: back to the gate. The snapshot just made goes, or the next one would name it as the code to roll back to)
    bodyfit; if [ "$ok" != yes ]; then echo "$(date +%H:%M:%S) the gate shut again during the checks - waiting on"; rm -rf "$N"; rm -f $S/.deploying; trap - EXIT; sleep 5; continue; fi
    echo "$(date +%Y-%m-%dT%H:%M) prev=$PREV new=$N" > $S/last-deploy.txt # (rollback target = prev: the snapshot is of the NEW code)
    curl -s -m 5 -X POST -H "Content-Type: application/json" -d '{"reconnect":true}' http://127.0.0.1:3001/config; echo " deployed: $(cat $S/last-deploy.txt)"
    for i in $(seq 1 30); do sleep 3; curl -s -m 3 http://127.0.0.1:3001/state | grep -q '"pos"' && break; done; sleep 30 # (the job and its modules load in the first seconds after the login)
    # (BACK, OR SAID: it ended "deployed" with 0 whether or not the bot had come back; audit 2026-12-25. Asked after the wait: up once and down again is not back)
    back=0; for i in $(seq 1 5); do curl -s -m 3 http://127.0.0.1:3001/state | grep -q '"pos"' && { back=1; break; }; sleep 3; done
    [ "$(fp)" = "$FP0" ] || { echo "WARNING: bot2 changed during the reload - code NOT fingerprinted may be live; audit it or roll back to $PREV"; exit 4; }
    [ $back = 1 ] || { echo "RESTARTED, BUT THE BOT IS NOT BACK two minutes on - look at the log; the code before this one is $PREV"; exit 7; } # (7: regress-then-deploy says 6 for "nothing deployed")
    exit 0
  fi
  sleep 15
done
echo "gate never opened"; exit 2
