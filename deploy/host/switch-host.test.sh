#!/bin/bash
# Test for switch-host.sh on stand-ins for systemctl, systemd-run, curl, docker and both hosts' programs, in a scratch home. Nothing real is touched.
# The stand-in for systemctl does what systemd does with Conflicts= and After=: a start stops the other host first.
#   bash deploy/host/switch-host.test.sh               (Linux; needs jq and flock) all the cases one by one, and of the table each state with one command, in turn
#   bash deploy/host/switch-host.test.sh table         the table alone, each state with each command. **Run this after any change of the script**: a minute or two
#   bash deploy/host/switch-host.test.sh table all     and each of them under all four of what may be enabled, with each fault of a host that answers: a quarter of an hour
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
    case "$*" in
      *MainPID*) cat "$T/on/$u" 2>/dev/null || echo 0; exit 0 ;;
      *NRestarts*) echo 0; exit 0 ;;
      *InactiveExitTimestamp*) [ ! -e "$T/on/$u" ] || echo "@$(stat -c %Y "$T/on/$u")"; exit 0 ;;
    esac
    # The last line comes late, so that a reader that goes after its first match makes this fail, each time and not once in a thousand.
    if [ -f "$T/show/$u" ]; then head -n -1 "$T/show/$u"; sleep 0.005; tail -n 1 "$T/show/$u" 2>/dev/null; else echo "LoadState=not-found"; fi ;;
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
  http://127.0.0.1:7401/v1/health) if [ -s "$T/silent-until" ] && [ $(( ${EPOCHREALTIME/[.,]/} / 1000 )) -lt "$(cat "$T/silent-until")" ]; then exit 7; fi
    if [ -s "$T/flaky" ]; then left=$(cat "$T/flaky"); [ "$left" -gt 0 ] && { echo $((left - 1)) > "$T/flaky"; exit 28; }; fi
    { [ -n "$who" ] && [ ! -e "$T/broken/health-$who" ]; } || exit 7; echo '{"ok":true}' ;;
  http://127.0.0.1:7401/v1/offer) [ -n "$who" ] && [ ! -e "$T/broken/health-$who" ] || exit 7
    # Each time the first call after an answer is lost.
    if [ -e "$T/lossy" ]; then if [ -e "$T/lost" ]; then rm "$T/lost"; else touch "$T/lost"; exit 28; fi; fi; if [ -e "$T/offer-$who" ]; then cat "$T/offer-$who"; else jq -c ".expiresAt=$RANDOM" "$T/offer"; fi ;;
  http://127.0.0.1:3781/v1/door) { [ -e "$T/on/charter-egress" ] && [ ! -e "$T/broken/door" ]; } || exit 22; echo '{"payer":"0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"}' ;;
  http://127.0.0.1:3782/supported) [ -e "$T/on/charter-egress" ] || exit 22; echo '{}' ;;
  # What Caddy says of its own settings, on its admin port.
  http://127.0.0.1:2019/config/) cat "$T/caddy" 2>/dev/null || exit 7 ;;
  # What a host tells Caddy about a home's web name: 200, or what the test says.
  'http://127.0.0.1:7402/ask?domain='*) echo "${url#*=}" >> "$T/asked-web"; [ -n "$who" ] && [ ! -e "$T/broken/web-$who" ] || exit 7; it="${url#*=}"; cat "$T/web-$who-${it%%.*}" 2>/dev/null || cat "$T/web-$who" 2>/dev/null || printf 200 ;;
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
long() { touch -d '-1 hour' "$T/on/$1"; } # it runs since long, so it is not being started
fresh() {
  n=$((n + 1)); T="$SCRATCH/$n"; export T
  H="$T/home"; DATA="$H/.local/share/charter"; STATE="$H/.local/state/charter-switch"; ENVF="$H/.config/charter/env"
  CH="$DATA/x402-channels/server/0x$(printf 'ab%.0s' {1..32}).json"
  mkdir -p "$T"/{on,enabled,broken,show,images,boxes,pause} "$H/.config/charter" "$H/.local/bin" "$DATA/x402-channels/server"
  touch "$T/calls" "$T/ran"
  echo 11 > "$T/on/charter-host"; long charter-host; touch "$T/enabled/charter-host"
  echo 12 > "$T/on/charter-host-core-watch"; touch "$T/enabled/charter-host-core-watch"
  unit charter-host 'shutdown.target charter-host-rattle.service charter-collector.service'; unit charter-host-rattle 'charter-host.service'
  unit charter-collector 'charter-host.service'; unit charter-egress ''; unit charter-host-watch ''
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
  CHARTER_HOME_ONION) echo "charter-host: $name is not supported by this host" >&2; exit 1 ;;
  CHARTER_EGRESS_RPC_PATH) echo "charter-host: $name is no setting of charter-host" >&2; exit 1 ;;
esac; done
if [ -n "${2:-}" ]; then jq -e 'type == "array"' "$2/leases.json" >/dev/null 2>&1 || { echo "charter-host: can't read leases.json in CHARTER_DATA_DIR: it is not JSON" >&2; exit 1; }; fi
echo "charter-host check: fine"
X
  printf '#!/bin/bash\n[ "$1" = claim-address ] && echo 0xABCD\n' > "$H/.local/bin/charter-host"
  printf '#!/bin/bash\n' | tee "$H/.local/bin/charter-host-watch.sh" > "$H/.local/bin/charter-alert.sh"; echo NTFY_URL=x > "$H/.config/charter/ops.env"
  chmod +x "$H/.local/bin"/*
  site 163840 167936 > "$T/caddy"
}
# As `caddy adapt` 2.10.2 makes it of what install-host.sh writes, with the site of the web names before it.
site() { # <max_size> <request_buffers> [port]
  local limit="" buffers=""; [ -z "$1" ] || limit='{"handler":"request_body","max_size":'$1'},'; [ -z "$2" ] || buffers=',"request_buffers":'$2
  echo '{"apps":{"http":{"servers":{"srv0":{"listen":[":443"],"routes":[
    {"match":[{"host":["*.homes.example"]}],"handle":[{"handler":"subroute","routes":[{"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"127.0.0.1:7402"}]}]}]}]},
    {"match":[{"host":["host.example"]}],"handle":[{"handler":"subroute","routes":[{"handle":[{"handler":"headers"},'"$limit"'{"handler":"reverse_proxy"'"$buffers"',"upstreams":[{"dial":"127.0.0.1:'"${3:-7401}"'"}]}]}]}]}]}}}}}'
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

# ---- The table: every state at the start, by every command. Each case is held to the rules below, and to no end that is written down for it.
#
# Time is a number in a file. `sleep` and whatever takes time add to it, and the script runs with its own real times, only that it looks every 5 s and not
# every 2, but for `all`. That is allowed for in the bounds. The stand-ins are functions, which cost no process, so a run takes a fraction of a second.
#
# What a host does, once it was started:
#   W  answers after a second        Xh Xd Xo  answers, with a home down (Rattle), with no door known (Rattle), with another offer
#      Xw  answers, and knows no web name of a home
#   L  answers after 60 s            K  ends every 10 s while a lock on a channel is less than a minute old, then answers (Rattle)
#   P  ends once, then answers       C  ends at once, each time              H  runs and never answers. Its stop takes the 90 s of systemd
# And of a host that is on at the start:  h  as H, and once it is started again as W.
# Left out, since they can't be: both hosts on (Conflicts=); a Rattle host that is starting (L K P) with a setting that it refuses, as it ends at once (C). It
# may run on (W Xh Xd H h) if the setting came later. The same of a TypeScript host whose key can't be read (`key`), which breaks `charter-host claim-address` too. A host that was on with "another offer" is W: only two offers can differ.
# The settings: all fine, or one thing that the Rattle host lacks (image refused key). Two change nothing of which host is on in the end: `watch`, with which the
# Rattle host's watch never runs, and `caddy`, with which Caddy passes requests on before they are whole. That one is a reason not to begin, and nothing else.
# A switch that was finished and none before look the same to the script, so there are two: cut off half way, or not.

TB="$SCRATCH/table"; mkdir "$TB"
cat > "$TB/world.sh" <<'X'
# $T/w: which host is on, what it does, since when, and how many were started. $T/clk: the time. $T/none: the seconds without an answer.
w_look() { # sets w_*, for the time that it is
  read -r w_on w_does w_since w_count < "$T/w"; read -r w_clk < "$T/clk"
  local age=$((w_clk - w_since)) at; w_ends=0; w_begun=$w_since; w_is=active; w_ans=""
  case "$w_does" in
    W|X?) [ $age -lt 1 ] || w_ans=1 ;;
    L) [ $age -lt 60 ] || w_ans=1 ;;
    P) if [ $age -lt 6 ]; then w_is=activating; else w_ends=1; w_begun=$((w_since + 6)); [ $age -lt 7 ] || w_ans=1; fi ;;
    C) at=$((age % 6)); w_ends=$((age / 6)); w_begun=$((w_clk - at)); [ $at -lt 1 ] || w_is=activating ;;
    K) read -r at < "$T/lock"; at=$((w_clk - at)) # since the lock was left
       if [ $at -lt 60 ]; then w_ends=$((age / 10)); w_begun=$((w_clk - age % 10)); [ $((age % 10)) -lt 5 ] || w_is=activating
       else [ ! -e "$LOCK" ] || command rm -f "$LOCK"; w_ends=$(( (60 - at + age) / 10 + 1 )); w_begun=$((w_clk - at + 65)); if [ $at -lt 65 ]; then w_is=activating; elif [ $at -ge 66 ]; then w_ans=1; fi; fi ;;
  esac
  [ "$w_on" != none ] || { w_is=inactive; w_ans=""; }
}
w_pass() { local w_on w_does w_since w_count w_clk w_ends w_begun w_is w_ans n; w_look; echo $((w_clk + ${1%.*})) > "$T/clk"; if [ -z "$w_ans" ]; then read -r n < "$T/none"; echo $((n + ${1%.*})) > "$T/none"; fi; }
w_stop() { case "$w_on $w_does" in none*) ;; *H|*h) w_pass 90 ;; *) w_pass 2 ;; esac; echo "none - 0 $w_count" > "$T/w"; }
w_start() { # <ts|rattle>
  local does at; w_look; [ "$w_on" != "$1" ] || return 0
  echo "$1" >> "$T/starts"
  [ "$w_on" = none ] || { echo "none $w_does $w_since $w_count" > "$T/w"; case "$w_does" in H|h) w_pass 90 ;; *) w_pass 2 ;; esac; }
  if [ "$1" = ts ]; then does=$NEXT_ts; else does=$NEXT_rattle; fi; read -r at < "$T/clk"
  if [ "$does" = K ] && [ ! -s "$T/lock" ]; then echo "$at" > "$T/lock"; : > "$LOCK"; fi
  echo "$1 $does $at $((w_count + 1))" > "$T/w"
}
sleep() { w_pass "$1"; }
date() { local t; read -r t < "$T/clk"; t=$((T0 + t)); case "$*" in *%s) echo $t ;; *) printf "%(${!##+})T\n" $t ;; esac; }
systemctl() {
  local w_on w_does w_since w_count w_clk w_ends w_begun w_is w_ans verb=$2 it u="" rc=0 now=""; shift 2
  for it in "$@"; do case "$it" in --now) now=1 ;; charter-*) u+="${it%.service} " ;; esac; done
  w_look
  case "$verb" in
    is-active) case "$u" in
      "charter-host ") [ "$w_on" = ts ] || w_is=inactive ;;
      "charter-egress ") [ "$w_on" = rattle ] || [ ! -s "$T/egress" ] || w_on=rattle; [ "$w_on" = rattle ] && w_is=active || w_is=inactive ;;
      *) [ "$w_on" = rattle ] || w_is=inactive; case "$u" in charter-collector*|charter-host-watch*) [ "$w_on" != rattle ] || w_is=active ;; esac
         [ "$SETTINGS$u" != "watchcharter-host-watch " ] || w_is=activating ;;
      esac; echo "$w_is"; [ "$w_is" = active ] || return 3 ;;
    is-enabled) case "$u" in "charter-host ") it=ts ;; "charter-host-rattle ") it=rattle ;; *) echo enabled; return ;; esac
      if [ -s "$T/enabled-$it" ]; then echo enabled; else echo disabled; return 1; fi ;;
    enable|disable) for it in $u; do case "$it" in charter-host) it=ts ;; charter-host-rattle) it=rattle ;; *) continue ;; esac
      if [ "$verb" = enable ]; then echo 1 > "$T/enabled-$it"; else : > "$T/enabled-$it"; fi; done ;;
    start|restart) for it in $u; do case "$it" in
      charter-host) [ "$verb$w_on" != restartts ] || w_stop; w_start ts ;;
      charter-host-rattle) [ "$verb$w_on" != restartrattle ] || w_stop; w_start rattle ;;
      charter-egress) echo 1 > "$T/egress" ;; esac; done ;;
    stop) case " $u" in *" charter-host "*|*" charter-host-rattle "*) w_stop ;; *) : > "$T/egress" ;; esac ;;
    show)
      it=ts; [ "$u" = "charter-host " ] || it=rattle
      case "$*" in
        *MainPID*) if [ "$w_on" = "$it" ] && [ "$w_is" = active ]; then echo $((w_count * 1000 + w_ends + 1)); else echo 0; fi ;;
        *NRestarts*) if [ "$w_on" = "$it" ]; then echo "$w_ends"; else echo 0; fi ;;
        *InactiveExitTimestamp*) if [ "$w_on" = "$it" ]; then echo "@$((T0 + w_begun))"; else echo; fi ;;
        *) printf 'LoadState=loaded\nNeedDaemonReload=no\nConflicts=charter-host.service charter-host-rattle.service\nExecStart={ argv[]=/usr/bin/flock x/host.lock y }\n' ;;
      esac ;;
  esac
}
curl() {
  local w_on w_does w_since w_count w_clk w_ends w_begun w_is w_ans; w_look
  case "${!#}" in
    *:7401/*|*:7402/*) if [ -z "$w_ans" ]; then case "$w_on$w_does" in none*) return 7 ;; *H|*h) w_pass 5; return 28 ;; *) return 7 ;; esac; fi ;; esac
  case "${!#}" in
    */ask\?domain=hh1.example.org) if [ "$w_does" = Xw ]; then printf 404; else printf 200; fi ;;
    */health) echo '{"ok":true}' ;;
    */offer) if [ "$w_does" = Xo ]; then echo '{"id":"main","price":"12000"}'; else echo '{"id":"main","price":"11000"}'; fi ;;
    */door) echo '{"payer":"0x1"}' ;;
    *:2019/config/) [ "$SETTINGS" != caddy ] || echo '{"apps":{"http":{"servers":{"srv0":{"routes":[{"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"127.0.0.1:7401"}]}]}]}}}}}' ;;
    *) echo '{}' ;;
  esac
}
jq() { local line=""; case "$*" in "-e .ok == true") read -r line; [ "$line" = '{"ok":true}' ] ;; *) command jq "$@" ;; esac; }
journalctl() {
  local w_on w_does w_since w_count w_clk w_ends w_begun w_is w_ans; w_look
  case "$w_does" in Xh) echo 'charter-host: state: the door is known, leases not up: 1' ;; Xd) echo 'charter-host: state: no door is known, leases not up: 0' ;; *) echo 'charter-host: state: the door is known, leases not up: 0' ;; esac
}
docker() { case "$1 ${!#}" in "image charter-home") [ "$SETTINGS" != image ] ;; image*) ;; *) echo 'true c0nta1ner 2026' ;; esac; }
systemd-run() { while [ "$1" != -- ]; do shift; done; shift; ( set -a; . "$HOME/.config/charter/env"; set +a; unset BASH_ENV; exec "$@" ); }
X

# <number> <on> <does ts, now> <ts, once started> <does rattle, now> <rattle, once started> <settings> <cut off, or not> <enabled> <command>
cases() {
  local all="" on ts rt settings cut en cmd n=0 k=0 ens lists=(both ts rattle none) kinds=(Xh Xd Xo Xw) was=(Xh Xd Xw) differ=(Xo Xw) next was_next ts_next="W Xo Xw L P C H" t r
  [ "${1:-}" != all ] || all=1
  row() {
    local cuts="no cut"
    # Where the Rattle host is not on, what a switch that was cut off left behind only has to do no harm.
    [ -n "$all" ] || [ $on = rattle ] || { cuts=no; [ $((k % 2)) = 0 ] || cuts=cut; }
    k=$((k + 1))
    for cut in $cuts; do for cmd in rattle ts "ts --now"; do
      if [ -n "$all" ]; then ens="${lists[*]}"; else ens="${lists[$(( (n + n / 12) % 4 ))]}"; fi
      for en in $ens; do n=$((n + 1)); echo "$n $on $ts $rt $settings $cut $en $cmd"; done
    done; done
  }
  again() { if [ $1 = h ]; then echo W; else echo $1; fi; }
  local i=0
  for settings in fine image refused key watch caddy; do
    [ -n "$all" ] || ts_next="W ${differ[$((i % 2))]} L P C H"
    i=$((i + 1)); [ $settings != key ] || ts_next=C
    for t in $ts_next; do
      if [ -n "$all" ]; then next="W Xh Xd Xo Xw L K P C H"; else next="W ${kinds[$((k % 4))]} L K P C H"; fi
      [ "$settings" != refused ] || next=C
      for r in $next; do on=none; ts="- $t"; rt="- $r"; row; done
    done
    for t in W L P C H h; do
      if [ -n "$all" ]; then next="W Xh Xd Xo Xw L K P C H"; else next="W ${kinds[$((k % 4))]} L K P C H"; fi
      [ "$settings" != refused ] || next=C
      if [ $settings = key ]; then case $t in L|P|h) continue ;; esac; fi
      for r in $next; do on=ts; ts="$t $(again $t)"; [ $settings != key ] || ts="$t C"; rt="- $r"; row; done
    done
    for t in $ts_next; do
      was_next="W ${was[$((k / 2 % 3))]} L K P C H h"; [ -z "$all" ] || was_next="W Xh Xd Xw L K P C H h"
      for r in $was_next; do
        on=rattle; ts="- $t"; rt="$r $(again $r)"
        if [ "$settings" = refused ]; then case $r in L|K|P|h) continue ;; esac; rt="$r C"; fi
        row
      done
    done
  done
}

one_case() { # <a line of cases>
  local id on ts0 ts1 rt0 rt1 settings cut en cmd now flag want out rc none sec name last can0 can1 bad="" kind bound it starts up extra=""
  read -r id on ts0 ts1 rt0 rt1 settings cut en cmd flag <<<"$1"
  want=$cmd; now=$ts0; [ "$on" != rattle ] || now=$rt0
  # A new server.
  rm -rf "${STATE:?}"; mkdir -p "$STATE"
  export NEXT_ts=$ts1 NEXT_rattle=$rt1 SETTINGS=$settings
  # These two are fine by every rule below, and have some of their own.
  case $settings in watch|caddy) extra=$settings; settings=fine ;; esac
  echo 0 > "$T/clk"; echo 0 > "$T/none"; : > "$T/starts"; : > "$T/lock"; : > "$T/egress"; : > "$T/enabled-ts"; : > "$T/enabled-rattle"; [ ! -e "$LOCK" ] || rm -f "$LOCK"
  case "$now" in W|X?|H|h) it=-100000 ;; C) it=-602 ;; P) it=-1 ;; *) it=-10 ;; esac
  [ "$now" != K ] || { echo $it > "$T/lock"; : > "$LOCK"; }
  echo "$on $now $it 1" > "$T/w"
  case $en in both|ts) echo 1 > "$T/enabled-ts" ;; esac; case $en in both|rattle) echo 1 > "$T/enabled-rattle" ;; esac
  { cat "$T/env"; [ $settings != refused ] || echo CHARTER_HOME_ONION=x; } > "$HOME/.config/charter/env"
  if [ $cut = cut ]; then echo "up $A 0 true c0nta1ner 2026" > "$STATE/seen"; echo '{"id":"main","price":"11000"}' > "$STATE/seen.offer"; echo "$A h1" > "$STATE/seen.web"; fi
  out="$(BASH_ENV="$TB/world.sh" SWITCH_POLL=$LOOKS timeout 60 bash "$SCRIPT" $cmd $flag 2>&1)"; rc=$?
  # What there is now.
  local w_on w_does w_since w_count w_clk w_ends w_begun w_is w_ans; w_look
  read -r none < "$T/none"; sec=$w_clk; last="$(grep -v 'a boot now starts' <<<"$out" | tail -1)"; starts=$(wc -l < "$T/starts"); up=""; case "$on$now" in *W|*X?) up=1 ;; esac
  miss() { bad+=" [$1]"; }
  # What it found: a host that answered at once, or one that did in the end with nothing done to it.
  local came=""; case "$on$now" in *L|*K|*P) came=1 ;; esac
  # Which hosts can answer: the one that is on, if it is left to itself, and each if it is started.
  can0=""; case "$on$now" in *W|*X?|*L|*K|*P) can0=1 ;; esac; can1=""; case "$ts1" in C|H) ;; *) can1=1 ;; esac; case "$rt1" in C|H) ;; *) can1=1 ;; esac
  # The Rattle host runs on with a setting that it would refuse, so there is no way back to it. `ts` does not stop it then, and `ts --now` says so first.
  local doomed=""
  if [ "$want $on $settings" = "ts rattle refused" ] && [ -n "$up" ]; then
    if [ -z "$flag" ]; then [ "$rc" = 1 ] && grep -q 'CHARTER_HOME_ONION.*--now' <<<"$last" || miss "no way back, and ts is not refused for that"
    else [ -n "$can1" ] || doomed=1; grep -q 'WARNING.*CHARTER_HOME_ONION' <<<"$out" || miss "no way back, and no warning before the stop"; fi
  fi
  [ -z "$up" ] || [ -n "$w_ans" ] || [ -n "$doomed" ] || miss "a host that answered was given up for one that does not"
  [ -z "$can0$can1" ] || [ -n "$w_ans" ] || [ -n "$up" ] || miss "a host can answer, and none does"
  it=""; [ ! -s "$T/enabled-ts" ] || it+=ts; [ ! -s "$T/enabled-rattle" ] || it+=rattle
  [ "$it" = "$w_on" ] || miss "enabled: ${it:-none}, on: $w_on"
  case $rc in
    0) [ "$w_on" = $want ] && [ -n "$w_ans" ] || miss "0, and the host asked for does not answer"; case "$w_does" in Xh|Xd) miss "0, with a home down or no door" ;; esac ;;
    1) [ -n "$up$came" ] && [ "$starts" = 0 ] && [ -n "$w_ans" ] || miss "1, and a host was stopped or none answered" ;;
    3) { [ -n "$up$came" ] || [ $cut$on = cutrattle ]; } && [ -n "$w_ans" ] && [ "$w_on" != $want ] || miss "3, and it did not go back to a host that answers" ;;
    4) it="$(true_reason)"; grep -qE "$it" <<<"$last" || miss "4, and the last words give no reason that is true: $it" ;;
    *) miss "exit $rc" ;;
  esac
  # 0 if all is well at the end. With a missing image it is not, and not if a switch that was cut off could not go back.
  if [ "$rc" != 0 ] && [ "$w_on" = $want ] && [ -n "$w_ans" ] && [ "$settings" = fine ] && [ $cut$on != cutrattle ] && [ "$extra$w_on" != watchrattle ]; then case "$w_does" in Xh|Xd|Xo|Xw) ;; *) miss "$rc, and all is well" ;; esac; fi
  # A switch from a host that is well, which can't be done since this can be known, is refused.
  [ "$want $on $now $settings" != "rattle ts W refused" ] && [ "$want $on $now $settings" != "rattle ts W image" ] && [ "$want $on $now $settings" != "rattle ts W key" ] || [ "$rc" = 1 ] || miss "$rc, and not refused"
  if [ "$extra" = caddy ]; then
    # Before a switch from a host that answers in its 20 seconds, and at no other time.
    if [ $want$on = rattlets ] && { [ -n "$up" ] || [ "$now" = P ]; }; then [ "$rc" = 1 ] && grep -q 'can keep the door out' <<<"$last" || miss "$rc, and not refused for Caddy"
    elif grep -qi caddy <<<"$out"; then miss "Caddy is no matter here"; fi
  fi
  if [ "$extra" = watch ]; then
    # Said whenever the Rattle host was brought or looked at, and never a reason to go back.
    [ "$w_on" != rattle ] || [ -z "$w_ans" ] || [ "$rc" = 1 ] || [ "$rc" = 4 ] || miss "$rc, and the watch does not run"
    if [ $want = rattle ] && [ "$rt0$rt1" = -W ] || [ $want$on$now = rattlerattleW ]; then [ "$w_on$rc" = rattle4 ] && grep -q 'charter-host-watch.service does not' <<<"$last" || miss "$rc on $w_on, and only the watch does not run"; fi
  fi
  if [ "$w_on" = ts ]; then name="the TypeScript host\|charter-host.service"; else name="the Rattle host\|charter-host-rattle.service"; fi
  [ "$rc" = 1 ] || grep -qi "$name" <<<"$last" || miss "the last words do not name the host that is on"
  [ -n "$w_ans" ] || grep -q 'NO HOST ANSWERS' <<<"$last" || miss "none answers, and the last words do not say so"
  # What is known to be missing, where the end is not what was asked for: if the Rattle host was asked for, or is the one that is on, or none is. Not at a look at one that ran and runs.
  if [ $settings != fine ] && [ "$rc" != 0 ] && [ "$want $w_on $w_ans" != "ts ts 1" ] && ! { [ "$on" = rattle ] && [ "$starts" = 0 ] && [ -n "$up" ]; }; then
    grep -q "$(lack)" <<<"$out" || miss "it does not say: $(lack)"
  fi
  [ "$on$now" != "${want}C" ] || [ "$w_on" = $want ] || [ "$rc" = 1 ] || grep -q 'ended [0-9]* times' <<<"$out" || miss "it does not say that the host asked for ended again and again"
  for it in "$STATE"/backup-*; do [ ! -e "$it" ] || grep -q "${it##*/}" "$STATE/log" || miss "a copy that is not named"; done
  # The time without an answer, by the kind of case.
  kind="$(kind_of)"; bound="${kind%%|*}"; kind="${kind#*|}"
  [ "$bound" = 0 ] || bound=$((bound + LOOKS_LATE))
  [ "$none" -le "$bound" ] || miss "$none s without an answer, over $bound: $kind"
  echo "$none $sec $bound $kind" >> "$T/times"
  if [ -n "$bad" ]; then echo "case $1:$bad" >> "$T/bad"; { echo "== $1:$bad"; echo "exit $rc, $none s of $sec without an answer, on: $w_on $w_does, enabled ts:$(cat "$T/enabled-ts") rattle:$(cat "$T/enabled-rattle"), starts: $(tr '\n' ' ' < "$T/starts")"; echo "$out"; } >> "$T/outs"; fi
}

lack() { case $settings in refused) echo CHARTER_HOME_ONION ;; image) echo "no image charter-home" ;; key) echo "claim-address gives no address" ;; esac; }
# What may be said for a 4, as a pattern: what is wrong in this case with the host that was asked for, or that is on. One that matches nothing if nothing is.
true_reason() {
  local of="" does
  # A host that is not on is one that was tried, or found.
  if [ $want = ts ]; then of="$ts0 $ts1"; else of="$rt0 $rt1"; fi
  # The one asked for is on and answers: only what is wrong with it now, or why a switch that was cut off could not go back.
  if [ "$w_on" = $want ] && [ -n "$w_ans" ]; then of=$w_does; [ $cut$on$want != cutrattlerattle ] || [ "$starts" = 0 ] || of+=" $rt0 $ts1"; fi
  local re="nothing is wrong"
  for does in $of; do case $does in
    Xh) re+="|leases are not up" ;; Xd) re+="|does not know its door" ;;
    # The offers of two hosts can differ only where two are compared.
    W|Xo) if [ -n "$up" ] && [ "$does$ts1$rt1" != WWW ] && [[ "$ts1$rt1" == *Xo* ]]; then re+="|its offer is not"; fi ;;
    # The same: only a name that the host before answered for.
    Xw) re+="|web names of 1 homes" ;;
    C) re+="|ended [0-9]+ times" ;; H|h) re+="|does not answer after" ;;
  esac; done
  if [ $settings != fine ] && { [ $want = rattle ] || [ "$w_on" = rattle ]; } && [ "$starts" != 0 ]; then re+="|$(lack)"; fi
  [ "$extra$w_on" != watchrattle ] || re+="|charter-host-watch.service does not"
  [ $cut$on$settings$want != cutrattlerefusedrattle ] || re+="|$(lack)"
  echo "$re"
}

# The bound for a case, and its kind. It goes by which host is tried first, as docs/ops.md says, and what the two do.
#   20  a host that is on is given this to answer        90   systemd stops one that hangs        20   one that ends again and again is seen to
#   70  a start with a lock, or a slow one                180  one that hangs is waited for, or 90 if it hung before, 90 to stop it again
kind_of() {
  local w=$ts1 o=$rt1 was="${now/-/off}" at=0 what name=asked hangs=270
  [ $want = ts ] || { w=$rt1; o=$ts1; }
  if [ -n "$up" ] && [ "$starts" = 0 ]; then echo "0|a host answers, and is left alone"; return; fi
  if [ -z "$can0$can1" ]; then echo "600|none answers, and none can"; return; fi
  # The other one is tried first after a switch that was cut off, and if the Rattle host is asked for and lacks something, unless the other is on and gives no answer.
  if [ $want = rattle ] && { [ $cut$on = cutrattle ] || { [ "$settings" != fine ] && [ $on != ts ]; }; }; then w=$ts1; o=$rt1; name=other; fi
  if [ -n "$up" ]; then what="one answers"
  else case "$now" in -) what="none is on" ;; [Hh]) what="one is on and hangs"; at=110; [ $on != $want ] || [ $name = other ] || hangs=180 ;; C) what="one ends again and again"; at=20 ;; *) what="one is being started"; at=40; esac; fi
  case "$w" in
    W|X?|P) w=soon; at=$((at + 20)) ;; L|K) w="after a minute"; at=$((at + 80)) ;;
    C|H) if [ $w = C ]; then at=$((at + 40)); w=never; else at=$((at + hangs + 20)); w="hangs"; fi; case $o in L|K) at=$((at + 60)); w+=", the other after a minute" ;; esac ;;
  esac
  echo "$at|$what; the $name one, first: $w"
}

worker() { # <which> <of how many>: its own server, for each case anew
  local line n=0
  export T="$TB/$1" T0=1900000000; export HOME="$T/home"; export LOCK="$HOME/data/x402-channels/server/0xab.json.lock"
  STATE="$HOME/.local/state/charter-switch"; mkdir -p "$HOME/.config/charter" "$HOME/.local/bin" "$HOME/data/x402-channels/server"
  . "$TB/world.sh"; unset -f sleep date systemctl curl jq journalctl docker systemd-run
  printf 'CHARTER_DATA_DIR=%s\nCHARTER_HOST_PORT=7401\nCHARTER_ALLOW_IMAGES=charter-job-python,charter-home\nCHARTER_MAX_HOMES=2\nCHARTER_CLAIM_ADDRESS=0xAbCd\nCHARTER_HOME_WEB_DOMAIN=Example.org\n' "$HOME/data" > "$T/env"
  echo "[{\"id\":\"$A\",\"state\":\"running\",\"homeId\":\"h1\",\"paidThrough\":$(( (T0 + 100000) * 1000 ))}]" > "$HOME/data/leases.json"
  cp "$TB"/charter-{host-rattle,host-watch.sh,alert.sh} "$HOME/.local/bin/"; cp "$TB/ops.env" "$HOME/.config/charter/"; printf '#!/bin/bash\n[ "$SETTINGS" != key ] || exit 1\necho 0xABCD\n' > "$HOME/.local/bin/charter-host"; chmod +x "$HOME/.local/bin/charter-host"
  while read -r line; do n=$((n + 1)); [ $((n % $2)) = "$1" ] || continue; one_case "$line"; done < "$TB/cases"
}
table() {
  local jobs i; jobs="$(nproc)"; [ "$jobs" -le 4 ] || jobs=4; [ "$jobs" -ge 2 ] || jobs=2
  SCRIPT="$here/switch-host.sh"; fresh; cp "$H/.local/bin"/charter-* "$H/.config/charter/ops.env" "$TB/"; cases "$1" > "$TB/cases"
  [ "$1" != third ] || { awk 'int((NR - 1) / 3) % 3 == (NR - 1) % 3' "$TB/cases" > "$TB/x"; mv "$TB/x" "$TB/cases"; }
  [ -z "${ONLY:-}" ] || { grep -E -- "$ONLY" "$TB/cases" > "$TB/x"; mv "$TB/x" "$TB/cases"; }
  LOOKS=5 LOOKS_LATE=12; [ "$1" != all ] || LOOKS=2 LOOKS_LATE=0
  SECONDS=0; for ((i = 0; i < jobs; i++)); do mkdir "$TB/$i"; worker $i $jobs & done; wait
  local all done; all=$(wc -l < "$TB/cases"); done=$(cat "$TB"/[0-9]/times | wc -l)
  echo "table: $all cases in $SECONDS s"
  echo 'Without an answer, at worst (s) | the script, at worst (s) | bound | cases | kind'
  cat "$TB"/[0-9]/times | awk '{ k = $4; for (i = 5; i <= NF; i++) k = k " " $i; n[k]++; if ($1 > a[k]) a[k] = $1; if ($2 > b[k]) b[k] = $2; c[k] = $3 } END { for (k in n) printf "%4d | %4d | %4d | %5d | %s\n", a[k], b[k], c[k], n[k], k }' | sort -t'|' -k5
  if [ "$all" = "$done" ] && [ "$all" != 0 ]; then pass 'the table: each case ran'; else fail 'the table: each case ran' "$done of $all"; fi
  cat "$TB"/[0-9]/bad > "$TB/bad" 2>/dev/null
  if [ -s "$TB/bad" ]; then
    fail 'the table: every rule holds in every case' "$(wc -l < "$TB/bad") cases do not"
    grep -oE '\[[^]]*\]' "$TB/bad" | sed -E 's/^\[[0-9]+ s without/[N s without/; s/^\[(3|4), and all/[3 or 4, and all/' | sort | uniq -c | sort -rn
    if [ -n "${OUTS:-}" ]; then cat "$TB"/[0-9]/outs; else head -20 "$TB/bad"; fi
  else pass 'the table: every rule holds in every case'; fi
}
if [ "${1:-}" = table ]; then table "${2:-}"; [ "$fails" = 0 ] && echo "all passed"; exit "$fails"; fi
( n=100000; table third ) > "$SCRATCH/table.txt" 2>&1 & with=$!

# The units themselves.
has() { if grep -qE -- "$2" "$here/$1"; then pass "$1: $3"; else fail "$1: $3"; fi; }
has charter-host-rattle.service '^LimitNOFILE=4096$' 'it may have as many connections as the TypeScript host'
has charter-host-watch.service '^PartOf=charter-host-rattle\.service$' 'it goes when its host does'
if grep -q '^Conflicts=' "$here/charter-host-watch.service"; then fail 'the watch stops no host' 'Conflicts= works both ways'; else pass 'the watch stops no host'; fi
# With -v Docker makes a folder of root's where the file is missing, and then the file can't be put there.
has charter-egress.service '^ExecStart=.* --mount type=bind,src=%h/\.config/charter/egress\.Caddyfile,dst=/etc/caddy/Caddyfile,ro ' 'a missing Caddyfile is an error, and nothing is made in its place'
if grep -qE '^Exec.* (-v|--volume)' "$here/charter-egress.service"; then fail 'the way out: nothing is mounted with -v'; else pass 'the way out: nothing is mounted with -v'; fi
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
rm "$T/on/charter-host-watch"; again_on="$RT_ON"; RT_ON='charter-host-rattle charter-collector charter-egress'; again 'the watch is off' 4 'the Rattle host runs, but charter-host-watch.service does not'; RT_ON="$again_on"; echo 9 > "$T/on/charter-host-watch"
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
fresh; echo 'CHARTER_HOME_ONION=s3cret-value' >> "$ENVF"; refuse 'onion homes, which the new host does not have' 'CHARTER_HOME_ONION'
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
fresh; rm "$T/show/charter-host-watch"; refuse 'the watch is not installed' 'charter-host-watch.service'
fresh; rm "$H/.local/bin/charter-host-watch.sh"; refuse 'the program of the watch is not there' 'charter-host-watch.sh'
fresh; chmod -x "$H/.local/bin/charter-alert.sh"; refuse 'the program that calls somebody can not run' 'charter-alert.sh'
fresh; rm "$H/.config/charter/ops.env"; refuse 'nobody is named whom the watch can call' 'ops.env'
fresh; unit charter-host-rattle ''; refuse 'a unit without Conflicts=' 'Conflicts='
fresh; sed -i 's/host.lock//' "$T/show/charter-host-rattle"; refuse 'a unit without the lock' 'host.lock'
fresh; sed -i 's/Reload=no/Reload=yes/' "$T/show/charter-host"; refuse 'systemd has not read the units again' 'daemon-reload'
fresh; touch "$T/broken/health-ts"; run check; expect 'check while no host answers: it says what repairs that' 1 'NO HOST ANSWERS.*switch-host.sh ts' "$TS_ON" "$TS_EN"; untouched 'check while no host answers'
fresh; touch "$T/broken/journal"; refuse 'the log cannot be read, which the checks need' "log can't be read"
fresh; touch "$T/broken/check"; refuse 'the new host names a home and a channel: shortened' 'channel 0xabababab and home aa11aa11 are'
fresh; mkdir -p "$STATE"; ( flock 8; sleep 3 ) 8> "$STATE/switch.lock" & sleep 0.3; run rattle; expect 'refused: another switch is under way' 1 'under way' "$TS_ON" "$TS_EN"; wait $!
fresh; run check; expect 'check changes nothing' 0 'nothing stands in the way' "$TS_ON" "$TS_EN"; untouched 'check'
if [ -z "$(ls -d "$STATE"/backup-* 2>/dev/null)" ]; then pass 'and leaves no copy of the records'; else fail 'and leaves no copy of the records'; fi
fresh; run rattle; run check; expect 'check while the Rattle host runs' 0 'on already' "$RT_ON" "$RT_EN"
fresh; echo 'CHARTER_HOME_ONION=s3cret-value' >> "$ENVF"; run check; expect 'check says what stands in the way' 1 'CHARTER_HOME_ONION' "$TS_ON" "$TS_EN"

# What Caddy does with the requests for the host. Only a sure no is one.
slow='a stranger can keep the door out'
fresh; site '' '' > "$T/caddy"; refuse 'Caddy passes requests on before they are whole' "$slow"
fresh; site '' '' > "$T/caddy"; run check; expect 'check says that too' 1 "$slow" "$TS_ON" "$TS_EN"; untouched 'check, and Caddy'
fresh; site 163840 '' > "$T/caddy"; refuse 'Caddy has only the limit' "$slow"
fresh; site '' 167936 > "$T/caddy"; refuse 'Caddy has only the buffer' "$slow"
fresh; site 163840 163840 > "$T/caddy"; refuse 'the buffer of Caddy is no larger than the limit' "$slow"
fresh; site 160000 167936 > "$T/caddy"; refuse 'Caddy takes less than the host does' 'less than 160KiB'
fresh; site 163840 -1 > "$T/caddy"; goes 'a buffer of Caddy without an end'
for it in 'rm "$T/caddy"' 'echo x > "$T/caddy"' 'echo "{}" > "$T/caddy"' 'site "" "" 7999 > "$T/caddy"'; do
  fresh; eval "$it"; run check; expect "check can't tell what Caddy does: $it" 0 'not checked: what Caddy does' "$TS_ON" "$TS_EN"; goes "and rattle goes on: $it"
done
fresh; site 163840 167936 > "$T/caddy"; run check; if grep -q Caddy <<<"$out"; then fail 'nothing is said of a Caddy that is right' "$out"; else pass 'nothing is said of a Caddy that is right'; fi
fresh; site '' '' > "$T/caddy"; rm "$T/on/charter-host"; run rattle; expect 'nothing answers: rattle does not look at Caddy' 0 'the Rattle host runs' "$RT_ON" "$RT_EN"
site '' '' > "$T/caddy"; run rattle; expect 'nor once it is on' 0 'the Rattle host runs' "$RT_ON" "$RT_EN"
run ts; expect 'nor does ts' 0 'the TypeScript host runs' "$TS_ON" "$TS_EN"

# A watch that does not run calls nobody. That is said, and is no reason to go back.
unwatched='charter-host-rattle charter-collector charter-egress'
fresh; touch "$T/broken/charter-host-watch"; run rattle; expect 'the watch does not run after the switch: the host stays' 4 'the Rattle host runs, but charter-host-watch.service does not' "$unwatched" "$RT_EN"
run rattle; expect 'and a second run says it again' 4 'the Rattle host runs, but charter-host-watch.service does not' "$unwatched" "$RT_EN"
if [ "$(starts)" = 1 ]; then pass 'with one start'; else fail 'with one start' "$(cat "$T/calls")"; fi
fresh; touch "$T/broken/charter-host-watch" "$T/broken/charter-host"; rm "$T/on/charter-host"; run rattle; expect 'nothing answered, and the watch does not run' 4 'the Rattle host runs, but charter-host-watch.service does not' "$unwatched" "$RT_EN"
fresh; run rattle; touch "$T/broken/charter-host-watch" "$T/broken/health-ts"; run ts; expect 'back at the Rattle host, and the watch does not run' 4 'charter-host-watch.service does not run' "$unwatched" "$RT_EN"
fresh; echo 3 > "$T/pause/charter-host-watch"; goes 'the watch is in its pause'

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
# Web names: what the host told Caddy about each home before, it has to tell it after.
web() { fresh; echo 'CHARTER_HOME_WEB_DOMAIN=S3cret-value.example.org' >> "$ENVF"; }
web; goes 'with web names'
if grep -q 'sleeping ones, and 2 web names' <<<"$out"; then pass 'it says that the web names were compared'; else fail 'it says that the web names were compared' "$out"; fi
if [ "$(sort -u "$T/asked-web" | tr '\n' ' ')" = 'hh1.s3cret-value.example.org hh2.s3cret-value.example.org ' ]; then pass 'it asks as Caddy does'; else fail 'it asks as Caddy does' "$(cat "$T/asked-web")"; fi
web; touch "$T/broken/web-rattle"; back 'nobody answers the web names' 'web names of 2 homes'
web; echo 404 > "$T/web-rattle"; back 'the new host does not know the web names' 'web names of 2 homes'
web; echo 503 > "$T/web-rattle"; goes 'all connections for web names are taken, which says nothing of the homes'
says() { if grep -qE -- "$2" <<<"$out"; then pass "$1"; else fail "$1" "$out"; fi; }
says 'and it does not call them compared' 'sleeping ones, and 2 web names, of which 2 gave no clear answer\.'
web; echo 503 > "$T/web-rattle-hh1"; goes 'one of two web names gives no clear answer'; says 'and it says how many' '2 web names, of which 1 gave no clear answer\.'
web; echo 503 > "$T/web-rattle-hh1"; echo 404 > "$T/web-rattle-hh2"; back 'one web name gives no clear answer, and one is not known' 'web names of 1 homes'
web; goes 'each web name is answered'; says 'and nothing is said of unclear ones' 'and 2 web names\. Back'
web; echo 404 > "$T/web-ts"; echo 404 > "$T/web-rattle"; goes 'web names that were not answered before either'
web; echo 404 > "$T/web-rattle"; fine 'the web names are turned off' "$(change '.[0].job.args.WEB="0" | .[2].job.args.WEB="0"')"
web; echo 404 > "$T/web-rattle"; fine 'the homes with web names are closed by their renters' "$(change '.[0].state="closed" | .[2].state="closed"')"
web; run rattle; echo 404 > "$T/web-ts"; run ts; expect 'ts: the web names are not answered there' 3 'web names of 2 homes' "$RT_ON" "$RT_EN"
fresh; run rattle; if [ ! -e "$T/asked-web" ]; then pass 'without web names nobody is asked about them'; else fail 'without web names nobody is asked about them'; fi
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
hangs() { touch "$T/broken/health-$1"; long "$2"; sed -i "s|^  restart) |  restart) rm -f \$T/broken/health-$1; |; s|^    if \[ \"\${units\[0\]}\" = \"\${SICK|    [ \"\${units[0]}\" != $2 ] \|\| rm -f \$T/broken/health-$1\n&|" "$BIN/systemctl"; }
cp "$BIN/systemctl" "$SCRATCH/systemctl"; same() { cp "$SCRATCH/systemctl" "$BIN/systemctl"; }
none_answers 'and the TypeScript host hangs' 'hangs ts charter-host'; same
none_answers 'and the Rattle host hangs' 'run rattle; hangs rattle charter-host-rattle'; same
fresh; run rattle; touch "$T/broken/health-rattle"; run rattle; expect 'nothing answers, and the Rattle host is broken: rattle brings the other' 4 'the TypeScript host answers, and stays' "$TS_ON" "$TS_EN"
fresh; touch "$T/broken/health-ts"; run ts; expect 'nothing answers, and the TypeScript host is broken: ts brings the other' 4 'the Rattle host answers, and stays' "$RT_ON" "$RT_EN"
fresh; touch "$T/broken/health-ts"; run ts --now; expect 'and with --now too' 4 'the Rattle host answers, and stays' "$RT_ON" "$RT_EN"
fresh; touch "$T/broken/health-ts" "$T/broken/health-rattle"; run rattle; expect 'both are broken: rattle' 4 'NO HOST ANSWERS' "$RT_ON" "$RT_EN"
fresh; touch "$T/broken/health-ts" "$T/broken/health-rattle"; run ts; expect 'both are broken: ts' 4 'NO HOST ANSWERS' "$TS_ON" "$TS_EN"
fresh; touch "$T/broken/health-ts"; echo 'CHARTER_HOME_ONION=s3cret-value' >> "$ENVF"; run rattle; expect 'nothing answers, and the Rattle host would not take the settings: the TypeScript host is left on' 4 'NO HOST ANSWERS.*CHARTER_HOME_ONION' "$TS_ON" "$TS_EN"
fresh; touch "$T/broken/health-ts" "$T/broken/health-rattle"; run ts; if grep -q 'charter-host.service is on, and hangs' <<<"$out" && ! grep -q 'goes on starting' <<<"$out"; then pass 'of a host that hangs it does not say that systemd starts it again'; else fail 'of a host that hangs it does not say that systemd starts it again' "$out"; fi
fresh; touch "$T/broken/health-ts" "$T/broken/health-rattle"; echo 999999 > "$T/pause/charter-host"; run ts; if grep -q 'systemd goes on starting charter-host.service' <<<"$out"; then pass 'of a host that ends again and again it does'; else fail 'of a host that ends again and again it does' "$out"; fi
fresh; touch "$T/broken/health-ts"; rm "$T/images/charter-home"; run ts; expect 'ts brings the Rattle host, and says what it found missing' 4 'the Rattle host answers, and stays, but there is no image charter-home' "$RT_ON" "$RT_EN"
# What the Rattle host can run without is no reason to have no host.
fresh; rm "$T/on/charter-host" "$T/show/charter-host"; touch "$T/broken/charter-host"; run rattle; expect 'nothing answers, and the TypeScript host is not installed: rattle' 4 'the Rattle host answers, and stays, but charter-host.service is not installed' "$RT_ON" "$RT_EN"
fresh; sed -i 's/Reload=no/Reload=yes/' "$T/show/charter-host-rattle"; touch "$T/broken/health-ts"; run ts; expect 'nothing answers, and systemd has not read the units again: ts' 4 'the Rattle host answers, and stays, but .*daemon-reload' "$RT_ON" "$RT_EN"
# The program of the TypeScript host, or its key, is broken: that breaks `claim-address` as well, and the Rattle host reads neither.
no_key() { printf '#!/bin/bash\nexit 1\n' > "$H/.local/bin/charter-host"; touch "$T/broken/charter-host"; }
for how in '' --now; do fresh; run rattle; no_key; run ts $how; expect "ts $how: the TypeScript host's program is broken, and the Rattle host comes back" 4 'the Rattle host runs again, but charter-host claim-address gives no address' "$RT_ON" "$RT_EN"; done
fresh; no_key; rm "$T/on/charter-host"; run ts; expect "nothing answers, and the TypeScript host's program is broken: ts" 4 'the Rattle host answers, and stays, but charter-host claim-address' "$RT_ON" "$RT_EN"
fresh; no_key; rm "$T/on/charter-host"; run rattle; expect "nothing answers, and the TypeScript host's program is broken: rattle" 4 'the Rattle host answers, and stays, but charter-host claim-address' "$RT_ON" "$RT_EN"
fresh; printf '#!/bin/bash\nexit 1\n' > "$H/.local/bin/charter-host"; refuse "a planned rattle, and the TypeScript host's program is broken" 'claim-address gives no address'
dead_ts() { touch "$T/broken/charter-host"; rm "$T/on/charter-host"; }
fresh; dead_ts; sed -i 's/^CHARTER_CLAIM_ADDRESS=.*/CHARTER_CLAIM_ADDRESS=0x9999/' "$ENVF"; run rattle; expect "nothing answers, and the claim address is not the key's, which the Rattle host does not look at" 4 'the Rattle host answers, and stays, but CHARTER_CLAIM_ADDRESS is not' "$RT_ON" "$RT_EN"
fresh; dead_ts; unit charter-host-rattle ''; run rattle; expect 'nothing answers, and the unit of the Rattle host has no Conflicts=: the other is stopped first' 4 'the Rattle host answers, and stays, but .*Conflicts=' "$RT_ON" "$RT_EN"
if grep -q '^stop charter-host.service' "$T/calls"; then pass 'and it was'; else fail 'and it was' "$(cat "$T/calls")"; fi
fresh; dead_ts; printf '#!/bin/bash\necho "Failed to start transient service unit" >&2; exit 1\n' > "$H/.local/bin/charter-host-rattle"; run rattle; expect 'nothing answers, and the settings could not be looked at, which says nothing of them' 4 'the Rattle host answers, and stays, but .*check did not run' "$RT_ON" "$RT_EN"
fresh; dead_ts; echo '{' > "$DATA/leases.json"; run rattle; expect 'nothing answers, and the Rattle host ends on the records: it is not tried' 4 "NO HOST ANSWERS.*can't read leases.json" 'charter-host-core-watch' "$TS_EN"
# No way back to a Rattle host that would refuse its settings now.
fresh; run rattle; echo 'CHARTER_HOME_ONION=s3cret-value' >> "$ENVF"; run ts; expect 'ts: the Rattle host could not be started again' 1 'CHARTER_HOME_ONION.*--now' "$RT_ON" "$RT_EN"
run ts --now; expect 'and with --now it goes on, and says so before' 0 'WARNING.*CHARTER_HOME_ONION' "$TS_ON" "$TS_EN"
if grep -q 'due within' <<<"$out"; then fail 'of a tick it says nothing, as none is due' "$out"; else pass 'of a tick it says nothing, as none is due'; fi
no_way() { fresh; run rattle; echo 'CHARTER_HOME_ONION=s3cret-value' >> "$ENVF"; }
no_way; run ts; says 'the refusal says what else --now skips' 'quiet moment.*compare.*badly'; says 'and the other way, since the reason is a setting' 'take the setting out.*put it back'
no_way; leases ".[0].paidThrough=$(ms 60)"; run ts --now; expect 'no way back, and a tick is due: ts --now goes on' 0 'WARNING.*no way back.*CHARTER_HOME_ONION' "$TS_ON" "$TS_EN"; says 'and it says that too' 'WARNING.*due within 5 minutes'
fresh; run rattle; rm "$H/.local/bin/charter-host-rattle"; run ts; expect 'ts: no way back, since the program is gone' 1 'there is no program.*--now' "$RT_ON" "$RT_EN"
if grep -q 'take the setting out' <<<"$out"; then fail 'which is no setting, so none is to be taken out' "$out"; else pass 'which is no setting, so none is to be taken out'; fi
# And a copy can't be made: it is there to be read, and the hosts do not need it.
fresh; rm "$T/on/charter-host"; mkdir -p "$STATE"; chmod 000 "$DATA/homes.json"; run rattle; expect "nothing answers, and the records can't be copied: rattle brings the TypeScript host" 4 "the TypeScript host answers, and stays.*can't be copied" "$TS_ON" "$TS_EN"

# Whichever host is on and whatever is enabled at the start: the one that runs at the end, and it alone, is enabled.
en() { rm -f "$T"/enabled/charter-host "$T"/enabled/charter-host-rattle; local u; for u in "$@"; do touch "$T/enabled/$u"; done; }
# Not `date +%s%3N`: the `date` of Ubuntu 26.04 drops the zeros in front, so 1.045 s is 1450 there, and a host that has begun to answer would be silent once more.
now_ms() { echo $(( ${EPOCHREALTIME/[.,]/} / 1000 )); }
slow() { # <name> <enabled before ts> <enabled before rattle>: the host that is asked for is on, and answers only after a while
  local it="$1"
  fresh; en $2; echo $(( $(now_ms) + 3500 )) > "$T/silent-until"; LONG=8 run ts; expect "ts, and the TypeScript host is slow to answer, $it" 0 'the TypeScript host runs. Nothing was compared' "$TS_ON" "$TS_EN"
  fresh; run rattle; long charter-host-rattle; en $3; echo $(( $(now_ms) + 3500 )) > "$T/silent-until"; LONG=8 run rattle; expect "rattle, and the Rattle host is slow to answer, $it" 0 'the Rattle host runs. Nothing was compared' "$RT_ON" "$RT_EN"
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
# The table ran meanwhile.
wait "$with"; cat "$SCRATCH/table.txt"; if grep -q '^FAIL' "$SCRATCH/table.txt" || ! grep -q '^PASS the table: every rule' "$SCRATCH/table.txt"; then fails=1; fi
[ "$fails" = 0 ] && echo "all passed"
exit "$fails"
