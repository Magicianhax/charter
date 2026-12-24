#!/bin/bash
# charter-host-watch: is the Rattle host of this server well, and the collector beside it?
#
#   charter-host-watch.sh [--alert | --watch]
#
# For a server on which charter-host-rattle.service runs (docs/ops.md, "Switching a server to the Rattle host"). There it takes the place of
# charter-host-core-watch, which watches charter-core for the TypeScript host. Each kind of trouble has its own alert key, so one never
# mutes another and each recovers on its own:
#   host-rattle-up          the host does not run (3 in a row), or runs and does not answer (20: a start may wait 2 minutes for Docker, and one for a lock)
#   host-rattle-restarts    the host was started again 3 times in 30 minutes: it answers between two crashes, so the first key may not see it. At once
#   host-rattle-collector   the collector does not run (8: it is started again only after a minute), so nothing that was charged is collected
#   host-rattle-egress      the way out does not run (3): the host reaches neither the door nor the facilitator
#   host-rattle-ticks       in the last 10 minutes a tick was refused for a reason of our own, by the host's log. At once
#   host-rattle-homes       in that time a paid home could not be brought back: its disk or Docker. Its paid time runs on. At once
#   host-rattle-locks       in that time a lock on a channel record was removed, or could not be: a program died, or is very slow. At once
#   host-rattle-log         the log can't be read, so the last three are not known (3)
#   host-rattle-vouchers    a voucher is uncollected for 26 hours (the collector takes one after a day), or a channel record can't be read. At once
#   host-rattle-records     leases.json or homes.json is over 2 MiB. Over 8 no lease is opened, over 64 none can be paid
#   host-rattle-images      charter-disk or an allowed image is gone: the host pulls none. Or Docker does not answer (4)
# Of the id of a lease, a home or a channel it says 8 characters, as the id is the only key to a lease.
# --alert sends each key through charter-alert.sh. --watch does that every WATCH_SECONDS (15), for charter-host-watch.service.
# The settings are the host's own, which the unit gives it: CHARTER_DATA_DIR, CHARTER_HOST_PORT, CHARTER_ALLOW_IMAGES and CHARTER_MAX_HOMES.
set -uo pipefail
export PATH="${WATCH_BIN:+$WATCH_BIN:}/usr/local/bin:/usr/bin:/bin"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
here="$(cd "$(dirname "$0")" && pwd)"
ALERT="${CHARTER_ALERT:-$here/charter-alert.sh}"
DATA="${CHARTER_DATA_DIR:-$HOME/.local/share/charter}"; DATA="${DATA%/}"
STATE="${CHARTER_OPS_STATE:-$HOME/.local/state/charter-ops}"
HOST=charter-host-rattle.service; COLLECTOR=charter-collector.service; EGRESS=charter-egress.service
SEE='docs/ops.md, "The watch on the Rattle host"'

if [ "${1:-}" = "--watch" ]; then
  while :; do
    "$here/charter-host-watch.sh" --alert | grep -v '^ok' || true
    sleep "${WATCH_SECONDS:-15}"
  done
fi
alert=0; [ "${1:-}" = "--alert" ] && alert=1
now="${WATCH_NOW:-}"; [ -n "$now" ] || now=$(date +%s)
bad=0
mkdir -p "$STATE"

short() { sed -E 's/([0-9a-fA-F]{8})[0-9a-fA-F]{8,}/\1/g'; }
# report <key> <title> <fails in a row before an alert> <what is wrong, or nothing> <message when all is well>
report() {
  set -- "$1" "$2" "$3" "$(short <<<"$4")" "${5:-}"
  if [ -z "$4" ]; then
    echo "ok: $5"
    [ "$alert" = 0 ] || "$ALERT" "host-rattle-$1" ok "$2" "$5"
  else
    echo "FAIL: $4"
    [ "$alert" = 0 ] || FAIL_AFTER="$3" "$ALERT" "host-rattle-$1" fail "$2" "$4 ($SEE)"
    bad=1
  fi
}
is_on() { [ "$(systemctl --user is-active "$1" 2>/dev/null)" = active ]; }

if ! is_on "$HOST"; then report up "Charter host" 3 "$HOST does not run: no lease is opened or paid here, and what is due ends"
elif ! curl -fsS -m 5 "http://127.0.0.1:${CHARTER_HOST_PORT:-7401}/v1/health" 2>/dev/null | jq -e '.ok == true' >/dev/null 2>&1; then report up "Charter host" 20 "$HOST runs and does not answer"
else report up "Charter host" 1 "" "the host answers"; fi
# How often systemd started the host again, and when that was seen: a line each time that the number is another. It counts from 0 after a start by hand.
RESTARTS="$STATE/host-rattle-restarts.seen"
count="$(systemctl --user show -p NRestarts --value "$HOST" 2>/dev/null)"
if [[ "$count" =~ ^[0-9]+$ ]]; then
  { cat "$RESTARTS" 2>/dev/null; echo "$now $count"; } | awk -v from=$(( now - 1800 )) '
    NF == 2 && (n == 0 || $2 != c[n]) { n++; at[n] = $1; c[n] = $2 }
    END { for (i = 1; i <= n; i++) if (i == n || at[i + 1] >= from) print at[i], c[i] }' > "$RESTARTS.new" && mv "$RESTARTS.new" "$RESTARTS"
  # The first line is what it was before the half hour.
  times="$(awk 'NR > 1 { t += ($2 >= last ? $2 - last : $2) } { last = $2 } END { print t + 0 }' "$RESTARTS")"
  why=""; [ "$times" -lt 3 ] || why="$HOST ended and was started again $times times in 30 minutes"
  report restarts "Charter host: it keeps ending" 1 "$why" "the host does not keep ending"
fi
why=""; is_on "$COLLECTOR" || why="$COLLECTOR does not run: what the door paid is not collected"
report collector "Charter host: the collector" 8 "$why" "the collector runs"
why=""; is_on "$EGRESS" || why="$EGRESS does not run: the host reaches neither the door nor the facilitator"
report egress "Charter host: the way out" 3 "$why" "the way out runs"

# The log of both. What it says of a tick that was refused rightly, such as one out of order, is not among these.
OURS="a paid tick failed on channel|a tick is refused: it is not up|the records can't be written|can't be taken back|can't free channel|so no payment on it is taken|; keeping none"
LOCKS="abandoned lock"
if log="$(journalctl --user -q -o cat --since '10 minutes ago' -u "$HOST" -u "$COLLECTOR" 2>/dev/null)"; then
  report log "Charter host: its log" 1 "" "the log can be read"
  lines() { grep -E -- "$1" <<<"$log" | sed 's/^charter-host: //' | short | cut -c1-200; }
  why=""; found="$(lines "$OURS" | grep -v "$LOCKS")"
  [ -z "$found" ] || why="$(wc -l <<<"$found" | tr -d ' ') times in 10 minutes a tick was refused for a reason of our own. The last: $(tail -1 <<<"$found")"
  report ticks "Charter host: ticks refused" 1 "$why" "no tick refused for a reason of our own in 10 minutes"
  why=""; found="$(lines 'its home is not brought back')"
  [ -z "$found" ] || why="a paid home is down, and its paid time runs on. The last of $(wc -l <<<"$found" | tr -d ' ') tries in 10 minutes: $(tail -1 <<<"$found")"
  report homes "Charter host: a home is down" 1 "$why" "each paid home could be brought back"
  why=""; found="$(lines "$LOCKS")"
  [ -z "$found" ] || why="$(wc -l <<<"$found" | tr -d ' ') times in 10 minutes: $(tail -1 <<<"$found")"
  report locks "Charter host: locks on channel records" 1 "$why" "no lock was removed in 10 minutes"
else
  report log "Charter host: its log" 3 "the log of $HOST can't be read, so refused ticks, homes that are down and removed locks are not seen"
fi

# Of each channel that owes something: how much was collected, and since when it is that much. Kept, as the records do not say it.
SINCE="$STATE/host-rattle-vouchers.since"
old="$(cat "$SINCE" 2>/dev/null)"; next=""; late=0; unread=0
for file in "$DATA"/x402-channels/server/0x*.json; do
  [ -e "$file" ] || continue
  id="$(basename "$file" .json)"
  read -r owes claimed < <(jq -r '[((.chargedCumulativeAmount // "0" | tonumber) > (.totalClaimed // "0" | tonumber)), (.totalClaimed // "0")] | @tsv' "$file" 2>/dev/null)
  case "${owes:-}" in
    true)
      since="$(awk -v id="$id" -v claimed="$claimed" '$1 == id && $2 == claimed { print $3 }' <<<"$old")"
      since="${since:-$now}"; next+="$id $claimed $since"$'\n'
      [ $(( now - since )) -lt 93600 ] || late=$((late + 1)) ;;
    false) ;;
    # One that is gone since the list was made is no damaged one.
    *) [ ! -e "$file" ] || unread=$((unread + 1)) ;;
  esac
  owes=""
done
printf '%s' "$next" > "$SINCE.new" && mv "$SINCE.new" "$SINCE"
why=""
[ "$late" = 0 ] || why="$late channels have a voucher that is uncollected for 26 hours. The door may take its deposit back once it asks"
[ "$unread" = 0 ] || why="${why:+$why; }$unread of the channel records can't be read, so no payment on them is taken or collected"
report vouchers "Charter host: vouchers" 1 "$why" "no voucher waits for 26 hours"

why=""
for name in leases.json homes.json; do
  size="$(stat -c %s "$DATA/$name" 2>/dev/null || echo 0)"
  [ "$size" -le 2097152 ] || why="${why:+$why; }$name has $(( size / 1048576 )) MiB. Over 8 no lease is opened, and over 64 none can be paid"
done
report records "Charter host: size of the records" 1 "$why" "the records are under 2 MiB"

if ! docker version -f '{{.Server.Version}}' >/dev/null 2>&1; then
  report images "Charter host: images" 4 "Docker does not answer"
else
  images="${CHARTER_ALLOW_IMAGES:-}"; images="${images//,/ }"; why=""
  [ "${CHARTER_MAX_HOMES:-0}" = 0 ] || images="charter-disk $images"
  for image in $images; do docker image inspect "$image" >/dev/null 2>&1 || why="${why:+$why, }$image"; done
  [ -z "$why" ] || why="there is no image $why, and the host pulls none. Was it \`docker image prune -a\`?"
  report images "Charter host: images" 1 "$why" "the images are there"
fi
exit "$bad"
