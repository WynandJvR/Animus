#!/bin/bash
# home-hold-deploy.sh: off whatever it is doing NOW - pause, walk home, deploy through the gate, let go of its own hold - never of
# somebody's stop, given before or during it (hold.sh). A bot found paused: nothing is done.
S=$(cd "$(dirname "$0")" && pwd)
. "$S/hold.sh"
hold home || exit 5
bot_cmd home 120 | cut -c1-200; echo; echo "home walk over $(date +%H:%M:%S)"
"$S/gated-deploy.sh" ${1:-400} --near-ok --paused-ok; r=$?; echo "deploy exit $r"; exit $r
