/**
 * A Rattle crate as a job takes it, and what the job's result says in words. No disk and no network, so the door, both
 * command lines and the storefront share it. src/rattle-crate.ts and mcp/src/rattle-crate.ts are the same file, since
 * charter-mcp is its own package; a test keeps them equal.
 */

/** Most files a Rattle crate may have, and the largest crate, as the JSON the job is handed. */
export const MAX_RATTLE_FILES = 64;
export const MAX_RATTLE_BYTES = 64 * 1024;

/**
 * A file a renter may send in a Rattle crate: code under src/, and AnTT under specs/, proofs/ or lemmas/. Never a
 * build file: Rattle does not defend against a hostile one, so the job writes its own.
 */
const RATTLE_PATH = /^(?:src\/(?:[A-Za-z0-9_]+\/){0,6}[A-Za-z0-9_]+\.(?:rt|rs)|(?:specs|proofs|lemmas)\/(?:[A-Za-z0-9_]+\/){0,6}[A-Za-z0-9_]+\.antt)$/;
const ROOTS = ['src/main.rt', 'src/main.rs'];

const bytes = (s: string): number => new TextEncoder().encode(s).length;
/** A path as it may be shown: plain characters, cut short. */
const shown = (path: string): string => path.slice(0, 200).replace(/[^\x20-\x7e]/g, '?');

/** Why the job would refuse these files (a path to its text), or undefined when it takes them. */
export function crateProblem(files: unknown): string | undefined {
  const entries = typeof files === 'object' && files !== null && !Array.isArray(files) ? Object.entries(files as Record<string, unknown>) : [];
  if (entries.length === 0) return 'the crate has no files';
  if (entries.length > MAX_RATTLE_FILES) return `the crate has ${entries.length} files; the most is ${MAX_RATTLE_FILES}`;
  for (const [path, text] of entries) {
    if (!RATTLE_PATH.test(path)) {
      return `${shown(path)} is not a file a Rattle job takes: code is src/*.rt or src/*.rs, proofs are *.antt under specs/, proofs/ or lemmas/, and names are letters, digits and _, at most six folders deep`;
    }
    if (typeof text !== 'string') return `${path} is not text`;
    if (text.includes('\0')) return `${path} has a NUL in it`;
  }
  // A disk that ignores case would fold two such names into one file.
  if (new Set(entries.map(([p]) => p.toLowerCase())).size !== entries.length) return 'two files have names that differ only by case';
  const roots = entries.filter(([p]) => ROOTS.includes(p)).length;
  if (roots === 0) return 'the crate needs one root: src/main.rt or src/main.rs';
  if (roots > 1) return 'the crate may have only one of src/main.rt and src/main.rs';
  const size = bytes(JSON.stringify(files));
  if (size > MAX_RATTLE_BYTES) return `the crate is ${size} bytes as JSON; the most is ${MAX_RATTLE_BYTES}`;
  return undefined;
}

/** What the job hands back (jobs/rattle/run.py). The host sent it, so it is read field by field. */
export interface RattleResult {
  status: 'proved' | 'built' | 'failed' | 'timed_out';
  /** Whether a proof was asked for. */
  prove: boolean;
  built: boolean;
  proved: boolean;
  seconds: number;
  /** What the build printed: Rattle's own message. */
  log: string;
  logTruncated: boolean;
  axioms: string[] | undefined;
  programBytes: number | undefined;
  run?: RattleRun | { error: string };
}

export interface RattleRun {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

const STATUSES = ['proved', 'built', 'failed', 'timed_out'] as const;

function parseRun(v: unknown): RattleRun | { error: string } | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.error === 'string') return { error: r.error };
  if (typeof r.stdout !== 'string' || typeof r.stderr !== 'string') return undefined;
  return {
    exitCode: Number.isInteger(r.exitCode) ? (r.exitCode as number) : null,
    signal: typeof r.signal === 'string' ? r.signal : null,
    timedOut: r.timedOut === true,
    stdout: r.stdout,
    stderr: r.stderr,
    stdoutTruncated: r.stdoutTruncated === true,
    stderrTruncated: r.stderrTruncated === true,
  };
}

/** Whole axioms up to max characters in total; the rest are counted rather than cut mid-axiom. */
function capAxioms(axioms: string[], max: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < axioms.length; i++) {
    const a = axioms[i]!;
    const cost = a.length || 1;
    if (used + cost > max) {
      let restChars = 0;
      for (let j = i; j < axioms.length; j++) restChars += axioms[j]!.length;
      const rest = axioms.length - i;
      kept.push(`[cut: ${rest} more ${rest === 1 ? 'axiom' : 'axioms'}; ${restChars} characters]`);
      return kept;
    }
    kept.push(a);
    used += cost;
  }
  return kept;
}

/** A Rattle job's result, or undefined for anything else. */
export function parseRattle(v: unknown): RattleResult | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const r = v as Record<string, unknown>;
  const status = STATUSES.find((s) => s === r.status);
  if (r.kind !== 'rattle' || status === undefined || typeof r.log !== 'string') return undefined;
  const run = parseRun(r.run);
  return {
    status,
    prove: r.prove === true,
    built: r.built === true,
    proved: r.proved === true,
    seconds: typeof r.seconds === 'number' && Number.isFinite(r.seconds) ? r.seconds : 0,
    log: r.log,
    logTruncated: r.logTruncated === true,
    axioms: Array.isArray(r.axioms) ? r.axioms.filter((a): a is string => typeof a === 'string') : undefined,
    programBytes: typeof r.programBytes === 'number' ? r.programBytes : undefined,
    ...(run ? { run } : {}),
  };
}

/** One line: what Rattle reported about the crate. Its word and not Charter's, so the line always says whose it is. */
export function verdictOf(r: RattleResult): string {
  if (r.status === 'timed_out') return 'Rattle gave no verdict: the build was stopped at its time limit';
  if (r.status === 'proved' && r.prove && r.proved && r.built) return 'Rattle reported: proved';
  if (r.status === 'failed' || !r.built) return r.prove ? 'Rattle reported: not proved. Its message says why' : 'Rattle reported: not built. Its message says why';
  if (!r.prove) return 'Rattle built the crate without a proof, as asked';
  return 'Rattle built the crate but reported no proof';
}

/** One line: how the built program ended. */
export function runLine(r: RattleResult): string {
  if (!r.run) return 'the program was not run';
  if ('error' in r.run) return `the program could not be started: ${r.run.error}`;
  if (r.run.timedOut) return 'the program was stopped at its time limit';
  if (r.run.exitCode !== null) return `the program exited with code ${r.run.exitCode}`;
  return `the program was stopped by ${r.run.signal ?? 'a signal'}`;
}

/** Both ends of a long text: a build says what broke first at the top, and the goal it could not close at the bottom. */
function ends(s: string, max: number): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n[cut: ${s.length - 2 * half} characters]\n${s.slice(-half)}`;
}

/** A Rattle job's result for an agent to read: the verdict first, and the program named but not repeated. Undefined for any other result. */
export function rattleView(v: unknown, maxText: number): Record<string, unknown> | undefined {
  const r = parseRattle(v);
  if (!r) return undefined;
  const { log, programBytes, run, axioms, ...rest } = r;
  const cutRun =
    run === undefined
      ? undefined
      : 'error' in run
        ? { error: ends(run.error, maxText) }
        : {
            ...run,
            signal: run.signal === null ? null : ends(run.signal, maxText),
            stdout: ends(run.stdout, maxText),
            stderr: ends(run.stderr, maxText),
          };
  return {
    reported: verdictOf(r),
    kind: 'rattle',
    ...rest,
    axioms: axioms === undefined ? null : capAxioms(axioms, maxText),
    log: ends(log, maxText),
    program: programBytes === undefined ? 'none' : `${programBytes} bytes, x86-64 Linux (not returned here; it is base64 in the raw output parts)`,
    ended: runLine({ ...r, run: cutRun }),
    run: cutRun ?? null,
  };
}
