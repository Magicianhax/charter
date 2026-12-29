#!/bin/bash
# Test for charter-host-watch.sh on stand-ins for systemctl, journalctl, curl and docker, and a scratch data folder; alerts are only logged.
#   bash deploy/host/charter-host-watch.test.sh      (Linux; needs jq)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
SCRATCH="$(mktemp -d)" || exit 1
trap 'rm -rf "${SCRATCH:?}"' EXIT
export SCRATCH
mkdir -p "$SCRATCH"/{bin,on,images,state} "$SCRATCH/data/x402-channels/server"
fails=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1: ${2:-}"; fails=1; }

cat > "$SCRATCH/bin/systemctl" <<'X'
#!/bin/bash
for last; do :; done
[ "$2" = show ] && { cat "$SCRATCH/restarts"; exit 0; }
if [ -e "$SCRATCH/on/${last%.service}" ]; then echo active; else echo activating; exit 3; fi
X
cat > "$SCRATCH/bin/journalctl" <<'X'
#!/bin/bash
echo "$*" > "$SCRATCH/asked"
[ ! -e "$SCRATCH/no-log" ] || exit 1
cat "$SCRATCH/log"
X
printf '#!/bin/bash\n[ ! -e "$SCRATCH/silent" ] && echo "{\\"ok\\":true}"\n' > "$SCRATCH/bin/curl"
cat > "$SCRATCH/bin/docker" <<'X'
#!/bin/bash
[ ! -e "$SCRATCH/no-docker" ] || exit 1
[ "$1" = image ] || { echo 29; exit 0; }
[ -e "$SCRATCH/images/${!#}" ]
X
# A channel record that goes right before it is read.
printf '#!/bin/bash\nif [ -e "$SCRATCH/vanish" ]; then case "${!#}" in *x402-channels*) rm -f "${!#}" ;; esac; fi\nexec %s "$@"\n' "$(command -v jq)" > "$SCRATCH/bin/jq"
echo 0 > "$SCRATCH/restarts"
chmod +x "$SCRATCH/bin"/*
touch "$SCRATCH/on"/{charter-host-rattle,charter-collector,charter-egress} "$SCRATCH/images"/{charter-disk,charter-home} "$SCRATCH/log"
DATA="$SCRATCH/data"; CH="$DATA/x402-channels/server/0x$(printf 'ab%.0s' {1..32}).json"
echo '[]' > "$DATA/leases.json"; echo '[]' > "$DATA/homes.json"

run() {
  env WATCH_BIN="$SCRATCH/bin" CHARTER_ALERT="${ALERT:-$here/../ops/charter-alert.sh}" CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$SCRATCH/state" CHARTER_DATA_DIR="$DATA" \
    CHARTER_MAX_HOMES="${HOMES:-1}" CHARTER_ALLOW_IMAGES=charter-home CHARTER_HOST_PORT=7401 WATCH_NOW="${NOW:-}" bash "$here/charter-host-watch.sh" --alert 2>&1
}
state() { cat "$SCRATCH/state/host-rattle-$1.state" 2>/dev/null || echo none; }
# well <name>: all keys are ok, and it exits with 0
well() {
  out="$(run)"; rc=$?
  if [ "$rc" = 0 ] && ! grep -q '^FAIL' <<<"$out" && ! grep -lq fail "$SCRATCH/state"/*.state; then pass "$1"; else fail "$1" "exit $rc: $out"; fi
}
# alerts <name> <key> <runs until the alert> <text>: that key and no other
alerts() {
  local i others
  for ((i = 1; i < $3; i++)); do
    run >/dev/null
    [ "$(state "$2")" != fail ] || { fail "$1" "it alerts after $i, not $3"; return; }
  done
  out="$(run)"; rc=$?
  others="$(grep -l fail "$SCRATCH/state"/*.state | grep -v "/host-rattle-$2.state")"
  if [ "$rc" = 1 ] && [ "$(state "$2")" = fail ] && [ -z "$others" ] && grep '^FAIL' <<<"$out" | grep -q -- "$4"; then pass "$1"; else fail "$1" "exit $rc, state $(state "$2"), others $others: $out"; fi
}

well 'all is well'
grep -q -- '-u charter-host-rattle.service' "$SCRATCH/asked" && grep -q -- '-u charter-collector.service' "$SCRATCH/asked" && pass 'it reads the log of both' || fail 'it reads the log of both' "$(cat "$SCRATCH/asked")"

rm "$SCRATCH/on/charter-host-rattle"; alerts 'the host does not run' up 3 'charter-host-rattle.service does not run'
touch "$SCRATCH/on/charter-host-rattle"; well 'and it runs again'
touch "$SCRATCH/silent"; alerts 'the host runs and does not answer, for longer than a start may take' up 20 'does not answer'
rm "$SCRATCH/silent"; well 'and it answers again'
rm "$SCRATCH/on/charter-collector"; alerts 'the collector does not run' collector 8 'charter-collector.service does not run'
touch "$SCRATCH/on/charter-collector"; well 'and it runs again'
rm "$SCRATCH/on/charter-egress"; alerts 'the way out does not run' egress 3 'charter-egress.service does not run'
touch "$SCRATCH/on/charter-egress"; well 'and it runs again'

id=0x$(printf 'cd%.0s' {1..32}); lease=$(printf 'e7%.0s' {1..16})
for line in "charter-host: a paid tick failed on channel $id: its answer is an error" "charter-host: lease $lease: a tick is refused: it is not up" "charter-host: lease $lease: the records can't be written" \
  "charter-host: lease $lease: a tick was not charged, and can't be taken back: the records can't be written" "charter-host: can't read the record of channel $id, so no payment on it is taken" 'charter-host: door https://d.example gave no answer; keeping none'; do
  printf 'charter-host: door https://d.example is 0xaa\n%s\n' "$line" > "$SCRATCH/log"
  alerts "a tick refused for a reason of our own: ${line:14:60}" ticks 1 "$(sed -E 's/(cd|e7){16,32}/\1\1\1\1/; s|[].*^$[]|.|g' <<<"${line:14}" | cut -c1-60)"
  echo 'charter-host: register with https://d.example answered 429; trying again in 60 s' > "$SCRATCH/log"; well 'and that is over; a 429 of the door is none'
done
for line in "charter-host: removed an abandoned lock of channel $id" "charter-host: can't remove an abandoned lock of channel $id" "removed an abandoned lock of channel $id"; do
  echo "$line" > "$SCRATCH/log"; alerts "a lock removed: ${line:0:44}" locks 1 'abandoned lock'
  : > "$SCRATCH/log"; well 'and that is over'
done
echo "charter-host: lease $lease: its home is not brought back: home ${lease:0:16} in /x: its disk is not there" > "$SCRATCH/log"
alerts 'a home is not brought back' homes 1 'lease e7e7e7e7: its home is not brought back: home e7e7e7e7 in'; : > "$SCRATCH/log"; well 'and it is back'
# An id is the only key to a lease.
if grep -rqE '[0-9a-fA-F]{13}' "$SCRATCH/state/alerts.log"; then fail 'no whole id in an alert' "$(grep -E '[0-9a-fA-F]{13}' "$SCRATCH/state/alerts.log" | head -2)"; elif grep -q 'lease e7e7e7e7' "$SCRATCH/state/alerts.log" && grep -q 'channel 0xcdcdcdcd' "$SCRATCH/state/alerts.log"; then pass 'no whole id in an alert'; else fail 'no whole id in an alert' 'nor a short one'; fi

# It answers each time that it is asked, and crashes between.
t=$(date +%s); minutes() { NOW=$(( t + $1 * 60 )); }
rm "$SCRATCH/state/host-rattle-restarts.seen"; minutes 0; echo 4 > "$SCRATCH/restarts"; well 'restarts from before this watch looked'
minutes 1; echo 5 > "$SCRATCH/restarts"; well 'one restart'
minutes 2; echo 6 > "$SCRATCH/restarts"; well 'two'
minutes 3; echo 7 > "$SCRATCH/restarts"; alerts 'three in half an hour' restarts 1 '3 times in 30 minutes'
minutes 32; well 'the first is longer ago'
minutes 40; echo 1 > "$SCRATCH/restarts"; well 'systemd counts from the start again'
minutes 41; echo 3 > "$SCRATCH/restarts"; alerts 'and three since' restarts 1 '3 times in 30 minutes'
minutes 80; well 'all of them are longer ago'; NOW=""

touch "$SCRATCH/no-log"; alerts 'the log cannot be read' log 3 "can't be read"; rm "$SCRATCH/no-log"; well 'and it can again'

# Vouchers. The time that one waits starts when this watch first sees that something is owed, and again with each collection.
t=$(date +%s); hours() { NOW=$(( t + $1 * 3600 )); }
owed() { echo "{\"chargedCumulativeAmount\":\"$1\",\"totalClaimed\":\"$2\"}" > "$CH"; }
owed 1000 0; hours 0; well 'a voucher that is new'
owed 5000 0; hours 25; well 'and after 25 hours, with more of them'
hours 26; alerts 'a voucher that is uncollected for 26 hours' vouchers 1 'uncollected for 26 hours'
owed 6000 5000; hours 27; well 'collected, and a new one since'
hours 52; well 'which is 25 hours old'
owed 6000 6000; hours 60; well 'nothing owed'
owed 7000 6000; hours 61; well 'a new one after a quiet time'
hours 86; well 'its own 25 hours'
hours 87; alerts 'and its own 26' vouchers 1 'uncollected for 26 hours'
owed 7000 7000; well 'collected'; NOW=""
echo '{' > "$CH"; alerts 'a channel record that is damaged' vouchers 1 "can't be read"; owed 1 1; well 'and that is over'
touch "$SCRATCH/vanish"; well 'a channel record that is removed while it is read is not a damaged one'; rm "$SCRATCH/vanish"

truncate -s 2097153 "$DATA/leases.json"; alerts 'over 2 MiB of leases' records 1 'leases.json has 2 MiB. Over 8 no lease is opened'
truncate -s 2097152 "$DATA/leases.json"; well '2 MiB is not over it'
rm "$SCRATCH/images/charter-disk"; alerts 'charter-disk is gone' images 1 'charter-disk'
HOMES=0; well 'a host without homes needs none'; HOMES=1
touch "$SCRATCH/images/charter-disk"; well 'and it is there'
rm "$SCRATCH/images/charter-home"; alerts 'an allowed image is gone' images 1 'charter-home'; touch "$SCRATCH/images/charter-home"; well 'and it is there'
touch "$SCRATCH/no-docker"; alerts 'Docker does not answer' images 4 'Docker does not answer'; rm "$SCRATCH/no-docker"; well 'and it does'
[ "$fails" = 0 ] && echo "all passed"
exit "$fails"
