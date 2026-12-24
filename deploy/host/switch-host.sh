#!/bin/bash
# Switches this server between the two hosts, which work on the same data folder. Run it as the host user (`charter`), on the server:
#
#   switch-host.sh check          says whether `rattle` could switch, and changes nothing
#   switch-host.sh rattle         from the TypeScript host (charter-host.service) to the Rattle host (charter-host-rattle.service)
#   switch-host.sh ts [--now]     and back. --now does not wait for a quiet moment, and stays there if the TypeScript host answers, whatever else is wrong
#
# If no host answers, `rattle` and `ts` do not refuse: they bring the one that is asked for, and the other one if that does not answer.
#
# Before anything is stopped it copies the records, reads the copy with the new host, and looks at the settings, the units, the images and
# the way out. It refuses while a tick is due within 5 minutes, a first tick is waited for, or a payment is under way. Then ONE start of the new
# unit does it: its Conflicts= and After= make systemd stop the other host first, so a script that dies here leaves no server without a host.
# Then it compares what the new host shows with what it saw before, at once and again after a while: the offer, the box of each running home, and that each
# sleeping one is still there. And it looks at the services beside the host, and at what the host says of itself in its log: that it knows its door, and that no
# lease is down. If anything is wrong it goes back by itself. On a server where a switch to the Rattle host was finished, `rattle` only looks.
# However `rattle` or `ts` ends, a refusal too, the host that runs is the one that a boot starts, and it alone.
#
# It exits with 0 when it is done, 1 when it refused and the host was never stopped, 2 for wrong arguments, 3 when it went back, and 4 when a person is needed.
# It may be killed, or lose its connection, at any point: run it again, to either side. It names settings and shows no value and no address, and of an id only 8 characters.
# What it said is also in ~/.local/state/charter-switch/log, and the copies of the records are beside it. **They are never put back by this script**: the live files are newer.
# docs/ops.md, "Switching a server to the Rattle host".
set -uo pipefail
export PATH="${SWITCH_BIN:+$SWITCH_BIN:}/usr/local/bin:/usr/sbin:/usr/bin:/bin"
umask 077
# A connection that drops does not stop it, and what it can't say any more is in the log.
trap '' HUP PIPE

TS=charter-host.service; RATTLE=charter-host-rattle.service
COLLECTOR=charter-collector.service; EGRESS=charter-egress.service; WATCH=charter-host-watch.service; CORE_WATCH=charter-host-core-watch.service
ENV_FILE="$HOME/.config/charter/env"; BIN="$HOME/.local/bin"
STATE="$HOME/.local/state/charter-switch"
SEEN="$STATE/seen"               # what the last host showed, while a switch is under way
WAIT="${SWITCH_WAIT:-180}"       # seconds for a host to answer. The unit itself waits up to 120 for Docker, and a lock left behind holds a start up for 60
POLL="${SWITCH_POLL:-2}"
PAUSE="${SWITCH_PAUSE:-20}"      # seconds until a host that gives no answer is taken for one that is not there. systemd starts one that ended again after 5
SETTLE="${SWITCH_SETTLE:-20}"    # seconds after the first look until all is looked at again: the rounds of a host start after its first answer
QUIET_MS=300000                  # no tick may be due this soon

usage() { echo "usage: switch-host.sh check | rattle | ts [--now]" >&2; exit 2; }
want="${1:-}"; now_flag="${2:-}"
case "$want $now_flag" in "check "|"rattle "|"ts "|"ts --now") ;; *) usage ;; esac
[ $# -le 2 ] || usage
[ "$(id -u)" != 0 ] || { echo "switch-host: run it as the host user, not as root" >&2; exit 2; }
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
mkdir -p "$STATE" || exit 1

# The id of a lease is the only key to it, so of an id, or an address, no more than 8 characters.
short() { sed -E 's/([0-9a-fA-F]{8})[0-9a-fA-F]{8,}/\1/g'; }
say() { local line; line="$(short <<<"$*")"; printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$line" >> "$STATE/log"; printf 'switch-host: %s\n' "$line" 2>/dev/null || true; }
BACKUP=""
# A copy of a switch that did not happen is of no use, and it is of renters' leases.
drop_copy() { [ -z "$BACKUP" ] || rm -rf "${BACKUP:?}"; BACKUP=""; }
refuse() { drop_copy; say "refused: $*. The host was not stopped"; exit 1; }

exec 9> "$STATE/switch.lock" || exit 1
flock -n 9 || refuse "another switch is under way"

ctl() { systemctl --user "$@" 9>&-; }
state_now() { ctl is-active "$1" 2>/dev/null; }
is_on() { [ "$(ctl is-active "$1" 2>/dev/null)" = active ]; }
# In the pause before systemd starts it again too, and while it is being started.
is_kept_on() { case "$(state_now "$1")" in active|activating|reloading|deactivating) ;; *) return 1 ;; esac; }
is_enabled() { [ "$(ctl is-enabled "$1" 2>/dev/null)" = enabled ]; }
pid_of() { ctl show -p MainPID --value "$1" 2>/dev/null; }

# ---- The settings, read by systemd itself, as it reads them for the hosts

with_env() { systemd-run --user --quiet --wait --collect --pipe -p "EnvironmentFile=$ENV_FILE" -- "$@" </dev/null 9>&-; }
declare -A E=()
read_env() {
  local pair
  while IFS= read -r -d '' pair; do case "$pair" in CHARTER_*=*) E["${pair%%=*}"]="${pair#*=}" ;; esac; done < <(with_env /usr/bin/env -0 2>/dev/null)
  [ -n "${E[CHARTER_DATA_DIR]:-}" ]
}
get() { curl -fsS -m 5 "http://127.0.0.1:$1$2" 2>/dev/null 9>&-; }
is_well() { get "${E[CHARTER_HOST_PORT]:-7401}" /v1/health | jq -e '.ok == true' >/dev/null 2>&1; }
# For a host that has to be well now. One answer that is lost says nothing.
answers() { local n; for n in 1 2 3 4 5; do is_well && return 0; [ "$n" = 5 ] || sleep "$POLL"; done; return 1; }

# ---- What a switch must not come in the middle of. Read from the records as they are, with no lock taken

not_quiet() { # says why, or nothing
  local ms leases first due file held=0 bad=0
  ms=$(( $(date +%s) * 1000 ))
  if [ -e "$DATA/leases.json" ]; then
    leases="$(jq -r --argjson soon $(( ms + QUIET_MS )) '[([.[] | select(.state == "booting" or .state == "awaiting_first_tick")] | length), ([.[] | select(.state == "running" and (.paidThrough // 0) < $soon)] | length)] | @tsv' "$DATA/leases.json" 2>/dev/null)" || { echo "leases.json can't be read"; return; }
    read -r first due <<<"$leases"
    [[ "$first" =~ ^[0-9]+$ && "$due" =~ ^[0-9]+$ ]] || { echo "leases.json can't be read"; return; }
    if [ "$first" != 0 ]; then echo "$first of the leases wait for their first tick: try again in some minutes"; return; fi
    if [ "$due" != 0 ]; then echo "$due of the running leases have a tick due within 5 minutes: try again once they are paid"; return; fi
  fi
  for file in "$DATA"/x402-channels/server/0x*.json; do
    [ -e "$file" ] || continue
    case "$(jq -r --argjson now "$ms" 'if type != "object" then "bad" elif (.pendingRequest.expiresAt // 0) > $now then "held" else "free" end' "$file" 2>/dev/null)" in
      free) ;; held) held=$((held + 1)) ;; *) [ ! -e "$file" ] || bad=$((bad + 1)) ;;
    esac
  done
  if [ "$bad" != 0 ]; then echo "$bad of the channel records can't be read"; return; fi
  if [ "$held" != 0 ]; then echo "$held of the channels have a reservation: a payment is under way, try again in a minute"; return; fi
  # A lock that is older than a minute was left by a program that died, and both hosts know that.
  if [ -n "$(find "$DATA/x402-channels/server" -name '*.json.lock' -mmin -1 2>/dev/null | head -1)" ]; then echo "a channel record is being written: try again in a minute"; fi
}

# ---- What a host shows

# Tried a few times, as health is: one answer that is lost says nothing.
offer_of() {
  local n it
  for n in 1 2 3 4 5; do
    it="$(get "${E[CHARTER_HOST_PORT]:-7401}" /v1/offer | jq -Sc 'del(.expiresAt, .home.free)' 2>/dev/null)"
    [ -z "$it" ] || { echo "$it"; return; }
    [ "$n" = 5 ] || sleep "$POLL"
  done
}

# A line for each home that is paid for: `up` or `asleep`, its lease, and how often a host brought it back.
homes_now() { jq -r '.[] | select(.state == "running" and .homeId != null) | (if .sleep == null or .sleep.phase == "awake" then "up" else "asleep" end) + " " + .id + " " + (.restarts // 0 | tostring)' "$DATA/leases.json" 2>/dev/null; }
# Of a box: whether it runs, which it is, and since when.
box_of() { docker inspect -f '{{.State.Running}} {{.Id}} {{.State.StartedAt}}' "charter-$1" 2>/dev/null 9>&-; }

look() { # keeps what the host shows now
  local kind id times box
  rm -f "$SEEN.new"
  offer_of > "$STATE/offer.new" && [ -s "$STATE/offer.new" ] || return 1
  while read -r kind id times; do
    case "$kind" in
      asleep) echo "asleep $id $times" >> "$SEEN.new" ;;
      up)
        box="$(box_of "$id")"
        case "$box" in true\ *) echo "up $id $times $box" >> "$SEEN.new" ;; *) say "a running home has no box that runs, before anything was changed: it is not compared" ;; esac ;;
    esac
  done < <(homes_now)
  touch "$SEEN.new"
  mv "$STATE/offer.new" "$SEEN.offer" && mv "$SEEN.new" "$SEEN"
}
forget() { rm -f "$SEEN" "$SEEN.offer"; }

# What became of a lease. It may have ended or gone to sleep since, as any day (`over`, `asleep`). A host that closed it for the restart, or though it was paid for, or
# that does not have it any more, has lost it.
fate_of() {
  jq -r --arg id "$1" --argjson now $(( $(date +%s) * 1000 )) '[.[] | select(.id == $id)][0] | if . == null then "lost"
    elif .state == "running" then (if .sleep == null or .sleep.phase == "awake" then "up" else "asleep" end)
    elif .closedReason == "host_restart" or .closedReason == "boot_failed" then "lost"
    elif .closedReason == "missed_tick" and (.paidThrough // 0) > $now then "lost" else "over" end' "$DATA/leases.json" 2>/dev/null
}

# A home that slept and was woken since has a new box, and nothing is wrong with that: the box runs, there is paid time, and no host had to bring it back, which would count.
slept_since() { # <lease> <how often it was brought back> <its box before>
  local box old new
  box="$(box_of "$1")"; read -r _ new _ <<<"$box"; read -r _ old _ <<<"$3"
  case "$box" in true\ *) ;; *) return 1 ;; esac
  [ "$new" != "$old" ] && jq -e --arg id "$1" --argjson times "$2" --argjson now $(( $(date +%s) * 1000 )) 'any(.[]; .id == $id and (.restarts // 0) == $times and (.paidThrough // 0) > $now)' "$DATA/leases.json" >/dev/null 2>&1
}

# Compares what the host shows with what was seen before. Sets `why` to what differs, or to nothing, and `compared` to what there was to compare.
changed() {
  local kind id times box fate bad=0 up=0 asleep=0
  why=""; compared="nothing, since what was seen then is not there, or too old"
  [ -s "$SEEN.offer" ] && [ -e "$SEEN" ] || return
  while read -r kind id times box; do
    [ "$kind" = up ] && up=$((up + 1)) || asleep=$((asleep + 1))
    fate="$(fate_of "$id")"
    case "$kind $fate" in
      *" over"|*" asleep") ;;
      "up up") [ "$(box_of "$id")" = "$box" ] || slept_since "$id" "$times" "$box" || bad=$((bad + 1)) ;;
      "asleep up") case "$(box_of "$id")" in true\ *) ;; *) bad=$((bad + 1)) ;; esac ;;
      *) bad=$((bad + 1)) ;;
    esac
  done < "$SEEN"
  compared="the offer, $up running homes and $asleep sleeping ones"
  if [ "$(offer_of)" != "$(cat "$SEEN.offer")" ]; then why="its offer is not the one of before"; return; fi
  [ "$bad" = 0 ] || why="$bad of the $((up + asleep)) homes are not as before: closed, gone, down, or in another box"
}

# What the Rattle host with this process id last said of itself in its log. Not in what it answers, which is for everybody. The words are those of `state` in rattle/host/src/host.rt.
state_of() { journalctl --user -q -b -o cat -u "$RATTLE" "_PID=$1" 2>/dev/null 9>&- | sed -n 's/^charter-host: state: //p' | tail -1; }

# Sets `why` to what is wrong with the Rattle host or the services beside it, and `may_pass` if that may be over in a moment.
beside_wrong() { # <process id> [patient | finished]
  local it state down
  why=""; may_pass=""; untold=""
  state="$(state_of "$1")"; down="${state##*leases not up: }"
  if [[ "$down" =~ ^[0-9]+$ ]] && [ "$down" != 0 ]; then why="$down of its leases are not up: journalctl --user -u $RATTLE says why"; return; fi
  for it in "$COLLECTOR" "$EGRESS"; do
    # The collector is started again only after a minute. Right after a switch it has no reason to end.
    is_on "$it" || { why="$it does not run"; may_pass="${2:-}"; return; }
  done
  case "$state" in
    "the door is known, leases not up: 0") ;;
    "no door is known"*) why="it does not know its door, so it lets nobody in"; may_pass=1 ;;
    # The journal may have dropped what it said, as it keeps only so much. That is no fault of a host that runs since long.
    *) if [ "${2:-}" = finished ]; then untold=1; else why="it has not said in its log how it is"; may_pass=1; fi ;;
  esac
}

# Waits until the host of this unit answers. False if it does not, with `why`.
comes_up() {
  local until=$(( $(date +%s) + WAIT ))
  until is_on "$1" && is_well; do
    [ -z "$told" ] || { why="the script was told to stop"; return 1; }
    if [ "$(date +%s)" -ge "$until" ]; then why="$1 does not answer after $WAIT s"; return 1; fi
    sleep "$POLL"
  done
}

# Sets `why` to what is wrong with the host that runs, or to nothing. $1: its unit. $2: patient, for a host that runs since long, or finished, if the switch to it was.
# Not in $(..): a shell in there would not hear that it is to stop.
wrong() {
  local until pid
  why=""; compared="nothing, since it did not get that far"
  comes_up "$1" || return
  pid="$(pid_of "$1")"
  changed; [ -z "$why" ] || return
  sleep "$SETTLE"
  if [ "$1" = "$RATTLE" ]; then
    until=$(( $(date +%s) + WAIT ))
    while :; do
      beside_wrong "$pid" "${2:-}"
      [ -n "$why" ] && [ -n "$may_pass" ] && [ -z "$told" ] && [ "$(date +%s)" -lt "$until" ] || break
      is_on "$1" && [ "$(pid_of "$1")" = "$pid" ] || break
      sleep "$POLL"
    done
  fi
  if ! { is_on "$1" && answers && [ "$(pid_of "$1")" = "$pid" ]; }; then why="$1 did not stay up"; return; fi
  [ -z "$why" ] || return
  changed; [ -z "$why" ] || return
  [ -z "$told" ] || why="the script was told to stop"
}

# ---- Which host a boot starts

# Before a start, and not once all is checked: with both enabled, systemd was seen to start neither at a boot.
only() { # <the unit that a boot is to start> <the other>
  ctl enable "$1" >/dev/null 2>&1 || return 1
  ctl disable "$2" >/dev/null 2>&1 || say "WARNING: $2 may still be enabled. With both enabled a boot may start neither: systemctl --user disable $2"
}

# **However this ends, the host that runs is enabled, and it alone.** It is the last thing at every end of the script, so no way through it can miss it.
one_enabled() {
  local code=$? it other
  for it in "$TS" "$RATTLE"; do
    is_kept_on "$it" || continue
    if [ "$it" = "$TS" ]; then other="$RATTLE"; else other="$TS"; fi
    if is_enabled "$it" && ! is_enabled "$other"; then return; fi
    if [ "$want" = check ]; then say "WARNING: $it runs, and a boot may start the other host, or neither. switch-host.sh ts, or rattle, puts that right"; return; fi
    only "$it" "$other"
    if is_enabled "$it" && ! is_enabled "$other"; then say "a boot now starts $it, the host that runs, and not the other one. That was not so before"; return; fi
    say "WARNING: $it runs, and a boot may not start it, or start neither host. Look at: systemctl --user is-enabled $it $other"
    [ "$code" != 0 ] || exit 4
    return
  done
}
trap one_enabled EXIT

# ---- The services beside the hosts

# charter-core's watch reads what the TypeScript host writes, and would call for help about the Rattle host.
rest_core_watch() { if is_enabled "$CORE_WATCH"; then touch "$STATE/core-watch"; ctl disable --now "$CORE_WATCH" >/dev/null 2>&1; fi; }
wake_core_watch() { if [ -e "$STATE/core-watch" ]; then if ctl enable --now "$CORE_WATCH" >/dev/null 2>&1; then rm -f "$STATE/core-watch"; else say "WARNING: $CORE_WATCH does not start"; fi; fi; }

# What there is to do once the TypeScript host is the one.
settle_ts() {
  ctl stop "$COLLECTOR" "$WATCH" "$EGRESS" >/dev/null 2>&1
  wake_core_watch
}

# ---- Copies

copy_records() {
  local name
  BACKUP="$STATE/backup-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  mkdir -m 0700 "$BACKUP" || return 1
  for name in leases.json homes.json x402-channels; do
    [ -e "$DATA/$name" ] || continue
    # A record may be replaced, and a lock may go, while the folder is read. Each file is a whole one, as both hosts put a new one in its place.
    cp -a "$DATA/$name" "$BACKUP/" 2>/dev/null || cp -a "$DATA/$name" "$BACKUP/" 2>/dev/null || return 1
  done
}

# ---- Everything that can stand in the way of the Rattle host. Sets `why`

unit_wrong() { # <unit> <what its ExecStart has to have> [the unit that it has to conflict with]
  local about
  about="$(ctl show -p LoadState -p NeedDaemonReload -p Conflicts -p ExecStart "$1" 2>/dev/null)"
  grep -q '^LoadState=loaded$' <<<"$about" || { echo "$1 is not installed"; return; }
  grep -q '^NeedDaemonReload=no$' <<<"$about" || { echo "$1 was changed since systemd read it: systemctl --user daemon-reload"; return; }
  grep '^ExecStart=' <<<"$about" | grep -q -- "$2" || { echo "$1 does not run under the lock $2: install the one of this release"; return; }
  [ -z "${3:-}" ] || grep '^Conflicts=' <<<"$about" | grep -qw -- "$3" || echo "$1 has no Conflicts=$3: install the one of this release"
}
stands_in_the_way() {
  local it image images
  why=""
  for it in "$(unit_wrong "$RATTLE" host.lock "$TS")" "$(unit_wrong "$TS" host.lock)" "$(unit_wrong "$COLLECTOR" . "$TS")" "$(unit_wrong "$EGRESS" .)" "$(unit_wrong "$WATCH" .)"; do
    [ -z "$it" ] || { why="$it"; return; }
  done
  [ -n "$(journalctl --user -q -b -o cat -n 1 2>/dev/null 9>&-)" ] || { why="the log can't be read (journalctl --user), and the checks after the switch need it"; return; }
  [ -x "$BIN/charter-host-rattle" ] || { why="there is no program $BIN/charter-host-rattle"; return; }
  # It names a setting that it does not take, such as CHARTER_HOME_WEB_DOMAIN, and never its value.
  it="$(with_env "$BIN/charter-host-rattle" check 2>&1)" || { why="the Rattle host can't take the settings: $(tail -1 <<<"$it" | short | cut -c1-300)"; return; }
  it="$(with_env "$BIN/charter-host" claim-address 2>/dev/null)"
  [ -n "$it" ] || { why="charter-host claim-address gives no address: is this release's charter-host installed?"; return; }
  [ "${it,,}" = "${E[CHARTER_CLAIM_ADDRESS],,}" ] || { why="CHARTER_CLAIM_ADDRESS is not the address of the key that CHARTER_CLAIM_KEY_FILE names (charter-host claim-address prints it)"; return; }
  images="${E[CHARTER_ALLOW_IMAGES]:-}"; images="${images//,/ }"
  if [ "$(( 10#${E[CHARTER_MAX_HOMES]:-0} + 0 ))" != 0 ]; then images="charter-disk $images"; fi
  for image in $images; do
    docker image inspect "$image" >/dev/null 2>&1 9>&- || { why="there is no image $image, and the Rattle host pulls none (docs/ops.md)"; return; }
  done
  copy_records || { why="the records can't be copied to $STATE"; return; }
  it="$(with_env "$BIN/charter-host-rattle" check "$BACKUP" 2>&1)" || { why="the Rattle host can't read the copy of the records: $(tail -1 <<<"$it" | short | cut -c1-300)"; return; }
  while read -r image; do say "$image"; done <<<"$it"
}
# Each answer of the way out comes from its other end.
way_out_wrong() {
  local n
  why=""
  for n in 1 2 3 4 5; do
    if get "${E[CHARTER_EGRESS_DOOR_PORT]:-3781}" /v1/door | jq -e '.payer | type == "string"' >/dev/null 2>&1 && get "${E[CHARTER_EGRESS_FACILITATOR_PORT]:-3782}" /supported >/dev/null; then return; fi
    sleep "$POLL"
  done
  why="the way out ($EGRESS) does not reach the door and the facilitator"
}

# ---- From here on something may be changed

told=""
trap 'told=1' TERM INT

# **The rule of every way back: a host that answers is never given up for one that has just failed to**, whatever else is wrong with it. A home that is down is
# one home, and no host is all of them.

name_of() { if [ "$1" = "$RATTLE" ]; then echo "the Rattle host"; else echo "the TypeScript host"; fi; }
other_of() { if [ "$1" = "$RATTLE" ]; then echo "$TS"; else echo "$RATTLE"; fi; }
# Whether this host runs and answers. It is given longer than the pause after which systemd starts it again, unless systemd does not mean to.
is_up() {
  local until=$(( $(date +%s) + PAUSE ))
  while is_kept_on "$1"; do
    ! { is_on "$1" && is_well; } || return 0
    [ "$(date +%s)" -le "$until" ] || return 1
    sleep "$POLL"
  done
  return 1
}
bring() { # <unit> [restart]: a boot starts it too, from before it is started. A start stops the other host first
  only "$1" "$(other_of "$1")" || say "WARNING: $1 can't be enabled, so a boot does not start it"
  ctl "${2:-start}" "$1" >/dev/null 2>&1
}
settle() { if [ "$1" = "$RATTLE" ]; then rest_core_watch; else settle_ts; fi; forget; }

# The last words, for a person. Never return.
unchecked=""
stays() { # <unit> <what is wrong with it, or nothing> <why the other one is not on>
  settle "$1"
  say "$(name_of "$1") answers, and stays${2:+, but $2}. The other one is not on: $3. $unchecked""Look at both: journalctl --user -u $1, and -u $(other_of "$1")"; exit 4
}
none_answers() { # <the unit that is left on> <why>
  local how="$1 is not on, and systemd does not start it by itself"
  settle "$1"
  case "$(state_now "$1")" in
    active|reloading) how="$1 is on, and hangs or is not done with its start" ;;
    activating|deactivating) how="systemd goes on starting $1" ;;
  esac
  say "NO HOST ANSWERS: $2. $how. Look at it now: journalctl --user -u $1. switch-host.sh ts, or rattle, tries both hosts again"; exit 4
}

# Starts a host again that answered before the other one failed. Returns only if it does not answer any more, with `why`.
try_again() { # <unit> <exit code if nothing is wrong with it> <why the other one is not on>
  bring "$1"
  wrong "$1"
  if [ -z "$why" ]; then settle "$1"; say "went back: $(name_of "$1") runs again. The other one is not on: $3"; exit "$2"; fi
  ! is_up "$1" || stays "$1" "$why" "$3"
}

# After the Rattle host was not as it has to be. Never returns.
go_back() {
  local why compared had_answer="" first="$1"
  trap '' TERM INT; told=""
  ! is_up "$RATTLE" || had_answer=1
  say "$first. Going back to the TypeScript host"
  bring "$TS" || say "$TS did not start"
  wrong "$TS"
  if [ -z "$why" ]; then settle "$TS"; say "went back: the TypeScript host runs again. Compared with before: $compared"; exit 3; fi
  if is_up "$TS"; then settle "$TS"; say "went back: the TypeScript host runs again, but $why. Look at it: journalctl --user -u $TS"; exit 4; fi
  [ -n "$had_answer" ] || none_answers "$TS" "$first; $why"
  first="$why"
  say "$first. The Rattle host answered, so it is started again"
  try_again "$RATTLE" 4 "$first"
  none_answers "$RATTLE" "$first; $why"
}

# When no host answers there is nothing to compare with and nothing to be careful of. It brings the one that is asked for, and if that does not answer, the other. Never returns.
repair() { # <unit>
  local want="$1" why="" compared first
  trap '' TERM INT; told=""
  say "NO HOST ANSWERS. Bringing $(name_of "$want")"
  forget
  if is_kept_on "$want"; then
    # It may be about to answer: a start waits for Docker, and for a lock that was left behind.
    only "$want" "$(other_of "$want")"
    comes_up "$want" || bring "$want" restart
  else
    # The copy of the records was only to be read.
    [ "$want" = "$TS" ] || { stands_in_the_way; drop_copy; }
    if [ -n "$why" ]; then
      first="$why"
      say "$first. So it is the TypeScript host"
      if is_kept_on "$TS"; then bring "$TS" restart; else bring "$TS"; fi
      wrong "$TS"
      ! is_up "$TS" || stays "$TS" "$why" "$first"
      none_answers "$TS" "$first; $why"
    fi
    bring "$want"
  fi
  wrong "$want"
  if [ -z "$why" ]; then settle "$want"; say "done: $(name_of "$want") runs. Nothing was compared, as no host answered before"; exit 0; fi
  if is_up "$want"; then settle "$want"; say "$(name_of "$want") answers, but $why. Look at it: journalctl --user -u $want"; exit 4; fi
  first="$why"
  say "$first. Trying $(name_of "$(other_of "$want")")"
  [ "$want" = "$RATTLE" ] || unchecked="Its settings, its images, the claim address and the records were not checked before it was started. "
  if bring "$(other_of "$want")"; then
    wrong "$(other_of "$want")"
    ! is_up "$(other_of "$want")" || stays "$(other_of "$want")" "$why" "$first"
  else why="$(other_of "$want") did not start"; fi
  bring "$want"
  none_answers "$want" "$first; $why"
}

read_env || refuse "the env file can't be read, or has no CHARTER_DATA_DIR"
DATA="${E[CHARTER_DATA_DIR]%/}"

no_host() { [ "$want" != check ] || refuse "NO HOST ANSWERS: switch-host.sh ts, or rattle, starts one, whatever the time"; repair "$1"; }

to_rattle() {
  local why compared untold="" busy="" had_egress=1 is_here=""
  # A switch that was cut off goes on below also if the Rattle host does not answer, as its way back leads to a host that answered a moment ago.
  if [ "$want" != check ] && [ -e "$SEEN" ] && is_kept_on "$RATTLE"; then is_here=1
  elif is_up "$RATTLE"; then is_here=1
  elif ! is_up "$TS"; then no_host "$RATTLE"; fi
  if [ -n "$is_here" ] && [ "$want" = check ]; then say "the Rattle host is on already"; exit 0; fi
  if [ -n "$is_here" ] && [ ! -e "$SEEN" ]; then
    # The switch was finished. So this only looks, and the way back is for a person to choose.
    say "the Rattle host is on already: looking at it"
    wrong "$RATTLE" finished
    [ -z "$why" ] || { say "the Rattle host is on, but $why. No host was touched. Back: switch-host.sh ts"; exit 4; }
    [ -z "$untold" ] || say "its log does not say any more whether it knows its door and has all homes up, so this can't tell. It says so again within an hour"
  elif [ -n "$is_here" ]; then
    # An earlier run ended before its checks did. What it saw is of use for a quarter of an hour.
    [ -z "$(find "$SEEN" -mmin +15 2>/dev/null)" ] || forget
    say "the Rattle host is on already, and the switch to it was not finished: looking at it"
    wrong "$RATTLE" patient
    if [ -n "$why" ]; then
      if answers; then busy="$(not_quiet)"; fi
      [ -z "$busy" ] || { say "the Rattle host is on, but $why. It is not a time to go back: $busy. Run this again, or switch-host.sh ts"; exit 4; }
      go_back "$why"
    fi
  fi
  if [ -n "$is_here" ]; then
    rest_core_watch; forget
    say "done: the Rattle host runs. Compared with before: $compared"; exit 0
  fi
  stands_in_the_way; [ -z "$why" ] || refuse "$why"
  if [ "$want" = check ]; then
    if is_on "$EGRESS"; then way_out_wrong; [ -z "$why" ] || refuse "$why"; else say "$EGRESS does not run, so the way out was not tried: \`rattle\` starts it first"; fi
    drop_copy
    why="$(not_quiet)"
    if [ -n "$why" ]; then say "nothing stands in the way but the time: $why"; else say "nothing stands in the way"; fi
    exit 0
  fi
  is_on "$EGRESS" || { had_egress=0; ctl start "$EGRESS" >/dev/null 2>&1; }
  if is_on "$EGRESS"; then way_out_wrong; else why="$EGRESS does not start"; fi
  if [ -z "$why" ] && ! look; then why="the TypeScript host gives no offer"; fi
  [ -n "$why" ] || why="$(not_quiet)"
  [ -n "$why" ] || [ -z "$told" ] || why="the script was told to stop"
  if [ -n "$why" ]; then
    [ "$had_egress" = 1 ] || ctl stop "$EGRESS" >/dev/null 2>&1
    forget; refuse "$why"
  fi
  say "the records are copied to $BACKUP. Starting the Rattle host, which stops the TypeScript host"
  if ! only "$RATTLE" "$TS"; then ctl stop "$EGRESS" >/dev/null 2>&1; forget; refuse "$RATTLE can't be enabled"; fi
  rest_core_watch
  ctl start "$RATTLE" >/dev/null 2>&1 || go_back "$RATTLE did not start"
  wrong "$RATTLE"; [ -z "$why" ] || go_back "$why"
  forget
  say "done: the Rattle host runs. Compared with before: $compared. Back: switch-host.sh ts"
}

to_ts() {
  local why compared first ts_answered=""
  if is_up "$TS"; then
    forget; wrong "$TS"
    settle "$TS"
    [ -z "$why" ] || { say "the TypeScript host is on, but $why. Look at it: journalctl --user -u $TS"; exit 4; }
    say "done: the TypeScript host runs"; exit 0
  fi
  is_up "$RATTLE" || repair "$TS"
  # From here on the Rattle host is one that answers.
  forget
  if [ -z "$now_flag" ]; then
    why="$(not_quiet)"; [ -z "$why" ] || refuse "$why, or use --now"
    copy_records || refuse "the records can't be copied to $STATE. --now goes on without"
    look || refuse "the Rattle host gives no offer. --now goes on without"
    say "the records are copied to $BACKUP"
  fi
  # What it saw must not stay: the next `rattle` would take a finished switch for one that was cut off.
  [ -z "$told" ] || { forget; refuse "the script was told to stop"; }
  say "starting the TypeScript host, which stops the Rattle host"
  why=""
  bring "$TS" || why="$TS did not start"
  [ -n "$why" ] || wrong "$TS"
  if [ -z "$why" ]; then settle "$TS"; say "done: the TypeScript host runs"; exit 0; fi
  ! is_up "$TS" || ts_answered=1
  if [ -n "$ts_answered" ] && [ -n "$now_flag" ]; then
    settle "$TS"; say "the TypeScript host runs, but $why. Look at it: journalctl --user -u $TS"; exit 4
  fi
  trap '' TERM INT; told=""
  first="$why"
  say "$first. Going back to the Rattle host, which answered"
  try_again "$RATTLE" 3 "$first"
  if [ -n "$ts_answered" ]; then
    first="$why"
    say "$first. The TypeScript host answered, so it is started again"
    bring "$TS"; wrong "$TS"
    ! is_up "$TS" || stays "$TS" "$why" "$first"
    none_answers "$TS" "$first; $why"
  fi
  none_answers "$RATTLE" "$first; $why"
}

if [ "$want" = ts ]; then to_ts; else to_rattle; fi
