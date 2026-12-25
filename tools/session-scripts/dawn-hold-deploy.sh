#!/bin/bash
# dawn-hold-deploy.sh [maxSec]: at the next dawn holds the bot at home (pause) until the deploy gate opens, deploys, and lets go
# of its own hold - never of somebody's stop, given before or during it (hold.sh). A bot found paused: nothing is done.
S=$(cd "$(dirname "$0")" && pwd); lim=${1:-1200}; end=$((SECONDS+lim))
. "$S/hold.sh"
q () { curl -s -m 5 http://127.0.0.1:3001/state | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);const d=Math.hypot(j.pos.x-j.home.x,j.pos.z-j.home.z);console.log(j.paused?'paused':(j.timeOfDay>=30&&j.timeOfDay<11000&&d<12&&Math.abs(j.pos.y-j.home.y)<6&&!(j.maneuver))?'go':'wait')}catch(e){console.log('wait')}})"; }
while [ $SECONDS -lt $end ]; do a=$(q); [ "$a" = paused ] && { echo "found paused - not mine, nothing done"; exit 5; }; [ "$a" = go ] && break; sleep 1; done
[ "$a" = go ] || { echo "no dawn at home within ${lim}s"; exit 2; }
hold dawn || exit 5
"$S/gated-deploy.sh" 240 --near-ok --paused-ok; r=$?; echo "deploy exit $r"; exit $r
