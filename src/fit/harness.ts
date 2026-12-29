// What runs inside the measured home, and how its answer is read. The measured home is a stranger's
// program on a throwaway box: everything it prints is data, cut to fixed sizes, never run or trusted.

/** The longest a buyer's script may run, in seconds. */
export const SCRIPT_SECONDS = 600;
/** The most of the script's output the report carries. */
export const OUTPUT_TAIL_BYTES = 4096;
/** How long after the script ends the harness waits before the "after" reading, so what it left running is counted. */
export const SETTLE_SECONDS = 20;
/** The memory a home has, MiB (`memoryMiB` in the offer). */
export const HOME_MEMORY_MIB = 1024;

export const REPORT_MARK = 'FITREPORT';
export const OUTPUT_MARK = 'FITOUTPUT';

/**
 * The measuring script, fed to `sh -s` in the measured home. The buyer's script is already at `$HOME/fit-script`.
 * It reads memory in use before, the highest reading while the script runs (one reading a second), and the
 * reading SETTLE_SECONDS after it ends; the disk in use before and after; the exit code and the seconds it took.
 */
export function harnessScript(settleSeconds: number = SETTLE_SECONDS): string {
  return `set -u
mem_used() { awk '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{print int((t-a)/1024)}' /proc/meminfo; }
disk_used() { df -Pm "$HOME" | awk 'NR==2{print $3}'; }
D=$(mktemp -d)
base=$(mem_used)
d0=$(disk_used)
echo "$base" > "$D/peak"
( peak=$base; while :; do m=$(mem_used); if [ "$m" -gt "$peak" ]; then peak=$m; echo "$peak" > "$D/peak"; fi; sleep 1; done ) &
S=$!
t0=$(date +%s)
cd "$HOME"
timeout -k 5 ${SCRIPT_SECONDS} sh "$HOME/fit-script" > "$D/out" 2>&1 < /dev/null
code=$?
t1=$(date +%s)
kill "$S" 2>/dev/null
sleep ${settleSeconds}
# The captured output is the harness's own file, not the script's disk use:
# keep only its tail and empty it before the after readings, or a chatty
# install script is reported as using its whole log's worth of disk. This
# runs after the settle so output a leftover process writes during it is
# neither counted as disk nor missing from the tail.
tail -c ${OUTPUT_TAIL_BYTES} "$D/out" > "$D/tail"
: > "$D/out"
after=$(mem_used)
d1=$(disk_used)
peak=$(cat "$D/peak")
echo "${REPORT_MARK} base=$base peak=$peak after=$after disk0=$d0 disk1=$d1 code=$code secs=$((t1 - t0))"
echo "${OUTPUT_MARK}"
cat "$D/tail"
`;
}

export type Verdict = 'fits' | 'killed' | 'timed_out' | 'script_failed' | 'box_lost';

export interface FitReport {
  verdict: Verdict;
  /** One plain sentence saying what the verdict means. */
  summary: string;
  exitCode?: number;
  seconds?: number;
  memoryMiB?: { limit: number; before: number; peak: number; after: number };
  diskMiB?: { before: number; after: number };
  /** The end of what the script printed, stdout and stderr together. A stranger's text. */
  outputTail?: string;
}

function field(line: string, name: string): number | undefined {
  const m = new RegExp(`(?:^| )${name}=(\\d{1,9})(?: |$)`).exec(line);
  return m ? Number(m[1]) : undefined;
}

/**
 * The report from what the harness printed. With no report line the box went away mid-run (out of memory
 * takes the whole box down at times, and so does a script that kills sshd): that is a verdict, not an error.
 */
export function parseReport(raw: string): FitReport {
  // The first report line: the harness prints it before any of the script's output.
  const at = raw.startsWith(`${REPORT_MARK} `) ? 0 : raw.indexOf(`\n${REPORT_MARK} `) >= 0 ? raw.indexOf(`\n${REPORT_MARK} `) + 1 : -1;
  if (at < 0) return { verdict: 'box_lost', summary: 'The home stopped answering while the script ran, so nothing was measured. Running out of memory is the usual cause.' };
  const end = raw.indexOf('\n', at);
  const line = raw.slice(at, end < 0 ? undefined : end);
  const [base, peak, after, d0, d1, code, secs] = ['base', 'peak', 'after', 'disk0', 'disk1', 'code', 'secs'].map((n) => field(line, n));
  if (base === undefined || peak === undefined || after === undefined || d0 === undefined || d1 === undefined || code === undefined || secs === undefined) {
    return { verdict: 'box_lost', summary: 'The home answered with a report that could not be read, so nothing was measured.' };
  }
  const mark = raw.indexOf(`\n${OUTPUT_MARK}\n`, at);
  const tail = mark < 0 ? '' : raw.slice(mark + OUTPUT_MARK.length + 2);
  const outputTail = Buffer.from(tail, 'utf8').subarray(-OUTPUT_TAIL_BYTES).toString('utf8');
  // A script that ignores the timeout's TERM is KILLed after the 5 s grace and `timeout` reports 137,
  // the same code as an OOM kill; only that path runs to SCRIPT_SECONDS + 5, so the seconds tell them apart.
  const verdict: Verdict =
    code === 0 ? 'fits' : (code === 124 && secs >= SCRIPT_SECONDS) || (code === 137 && secs >= SCRIPT_SECONDS + 5) ? 'timed_out' : code === 137 ? 'killed' : 'script_failed';
  const summary =
    verdict === 'fits'
      ? `The script ended with exit code 0. Memory in use peaked at ${peak} MiB of ${HOME_MEMORY_MIB} and was ${after} MiB ${SETTLE_SECONDS} seconds after it ended.`
      : verdict === 'timed_out'
        ? `The script was stopped at the ${SCRIPT_SECONDS} second limit. Memory in use peaked at ${peak} MiB of ${HOME_MEMORY_MIB}.`
        : verdict === 'killed'
          ? `The script was killed (exit code 137). Memory in use had peaked at ${peak} MiB of ${HOME_MEMORY_MIB}: running out of memory is the usual cause.`
          : `The script ended with exit code ${code}, so the install did not finish. Memory in use peaked at ${peak} MiB of ${HOME_MEMORY_MIB}.`;
  return {
    verdict,
    summary,
    exitCode: code,
    seconds: secs,
    memoryMiB: { limit: HOME_MEMORY_MIB, before: base, peak, after },
    diskMiB: { before: d0, after: d1 },
    outputTail,
  };
}
