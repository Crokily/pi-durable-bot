#!/bin/sh
# A --note routine whose time comes as the gateway dies (a crash or power cut a few ms after the time), and more times
# pass before it starts again. Proof: the routine wakes in bot_wakes right after the start; one is right.
# The kill moves later 1, 2, 3 ... ms after the time until one leaves the routine's wake pending in bot_timers.
# Usage: journeys/routine-crash.sh <id> [seconds down]   (verify.ts up <id> first)
set -eu
ID=$1; DOWN=${2:-25}
V="node $(dirname "$0")/../verify.ts"
one() { $V db "$ID" "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(Object.values(JSON.parse(s.trim().split("\n")[0]))[0]))'; }
now() { node -e 'console.log(Date.now())'; }
next() { one "SELECT next_at FROM bot_routines WHERE name='tick'"; }
$V pots "$ID" routine add tick --every 10s --note "check the build"
$V wait "$ID" --sql "SELECT 1 FROM bot_wakes WHERE reason='routine'" --timeout 30
PENDING=0
for D in 1 2 3 4 6 8 10 13 16 20 25 30 40 50; do
  NEXT=$(next)
  while [ $(( NEXT - $(now) )) -lt 2000 ]; do sleep 1; NEXT=$(next); done
  $V gateway "$ID" kill --at $(( NEXT + D ))
  PENDING=$(one "SELECT count(*) FROM bot_timers WHERE state='pending' AND source='tick'")
  echo "killed $D ms after the routine time $NEXT: $PENDING routine wake pending"
  [ "$PENDING" -gt 0 ] && break
  $V gateway "$ID" start
done
[ "$PENDING" -gt 0 ] || { echo "no kill left the routine's wake pending"; exit 1; }
$V db "$ID" "SELECT id, state, source, due_at, fired_at FROM bot_timers ORDER BY id" --save timers-at-crash.jsonl
# Start 1 s after a routine time, so the next regular time is 9 s away and the 8 s below hold only what the start does.
RESTART_AT=$(( NEXT + ( (DOWN + 9) / 10 ) * 10000 + 1000 ))
sleep $(( (RESTART_AT - $(now)) / 1000 ))
RESTART=$(now)
$V gateway "$ID" start
sleep $(( (RESTART + 8000 - $(now)) / 1000 ))
$V db "$ID" "SELECT id, at, reason, replace(substr(text,1,300),char(10),' | ') text FROM bot_wakes ORDER BY at" --save wakes.jsonl > /dev/null
$V db "$ID" "SELECT * FROM bot_routine_runs ORDER BY id" --save routine-runs.jsonl > /dev/null
$V db "$ID" "SELECT id, at, reason, replace(substr(text,1,300),char(10),' | ') text FROM bot_wakes WHERE reason='routine' AND at >= $RESTART AND at < $RESTART + 8000" --save wakes-after-start.jsonl
echo "routine wakes in the 8 s after the start at $RESTART: $(one "SELECT count(*) FROM bot_wakes WHERE reason='routine' AND at >= $RESTART AND at < $RESTART + 8000")"
# What the bot really got: model requests whose last message is a routine's wake, after the start.
node -e '
const [file, from] = process.argv.slice(1);
const lines = require("fs").readFileSync(file, "utf8").trim().split("\n").map(JSON.parse)
  .filter((r) => r.kind === "agent" && Date.parse(r.at) >= Number(from) && r.last.startsWith("[wake] routine"));
for (const r of lines) console.log(r.at, r.last.split("\n").slice(0, 3).join(" | "));
console.log("routine wakes the model got after the start:", lines.length);
' "${POTS_VERIFY_EVIDENCE:-$(cd "$(dirname "$0")/../../../.." && pwd)/.verify}/$ID/model.jsonl" "$RESTART"
