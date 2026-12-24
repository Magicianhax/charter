#!/bin/bash
# charter-core-check: is charter-core answering, did a service hold anything back for want of its yes, and has it differed
# from the service in shadow?
#
#   charter-core-check.sh [--alert | --watch]
#
# A service writes core-state.json in its data folder every 10 s while one of its settings is on, and at each thing it
# held back (CoreState in src/door/core-shadow.ts, the same in src/core/service.ts), and core-differs.json at each
# difference seen in shadow (CoreDiffer). Which service: CHARTER_CORE_KEY, the alert key, says it and its folder's default:
#   core        the door,               ${CHARTER_DOOR_DATA:-/root/charter-door/data} (the default)
#   fund-core   the grant fund,         /root/charter-fund/data   (CHARTER_CORE_GRANT)
#   allow-core  the allowance biller,   /root/charter-allow/data  (CHARTER_CORE_PULL, CHARTER_CORE_REFUND)
#   host-core   a host,                 ${CHARTER_DATA_DIR:-$HOME/.local/share/charter}  (CHARTER_CORE_PAID)
# CHARTER_CORE_DATA names another folder. Three kinds of trouble, each with its own alert key, so one never mutes the other
# and each recovers on its own:
#   <key>         in charge, not answering: the last right answer, or the file itself, is older than STALE_SECONDS (25), or
#                 a host runs without charter-core though its setting is on (notUsed). On the second failure in a row, so a
#                 service that restarts says nothing. No file: not in charge, and all is well.
#   <key>-held    in charge: something was held back for want of a yes in the last BLOCKED_SECONDS (600). At once.
#   <key>-shadow  in shadow: a difference in that time, of any kind (kind 2: a tick the door's book allowed that kind 2
#                 refuses; the other kinds: an answer other than the service's), or no answers to compare with. At once.
# Every check runs, and the failures of one key are said together. --alert sends each key through charter-alert.sh.
# --watch does that every WATCH_SECONDS (15), for charter-core-watch.service (and one unit per service, docs/ops.md).
# What to do: docs/ops.md, "charter-core in charge".
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin"
ENV_FILE="${CHARTER_OPS_ENV:-/etc/charter-ops/env}"
if [ -r "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    [ -z "${!k+x}" ] && export "$k=$v"
  done < "$ENV_FILE"
fi
KEY="${CHARTER_CORE_KEY:-core}"
case "$KEY" in
  core)
    DATA="${CHARTER_CORE_DATA:-${CHARTER_DOOR_DATA:-/root/charter-door/data}}"; who="the door"
    title="Charter core: the door's payments"; shadowTitle="Charter core: differences in shadow"
    setting="A CHARTER_CORE setting"
    undo="Undo: remove the CHARTER_CORE settings that are on from door.env and recreate charter-door" ;;
  fund-core)
    DATA="${CHARTER_CORE_DATA:-/root/charter-fund/data}"; who="the grant fund"
    title="Charter core: grant payments"; shadowTitle="Charter core: grant fund differences in shadow"
    setting=CHARTER_CORE_GRANT
    undo="Undo: remove CHARTER_CORE_GRANT from fund.env, or set it to shadow, and recreate charter-fund" ;;
  allow-core)
    DATA="${CHARTER_CORE_DATA:-/root/charter-allow/data}"; who="the allowance biller"
    title="Charter core: allowance pulls and refunds"; shadowTitle="Charter core: allowance biller differences in shadow"
    setting="CHARTER_CORE_PULL or CHARTER_CORE_REFUND"
    undo="Undo: remove CHARTER_CORE_PULL and CHARTER_CORE_REFUND from allow.env, or set them to shadow, and recreate charter-allow" ;;
  host-core)
    DATA="${CHARTER_CORE_DATA:-${CHARTER_DATA_DIR:-$HOME/.local/share/charter}}"; who="the host"
    title="Charter core: this host's paid ticks"; shadowTitle="Charter core: host differences in shadow"
    setting=CHARTER_CORE_PAID
    undo="Undo: remove CHARTER_CORE_PAID from ~/.config/charter/env, or set it to shadow, and restart charter-host. Not if charter-host-rattle runs here: docs/ops.md, On a switched server" ;;
  *) echo "charter-core-check: CHARTER_CORE_KEY must be core, fund-core, allow-core or host-core, not $KEY" >&2; exit 2 ;;
esac
heldTitle="$title held back"
FILE="$DATA/core-state.json"
DIFFERS_FILE="$DATA/core-differs.json"
here="$(cd "$(dirname "$0")" && pwd)"

if [ "${1:-}" = "--watch" ]; then
  while :; do
    "$here/charter-core-check.sh" --alert | grep -v '^ok' || true
    sleep "${WATCH_SECONDS:-15}"
  done
fi

alert=0; [ "${1:-}" = "--alert" ] && alert=1
now=$(date +%s)
bad=0

# report <key> <title> <message when all is well> [<fails in a row before an alert> <message>]...: one line, one alert.
report() {
  local key="$1" title="$2" fine="$3" after=9 msg=""
  shift 3
  while [ "$#" -ge 2 ]; do
    [ "$1" -lt "$after" ] && after="$1"
    msg="${msg:+$msg; }$2"
    shift 2
  done
  if [ -z "$msg" ]; then
    echo "ok: $fine"
    [ "$alert" = 1 ] && "$here/charter-alert.sh" "$key" ok "$title" "$fine"
    return 0
  fi
  echo "FAIL: $msg"
  [ "$alert" = 1 ] && FAIL_AFTER="$after" "$here/charter-alert.sh" "$key" fail "$title" "$msg"
  bad=1
}

# In shadow: the last difference seen, of any kind (core-differs.json).
shadow=()
differs="$(cat "$DIFFERS_FILE" 2>/dev/null)" && {
  read -r differAt differCount < <(jq -r '[((.at // 0) / 1000 | floor), (.count // 0)] | @tsv' <<<"$differs" 2>/dev/null)
  if [[ "${differAt:-}" =~ ^[0-9]+$ ]] && [ $(( now - differAt )) -lt "${BLOCKED_SECONDS:-600}" ]; then
    if [ "$(jq -r '.unanswered // false' <<<"$differs")" = true ]; then
      shadow+=(1 "charter-core in shadow gives $who no answer, so nothing is compared: $(jq -r '.why // "" | .[0:300]' <<<"$differs"). $who goes on by its own rules: docs/ops.md, \"charter-core in charge\"")
    else
      shadow+=(1 "charter-core in shadow differs from $who ($differCount since $who started): $(jq -r '.why // "" | .[0:300]' <<<"$differs"). Do not set that kind's setting to on before this is understood: docs/ops.md, \"charter-core in charge\"")
    fi
  fi
}
report "$KEY-shadow" "$shadowTitle" "no difference in shadow in the last $(( ${BLOCKED_SECONDS:-600} / 60 )) minutes" ${shadow[@]+"${shadow[@]}"}

# In charge: core-state.json.
charge=()
held=()
if ! state="$(cat "$FILE" 2>/dev/null)"; then
  report "$KEY-held" "$heldTitle" "nothing is held back: charter-core is not in charge"
  report "$KEY" "$title" "charter-core is not in charge"
  exit "$bad"
fi
read -r at answered blockedAt < <(jq -r '[.at, .answeredAt, .blockedAt] | map((. // 0) / 1000 | floor) | @tsv' <<<"$state" 2>/dev/null)
blocked=$(jq -r '.blocked // 0' <<<"$state" 2>/dev/null)
why=$(jq -r '.why // "" | .[0:300]' <<<"$state" 2>/dev/null)
notUsed=$(jq -r '.notUsed // "" | .[0:300]' <<<"$state" 2>/dev/null)
what=$(jq -r '.what // "a payment was not signed" | .[0:100]' <<<"$state" 2>/dev/null)
if ! [[ "${at:-}" =~ ^[0-9]+$ && "${blocked:-}" =~ ^[0-9]+$ ]]; then
  report "$KEY" "$title" "" 2 "$FILE does not parse"
  exit 1
fi
if [ $(( now - blockedAt )) -lt "${BLOCKED_SECONDS:-600}" ]; then
  held+=(1 "$what ($blocked held back since $who started; the last: $why). $undo")
fi
report "$KEY-held" "$heldTitle" "nothing held back in the last $(( ${BLOCKED_SECONDS:-600} / 60 )) minutes" ${held[@]+"${held[@]}"}
if [ -n "$notUsed" ]; then
  charge+=(2 "$setting is on but $who runs without charter-core, as with it off: $notUsed. $undo")
elif [ $(( now - at )) -gt "${STALE_SECONDS:-25}" ]; then
  charge+=(2 "$who has not said how charter-core stands for $(( now - at )) s: is $who up? $undo")
elif [ $(( now - answered )) -gt "${STALE_SECONDS:-25}" ]; then
  if [ "$answered" = 0 ]; then for="since $who started"; else for="for $(( now - answered )) s"; fi
  charge+=(2 "charter-core has given no right answer $for, so nothing is signed and paid leases will run out. $undo")
fi
report "$KEY" "$title" "charter-core answered $(( now - answered )) s ago" ${charge[@]+"${charge[@]}"}
exit "$bad"
