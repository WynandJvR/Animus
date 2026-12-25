#!/bin/bash
# regress-then-deploy.sh <from YYYY-MM-DDTHH:MM> <min> <dir with signed lib files> [gate sec]: when the window is over prints the
# regression check of the code now live, and only if it holds no death and no throw puts the signed files in and deploys them
# through the gate. Otherwise nothing is touched (exit 6).
S=$(cd "$(dirname "$0")" && pwd); from=$1; min=$2; dir=$3; gate=${4:-2400}
end=$(( $(date -d "${from/T/ }" +%s) + min*60 + 5 )); while [ $(date +%s) -lt $end ]; do sleep 10; done
r=$("$S/regress.sh" "$from" "$min" 2>&1); echo "$r" | tail -16
echo "$r" | grep -q '^placed (castle rounds)' || { echo "HELD: the check did not run through - nothing deployed"; exit 6; }
bad=$(echo "$r" | awk '/^\(death\) died/ {a+=$NF} /^ threw/ {a+=$NF} END{print a+0}')
[ "$bad" = 0 ] || { echo "HELD: $bad deaths or throws in the window - nothing deployed"; exit 6; }
[ -e "$S/.deploying" ] && { echo "HELD: a deploy is running"; exit 6; }
# (a folder with lib/ and root/: lib as above; root/patch-mc262.js beside main.js, and root/pf_index.js - the walker as that patch
#  makes it - over the installed one, only when that is the very file it was made from: root/pf_base.md5)
if [ -d "$dir/lib" ]; then
  W=/c/mc-bot-lab/bot2/node_modules/mineflayer-pathfinder/index.js
  if [ -e "$dir/root/pf_index.js" ]; then
    [ "$(md5sum < "$W" | cut -c1-32)" = "$(cut -c1-32 "$dir/root/pf_base.md5")" ] || { echo "HELD: the installed walker is not the one this was made from - nothing deployed"; exit 6; }
    node --check "$dir/root/pf_index.js" || { echo "HELD: the new walker does not parse"; exit 6; }
    cp "$dir/root/pf_index.js" "$W"
  fi
  [ -e "$dir/root/patch-mc262.js" ] && cp "$dir/root/patch-mc262.js" /c/mc-bot-lab/bot2/
  dir="$dir/lib"
fi
cp "$dir"/*.js /c/mc-bot-lab/bot2/lib/ && ls "$dir"; "$S/gated-deploy.sh" "$gate" --near-ok; r=$?; echo "deploy exit $r"; exit $r
