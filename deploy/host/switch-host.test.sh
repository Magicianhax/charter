#!/bin/bash
# Test for switch-host.sh on stand-ins for systemctl, systemd-run, curl, docker and both hosts' programs, in a scratch home. Nothing real is touched.
# The stand-in for systemctl does what systemd does with Conflicts= and After=: a start stops the other host first.
#   bash deploy/host/switch-host.test.sh      (Linux; needs jq and flock)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
SCRATCH="$(mktemp -d)" || exit 1
trap 'rm -rf "${SCRATCH:?}"' EXIT
fails=0; n=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1: ${2:-}"; fails=1; }

BIN="$SCRATCH/bin"; mkdir "$BIN"
cat > "$BIN/systemctl" <<'X'
#!/bin/bash
# State: $T/on/<unit> while it is active, with its process id; $T/enabled/<unit>.
[ "$1" = --user ] && shift
verb=$1; shift
echo "$verb $*" >> "$T/calls"
now=0; units=()
for a in "$@"; do case "$a" in --now) now=1 ;; -*) ;; *) units+=("${a%.service}") ;; esac; done
down() { rm -f "$T/on/$1"; }
up() {
  case "$1" in
    charter-host) down charter-host-rattle; down charter-collector; down charter-host-watch ;;
    charter-host-rattle) down charter-host; for w in charter-egress charter-collector charter-host-watch; do [ -e "$T/broken/$w" ] || [ -e "$T/on/$w" ] || echo $RANDOM$RANDOM > "$T/on/$w"; done ;;
  esac
  if [ -e "$T/broken/$1" ]; then echo "Job for $1.service failed." >&2; return 1; fi
  [ -e "$T/on/$1" ] || echo $RANDOM$RANDOM > "$T/on/$1"
  if [ -e "$T/on/charter-host" ] && [ -e "$T/on/charter-host-rattle" ]; then echo two >> "$T/two"; fi
}
case "$verb" in
  is-active)
    # In the pause before it is started again, for so many looks.
    if [ -s "$T/pause/${units[0]}" ]; then left=$(cat "$T/pause/${units[0]}"); [ "$left" -gt 0 ] && { echo $((left - 1)) > "$T/pause/${units[0]}"; echo activating; exit 3; }; fi
    if [ -e "$T/on/${units[0]}" ]; then echo active; else echo inactive; exit 3; fi ;;
  is-enabled) if [ -e "$T/enabled/${units[0]}" ]; then echo enabled; else echo disabled; exit 1; fi ;;
  enable) [ ! -e "$T/broken/enable" ] || exit 1; for u in "${units[@]}"; do touch "$T/enabled/$u"; [ $now = 0 ] || up "$u"; done ;;
  disable) for u in "${units[@]}"; do rm -f "$T/enabled/$u"; [ $now = 0 ] || down "$u"; done ;;
  restart) for u in "${units[@]}"; do down "$u"; up "$u" || exit 1; done ;;
  stop) for u in "${units[@]}"; do down "$u"; done ;;
  start)
    # With both enabled, or none, a server that boots now may come up with no host: real systemd was seen to start neither of two.
    case "${units[0]}" in charter-host|charter-host-rattle) if [ ! -e "$T/enabled/${units[0]}" ] || { [ -e "$T/enabled/charter-host" ] && [ -e "$T/enabled/charter-host-rattle" ]; }; then echo "$(ls "$T/enabled")" >> "$T/enabled-wrongly"; fi ;; esac
    if [ "${units[0]}" = "${KILL_AT_START:-}" ]; then up "${units[0]}"; kill -9 "$PPID"; exit 0; fi
    if [ "${units[0]}" = "${TERM_AT_START:-}" ]; then up "${units[0]}"; kill -TERM "$PPID"; exit 0; fi
    [ "${units[0]}" != charter-host-rattle ] || [ ! -e "$T/at-start" ] || . "$T/at-start"
    if [ "${units[0]}" = "${SICK_AT_START:-}" ]; then touch "$T/broken/health-ts"; fi
    r=0; for u in "${units[@]}"; do up "$u" || r=1; done; exit $r ;;
  show)
    u=""; for a in "$@"; do case "$a" in charter-*) u=${a%.service} ;; esac; done
    case "$*" in *MainPID*) cat "$T/on/$u" 2>/dev/null || echo 0; exit 0 ;; esac
    if [ -f "$T/show/$u" ]; then cat "$T/show/$u"; else echo "LoadState=not-found"; fi ;;
esac
X
cat > "$BIN/systemd-run" <<'X'
#!/bin/bash
# Reads the env file as far as this test writes one.
file=""
while [ $# -gt 0 ]; do case "$1" in --) shift; break ;; -p) shift; file=${1#EnvironmentFile=} ;; esac; shift; done
[ -r "$file" ] || exit 1
set -a; . "$file"; set +a
exec "$@"
X
cat > "$BIN/curl" <<'X'
#!/bin/bash
url=""; for a in "$@"; do case "$a" in http*) url=$a ;; esac; done
who=""; [ -e "$T/on/charter-host" ] && who=ts; [ -e "$T/on/charter-host-rattle" ] && who=rattle
case "$url" in
  http://127.0.0.1:7401/v1/health) if [ -s "$T/silent-until" ] && [ "$(date +%s%3N)" -lt "$(cat "$T/silent-until")" ]; then exit 7; fi
    if [ -s "$T/flaky" ]; then left=$(cat "$T/flaky"); [ "$left" -gt 0 ] && { echo $((left - 1)) > "$T/flaky"; exit 28; }; fi
    { [ -n "$who" ] && [ ! -e "$T/broken/health-$who" ]; } || exit 7; echo '{"ok":true}' ;;
  http://127.0.0.1:7401/v1/offer) [ -n "$who" ] && [ ! -e "$T/broken/health-$who" ] || exit 7
    # Each time the first call after an answer is lost.
    if [ -e "$T/lossy" ]; then if [ -e "$T/lost" ]; then rm "$T/lost"; else touch "$T/lost"; exit 28; fi; fi; if [ -e "$T/offer-$who" ]; then cat "$T/offer-$who"; else jq -c ".expiresAt=$RANDOM" "$T/offer"; fi ;;
  http://127.0.0.1:3781/v1/door) { [ -e "$T/on/charter-egress" ] && [ ! -e "$T/broken/door" ]; } || exit 22; echo '{"payer":"0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"}' ;;
  http://127.0.0.1:3782/supported) [ -e "$T/on/charter-egress" ] || exit 22; echo '{}' ;;
  *) echo "curl to $url" >> "$T/strange"; exit 7 ;;
esac
X
cat > "$BIN/journalctl" <<'X'
#!/bin/bash
[ ! -e "$T/broken/journal" ] || exit 1
case "$*" in
  *_PID=*)
    # Only what this very process said, not one before it.
    [ -e "$T/on/charter-host-rattle" ] || exit 0
    case "$*" in *"-u charter-host-rattle.service _PID=$(cat "$T/on/charter-host-rattle")"*) ;; *) echo "journalctl $*" >> "$T/strange"; exit 1 ;; esac
    if [ -s "$T/states" ]; then
      # One a look, and the last one stays.
      head -1 "$T/states"; [ "$(wc -l < "$T/states")" = 1 ] || sed -i 1d "$T/states"
    else printf 'charter-host: state: no door is known, leases not up: 3\ncharter-host: state: the door is known, leases not up: 0\ncharter-host: something else\n'; fi ;;
  *) echo 'a line of the log' ;;
esac
X
cat > "$BIN/sleep" <<'X'
#!/bin/bash
# What goes wrong only while the switch waits for the new host to settle.
if [ "$1" = 0.03 ] && [ -e "$T/on/charter-host-rattle" ] && [ -e "$T/at-settle" ]; then . "$T/at-settle"; fi
exec /usr/bin/sleep "$@"
X
cat > "$BIN/docker" <<'X'
#!/bin/bash
case "$1 $2" in
  "image inspect") [ -e "$T/images/${!#}" ] ;;
  "inspect -f") [ ! -e "$T/at-inspect" ] || . "$T/at-inspect"; f="$T/boxes/${!#}"; [ -f "$f" ] || exit 1; who=ts; [ -e "$T/on/charter-host-rattle" ] && who=rattle; if [ -f "$f-$who" ]; then cat "$f-$who"; else cat "$f"; fi ;;
  *) echo "docker $*" >> "$T/strange"; exit 1 ;;
esac
X
chmod +x "$BIN"/*

A="$(printf 'aa11%.0s' {1..8})"; B="$(printf 'bb22%.0s' {1..8})"; C="$(printf 'cc33%.0s' {1..8})"
ms() { echo $(( ($(date +%s) + $1) * 1000 )); }
unit() { printf 'LoadState=loaded\nNeedDaemonReload=no\nConflicts=%s\nExecStart={ path=/usr/bin/flock ; argv[]=/usr/bin/flock x/host.lock y }\n' "$2" > "$T/show/$1"; }
leases() { jq "$1" "$DATA/leases.json" > "$T/x" && mv "$T/x" "$DATA/leases.json"; }

# A new server, in a folder of its own, on which the TypeScript host runs, with one home that is paid for another half an hour.
change() { echo "jq '$1' $DATA/leases.json > $T/y && mv $T/y $DATA/leases.json"; }
fresh() {
  n=$((n + 1)); T="$SCRATCH/$n"; export T
  H="$T/home"; DATA="$H/.local/share/charter"; STATE="$H/.local/state/charter-switch"; ENVF="$H/.config/charter/env"
  CH="$DATA/x402-channels/server/0x$(printf 'ab%.0s' {1..32}).json"
  mkdir -p "$T"/{on,enabled,broken,show,images,boxes,pause} "$H/.config/charter" "$H/.local/bin" "$DATA/x402-channels/server"
  touch "$T/calls" "$T/ran"
  echo 11 > "$T/on/charter-host"; touch "$T/enabled/charter-host"
  echo 12 > "$T/on/charter-host-core-watch"; touch "$T/enabled/charter-host-core-watch"
  unit charter-host 'shutdown.target charter-host-rattle.service charter-collector.service'; unit charter-host-rattle 'charter-host.service'
  unit charter-collector 'charter-host.service'; unit charter-egress ''; unit charter-host-watch 'charter-host.service'
  touch "$T/images"/{charter-disk,charter-home,charter-job-python}
  cat > "$ENVF" <<X
CHARTER_DATA_DIR=$DATA
CHARTER_HOST_PORT=7401
CHARTER_ALLOW_IMAGES=charter-job-python,charter-home
CHARTER_MAX_HOMES=2
CHARTER_CLAIM_ADDRESS=0xAbCd
CHARTER_HOST_X_HANDLE=s3cret-value
X
  chmod 600 "$ENVF"
  echo '{"id":"main","price":"11000","home":{"slots":2,"free":1},"expiresAt":1}' > "$T/offer"
  jq -n --arg a "$A" --arg b "$B" --arg c "$C" --argjson until "$(ms 1800)" '[{id:$a,state:"running",homeId:"h1",paidThrough:$until,paidIntervals:3},{id:$b,state:"closed",closedReason:"missed_tick"},{id:$c,state:"running",homeId:"h2",paidThrough:$until,sleep:{phase:"asleep"}}]' > "$DATA/leases.json"
  echo '[{"homeId":"h1"}]' > "$DATA/homes.json"
  echo '{"chargedCumulativeAmount":"3"}' > "$CH"
  echo 'true c0nta1ner 2026-12-24T00:00:00Z' > "$T/boxes/charter-$A"
  cat > "$H/.local/bin/charter-host-rattle" <<'X'
#!/bin/bash
echo "$*" >> "$T/ran"
[ "$1" = check ] || exit 9
[ ! -e "$T/broken/check" ] || { echo "charter-host: channel 0x$(printf 'ab%.0s' {1..32}) and home $(printf 'aa11%.0s' {1..4}) are strange" >&2; exit 1; }
[ -n "${CHARTER_CLAIM_ADDRESS:-}" ] || { echo "charter-host: CHARTER_CLAIM_ADDRESS is required" >&2; exit 1; }
for name in $(compgen -v CHARTER_); do case "$name" in
  CHARTER_HOME_WEB_DOMAIN) echo "charter-host: $name is not taken by this host yet" >&2; exit 1 ;;
  CHARTER_EGRESS_RPC_PATH) echo "charter-host: $name is no setting of charter-host" >&2; exit 1 ;;
esac; done
if [ -n "${2:-}" ]; then jq -e 'type == "array"' "$2/leases.json" >/dev/null 2>&1 || { echo "charter-host: can't read leases.json in CHARTER_DATA_DIR: it is not JSON" >&2; exit 1; }; fi
echo "charter-host check: fine"
X
  printf '#!/bin/bash\n[ "$1" = claim-address ] && echo 0xABCD\n' > "$H/.local/bin/charter-host"
  chmod +x "$H/.local/bin"/*
}
run() {
  local was; was="$(enabled)"
  out="$(env HOME="$H" SWITCH_BIN="$BIN" SWITCH_WAIT="${LONG:-2}" SWITCH_PAUSE=1 SWITCH_POLL=0.1 SWITCH_SETTLE=0.03 "$here/switch-host.sh" "$@" 2>&1)"; rc=$?
  after_every_run "$was" "$@"
}
# What holds however a run ends, so it is looked at after each. One that was killed can't see to it, and one that finds another at work leaves it to that one.
after_every_run() { # <what was enabled before> <arguments>
  local was="$1" u it; shift
  [ ! -e "$T/broken/enable" ] && [ "$rc" != 137 ] && ! grep -q 'another switch is under way' <<<"$out" || return
  if [ "$1" = check ] || [ "$rc" = 2 ]; then [ "$(enabled)" = "$was" ] || fail "$n, $*: it changes nothing" "enabled: $(enabled), before: $was"
  else for u in charter-host charter-host-rattle; do
    if [ -e "$T/on/$u" ] && [ "$(cd "$T/enabled" && ls | grep -E '^charter-host(-rattle)?$')" != "$u" ]; then fail "$n, $*: the host that runs, and it alone, is enabled" "on: $(on), enabled: $(enabled): $out"; fi
  done; fi
  for it in "$STATE"/backup-*; do [ ! -e "$it" ] || grep -q "$(basename "$it")" "$STATE/log" || fail "$n, $*: a copy of the records is left, and it does not say so" "$out"; done
}
on() { local o="" u; for u in charter-host charter-host-rattle charter-collector charter-egress charter-host-watch charter-host-core-watch; do [ -e "$T/on/$u" ] && o+="$u "; done; echo "${o% }"; }
enabled() { (cd "$T/enabled" && ls | tr '\n' ' ' | sed 's/ $//'); }
TS_ON='charter-host charter-host-core-watch'; RT_ON='charter-host-rattle charter-collector charter-egress charter-host-watch'
TS_EN='charter-host charter-host-core-watch'; RT_EN='charter-host-rattle'
# expect <name> <exit> <text> <units on> <units enabled>
expect() {
  if [ -e "$T/two" ]; then fail "$1" "two hosts at once"
  elif [ -e "$T/enabled-wrongly" ]; then fail "$1" "a host was started while not it alone was enabled"
  elif [ -e "$T/strange" ]; then fail "$1" "$(cat "$T/strange")"
  elif grep -qi 's3cret-value\|0xabcd' <<<"$out" || cat "$STATE/log" 2>/dev/null | grep -qi 's3cret-value\|0xabcd'; then fail "$1" "a value was shown: $out"
  elif { echo "$out"; cat "$STATE/log" 2>/dev/null; } | grep -qE '[0-9a-fA-F]{9}'; then fail "$1" "a whole id was shown: $out"
  elif [ "$rc" = "$2" ] && grep -q -- "$3" <<<"$out" && [ "$(on)" = "$4" ] && [ "$(enabled)" = "$5" ]; then pass "$1"
  else fail "$1" "exit $rc, on: $(on), enabled: $(enabled): $out"; fi
}
starts() { grep -cE '^(re)?start charter-host(-rattle)?\.service$' "$T/calls"; }
untouched() { if [ "$(starts)" = 0 ] && ! grep -q '^stop charter-host\.service' "$T/calls"; then pass "$1: the host was never stopped"; else fail "$1: the host was never stopped" "$(cat "$T/calls")"; fi; }

# The units themselves.
has() { if grep -qE -- "$2" "$here/$1"; then pass "$1: $3"; else fail "$1: $3"; fi; }
has charter-host-rattle.service '^LimitNOFILE=4096$' 'it may have as many connections as the TypeScript host'
has charter-host-watch.service '^PartOf=charter-host-rattle\.service$' 'it goes when its host does'
if grep -q '^Conflicts=' "$here/charter-host-watch.service"; then fail 'the watch stops no host' 'Conflicts= works both ways'; else pass 'the watch stops no host'; fi
# The way out counts as started once its port answers. The command of the unit, on a curl that says so after a while, or never.
fresh; post="$(sed -n "s/^ExecStartPost=\/bin\/sh -c '\(.*\)'$/\1/p" "$here/charter-egress.service" | sed 's/\$\$/$/g')"
mkdir "$T/bin"; printf '#!/bin/bash\necho "$*" >> "$T/asked"\n[ $(wc -l < "$T/asked") -ge "$READY" ] || exit 7\nexit 28\n' > "$T/bin/curl"; printf '#!/bin/bash\n' > "$T/bin/sleep"; chmod +x "$T/bin"/*
if [ -n "$post" ] && PATH="$T/bin:$PATH" READY=4 sh -c "$post" 2>/dev/null && [ "$(wc -l < "$T/asked")" = 4 ] && grep -q '127.0.0.1:3781' "$T/asked"; then pass 'the way out: started once its port answers'; else fail 'the way out: started once its port answers' "$post"; fi
rm -f "$T/asked"; if [ -n "$post" ] && ! PATH="$T/bin:$PATH" CHARTER_EGRESS_DOOR_PORT=3999 READY=100000 sh -c "$post" 2>/dev/null && grep -q '127.0.0.1:3999' "$T/asked"; then pass 'the way out: not started after a while, on the port of its settings'; else fail 'the way out: not started after a while'; fi

# There and back.
fresh; run rattle; expect 'to the Rattle host' 0 'the Rattle host runs' "$RT_ON" "$RT_EN"
b="$(ls -d "$STATE"/backup-* 2>/dev/null | head -1)"
if [ -n "$b" ] && cmp -s "$b/leases.json" "$DATA/leases.json" && cmp -s "$b/homes.json" "$DATA/homes.json" && [ -f "$b/x402-channels/server/$(basename "$CH")" ] && [ "$(stat -c %a "$b")" = 700 ]; then pass 'the records are copied first, for the owner alone'; else fail 'the records are copied first' "$b"; fi
if grep -q "^check $STATE/backup" "$T/ran" && ! grep -q "^check $DATA" "$T/ran"; then pass 'the new host reads the copy, never the live files'; else fail 'the new host reads the copy' "$(cat "$T/ran")"; fi
if [ "$(starts)" = 1 ]; then pass 'one start does it'; else fail 'one start does it' "$(cat "$T/calls")"; fi
run rattle; expect 'to the Rattle host, which runs already' 0 'the Rattle host runs' "$RT_ON" "$RT_EN"
if [ "$(starts)" = 1 ]; then pass 'it is not started again'; else fail 'it is not started again' "$(cat "$T/calls")"; fi
# On a server where the Rattle host is well, a second run changes nothing, whatever it sees.
again() { : > "$T/calls"; run rattle; expect "a second run: $1" "$2" "$3" "$RT_ON" "$RT_EN"; if grep -qE '^(start|stop|restart|enable|disable) ' "$T/calls"; then fail "a second run changes nothing: $1" "$(cat "$T/calls")"; else pass "a second run changes nothing: $1"; fi; }
again 'all is well' 0 'the Rattle host runs'
echo 5 > "$T/pause/charter-collector"; again 'the collector is in its pause' 0 'the Rattle host runs'; rm "$T/pause/charter-collector"
echo 'charter-host: state: the door is known, leases not up: 1' > "$T/states"; again 'a home is down' 4 'not up.*[Nn]o host was touched'
echo 'charter-host: state: no door is known, leases not up: 0' > "$T/states"; again 'the door is not known' 4 'does not know its door.*[Nn]o host was touched'; rm "$T/states"
rm "$T/on/charter-collector"; again_on="$RT_ON"; RT_ON='charter-host-rattle charter-egress charter-host-watch'; again 'the collector is off' 4 'charter-collector.service does not run.*[Nn]o host was touched'; RT_ON="$again_on"; echo 9 > "$T/on/charter-collector"
run ts; expect 'and back to the TypeScript host' 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"
run ts; expect 'to the TypeScript host, which runs already' 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"

# Refused, with nothing changed.
refuse() { run rattle; expect "refused: $1" 1 "$2" "$TS_ON" "$TS_EN"; untouched "$1"; [ -z "$(ls -d "$STATE"/backup-* 2>/dev/null)" ] || fail "refused: $1" "a copy of the records is left"; }
goes() { run rattle; expect "$1" 0 'the Rattle host runs' "$RT_ON" "$RT_EN"; }
fresh; leases ".[0].paidThrough=$(ms 290)"; refuse 'a tick due within 5 minutes' 'due within 5 minutes'
fresh; leases '.[0].state="awaiting_first_tick"'; refuse 'a first tick is waited for' 'first tick'
fresh; echo "{\"pendingRequest\":{\"expiresAt\":$(ms 30)}}" > "$CH"; refuse 'a reservation is live' 'reservation'
fresh; echo "{\"pendingRequest\":{\"expiresAt\":$(ms -30)}}" > "$CH"; goes 'a reservation that has run out is none'
fresh; touch "$CH.lock"; refuse 'a payment is being written' 'being written'
fresh; touch -d '-3 minutes' "$CH.lock"; goes 'a lock that a dead program left is no reason'
fresh; echo '{' > "$CH"; refuse 'a channel record is damaged' "can't be read"
fresh; echo '{' > "$DATA/leases.json"; refuse 'the new host cannot read the records' "can't read leases.json"
fresh; echo 'CHARTER_HOME_WEB_DOMAIN=s3cret-value' >> "$ENVF"; refuse 'web names, which the new host has not yet' 'CHARTER_HOME_WEB_DOMAIN'
fresh; echo 'CHARTER_EGRESS_RPC_PATH=s3cret-value' >> "$ENVF"; refuse "a name that is not the host's" 'CHARTER_EGRESS_RPC_PATH'
fresh; sed -i '/CLAIM_ADDRESS/d' "$ENVF"; refuse 'no claim address' 'CHARTER_CLAIM_ADDRESS'
fresh; sed -i 's/^CHARTER_CLAIM_ADDRESS=.*/CHARTER_CLAIM_ADDRESS=0x9999/' "$ENVF"; refuse "another key's claim address" 'CHARTER_CLAIM_ADDRESS is not'
fresh; rm "$T/images/charter-disk"; refuse 'no charter-disk' 'charter-disk'
fresh; rm "$T/images/charter-home"; refuse 'no image of an allowed job' 'charter-home'
fresh; rm "$T/images/charter-disk"; sed -i 's/MAX_HOMES=2/MAX_HOMES=0/' "$ENVF"; goes 'a host without homes needs no charter-disk'
fresh; rm "$H/.local/bin/charter-host-rattle"; refuse 'no program' 'charter-host-rattle'
fresh; touch "$T/broken/door"; refuse 'the way out does not reach the door' 'way out'
fresh; touch "$T/broken/charter-egress"; refuse 'the way out does not start' 'charter-egress'
fresh; rm "$T/show/charter-collector"; refuse 'a unit is not installed' 'charter-collector.service'
fresh; unit charter-host-rattle ''; refuse 'a unit without Conflicts=' 'Conflicts='
fresh; sed -i 's/host.lock//' "$T/show/charter-host-rattle"; refuse 'a unit without the lock' 'host.lock'
fresh; sed -i 's/Reload=no/Reload=yes/' "$T/show/charter-host"; refuse 'systemd has not read the units again' 'daemon-reload'
fresh; touch "$T/broken/health-ts"; run check; expect 'check while no host answers: it says what repairs that' 1 'NO HOST ANSWERS.*switch-host.sh ts' "$TS_ON" "$TS_EN"; untouched 'check while no host answers'
fresh; touch "$T/broken/journal"; refuse 'the log cannot be read, which the checks need' "log can't be read"
fresh; touch "$T/broken/check"; refuse 'the new host names a home and a channel: shortened' 'channel 0xabababab and home aa11aa11 are'
fresh; mkdir -p "$STATE"; ( flock 8; sleep 3 ) 8> "$STATE/switch.lock" & sleep 0.3; run rattle; expect 'refused: another switch is under way' 1 'under way' "$TS_ON" "$TS_EN"; wait
fresh; run check; expect 'check changes nothing' 0 'nothing stands in the way' "$TS_ON" "$TS_EN"; untouched 'check'
if [ -z "$(ls -d "$STATE"/backup-* 2>/dev/null)" ]; then pass 'and leaves no copy of the records'; else fail 'and leaves no copy of the records'; fi
fresh; run rattle; run check; expect 'check while the Rattle host runs' 0 'on already' "$RT_ON" "$RT_EN"
fresh; echo 'CHARTER_HOME_WEB_DOMAIN=s3cret-value' >> "$ENVF"; run check; expect 'check says what stands in the way' 1 'CHARTER_HOME_WEB_DOMAIN' "$TS_ON" "$TS_EN"

# It goes back by itself.
back() { run rattle; expect "goes back: $1" 3 "$2" "$TS_ON" "$TS_EN"; grep -q 'the TypeScript host runs again' <<<"$out" || fail "goes back: $1" 'it does not say so'; }
fresh; touch "$T/broken/charter-host-rattle"; back 'the new host does not start' 'did not start'
fresh; touch "$T/broken/health-rattle"; back 'the new host does not answer' 'does not answer'
fresh; echo '{"id":"main","price":"12000","home":{"slots":2,"free":1},"expiresAt":9}' > "$T/offer-rattle"; back 'another offer' 'offer'
fresh; echo '{"home":{"free":0,"slots":2},"price":"11000","id":"main","expiresAt":9}' > "$T/offer-rattle"; goes 'the same offer in another order, with a home less free, is the same'
fresh; echo 'false c0nta1ner 2026-12-24T00:00:00Z' > "$T/boxes/charter-$A-rattle"; back 'the box of a running home is down' 'not as before'
fresh; echo 'true an0ther 2026-12-24T01:00:00Z' > "$T/boxes/charter-$A-rattle"; echo "$(change '.[0].restarts=1')" > "$T/at-start"; back 'a running home was brought back in another box' 'not as before'
fresh; echo 'true c0nta1ner 2026-12-24T01:00:00Z' > "$T/boxes/charter-$A-rattle"; back 'the box of a running home was started again' 'not as before'
fresh; touch "$T/broken/charter-collector"; back 'the collector does not run' 'charter-collector'
fresh; echo 'charter-host: state: no door is known, leases not up: 0' > "$T/states"; back 'the new host does not know its door' 'does not know its door'
fresh; echo 'charter-host: registered' > "$T/states"; back 'the new host does not say how it is' 'has not said'
fresh; { for i in 1 2 3; do echo 'charter-host: state: no door is known, leases not up: 0'; done; echo 'charter-host: state: the door is known, leases not up: 0'; } > "$T/states"; goes 'the new host knows its door after some seconds'
fresh; echo 'charter-host: state: the door is known, leases not up: 1' > "$T/states"; back 'a home waits for its disk or for Docker' '1 of its leases are not up'
# Its rounds start after its first answer, so all is compared again after a while.
later() { echo "$2" > "$T/at-settle"; back "$1, after its first answers" "$3"; }
# A home that is lost stays lost, so the way back ends with 4: somebody has to look.
lost() { echo "$2" > "$T/at-settle"; run rattle; expect "goes back: $1, after its first answers" 4 'Going back to the TypeScript host' "$TS_ON" "$TS_EN"; grep -q 'runs again, but 1 of the 2 homes are not as before' <<<"$out" || fail "goes back: $1" "it does not say so: $out"; }
fresh; lost 'a running home is closed' "$(change '.[0].state="closed" | .[0].closedReason="host_restart"')"
fresh; later 'a running home is brought back in another box' "echo 'true an0ther 2026-12-24T01:00:00Z' > $T/boxes/charter-$A-rattle; $(change '.[0].restarts=1')" '1 of the 2 homes are not as before'
fresh; later 'the offer is another' "echo '{\"id\":\"main\",\"price\":\"1\"}' > $T/offer-rattle" 'offer'
fresh; lost 'a sleeping home is closed' "$(change '.[2].state="closed" | .[2].closedReason="host_restart"')"
fresh; lost 'a sleeping home is closed as not paid, while it is' "$(change '.[2].state="closed" | .[2].closedReason="missed_tick"')"
fresh; lost 'a sleeping home is not on record any more' "$(change 'del(.[2])')"
fresh; lost 'a sleeping home is awake, and has no box' "$(change '.[2].sleep.phase="awake"')"
fine() { echo "$2" > "$T/at-settle"; goes "$1 meanwhile, as on any day"; }
fresh; fine 'a running home goes to sleep' "$(change '.[0].sleep={phase:"asleep"}')"
fresh; fine 'a running home sleeps and is woken, so it has a new box' "echo 'true n3w 2026' > $T/boxes/charter-$A-rattle"
fresh; later 'a running home has a new box, and its paid time is over' "echo 'true n3w 2026' > $T/boxes/charter-$A-rattle; $(change '.[0].paidThrough=1')" '1 of the 2 homes are not as before'
fresh; touch "$T/lossy"; goes 'an answer with the offer is lost now and then'
fresh; fine 'a sleeping home wakes' "$(change '.[2].sleep.phase="awake"'); echo 'true n3w 2026' > $T/boxes/charter-$C"
fresh; fine 'a sleeping home is closed by its renter' "$(change '.[2].state="closed"')"
fresh; run rattle; if grep -q 'Compared with before: the offer, 1 running homes and 1 sleeping ones' <<<"$out"; then pass 'it says what was compared'; else fail 'it says what was compared' "$out"; fi
fresh; export TERM_AT_START=charter-host-rattle; run rattle; unset TERM_AT_START; expect 'goes back: the script is told to stop half way' 3 'told to stop' "$TS_ON" "$TS_EN"
# A host that answers is not given up for one that has just failed to. Here the way back fails, and the Rattle host had answered, only not as it should.
sick_ts() { export SICK_AT_START=charter-host; run "$@"; unset SICK_AT_START; }
fresh; echo 'charter-host: state: the door is known, leases not up: 1' > "$T/states"; sick_ts rattle; expect 'the new host answers with a home down, and the way back does not answer: the new one stays' 4 '1 of its leases are not up' "$RT_ON" "$RT_EN"
if grep -q 'the Rattle host answers, and stays' <<<"$out"; then pass 'and it says which host is on'; else fail 'and it says which host is on' "$out"; fi
# And if neither answers, it says so, and leaves the host that systemd keeps starting.
fresh; touch "$T/broken/charter-host-rattle"; export SICK_AT_START=charter-host; run rattle; unset SICK_AT_START; expect 'neither host answers' 4 'NO HOST ANSWERS' "$TS_ON" "$TS_EN"

# Killed half way, and run again.
killed() { export KILL_AT_START=$1; run "$2"; unset KILL_AT_START; [ "$rc" = 137 ] || fail 'killed half way' "exit $rc: $out"; }
fresh; killed charter-host-rattle rattle; run rattle; expect 'killed after the start, and rattle again' 0 'the Rattle host runs' "$RT_ON" "$RT_EN"
fresh; killed charter-host-rattle rattle; run ts; expect 'killed after the start, and ts' 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"
fresh; killed charter-host-rattle rattle; echo '{"id":"main","price":"12000"}' > "$T/offer-rattle"; run rattle; expect 'killed after the start, and the check that was left fails: it goes back' 3 'offer' "$TS_ON" "$TS_EN"
fresh; killed charter-host-rattle rattle; touch -d '-16 minutes' "$STATE"/seen*; echo 'charter-host: state: the door is known, leases not up: 1' > "$T/states"; run rattle; expect 'killed, and run again after 16 minutes: it goes back, and does not say that all is as before' 3 'Compared with before: nothing' "$TS_ON" "$TS_EN"
fresh; killed charter-host-rattle rattle; echo '{"id":"main","price":"12000"}' > "$T/offer-rattle"; leases ".[0].paidThrough=$(ms 100)"; run rattle; expect 'killed, and the check that was left fails while a tick is due: it does not go back now' 4 'due within 5 minutes' "$RT_ON" "$RT_EN"
fresh; run rattle; killed charter-host ts; run ts; expect 'killed on the way back, and ts again' 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"
fresh; rm "$T/on/charter-host"; run rattle; expect 'no host runs: rattle starts the Rattle host' 0 'the Rattle host runs' "$RT_ON" "$RT_EN"
run ts; expect 'ts then goes back from there' 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"

# When nothing answers, each command brings its host, and if that does not answer either, the other one.
none_answers() { # <name> <what to do to a new server>
  local it="$1" how="$2"
  fresh; eval "$how"; run rattle; expect "nothing answers, $it: rattle" 0 'the Rattle host runs' "$RT_ON" "$RT_EN"
  fresh; eval "$how"; run ts; expect "nothing answers, $it: ts" 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"
}
none_answers 'and none is on' 'rm "$T/on/charter-host"'
none_answers 'a tick is due, and none is on' 'rm "$T/on/charter-host"; leases ".[0].paidThrough=$(ms 60)"'
# One that hangs until it is started again.
hangs() { touch "$T/broken/health-$1"; sed -i "s|^  restart) |  restart) rm -f \$T/broken/health-$1; |; s|^    if \[ \"\${units\[0\]}\" = \"\${SICK|    [ \"\${units[0]}\" != $2 ] \|\| rm -f \$T/broken/health-$1\n&|" "$BIN/systemctl"; }
cp "$BIN/systemctl" "$SCRATCH/systemctl"; same() { cp "$SCRATCH/systemctl" "$BIN/systemctl"; }
none_answers 'and the TypeScript host hangs' 'hangs ts charter-host'; same
none_answers 'and the Rattle host hangs' 'run rattle; hangs rattle charter-host-rattle'; same
fresh; run rattle; touch "$T/broken/health-rattle"; run rattle; expect 'nothing answers, and the Rattle host is broken: rattle brings the other' 4 'the TypeScript host answers, and stays' "$TS_ON" "$TS_EN"
fresh; touch "$T/broken/health-ts"; run ts; expect 'nothing answers, and the TypeScript host is broken: ts brings the other' 4 'the Rattle host answers, and stays' "$RT_ON" "$RT_EN"
fresh; touch "$T/broken/health-ts"; run ts --now; expect 'and with --now too' 4 'the Rattle host answers, and stays' "$RT_ON" "$RT_EN"
fresh; touch "$T/broken/health-ts" "$T/broken/health-rattle"; run rattle; expect 'both are broken: rattle' 4 'NO HOST ANSWERS' "$RT_ON" "$RT_EN"
fresh; touch "$T/broken/health-ts" "$T/broken/health-rattle"; run ts; expect 'both are broken: ts' 4 'NO HOST ANSWERS' "$TS_ON" "$TS_EN"
fresh; touch "$T/broken/health-ts"; echo 'CHARTER_HOME_WEB_DOMAIN=s3cret-value' >> "$ENVF"; run rattle; expect 'nothing answers, and the Rattle host would not take the settings: the TypeScript host is left on' 4 'NO HOST ANSWERS.*CHARTER_HOME_WEB_DOMAIN' "$TS_ON" "$TS_EN"
fresh; touch "$T/broken/health-ts" "$T/broken/health-rattle"; run ts; if grep -q 'charter-host.service is on, and hangs' <<<"$out" && ! grep -q 'goes on starting' <<<"$out"; then pass 'of a host that hangs it does not say that systemd starts it again'; else fail 'of a host that hangs it does not say that systemd starts it again' "$out"; fi
fresh; touch "$T/broken/health-ts" "$T/broken/health-rattle"; echo 999999 > "$T/pause/charter-host"; run ts; if grep -q 'systemd goes on starting charter-host.service' <<<"$out"; then pass 'of a host that ends again and again it does'; else fail 'of a host that ends again and again it does' "$out"; fi
fresh; touch "$T/broken/health-ts"; run ts; if grep -q 'the claim address and the records were not checked' <<<"$out"; then pass 'ts brings the Rattle host, and says what it did not check'; else fail 'ts brings the Rattle host, and says what it did not check' "$out"; fi

# Whichever host is on and whatever is enabled at the start: the one that runs at the end, and it alone, is enabled.
en() { rm -f "$T"/enabled/charter-host "$T"/enabled/charter-host-rattle; local u; for u in "$@"; do touch "$T/enabled/$u"; done; }
slow() { # <name> <enabled before ts> <enabled before rattle>: the host that is asked for is on, and answers only after a while
  local it="$1"
  fresh; en $2; echo $(( $(date +%s%3N) + 3500 )) > "$T/silent-until"; LONG=6 run ts; expect "ts, and the TypeScript host is slow to answer, $it" 0 'the TypeScript host runs. Nothing was compared' "$TS_ON" "$TS_EN"
  fresh; run rattle; en $3; echo $(( $(date +%s%3N) + 3500 )) > "$T/silent-until"; LONG=6 run rattle; expect "rattle, and the Rattle host is slow to answer, $it" 0 'the Rattle host runs. Nothing was compared' "$RT_ON" "$RT_EN"
}
slow 'with both enabled' 'charter-host charter-host-rattle' 'charter-host charter-host-rattle'
slow 'with only the other enabled' charter-host-rattle charter-host
for those in 'charter-host charter-host-rattle' charter-host-rattle ''; do
  fresh; en $those; leases ".[0].paidThrough=$(ms 60)"; run rattle; expect "refused, with this enabled: ${those:-none}" 1 'due within 5 minutes' "$TS_ON" "$TS_EN"
  fresh; en $those; run ts; expect "ts, which runs, with this enabled: ${those:-none}" 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"
done
for those in 'charter-host charter-host-rattle' charter-host ''; do
  fresh; run rattle; en $those; leases ".[0].paidThrough=$(ms 60)"; run ts; expect "ts is refused, with this enabled: ${those:-none}" 1 'due within 5 minutes' "$RT_ON" "$RT_EN"
  fresh; run rattle; en $those; echo 'charter-host: state: the door is known, leases not up: 1' > "$T/states"; run rattle; expect "rattle, which runs with a home down, with this enabled: ${those:-none}" 4 'not up' "$RT_ON" "$RT_EN"
done
fresh; en charter-host charter-host-rattle; run check; if grep -q 'WARNING.*boot' <<<"$out" && [ "$(enabled)" = "charter-host charter-host-core-watch charter-host-rattle" ]; then pass 'check says that both are enabled, and leaves it'; else fail 'check says that both are enabled, and leaves it' "$out"; fi
fresh; en charter-host-rattle; touch "$T/broken/enable"; run ts; if [ "$rc" = 4 ] && grep -q 'WARNING.*charter-host.service' <<<"$out"; then pass 'what a boot starts cannot be put right: not done'; else fail 'what a boot starts cannot be put right: not done' "exit $rc: $out"; fi

# In the pause before systemd starts a host again it is one that runs.
fresh; echo 4 > "$T/pause/charter-host"; leases ".[0].paidThrough=$(ms 60)"; refuse 'the TypeScript host is in its pause, and a tick is due' 'due within 5 minutes'
fresh; echo 4 > "$T/pause/charter-host"; run rattle; expect 'the TypeScript host is in its pause: all is compared as ever' 0 'Compared with before: the offer, 1 running' "$RT_ON" "$RT_EN"
fresh; run rattle; echo 4 > "$T/pause/charter-host-rattle"; leases ".[0].paidThrough=$(ms 60)"; run ts; expect 'ts, while the Rattle host is in its pause, and a tick is due' 1 'due within 5 minutes' "$RT_ON" "$RT_EN"
fresh; run rattle; echo 4 > "$T/pause/charter-host-rattle"; again 'the Rattle host is in its pause' 0 'the Rattle host runs'

# Told to stop while it looks. What it saw is not kept, or the next run would take a finished switch for one that was cut off.
fresh; run rattle; cat > "$T/at-inspect" <<'X'
p=$PPID; while grep -qa 'switch-host\.sh' "/proc/$(awk '/^PPid/{print $2}' "/proc/$p/status")/cmdline"; do p=$(awk '/^PPid/{print $2}' "/proc/$p/status"); done; kill -TERM "$p"
X
run ts; expect 'ts is told to stop while it looks' 1 'told to stop' "$RT_ON" "$RT_EN"; rm "$T/at-inspect"
echo 'charter-host: state: the door is known, leases not up: 1' > "$T/states"; again 'after a ts that was told to stop' 4 '[Nn]o host was touched'

# The way back does not depend on the new host.
fresh; run rattle; leases ".[0].paidThrough=$(ms 100)"
run ts; expect 'back: a tick is due, and the host is well' 1 'due within 5 minutes' "$RT_ON" "$RT_EN"
echo 2 > "$T/flaky"; run ts; expect 'back: a tick is due, and the host gives no answer the first two times' 1 'due within 5 minutes' "$RT_ON" "$RT_EN"
run ts --now; expect 'back, with --now' 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"
fresh; run rattle; leases ".[0].paidThrough=$(ms 100)"; touch "$T/broken/health-rattle"; rm "$H/.local/bin/charter-host-rattle"
run ts; expect 'back: the Rattle host does not answer, so no tick is waited for' 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"
fresh; run rattle; touch "$T/broken/charter-host"; run ts; expect 'back fails, and the Rattle host was well: it runs again' 3 'the Rattle host runs again' "$RT_ON" "$RT_EN"
# The Rattle host answers, not as it should, and somebody goes back. The other host does not come up. So the one that answers stays.
for how in '' --now; do
  fresh; run rattle; echo 'charter-host: state: the door is known, leases not up: 1' > "$T/states"; touch "$T/broken/health-ts"; run ts $how; expect "ts $how: the TypeScript host does not answer, and the Rattle host answered with a home down" 4 '1 of its leases are not up' "$RT_ON" "$RT_EN"
  fresh; run rattle; echo 'charter-host: state: no door is known, leases not up: 0' > "$T/states"; touch "$T/broken/health-ts"; run ts $how; expect "ts $how: the same, and it does not know its door" 4 'does not know its door' "$RT_ON" "$RT_EN"
done
fresh; run rattle; echo '{"id":"main","price":"5"}' > "$T/offer-ts"; echo "touch $T/broken/health-rattle" > "$T/at-start"; run ts; expect 'ts: the TypeScript host answers with another offer, and the Rattle host does not come back: the TypeScript host stays' 4 'the TypeScript host answers, and stays' "$TS_ON" "$TS_EN"
# The journal has dropped the line of long ago. That is no fault of the host.
fresh; run rattle; echo 'charter-host: registered' > "$T/states"; again 'the log does not say how the host is' 0 "can't tell"
fresh; run bogus; if [ "$rc" = 2 ]; then pass 'usage'; else fail 'usage' "$out"; fi
[ "$fails" = 0 ] && echo "all passed"
exit "$fails"
