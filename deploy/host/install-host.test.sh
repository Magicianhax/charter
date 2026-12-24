#!/bin/bash
# Test for `install-host.sh images`, the part of it that needs no root and changes nothing but Docker's images, on a stand-in for docker.
#   bash deploy/host/install-host.test.sh
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
SCRATCH="$(mktemp -d)" || exit 1
trap 'rm -rf "${SCRATCH:?}"' EXIT
export SCRATCH
mkdir -p "$SCRATCH"/{bin,images}
fails=0
cat > "$SCRATCH/bin/docker" <<'X'
#!/bin/bash
echo "$*" >> "$SCRATCH/calls"
case "$1" in
  image) [ -e "$SCRATCH/images/${3//\//_}" ] ;;
  build) while [ $# -gt 0 ]; do [ "$1" = -t ] && name=$2; shift; done; [ ! -e "$SCRATCH/no-$name" ] && touch "$SCRATCH/images/$name" ;;
  pull) touch "$SCRATCH/images/${!#}" ;;
esac
X
chmod +x "$SCRATCH/bin/docker"
run() { : > "$SCRATCH/calls"; printf 'CHARTER_MAX_HOMES=1\nCHARTER_ALLOW_IMAGES="%s"\n' "$1" > "$SCRATCH/env"; out="$(PATH="$SCRATCH/bin:$PATH" CHARTER_ENV_FILE="$SCRATCH/env" bash "$here/install-host.sh" images 2>&1)"; rc=$?; }
# expect <name> <exit> <the calls other than questions> <text>
expect() {
  local calls; calls="$(grep -v '^image' "$SCRATCH/calls" | sed "s|$(cd "$here/../.." && pwd)|.|g" | tr '\n' ';')"
  if [ "$rc" = "$2" ] && [ "$calls" = "$3" ] && grep -q -- "$4" <<<"$out"; then echo "PASS $1"; else echo "FAIL $1: exit $rc, $calls: $out"; fails=1; fi
}
run 'charter-job-python, charter-home,python:3.13-slim'
expect 'it builds ours and pulls others' 0 'build -q --network host -t charter-disk ./jobs/disk;build -q --network host -t charter-job-python ./jobs/python;build -q --network host -t charter-home ./jobs/home;pull -q python:3.13-slim;' 'all there'
run 'charter-job-python,charter-home'; expect 'what is there is left as it is' 0 '' 'all there'
run 'charter-job-python,charter-rattle-home'; expect 'one that needs more says how, and nothing of ours is pulled' 1 '' 'charter-rattle-home.*docs/ops.md'
touch "$SCRATCH/no-charter-job-fetch"; run 'charter-job-fetch'; expect 'a build that fails' 1 'build -q --network host -t charter-job-fetch ./jobs/fetch;' 'charter-job-fetch'
out="$(PATH="$SCRATCH/bin:$PATH" CHARTER_ENV_FILE="$SCRATCH/none" bash "$here/install-host.sh" images 2>&1)"; rc=$?; : > "$SCRATCH/calls"
expect 'no env file: it says which' 1 '' "no env file $SCRATCH/none.*CHARTER_ENV_FILE"
exit "$fails"
