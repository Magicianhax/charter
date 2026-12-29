#!/bin/bash
# Switches this server between the two hosts, which work on the same data folder. Run it as the host user (`charter`), on the server:
#
#   switch-host.sh check          says whether `rattle` could switch, and changes nothing
#   switch-host.sh rattle         from the TypeScript host (charter-host.service) to the Rattle host (charter-host-rattle.service)
#   switch-host.sh ts [--now]     and back. --now does not wait for a quiet moment, and stays there if the TypeScript host answers, whatever else is wrong
#
# If no host answers, `rattle` and `ts` do not refuse: they bring the one that is asked for, or the other one if that does not answer, or is the likelier one.
#
# Before anything is stopped it copies the records, reads the copy with the new host, and looks at the settings, the units, the images and
# the way out. It refuses while a tick is due within 5 minutes, a first tick is waited for, or a payment is under way. Then ONE start of the new
# unit does it: its Conflicts= and After= make systemd stop the other host first, so a script that dies here leaves no server without a host.
# Then it compares what the new host shows with what it saw before, at once and again after a while: the offer, the box of each running home, and that each
# sleeping one is still there, and that a web name which this host answered for is still one of its homes'. And it looks at the services beside the host, and at what the host says of itself in its log: that it knows its door, and that no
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
WAIT="${SWITCH_WAIT:-180}"       # seconds for a host to answer, from its start on: up to 120 for Docker, and a lock left behind holds a start up for 70
AGAIN=$((WAIT / 2))              # and for one that hung before it was started again. The other host waits for its turn
POLL="${SWITCH_POLL:-2}"
PAUSE="${SWITCH_PAUSE:-20}"      # seconds until a host that runs since long and gives no answer is taken for one that is not there
ENDS=3                           # so often a host ends, and is started again by systemd after 5 s, until it is taken for one that never answers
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

# What a host with web names tells Caddy when it asks about the name of a home (deploy/host/install-host.sh): yes, no, or something that says nothing of the home, as when all
# connections are taken. If nobody listens there that is a no.
web_says() { # <home>
  local code domain="${E[CHARTER_HOME_WEB_DOMAIN]:-}"
  domain="${domain//[[:space:]]/}"
  code="$(curl -s -o /dev/null -w '%{http_code}' -m 5 "http://127.0.0.1:${E[CHARTER_HOME_WEB_LISTEN_PORT]:-7402}/ask?domain=h$1.${domain,,}" 2>/dev/null 9>&-)"
  case "$?:$code" in 0:200) echo yes ;; 0:404|7:*) echo no ;; *) echo unsure ;; esac
}
# The homes that have a web name now, with their lease: those whose lease runs or sleeps, but for the ones that have it off.
webs_now() { [ -z "${E[CHARTER_HOME_WEB_DOMAIN]:-}" ] || jq -r '.[] | select(.state == "running" and .homeId != null and .job.args.WEB != "0") | .id + " " + .homeId' "$DATA/leases.json" 2>/dev/null; }

look() { # keeps what the host shows now
  local kind id times box home
  rm -f "$SEEN.new" "$SEEN.web"
  offer_of > "$STATE/offer.new" && [ -s "$STATE/offer.new" ] || return 1
  while read -r kind id times; do
    case "$kind" in
      asleep) echo "asleep $id $times" >> "$SEEN.new" ;;
      up)
        box="$(box_of "$id")"
        case "$box" in true\ *) echo "up $id $times $box" >> "$SEEN.new" ;; *) say "a running home has no box that runs, before anything was changed: it is not compared" ;; esac ;;
    esac
  done < <(homes_now)
  while read -r id home; do [ "$(web_says "$home")" != yes ] || echo "$id $home" >> "$SEEN.web"; done < <(webs_now)
  touch "$SEEN.new"
  mv "$STATE/offer.new" "$SEEN.offer" && mv "$SEEN.new" "$SEEN"
}
forget() { rm -f "$SEEN" "$SEEN.offer" "$SEEN.web"; }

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

# The same for the web names that were answered for before. Sets `why`. Only a no counts, given 5 times, of a home that has its name still. In each round the ones that said
# no are asked, so that many homes take no longer than one: a host that ended meanwhile is noticed only after this. `compared` tells how many gave no clear answer.
web_changed() {
  local id home n rest no have said unsure=0 all
  [ -s "$SEEN.web" ] && [ -e "$SEEN" ] || return
  rest="$(cat "$SEEN.web")"; all="$compared, and $(wc -l <<<"$rest" | tr -d ' ') web names"
  for n in 1 2 3 4 5; do
    no=""; have="$(webs_now)"
    while read -r id home; do
      said="$(web_says "$home")"; [ "$said" != unsure ] || unsure=$((unsure + 1))
      if [ "$said" = no ] && grep -qxF "$id $home" <<<"$have"; then no+="$id $home"$'\n'; fi
    done <<<"$rest"
    rest="${no%$'\n'}"; compared="$all"; [ "$unsure" = 0 ] || compared+=", of which $unsure gave no clear answer"
    [ -n "$rest" ] || return
    [ "$n" = 5 ] || sleep "$POLL"
  done
  why="the web names of $(wc -l <<<"$rest" | tr -d ' ') homes are not answered any more"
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

of() { ctl show --timestamp=unix -p "$2" --value "$1" 2>/dev/null; } # <unit> <property>
# The Rattle host ends, again and again, while a payment's lock of the last minute is there. After that it starts.
is_held() { [ "$1" = "$RATTLE" ] && [ -n "$(find "$DATA/x402-channels/server" -name '*.json.lock' -mmin -2 2>/dev/null | head -1)" ]; }

# Waits until the host of this unit answers, and sets `up`. If it does not, `why`, and `hung` if it is on. No longer than there is hope: 2 if it ended several times.
waits_for() { # <unit> <seconds>
  local until=$(( $(date +%s) + $2 )) ends before
  up=""; before="$(of "$1" NRestarts)"
  until is_on "$1" && is_well; do
    [ -z "$told" ] || { why="the script was told to stop"; return 1; }
    case "$(state_now "$1")" in inactive|failed) why="$1 does not run"; hung[$1]=""; return 1 ;; esac
    hung[$1]=1; ends="$(of "$1" NRestarts)"; ! is_held "$1" || before="$ends"; ends=$((ends - before))
    if [ "$ends" -ge "$ENDS" ]; then why="$1 ended $ends times without an answer"; return 2; fi
    if [ "$(date +%s)" -gt "$until" ]; then why="$1 does not answer after $2 s"; return 1; fi
    sleep "$POLL"
  done
  up=1; hung[$1]=""
}
# The seconds that a host has left to answer. One that runs since long has only a moment.
patience() {
  local since left limit="$WAIT"
  [ -z "${hung[$1]:-}" ] || limit="$AGAIN"
  since="$(of "$1" InactiveExitTimestamp)"; since="${since#@}"; [[ "$since" =~ ^[0-9]+$ ]] || since="$(date +%s)"
  left=$(( since + limit - $(date +%s) ))
  if [ "$left" -lt "$PAUSE" ]; then left="$PAUSE"; elif [ "$left" -gt "$limit" ]; then left="$limit"; fi
  echo "$left"
}

# Sets `why` to what is wrong with the host that runs, or to nothing, and `up` if it answers. $1: its unit. $2: patient, for a host that runs since long, or finished, if the switch to it was.
# Not in $(..): a shell in there would not hear that it is to stop.
wrong() {
  local until pid
  why=""; compared="nothing, since it did not get that far"
  waits_for "$1" "$(patience "$1")" || return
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
  [ -n "$why" ] || changed
  [ -n "$why" ] || web_changed
  # Last, since to ask about many homes may take a while. A host that ended meanwhile gave no true answer to any of it.
  if ! { is_on "$1" && answers && [ "$(pid_of "$1")" = "$pid" ]; }; then waits_for "$1" "$PAUSE"; why="$1 did not stay up"; return; fi
  [ -z "$why" ] || return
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

# ---- Everything that can stand in the way of the Rattle host

# Read to the end before it is looked at: `| grep -q` goes at the first match, and with pipefail the writer's broken pipe would be a no.
is_installed() { grep -q '^LoadState=loaded$' <<<"$(ctl show -p LoadState "$1" 2>/dev/null)"; }
unit_wrong() { # <unit> <what its ExecStart has to have> [the unit that it has to conflict with]
  local about
  is_installed "$1" || { echo "$1 is not installed"; return; }
  about="$(ctl show -p Conflicts -p ExecStart "$1" 2>/dev/null)"
  grep '^ExecStart=' <<<"$about" | grep -q -- "$2" || { echo "$1 does not run under the lock $2: install the one of this release"; return; }
  [ -z "${3:-}" ] || grep '^Conflicts=' <<<"$about" | grep -qw -- "$3" || echo "$1 has no Conflicts=$3: install the one of this release"
}
# What the Rattle host's own program says of its settings, or of a folder with records. False with `why` if it refuses them, as it then would at its start. If it says
# nothing of its own (systemd could not start it, say) that is no refusal, and only noted.
is_taken() { # <what it refuses, for the words> [folder]
  local what="$1"; shift
  said="$(with_env "$BIN/charter-host-rattle" check "$@" 2>&1)" && return
  said="$(tail -1 <<<"$said" | short | cut -c1-300)"
  case "$said" in "charter-host: "*) why="the Rattle host can't $what: $said"; return 1 ;; esac
  unsure="charter-host-rattle check did not run: $said"; said=""
}
# Sets `why`, and `never` too if the Rattle host's program can't start or ends by itself on it, or else `lacks`: then it may run, and is no more than the last resort.
stands_in_the_way() { checked=1; never_runs; never="$why"; [ -n "$why" ] || { lacks_something; lacks="$why"; }; }
never_runs() {
  local said line
  why=""
  is_installed "$RATTLE" || { why="$RATTLE is not installed"; return; }
  [ -x "$BIN/charter-host-rattle" ] || { why="there is no program $BIN/charter-host-rattle"; return; }
  # It names a setting that it does not take, such as CHARTER_HOME_ONION, and never its value.
  is_taken "take the settings" || return
  [ -n "$BACKUP" ] || copy_records || { unsure="the records can't be copied to $STATE"; return; }
  if ! is_taken "read the copy of the records" "$BACKUP"; then
    # `check` reads homes.json always, and `run` only if it takes homes.
    if [ "${E[CHARTER_MAX_HOMES]:-0}" = 0 ] && [[ "$why" == *homes.json* ]]; then unsure="$why"; why=""; fi
    return
  fi
  while read -r line; do [ -z "$line" ] || say "$line"; done <<<"$said"
}
lacks_something() {
  local it image images
  [ -z "$unsure" ] || { why="$unsure"; return; }
  for it in "$RATTLE" "$TS" "$COLLECTOR" "$EGRESS" "$WATCH"; do
    ! grep -q '^NeedDaemonReload=yes$' <<<"$(ctl show -p NeedDaemonReload "$it" 2>/dev/null)" || { why="$it was changed since systemd read it: systemctl --user daemon-reload"; return; }
  done
  for it in "$(unit_wrong "$RATTLE" host.lock "$TS")" "$(unit_wrong "$TS" host.lock)" "$(unit_wrong "$COLLECTOR" . "$TS")" "$(unit_wrong "$EGRESS" .)" "$(unit_wrong "$WATCH" .)"; do [ -z "$it" ] || { why="$it"; return; }; done
  # The unit of the watch says nothing of these, and without one of them it calls nobody.
  for it in "$BIN/charter-host-watch.sh" "$BIN/charter-alert.sh"; do [ -x "$it" ] || { why="there is no program $it, which $WATCH needs"; return; }; done
  [ -r "$HOME/.config/charter/ops.env" ] || { why="$HOME/.config/charter/ops.env can't be read, and $WATCH needs it to call somebody (deploy/host/ops.env.example)"; return; }
  # The TypeScript host's program and its key. The Rattle host only looks whether the setting is there, but its collector needs both.
  it="$(with_env "$BIN/charter-host" claim-address 2>/dev/null)"
  [ -n "$it" ] || { why="charter-host claim-address gives no address: is this release's charter-host installed, and can the key be read?"; return; }
  [ "${it,,}" = "${E[CHARTER_CLAIM_ADDRESS],,}" ] || { why="CHARTER_CLAIM_ADDRESS is not the address of the key that CHARTER_CLAIM_KEY_FILE names (charter-host claim-address prints it)"; return; }
  [ -n "$(journalctl --user -q -b -o cat -n 1 2>/dev/null 9>&-)" ] || { why="the log can't be read (journalctl --user), and the checks after the switch need it"; return; }
  images="${E[CHARTER_ALLOW_IMAGES]:-}"; images="${images//,/ }"
  if [ "$(( 10#${E[CHARTER_MAX_HOMES]:-0} + 0 ))" != 0 ]; then images="charter-disk $images"; fi
  for image in $images; do
    docker image inspect "$image" >/dev/null 2>&1 9>&- || { why="there is no image $image, and the Rattle host pulls none (docs/ops.md)"; return; }
  done
}
# The same when no switch comes of it: once in a run, and its copy was only to be read.
can_rattle() {
  local why had="$BACKUP"
  [ -z "$checked" ] || return
  stands_in_the_way; gone+="${why:+$why. }"
  [ -n "$had" ] || drop_copy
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

# Caddy has to have the whole of a request before it passes it on to the host, or a stranger who sends slowly can hold all the connections that the Rattle host takes
# (docs/ops.md, "Before a switch: Caddy"). Its admin port tells every user of this machine the settings that it runs with. Looked at before a planned switch only.
# Sets `why` if it is surely not so. If this can't tell, as with another server in front, it says that.
caddy_wrong() {
  local it
  why=""
  it="$(get 2019 /config/ | jq -r --arg port ":${E[CHARTER_HOST_PORT]:-7401}" '
    [.apps.http.servers[]?.routes[]? | [.. | objects | select(.handler? == "reverse_proxy" and any(.upstreams[]?; .dial | tostring | endswith($port)))] as $ours | select($ours != [])
      | ([.. | objects | select(.handler? == "request_body") | .max_size // 0] | min // 0) as $most | ([$ours[] | .request_buffers // 0] | min) as $buffer
      | if $most <= 0 or ($buffer >= 0 and $buffer <= $most) then "slow" elif $most < 163840 then "small" else "fine" end]
    | if . == [] then "unknown" else (map(select(. != "fine"))[0] // "fine") end' 2>/dev/null)"
  case "$it" in
    fine) ;;
    slow) why="Caddy passes a request on to the host before it has all of it, so a stranger can keep the door out: docs/ops.md, \"Before a switch: Caddy\"" ;;
    small) why="Caddy takes less than 160KiB of a request, and the host takes that: docs/ops.md, \"Before a switch: Caddy\"" ;;
    *) say "not checked: what Caddy does with a slow request. See docs/ops.md, \"Before a switch: Caddy\"" ;;
  esac
}

# ---- From here on something may be changed

told=""
trap 'told=1' TERM INT

if [ "$want" = ts ]; then mine="$TS"; else mine="$RATTLE"; fi # the host that is asked for
up=""                            # whether the host that was looked at last answers
gone=""                          # why a host is not on, for the last words
checked=""; never=""; lacks=""; unsure="" # what is known of the Rattle host (stands_in_the_way)
later=""                         # the host that is asked for has had its time already, or ended several times
leave=""                         # the host to leave on if none answers. If this is empty, the first that is tried
declare -A hung=()               # the hosts that were on and gave no answer

name_of() { if [ "$1" = "$RATTLE" ]; then echo "the Rattle host"; else echo "the TypeScript host"; fi; }
other_of() { if [ "$1" = "$RATTLE" ]; then echo "$TS"; else echo "$RATTLE"; fi; }
# Whether this host answers, at the start of the script. Only the one that is asked for is given the time that a start may take.
look_for() {
  local left="$PAUSE" code
  if [ "$1" = "$mine" ] && [ "$want" != check ]; then left="$(patience "$1")"; fi
  waits_for "$1" "$left"; code=$?
  [ -z "$told" ] || refuse "$why"
  [ -n "${hung[$1]:-}" ] || return "$code"
  gone+="$why. "
  if [ "$1" = "$mine" ] && { [ "$code" = 2 ] || [ "$left" -gt "$PAUSE" ]; }; then later=1; fi
  return 1
}
bring() { # <unit>: a boot starts it too, from before it is started. A start stops the other host first
  local verb=start
  only "$1" "$(other_of "$1")" || say "WARNING: $1 can't be enabled, so a boot does not start it"
  if [ -n "${hung[$1]:-}" ] && is_kept_on "$1"; then verb=restart; fi
  # That is by its Conflicts=. Without it, as in a unit of another release, two hosts could run.
  grep '^Conflicts=' <<<"$(ctl show -p Conflicts "$1" 2>/dev/null)" | grep -qw -- "$(other_of "$1")" || ctl stop "$(other_of "$1")" >/dev/null 2>&1
  ctl "$verb" "$1" >/dev/null 2>&1
}
settle() { if [ "$1" = "$RATTLE" ]; then rest_core_watch; else settle_ts; fi; forget; }

# The Rattle host's watch only calls somebody, so without it the host stays, and the next fault is one that nobody hears of. It may be in its pause of 5 s.
is_watched() { local n; for n in 1 2 3 4 5; do is_on "$WATCH" && return 0; [ "$n" = 5 ] || sleep "$POLL"; done; return 1; }
no_watch="$WATCH does not run, so nobody is told if something is wrong. Start it: systemctl --user start $WATCH, and see journalctl --user -u $WATCH"
done_rattle() { # <what else there is to say>
  if is_watched; then say "done: the Rattle host runs. $1"; exit 0; fi
  say "the Rattle host runs, but $no_watch. $1"; exit 4
}

# **The one place where it is decided what runs, once a host has failed.** The hosts are tried in this order, and the first that answers stays, whatever else is
# wrong with it: a home that is down is one home, and no host is all of them. So a host that answers is never given up for one that has just failed to. Never returns.
land() { # <unit> <exit code if nothing is wrong with it>, for each
  local how last="${leave:-$1}"
  trap '' TERM INT; told=""
  while [ $# != 0 ]; do try "$1" "$2"; shift 2; done
  [ "$last" != "$RATTLE" ] || [ -z "$never" ] || last="$TS"
  bring "$last"; settle "$last"
  case "$(state_now "$last")" in
    active|reloading) how="$last is on, and hangs or is not done with its start" ;;
    activating|deactivating) how="systemd goes on starting $last" ;;
    *) how="$last is not on, and systemd does not start it by itself" ;;
  esac
  say "NO HOST ANSWERS: $gone$how. Look at it now: journalctl --user -u $last. switch-host.sh ts, or rattle, tries both hosts again"; exit 4
}
try() { # <unit> <exit code>: returns only if it does not answer
  local what="Trying"; [ "$2" != 3 ] || what="Going back to"
  if [ "$1" = "$RATTLE" ]; then can_rattle; [ -z "$never" ] || return; fi
  say "$why. $what $(name_of "$1")"
  if bring "$1"; then wrong "$1"; else up=""; why="$1 did not start"; fi
  if [ -z "$up" ]; then gone+="$why. "; hung[$1]=""; return; fi
  settle "$1"
  if [ -z "$why" ] && [ "$1" = "$RATTLE" ]; then
    why="$lacks"
    [ "$2" = 0 ] || [ -n "$why" ] || is_watched || why="$no_watch"
  fi
  case "$2$why" in
    0) [ "$1" = "$TS" ] || done_rattle "Nothing was compared, as no host answered before"
       say "done: $(name_of "$1") runs. Nothing was compared, as no host answered before"; exit 0 ;;
    3*) say "went back: $(name_of "$1") runs again${why:+, but $why}. Compared with before: $compared. ${gone:+The other one is not on: $gone}Look at both: journalctl --user -u $1, and -u $(other_of "$1")"; [ -n "$why" ] || exit 3 ;;
    *) say "$(name_of "$1") answers, and stays${why:+, but $why}. ${gone:+The other one is not on: $gone}Look at both: journalctl --user -u $1, and -u $(other_of "$1")" ;;
  esac
  exit 4
}

# After the Rattle host was not as it has to be, with `why`. $1: it was not started by this run, so to start it again may help.
go_back() {
  local first="$why"
  [ -n "$up" ] || can_rattle
  gone="$first. $gone"; why="$first"
  if [ -n "$up${1:-}" ]; then land "$TS" 3 "$RATTLE" 4; else land "$TS" 3; fi
}

# When no host answers there is nothing to compare with and nothing to be careful of. The one that is asked for comes first, unless the other is the likelier one.
repair() {
  local other
  [ "$want" != check ] || refuse "NO HOST ANSWERS: switch-host.sh ts, or rattle, starts one, whatever the time"
  other="$(other_of "$mine")"; forget
  [ "$mine" = "$TS" ] || can_rattle
  why="NO HOST ANSWERS${gone:+. ${gone%. }}"; leave="$mine"
  if [ -n "$later" ] || { [ -n "$never$lacks" ] && [ -z "${hung[$other]:-}" ]; }; then land "$other" 4 "$mine" 0; else land "$mine" 0 "$other" 4; fi
}

read_env || refuse "the env file can't be read, or has no CHARTER_DATA_DIR"
DATA="${E[CHARTER_DATA_DIR]%/}"

to_rattle() {
  local why="" compared first untold="" busy="" had_egress=1 is_here=""
  # A switch that was cut off goes on below also if the Rattle host does not answer, as its way back leads to a host that answered a moment ago.
  if [ "$want" != check ] && [ -e "$SEEN" ] && is_kept_on "$RATTLE"; then is_here=1
  elif look_for "$RATTLE"; then is_here=1
  elif ! look_for "$TS"; then repair; fi
  if [ -n "$is_here" ] && [ "$want" = check ]; then say "the Rattle host is on already"; exit 0; fi
  if [ -n "$is_here" ] && [ ! -e "$SEEN" ]; then
    # The switch was finished. So this only looks, and the way back is for a person to choose.
    say "the Rattle host is on already: looking at it"
    wrong "$RATTLE" finished
    [ -n "$up" ] || repair
    [ -z "$why" ] || { say "the Rattle host is on, but $why. No host was touched. Back: switch-host.sh ts"; exit 4; }
    [ -z "$untold" ] || say "its log does not say any more whether it knows its door and has all homes up, so this can't tell. It says so again within an hour"
  elif [ -n "$is_here" ]; then
    # An earlier run ended before its checks did. What it saw is of use for a quarter of an hour.
    [ -z "$(find "$SEEN" -mmin +15 2>/dev/null)" ] || forget
    say "the Rattle host is on already, and the switch to it was not finished: looking at it"
    wrong "$RATTLE" patient
    if [ -n "$why" ]; then
      first="$why"
      # One that could not be started again is no way back for a way back that fails.
      if [ -n "$up" ]; then can_rattle; busy="${never:-$(not_quiet)}"; fi
      [ -z "$busy" ] || { say "the Rattle host is on, but $first. It does not go back now: $busy. Run this again, or switch-host.sh ts"; exit 4; }
      why="$first"; go_back again
    fi
  fi
  if [ -n "$is_here" ]; then
    rest_core_watch; forget
    done_rattle "Compared with before: $compared"
  fi
  stands_in_the_way; [ -n "$why" ] || caddy_wrong; [ -z "$why" ] || refuse "$why"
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
  if ctl start "$RATTLE" >/dev/null 2>&1; then wrong "$RATTLE"; else up=""; why="$RATTLE did not start"; fi
  [ -z "$why" ] || go_back
  forget
  done_rattle "Compared with before: $compared. Back: switch-host.sh ts"
}

to_ts() {
  local why="" compared else_way="" due
  if look_for "$TS"; then
    forget; wrong "$TS"
    [ -n "$up" ] || repair
    settle "$TS"
    [ -z "$why" ] || { say "the TypeScript host is on, but $why. Look at it: journalctl --user -u $TS"; exit 4; }
    say "done: the TypeScript host runs"; exit 0
  fi
  look_for "$RATTLE" || repair
  # From here on the Rattle host is one that answers.
  forget
  if [ -z "$now_flag" ]; then
    copy_records || refuse "the records can't be copied to $STATE. --now goes on without"
    look || refuse "the Rattle host gives no offer. --now goes on without"
    say "the records are copied to $BACKUP"
  fi
  # Asked now, while a host answers: whether there is a way back.
  can_rattle
  if [ -n "$never" ]; then
    case "$never" in *"can't take the settings"*) else_way=". Or take the setting out of the env file, or mend it, run this again, and put it back" ;; esac
    [ -n "$now_flag" ] || { forget; refuse "it could not be started again if the TypeScript host does not come up: $never. --now goes on all the same, but then it does not wait for a quiet moment or compare anything, and stays if the TypeScript host answers badly$else_way"; }
    due="$(not_quiet)"
    say "WARNING: there is no way back to the Rattle host if the TypeScript host does not come up: $never${due:+. And this is no quiet moment: $due}"
  fi
  # As late as it can be: the questions above take their time.
  if [ -z "$now_flag" ]; then why="$(not_quiet)"; [ -z "$why" ] || { forget; refuse "$why, or use --now"; }; fi
  # What it saw must not stay: the next `rattle` would take a finished switch for one that was cut off.
  [ -z "$told" ] || { forget; refuse "the script was told to stop"; }
  say "starting the TypeScript host, which stops the Rattle host"
  if bring "$TS"; then wrong "$TS"; else up=""; why="$TS did not start"; fi
  if [ -z "$why" ]; then settle "$TS"; say "done: the TypeScript host runs"; exit 0; fi
  if [ -n "$up" ] && [ -n "$now_flag" ]; then settle "$TS"; say "the TypeScript host runs, but $why. Look at it: journalctl --user -u $TS"; exit 4; fi
  gone="$why. $gone"
  if [ -n "$up" ]; then land "$RATTLE" 3 "$TS" 4; else land "$RATTLE" 3; fi
}

if [ "$want" = ts ]; then to_ts; else to_rattle; fi
