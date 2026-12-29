import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crateProblem, MAX_RATTLE_BYTES, MAX_RATTLE_FILES, parseRattle, rattleView, runLine, verdictOf } from './rattle-crate.js';
import { readCrate } from './rattle-dir.js';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const ROOT = { 'src/main.rt': 'fn main() {}' };

function crate(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), 'charter-crate-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('charter-mcp carries the same crate rules and reader, byte for byte', () => {
  for (const f of ['rattle-crate.ts', 'rattle-dir.ts']) {
    assert.equal(readFileSync(at(`../mcp/src/${f}`), 'utf8'), readFileSync(at(`./${f}`), 'utf8'), f);
  }
});

test('crateProblem says what is wrong with a crate, and nothing of a good one', () => {
  assert.equal(crateProblem({ ...ROOT, 'proofs/Lib.antt': '', 'specs/a/B.antt': '', 'lemmas/C.antt': '' }), undefined);
  const cases: [RegExp, unknown][] = [
    [/src\/main\.rt or src\/main\.rs/, { 'src/lib.rt': '' }],
    [/only one of src\/main\.rt and src\/main\.rs/, { ...ROOT, 'src/main.rs': '' }],
    [/BUILD\.bazel is not a file/, { ...ROOT, 'BUILD.bazel': '' }],
    [/src\/a-b\.rt is not a file/, { ...ROOT, 'src/a-b.rt': '' }],
    [/differ only by case/, { ...ROOT, 'src/A.rt': '', 'src/a.rt': '' }],
    [/NUL/, { 'src/main.rt': 'a\0' }],
    [/is not text/, { 'src/main.rt': 5 }],
    [new RegExp(`${MAX_RATTLE_FILES + 1} files; the most is ${MAX_RATTLE_FILES}`), { ...ROOT, ...Object.fromEntries(Array.from({ length: MAX_RATTLE_FILES }, (_, i) => [`src/f${i}.rt`, ''])) }],
    [new RegExp(`the most is ${MAX_RATTLE_BYTES}`), { 'src/main.rt': 'x'.repeat(MAX_RATTLE_BYTES) }],
    [/has no files/, {}],
    [/has no files/, []],
    [/has no files/, null],
  ];
  for (const [says, files] of cases) assert.match(crateProblem(files) ?? 'no problem', says);
});

test('a path in a problem is shown as plain text, cut short', () => {
  const says = crateProblem({ ...ROOT, [`\u001b[31m${'x'.repeat(500)}`]: '' })!;
  assert.ok(!says.includes('\u001b') && says.length < 400, says);
});

test('readCrate takes only code and proofs from their own folders, and names what it left out', () => {
  const dir = crate({
    ...ROOT, 'src/deep/mod.rs': 'm', 'proofs/Lib.antt': 'p', 'specs/S.antt': 's', 'lemmas/L.antt': 'l',
    'BUILD.bazel': 'b', 'README.md': 'r', '.git/config': 'g', 'target/x.rt': 't', 'src/notes.txt': 'n', 'src/.DS_Store': 'd',
  });
  const r = readCrate(dir);
  assert.deepEqual(r.files, { 'lemmas/L.antt': 'l', 'proofs/Lib.antt': 'p', 'specs/S.antt': 's', 'src/deep/mod.rs': 'm', 'src/main.rt': 'fn main() {}' });
  // Hidden files are nobody's crate and are not worth a word.
  assert.deepEqual(r.skipped, ['BUILD.bazel', 'README.md', 'src/notes.txt', 'target']);
});

test('readCrate refuses a folder that would not build as sent, and says why', () => {
  const outside = crate({ 'secret.rt': 'secret' });
  const linked = crate(ROOT);
  symlinkSync(join(outside, 'secret.rt'), join(linked, 'src/secret.rt'));
  const linkedFolder = crate(ROOT);
  symlinkSync(outside, join(linkedFolder, 'specs'));
  const cases: [RegExp, string][] = [
    [/no folder/, join(outside, 'missing')],
    [/is not a folder/, join(outside, 'secret.rt')],
    [/src\/main\.rt or src\/main\.rs/, outside],
    // A code file under a name the job refuses is said, not dropped: the build would fail without it, after payment.
    [/src\/my-mod\.rt is not a file/, crate({ ...ROOT, 'src/my-mod.rt': '' })],
    [/proofs\/x\.rt is not a file/, crate({ ...ROOT, 'proofs/x.rt': '' })],
    [/src\/secret\.rt is a symlink/, linked],
    [/specs is a symlink/, linkedFolder],
    [/not UTF-8/, crate({ 'src/main.rt': Buffer.from([0xff, 0xfe]) })],
    [/the most is/, crate({ 'src/main.rt': 'x'.repeat(MAX_RATTLE_BYTES + 1) })],
  ];
  for (const [says, dir] of cases) assert.throws(() => readCrate(dir), says);
});

test('readCrate keeps a byte order mark, so the host gets the file as it is', () => {
  assert.equal(readCrate(crate({ 'src/main.rt': '\ufefffn main() {}' })).files['src/main.rt'], '\ufefffn main() {}');
});

test('examples/rattle-two is the crate deploy/rattle/check.sh proves, so it is known to prove', () => {
  const { files, skipped } = readCrate(at('../examples/rattle-two'));
  assert.deepEqual(Object.keys(files), ['proofs/Lib.antt', 'src/main.rt']);
  assert.deepEqual(skipped, ['LICENSE', 'README.md']);
  const sh = readFileSync(at('../deploy/rattle/check.sh'), 'utf8');
  assert.ok(sh.includes(`"${files['src/main.rt']!.replace('result ≡ 2', 'result ≡ $2')}" "${files['proofs/Lib.antt']}"`), 'the same two files as in check.sh');
});

const RESULT = {
  kind: 'rattle', prove: true, status: 'proved', built: true, proved: true, exitCode: 0, signal: null, timedOut: false, seconds: 7.2,
  axioms: [], log: 'theorem ok\n', logTruncated: false, program: 'f0VMRg==', programBytes: 4,
  run: { exitCode: 0, signal: null, timedOut: false, stdout: 'hi\n', stderr: '', stdoutTruncated: false, stderrTruncated: false },
};
const parsed = (over: Record<string, unknown> = {}) => parseRattle({ ...RESULT, ...over })!;

test('parseRattle reads a job result and refuses any other shape', () => {
  assert.equal(parsed().run?.stdout, 'hi\n');
  assert.equal(parsed({ run: null }).run, undefined);
  assert.deepEqual(parsed({ run: { error: 'exec format error' } }).run, { error: 'exec format error' });
  for (const bad of [null, 'x', { kind: 'python' }, { ...RESULT, log: 5 }, { ...RESULT, status: 'verified' }]) assert.equal(parseRattle(bad), undefined);
});

test('verdictOf says what Rattle reported, and calls nothing proved unless every field agrees', () => {
  assert.match(verdictOf(parsed()), /^Rattle reported: proved\b/);
  const failed = { status: 'failed', built: false, proved: false, exitCode: 1, axioms: null, program: null, run: null };
  assert.match(verdictOf(parsed(failed)), /^Rattle reported: not proved\b/);
  assert.match(verdictOf(parsed({ ...failed, prove: false })), /^Rattle reported: not built\b/);
  assert.match(verdictOf(parsed({ ...failed, status: 'timed_out', timedOut: true })), /no verdict/);
  assert.match(verdictOf(parsed({ prove: false, status: 'built', proved: false })), /built the crate without a proof/);
  assert.match(verdictOf(parsed({ status: 'built', proved: false })), /no proof/);
  for (const lie of [{ proved: false }, { prove: false }, { built: false }, { status: 'built' }]) {
    assert.doesNotMatch(verdictOf(parsed(lie)), /reported: proved/, JSON.stringify(lie));
  }
});

test('no verdict claims more than Rattle\'s word', () => {
  for (const status of ['proved', 'built', 'failed', 'timed_out']) {
    for (const prove of [true, false]) {
      for (const ok of [true, false]) assert.doesNotMatch(verdictOf(parsed({ status, prove, proved: ok, built: ok })), /verified|certified|secure|—/i);
    }
  }
});

test('runLine says how the program ended', () => {
  const run = (over: object) => parsed({ run: { ...RESULT.run, ...over } });
  assert.equal(runLine(run({})), 'the program exited with code 0');
  assert.equal(runLine(run({ exitCode: 3 })), 'the program exited with code 3');
  assert.equal(runLine(run({ exitCode: null, signal: 'SIGSEGV' })), 'the program was stopped by SIGSEGV');
  assert.equal(runLine(run({ exitCode: null, signal: 'SIGKILL', timedOut: true })), 'the program was stopped at its time limit');
  assert.equal(runLine(parsed({ run: { error: 'no' } })), 'the program could not be started: no');
  assert.equal(runLine(parsed({ run: null })), 'the program was not run');
});

test('rattleView leaves the program out, leads with the verdict, and keeps both ends of a long log', () => {
  const log = `first error\n${'x'.repeat(1000)}\nlast goal`;
  const v = rattleView({ ...RESULT, log }, 100)!;
  assert.equal(Object.keys(v)[0], 'reported');
  assert.ok(!JSON.stringify(v).includes(RESULT.program));
  assert.match(String(v.program), /4 bytes/);
  assert.match(String(v.log), /^first error/);
  assert.match(String(v.log), /last goal$/);
  assert.match(String(v.log), /\[cut: \d+ characters\]/);
  assert.equal((v.run as { stdout: string }).stdout, 'hi\n');
  assert.equal(rattleView({ kind: 'python' }, 100), undefined);
});

test('rattleView caps host-sent axioms at maxText without cutting mid-axiom', () => {
  const axioms = ['axiom one', 'axiom two', 'axiom three', 'axiom four'];
  const v = rattleView({ ...RESULT, axioms }, 20)!;
  assert.deepEqual(v.axioms, ['axiom one', 'axiom two', '[cut: 2 more axioms; 21 characters]']);
  const huge = 'a'.repeat(500);
  assert.deepEqual(rattleView({ ...RESULT, axioms: [huge] }, 100)!.axioms, ['[cut: 1 more axiom; 500 characters]']);
  const blanks = Array.from({ length: 50 }, () => '');
  const shown = rattleView({ ...RESULT, axioms: blanks }, 10)!.axioms as string[];
  assert.equal(shown.length, 11);
  assert.equal(shown[10], '[cut: 40 more axioms; 0 characters]');
  assert.deepEqual(rattleView({ ...RESULT, axioms: ['a', 'b'] }, 10)!.axioms, ['a', 'b']);
  assert.equal(rattleView({ ...RESULT, axioms: null }, 10)!.axioms, null);
});

test('rattleView caps host-sent run.signal and run.error in both run and ended', () => {
  const longSignal = `SIG_${'X'.repeat(500)}_END`;
  const vSig = rattleView({ ...RESULT, run: { ...RESULT.run, exitCode: null, signal: longSignal } }, 100)!;
  const cutSignal = (vSig.run as { signal: string }).signal;
  assert.match(cutSignal, /^SIG_/);
  assert.match(cutSignal, /_END$/);
  assert.match(cutSignal, /\[cut: \d+ characters\]/);
  assert.equal(vSig.ended, `the program was stopped by ${cutSignal}`);
  const longErr = `exec_${'E'.repeat(500)}_fail`;
  const vErr = rattleView({ ...RESULT, run: { error: longErr } }, 100)!;
  const cutErr = (vErr.run as { error: string }).error;
  assert.match(cutErr, /\[cut: \d+ characters\]/);
  assert.equal(vErr.ended, `the program could not be started: ${cutErr}`);
});
