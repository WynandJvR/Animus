# hold.sh - sourced, never run: a pause with a name on it, for a script that holds the bot while it deploys.
#   . "$S/hold.sh"; hold || exit 5; ...work...      (the trap lets go at the end, however it ends)
# THE OPERATOR'S STOP STANDS: `pause`/`stop` from anybody else writes its own word over the name, and `resume <name>` then leaves the bot stopped.
# Every resume used to undo whatever pause it found, 2026-12-25 (audit). The name is in bot2/paused.flag, so it outlives the restart in between.
API=${BOT_API:-http://127.0.0.1:3001}
bot_cmd () { curl -s -m ${2:-5} -X POST -H 'Content-Type: application/json' -d "{\"command\":\"$1\"}" $API/op/cmd; }
hold () {
  HOLD="${1:-deploy}-$$-$(date +%H%M%S)"
  # (the trap first: a pause whose answer was lost is still let go of; a name that holds nothing changes nothing)
  trap letgo EXIT; trap 'exit 130' INT TERM
  local r; r=$(bot_cmd "pause $HOLD" 10)
  [ "$r" = "paused by $HOLD" ] && { echo "held $(date +%H:%M:%S)"; return 0; }
  case "$r" in "already paused"*) HOLD=;; esac # (nothing of mine to let go of)
  echo "not held: ${r:-no answer} - nothing done"; return 1
}
letgo () {
  local rc=$? r i; [ -n "$HOLD" ] || return $rc
  # (asked until the bot answers, 2 minutes: one try at a bot still on its way back left it paused with nobody told)
  for i in $(seq 1 ${LETGO_TRIES:-40}); do r=$(bot_cmd "resume $HOLD"); case "$r" in resumed*|"not mine"*) break;; esac; sleep 3; done
  case "$r" in
    resumed*) echo "$r $(date +%H:%M:%S)";;
    "not mine: $HOLD holds nothing"*) echo "nothing to let go of: resumed by somebody during the hold, or never held";;
    "not mine"*) echo "STOPPED BY SOMEBODY DURING THE HOLD - left stopped ($r)";;
    *) echo "NO ANSWER TO THE RESUME (${r:-none}) - the bot may still be paused by $HOLD: send 'resume $HOLD'";;
  esac
  HOLD=; return $rc
}
