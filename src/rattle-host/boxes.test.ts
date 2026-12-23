// The boxes of the host in Rattle, against those of src/host/runner.ts, and its calls to Docker, against a stand-in. inspect.test.ts and
// docker.test.ts do the same with a real Docker.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreRunsHere, seeded } from '../door/test-core.js';
import type { Exec } from '../exec.js';
import type { HomeRecord } from '../host/homes.js';
import { RunnerError } from '../host/runner.js';
import { homeIdOf, homeJob, normalizeSshKeys } from '../jobs.js';
import type { JobSpec } from '../types.js';
import { askHost } from './ask.js';
import { BOX_ENV, bodyOf, leaseOf, specQuestion, theirRunner, type Env } from './boxes.js';
import { callDocker, fakeDocker, noContainer, nothingLeft, VERSION, type Reply, type Said } from './fake-docker.js';
import { KEYS, pick } from './leases.js';
import { ENV, startProgram } from './programs.js';

const skip = coreRunsHere();
const ID = '0123456789abcdef'.repeat(2);
const NAME = `charter-${ID}`;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'charter-boxes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const homeOf = (keys: string[], over: Partial<HomeRecord> = {}): HomeRecord => ({ homeId: homeIdOf(keys), port: 22_007, createdAt: 1, paidOnce: true, ...over });

/** What the other host gives docker for this job, or the code that it refuses it with. */
async function theirs(env: Env, id: string, job: JobSpec, home?: HomeRecord, hasWeb = false): Promise<{ code: string } | { argvs: string[][] }> {
  const argvs: string[][] = [];
  const exec: Exec = async (args) => { argvs.push(args); return { code: 0, stdout: '', stderr: '' }; };
  try {
    await theirRunner(env, exec, home, hasWeb).create(id, job);
    return { argvs };
  } catch (e) {
    assert.ok(e instanceof RunnerError, String(e));
    return { code: e.code };
  }
}

/** Our body without what `docker create` says besides, which has no flag. */
function plain(text: string): object {
  const { AttachStdout, AttachStderr, HostConfig, ...top } = JSON.parse(text) as Record<string, unknown>;
  assert.deepEqual([AttachStdout, AttachStderr], [true, true]);
  return { ...top, HostConfig: Object.fromEntries(Object.entries(HostConfig as object).filter(([, v]) => v !== null && !(Array.isArray(v) && v.length === 0))) };
}

// ---- What a box is given

test('each kind of box is asked for as the other host asks, with its texts in order and byte for byte', { skip }, async (t) => {
  const env = { ...BOX_ENV, CHARTER_DATA_DIR: folder(t) };
  const odd = 'a="b" \'c\' \\ \n\t = é 日本 😀 $HOME `x` %s\r\n';
  const root = homeOf(KEYS[0]!, { layout: 2, sys: ['charter-rattle-home', 'charter-home'] });
  const cases: Array<[string, Env, JobSpec, HomeRecord?, boolean?]> = [
    ['fetch', env, { image: 'charter-job-fetch', args: { URLS: odd } }],
    ['python', env, { image: 'charter-job-python', args: { SCRIPT: odd } }],
    ['rattle', env, { image: 'charter-job-rattle', args: { PROVE: '1', FILES: `{"a":${JSON.stringify(odd)}}` } }],
    ['home', env, homeJob(KEYS[0]!), homeOf(KEYS[0]!)],
    ['web', env, homeJob(KEYS[0]!), homeOf(KEYS[0]!), true],
    ['root', env, homeJob(KEYS[0]!), root],
    ['another image', env, homeJob(KEYS[0]!, 'charter-rattle-home'), root, true],
    ['an empty text', env, { image: 'charter-job-python', args: { SCRIPT: '' } }],
    ['no texts', env, { image: 'charter-job-rattle', args: {} }],
    ['an image that no profile names', { ...env, CHARTER_ALLOW_IMAGES: 'mine/image:1', CHARTER_RATTLE: '', CHARTER_MAX_HOMES: '0' }, { image: 'mine/image:1', args: { URLS: 'x' } }],
    ['no proxy', Object.fromEntries(Object.entries(env).filter(([name]) => !['CHARTER_PROXY', 'CHARTER_JOB_DNS'].includes(name))), { image: 'charter-job-fetch', args: { URLS: 'x' } }],
    ['no DNS', { ...env, CHARTER_JOB_DNS: '' }, { image: 'charter-job-fetch', args: { URLS: 'x' } }],
    ['no runtime', { ...env, CHARTER_RUNTIME: '' }, homeJob(KEYS[0]!), homeOf(KEYS[0]!)],
    ['folders with slashes at the end', { ...env, CHARTER_DATA_DIR: `${env.CHARTER_DATA_DIR}//`, CHARTER_HOME_DIR: '/srv/homes//' }, homeJob(KEYS[0]!), homeOf(KEYS[0]!)],
    ['the same for a job', { ...env, CHARTER_DATA_DIR: `${env.CHARTER_DATA_DIR}//` }, { image: 'charter-job-python', args: { SCRIPT: 'x' } }],
  ];
  const got = await askHost(cases.map(([, e, job, home, web]) => specQuestion(e, ID, job, home, web)));
  for (const [i, [name, e, job, home, web]] of cases.entries()) {
    const their = await theirs(e, ID, job, home, web);
    assert.ok('argvs' in their && their.argvs.length === 1, name);
    assert.ok(got[i]!.ok, `${name}: ${got[i]!.bytes}`);
    assert.deepEqual(plain(got[i]!.bytes.toString()), bodyOf(their.argvs[0]!), name);
  }
});

test('the checks of a job give the same code, in the same order', { skip }, async (t) => {
  const env = { ...BOX_ENV, CHARTER_DATA_DIR: folder(t) };
  const python = (args: Record<string, string>): JobSpec => ({ image: 'charter-job-python', args });
  const key = KEYS[0]![0]!;
  const cases: Array<[string, string, JobSpec, HomeRecord?, string?]> = [
    ['image_not_allowed', ID, { image: 'charter-hermes', args: { SSH_KEYS: key } }],
    ['image_not_allowed', 'x', { image: 'alpine', args: {} }],
    ['bad_input', '../x', python({ PATH: 'x' })],
    ['bad_input', `${ID}\n`, python({ SCRIPT: 'x' })],
    ['bad_input', '../../../../../../../../../../etc', python({ SCRIPT: 'x' })],
    ['arg_not_allowed', ID, python({ PATH: 'x' })],
    ['arg_not_allowed', ID, python({ '': 'x' })],
    ['arg_not_allowed', ID, python({ 'SCRIPT=x': 'x' })],
    ['arg_not_allowed', ID, python({ CHARTER_WALL_SECONDS: '1' })],
    ['arg_not_allowed', ID, python({ SCRIPT: 'x', WEB: '0' })],
    ['arg_not_allowed', ID, python({ PATH: 'x', SCRIPT: 'a\0' })],
    ['bad_input', ID, python({ SCRIPT: 'a\0', PATH: 'x' })],
    ['bad_input', ID, python({ SCRIPT: 'é'.repeat(4_097) })],
    ['bad_input', ID, { image: 'charter-job-fetch', args: { URLS: 'x'.repeat(16_385) } }],
    ['bad_input', ID, { image: 'charter-job-rattle', args: { FILES: 'x'.repeat(65_537) } }],
    ['bad_input', ID, { image: 'charter-home', args: { SSH_KEYS: `${key} ${'x'.repeat(9_216)}` } }, homeOf(KEYS[0]!)],
    ['arg_not_allowed', ID, { image: 'charter-home', args: { SSH_KEYS: key, WEB: '1' } }, homeOf(KEYS[0]!)],
    ['bad_input', ID, { image: 'charter-home', args: { SSH_KEYS: key } }],
    ['bad_input', ID, { image: 'charter-home', args: {} }, homeOf(KEYS[0]!)],
    ['bad_input', ID, { image: 'charter-home', args: { SSH_KEYS: 'x' } }, homeOf(KEYS[0]!)],
    // At the limits, and what the door says to the host and not to the box.
    ['', ID, python({ SCRIPT: 'é'.repeat(4_096) })],
    ['', ID, { image: 'charter-job-fetch', args: { URLS: 'x'.repeat(16_384) } }],
    ['', ID, { image: 'charter-job-rattle', args: { FILES: 'x'.repeat(65_536) } }],
    ['', ID, { image: 'charter-home', args: { WEB: 'static', SSH_KEYS: key } }, homeOf(KEYS[0]!)],
  ];
  const got = await askHost(cases.map(([, id, job, home]) => specQuestion(env, id, job, home)));
  for (const [i, [code, id, job, home]] of cases.entries()) {
    const why = `${i}: ${JSON.stringify(job).slice(0, 90)}`;
    const their = await theirs(env, id, job, home);
    assert.equal('code' in their ? their.code : '', code, why);
    // A lease with an id of another form is not read at all (rattle/README.md), so it reaches no box.
    if (id !== ID) assert.match(got[i]!.bytes.toString(), /\bid\b/, why);
    else assert.equal(got[i]!.ok ? '' : got[i]!.bytes.toString(), code, why);
  }
  // No homes in the settings, and yet a home image.
  const jobsOnly = { ...ENV, CHARTER_DATA_DIR: env.CHARTER_DATA_DIR! };
  const [none] = await askHost([specQuestion(jobsOnly, ID, homeJob(KEYS[0]!), homeOf(KEYS[0]!))]);
  assert.equal(none!.bytes.toString(), 'image_not_allowed');
});

test('5,000 random jobs and settings: the same box, or the same code', { skip }, async (t) => {
  const random = seeded(20261223);
  const dir = folder(t);
  const some = (n: number): string => Array.from({ length: random(n) }, () => pick(random, ['a', '"', "'", '\n', '=', '\\', 'é', '😀', ' ', '$', '\u0000'.repeat(random(40) ? 0 : 1), '\u007f', '\ufeff'])).join('');
  const line = (): string => {
    const [kind, key] = pick(random, KEYS)[0]!.split(' ') as [string, string];
    return pick(random, [
      `${kind} ${key}`, `${kind} ${key} a@b`, `  ${kind} ${key}\r`, `\ufeff${kind} ${key}\u00a0`, `\u0085${kind} ${key}`, `${kind}  ${key}`, `${kind} ${key} é`, `${kind} ${key}=`, `${kind} ${key}===`, `${kind} =`, `${kind} ${key}  `,
      `ssh-rsa ${key}`, `ssh-dss ${key}`, `${kind} ${key}\t`, `${kind}\t${key}`, `${kind} ${key} ${'x'.repeat(1024 - kind.length - key.length - 2 + random(2))}`, '', 'ecdsa-sha2-nistp521 AA==', `${kind} ${key} a\u007f`,
    ]);
  };
  const cases = Array.from({ length: 5_000 }, () => {
    const image = pick(random, ['charter-job-fetch', 'charter-job-python', 'charter-job-rattle', 'charter-home', 'charter-home', 'charter-rattle-home', 'alpine']);
    const isHome = /home/.test(image);
    const args: Record<string, string> = {};
    const own = { 'charter-job-fetch': ['URLS'], 'charter-job-python': ['SCRIPT'], 'charter-job-rattle': ['PROVE', 'FILES'] }[image] ?? [];
    for (const name of own) if (random(8)) args[name] = some(60);
    if (isHome) args.SSH_KEYS = Array.from({ length: random(20) ? 1 + random(3) : 7 + random(3) }, line).join('\n');
    if (random(6) === 0) args[pick(random, ['WEB', 'URLS', 'A B', 'é'])] = pick(random, ['0', 'static', '1', 'x']);
    const keys = normalizeSshKeys((args.SSH_KEYS ?? '').split('\n'), { checkBlob: false });
    const home = isHome && random(20) ? homeOf(keys ?? KEYS[0]!, { port: 22_000 + random(100), ...(random(2) ? { layout: 2 as const, sys: [image] } : {}) }) : undefined;
    const env: Env = {
      ...BOX_ENV, CHARTER_DATA_DIR: dir, CHARTER_CPU: String(1 + random(8)), CHARTER_MEMORY_MIB: String(1024 + random(8000)), CHARTER_JOB_CPU: String(1 + random(4)),
      CHARTER_HOME_SOCKS_PORT: String(1 + random(65_535)), CHARTER_HOME_HTTP_PORT: String(1 + random(65_535)), CHARTER_HOME_DIR: pick(random, ['/srv/h', '/srv/h/', 'h']), CHARTER_HOME_NETWORK: pick(random, ['net', 'charter-home']),
      CHARTER_PROXY: `${pick(random, ['http', 'https', 'socks5', 'socks5h'])}://${pick(random, ['127.0.0.1', 'localhost', '10.0.0.1', 'a.example', 'localhost.example'])}${pick(random, ['', ':80', ':443', ':9150'])}${pick(random, ['', '/'])}`,
    };
    return { env, job: { image, args }, home, hasWeb: random(2) === 0 };
  });
  const got = await askHost(cases.map(({ env, job, home, hasWeb }) => specQuestion(env, ID, job, home, hasWeb)));
  const counts: Record<string, number> = {};
  for (const [i, { env, job, home, hasWeb }] of cases.entries()) {
    const their = await theirs(env, ID, job, home, hasWeb);
    const why = JSON.stringify({ env, job, home, got: got[i]!.bytes.toString() });
    const said = 'code' in their ? their.code : job.image;
    counts[said] = (counts[said] ?? 0) + 1;
    if ('code' in their) assert.deepEqual([got[i]!.ok, got[i]!.bytes.toString()], [false, their.code], why);
    else {
      assert.ok(got[i]!.ok, why);
      assert.deepEqual(plain(got[i]!.bytes.toString()), bodyOf(their.argvs[0]!), why);
    }
  }
  for (const name of ['charter-job-fetch', 'charter-job-python', 'charter-job-rattle', 'charter-home', 'charter-rattle-home', 'image_not_allowed', 'arg_not_allowed', 'bad_input']) assert.ok(counts[name]! > 100, JSON.stringify(counts));
});

test('a root home: the copy of the system folders comes first, and gVisor is needed for the box too', { skip }, async (t) => {
  const env = { ...BOX_ENV, CHARTER_DATA_DIR: folder(t) };
  const fresh = homeOf(KEYS[0]!, { layout: 2, sys: ['charter-rattle-home'] });
  const their = await theirs(env, ID, homeJob(KEYS[0]!), fresh);
  assert.ok('argvs' in their && their.argvs.length === 2 && their.argvs[0]![0] === 'run');
  const [seed, unseeded, noGvisor, badHome, badImage] = await askHost([
    { op: 'Q', bytes: Buffer.from(JSON.stringify([fresh.homeId, 'charter-home'])) },
    specQuestion(env, ID, homeJob(KEYS[0]!), fresh),
    specQuestion({ ...env, CHARTER_RUNTIME: '' }, ID, homeJob(KEYS[0]!), { ...fresh, sys: ['charter-home'] }),
    { op: 'Q', bytes: Buffer.from(JSON.stringify(['../x', 'charter-home'])) },
    { op: 'Q', bytes: Buffer.from(JSON.stringify([fresh.homeId, 'charter-job-python'])) },
  ]);
  // The log is said here, since what the copy wrote is read from it.
  const wanted = bodyOf(their.argvs[0]!) as { HostConfig: object };
  assert.deepEqual(plain(seed!.bytes.toString()), { ...wanted, HostConfig: { ...wanted.HostConfig, LogConfig: { Type: 'json-file' } } });
  // DIFFERENT: the other host copies inside `create`, and starts a root home that it has with any runtime.
  assert.deepEqual([unseeded!.bytes.toString(), noGvisor!.bytes.toString()], ['boot_failed', 'boot_failed']);
  assert.ok('argvs' in await theirs({ ...env, CHARTER_RUNTIME: '' }, ID, homeJob(KEYS[0]!), { ...fresh, sys: ['charter-home'] }));
  assert.deepEqual([badHome!.bytes.toString(), badImage!.bytes.toString()], ['bad_input', 'image_not_allowed']);
});

// ---- What a job left

test('the output of a job: the same bytes, or refused by both', { skip }, async (t) => {
  const dir = folder(t);
  const LIMIT = 8 * 1024 * 1024;
  const kinds: Record<string, (file: string, folder: string) => void> = {
    bytes: (file) => writeFileSync(file, Buffer.from(Array.from({ length: 20_000 }, (_, i) => i % 256))),
    empty: (file) => writeFileSync(file, ''),
    full: (file) => { writeFileSync(file, 'x'); truncateSync(file, LIMIT); },
    over: (file) => { writeFileSync(file, 'x'); truncateSync(file, LIMIT + 1); },
    huge: (file) => { writeFileSync(file, 'x'); truncateSync(file, 2 ** 40); },
    missing: () => {},
    link: (file, at) => { writeFileSync(join(at, 'real'), 'x'); symlinkSync('real', file); },
    dangling: (file) => symlinkSync('/there/is/none', file),
    folder: (file) => mkdirSync(file),
    pipe: (file) => { execFileSync('mkfifo', [file]); },
    device: (file) => symlinkSync('/dev/zero', file),
  };
  const ids = Object.keys(kinds).map((name, i) => {
    const id = i.toString(16).padStart(32, '0');
    mkdirSync(join(dir, 'out', id), { recursive: true });
    kinds[name]!(join(dir, 'out', id, 'result.json'), join(dir, 'out', id));
    return { name, id };
  });
  const got = await askHost([...ids.map(({ id }) => ({ op: 'O', bytes: Buffer.from(JSON.stringify([dir, id])) })), { op: 'O', bytes: Buffer.from(JSON.stringify([dir, '../out'])) }]);
  assert.equal(got.at(-1)!.bytes.toString(), 'bad_input');
  const runner = theirRunner({ ...BOX_ENV, CHARTER_DATA_DIR: dir }, async () => { throw new Error('no docker'); });
  for (const [i, { name, id }] of ids.entries()) {
    const their = await runner.output(id).catch((e: unknown) => e);
    const our = got[i]!;
    if (Buffer.isBuffer(their)) {
      assert.ok(['bytes', 'empty', 'full'].includes(name), name);
      assert.ok(our.ok && Buffer.from(JSON.parse(our.bytes.toString()) as string, 'base64').equals(their), name);
      continue;
    }
    // DIFFERENT: for a file that is not there the other host passes on the error of the file, and every caller takes any error the same way.
    if (name === 'missing') assert.equal((their as NodeJS.ErrnoException).code, 'ENOENT');
    else assert.equal((their as RunnerError).code, 'bad_output', name);
    assert.deepEqual([our.ok, our.bytes.toString()], [false, 'bad_output'], name);
  }
});

// ---- Calls to Docker

const SPEC = { Image: 'x' };
/** Every call, with the name of a thing that is not there, as far as Docker can say so. */
const CALLS: Record<string, unknown[]> = {
  create: ['create', NAME, SPEC], start: ['start', NAME], wait: ['wait', NAME, 3_000], remove: ['remove', NAME], running: ['running', NAME], ready: ['ready'],
  runOnce: ['runOnce', NAME, SPEC, 3_000], copyOut: ['copyOut', NAME, '/a', 1_000, 3_000],
  volumeMake: ['volumeMake', NAME, '/dev/loop7'], volumeDevice: ['volumeDevice', NAME], volumeRemove: ['volumeRemove', NAME],
};
const bad = (it: Said): string => ('bad' in it ? it.bad : `ok ${JSON.stringify(it.ok)}`);

test('Docker that is gone, fails or talks nonsense is Unavailable, and never Missing', { skip }, async (t) => {
  const names = Object.keys(CALLS);
  const replies: Record<string, Reply> = {
    '500': { status: 500, json: { message: 'boom' } },
    '500 in the words of a 404': { status: 500, json: { message: `No such container: ${NAME}` } },
    '503 with no JSON': { status: 503, bytes: Buffer.from('<html>') },
    'closed at once': { text: '' },
    'no HTTP': { text: 'hello\r\n\r\n' },
    'cut short': { text: 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"State"' },
    'a redirect': { status: 301, json: { message: `No such container: ${NAME}` } },
  };
  for (const [what, reply] of Object.entries(replies)) {
    const { socket } = await fakeDocker(t, () => reply);
    const got = await callDocker(socket, Object.values(CALLS));
    assert.deepEqual(got.map(bad), names.map(() => 'Unavailable'), `${what}: ${JSON.stringify(got)}`);
  }
  const { socket, stop } = await fakeDocker(t, () => VERSION);
  stop();
  assert.deepEqual((await callDocker(socket, Object.values(CALLS))).map(bad), names.map(() => 'Unavailable'));
  // 200 with something else in it, for the calls that read their answer.
  for (const json of [{}, [], { State: {} }, { State: { Running: 'false' } }, null]) {
    const it = await fakeDocker(t, () => ({ status: 200, json }));
    const got = await callDocker(it.socket, [CALLS.running!, CALLS.wait!, CALLS.volumeDevice!, CALLS.ready!]);
    assert.deepEqual(got.map(bad), Array(4).fill('Unavailable'), JSON.stringify(json));
  }
});

test("only Docker's own 404 for this very container is Missing", { skip }, async (t) => {
  const others = ['page not found', '', 'No such container', `No such container: ${NAME}0`, 'No such container: x', `No such image: ${NAME}`, `x No such container: ${NAME}`, 'client version 1.45 is too new. Maximum supported API version is 1.44'];
  for (const message of others) {
    const { socket } = await fakeDocker(t, () => ({ status: 404, json: { message } }));
    const got = await callDocker(socket, Object.values(CALLS));
    const kinds = Object.fromEntries(Object.keys(CALLS).map((name, i) => [name, bad(got[i]!)]));
    assert.ok(!Object.values(kinds).includes('Missing'), JSON.stringify([message, kinds]));
    assert.equal(kinds.running, 'Unavailable', message);
    // `remove` takes no such answer for done either.
    assert.equal(kinds.remove, 'Refused', message);
  }
  const page = await fakeDocker(t, () => ({ status: 404, bytes: Buffer.from('404 page not found\n') }));
  assert.equal(bad((await callDocker(page.socket, [CALLS.running!]))[0]!), 'Unavailable');

  const gone = await fakeDocker(t, ({ path }) => (path.includes('/volumes/') ? { status: 404, json: { message: `get ${NAME}: no such volume` } } : noContainer(NAME)));
  const got = await callDocker(gone.socket, Object.values(CALLS));
  assert.deepEqual(Object.fromEntries(Object.keys(CALLS).map((name, i) => [name, bad(got[i]!)])), {
    // To make one, 404 means that there is no such image.
    create: 'Refused', start: 'Missing', wait: 'Missing', remove: 'ok true', running: 'Missing', ready: 'Unavailable', runOnce: 'Refused', copyOut: 'Missing', volumeMake: 'Refused', volumeDevice: 'Missing', volumeRemove: 'ok true',
  });
});

test('each call asks for the right thing, at version 1.45, and gives what Docker says', { skip }, async (t) => {
  const piece = (which: number, text: string): Buffer => { const head = Buffer.alloc(8); head[0] = which; head.writeUInt32BE(Buffer.byteLength(text), 4); return Buffer.concat([head, Buffer.from(text)]); };
  const { socket, asked } = await fakeDocker(t, ({ method, path }) => {
    if (path === '/version') return VERSION;
    if (path.endsWith('/wait')) return { status: 200, json: { StatusCode: 137 } };
    if (path.includes('/logs')) return { status: 200, bytes: Buffer.concat([piece(1, 'a\n'), piece(2, 'é'), piece(1, ''), piece(1, 'b')]) };
    if (path.endsWith('/json')) return { status: 200, json: { State: { Running: true } } };
    if (path.includes('/archive')) return { status: 200, bytes: Buffer.alloc(1_000, 7) };
    if (path.endsWith('/start')) return { status: 304 };
    if (path === '/v1.45/info') return { status: 200, json: {} };
    if (method === 'GET') return { status: 200, json: { Name: NAME, Options: { device: '/dev/loop7' } } };
    return method === 'DELETE' ? { status: 204 } : { status: 201, json: {} };
  });
  const got = await callDocker(socket, Object.values(CALLS));
  assert.deepEqual(got.map((it) => ('ok' in it ? it.ok : it)), [
    true, true, 137, true, true, true, { code: 137, out: Buffer.from('a\nb').toString('base64'), err: Buffer.from('é').toString('base64') }, Buffer.alloc(1_000, 7).toString('base64'), true, '/dev/loop7', true,
  ]);
  const at = `/v1.45/containers/${NAME}`;
  assert.deepEqual(asked.map(({ method, path, body }) => [method, path, ...(body === undefined ? [] : [body])]), [
    ['POST', `/v1.45/containers/create?name=${NAME}`, SPEC], ['POST', `${at}/start`], ['POST', `${at}/wait`], ['DELETE', `${at}?force=1`], ['GET', `${at}/json`],
    ['GET', '/version'], ['GET', '/v1.45/info'],
    ['DELETE', `${at}?force=1`], ['POST', `/v1.45/containers/create?name=${NAME}`, SPEC], ['POST', `${at}/start`], ['POST', `${at}/wait`], ['GET', `${at}/logs?stdout=1&stderr=1`], ['DELETE', `${at}?force=1`],
    ['GET', `${at}/archive?path=/a`],
    ['POST', '/v1.45/volumes/create', { Name: NAME, Driver: 'local', DriverOpts: { type: 'ext4', device: '/dev/loop7' } }], ['GET', `/v1.45/volumes/${NAME}`], ['DELETE', `/v1.45/volumes/${NAME}?force=1`],
  ]);
});

test('no name but one of ours, and no odd path, reaches Docker', { skip }, async (t) => {
  const { socket, asked } = await fakeDocker(t, () => ({ status: 200, json: {} }));
  const names = ['', 'x', 'charter-/../x', 'charter-a?force=1', 'charter-a#', 'charter-a b', 'charter-%2e', 'charter-a\r\nX: y', 'charter-é', `charter-${'a'.repeat(121)}`, '../charter-a'];
  const calls = names.flatMap((name) => Object.values(CALLS).filter((call) => call.length > 1).map(([what, , ...rest]) => [what, name, ...rest]));
  const paths = ['a', '', '/a b', '/a?x', '/a&x=1', '/%2e', '/a\n', '/é'].map((path) => ['copyOut', NAME, path, 1_000, 3_000]);
  const got = await callDocker(socket, [...calls, ...paths]);
  assert.deepEqual(got.map(bad), got.map(() => 'Refused'));
  assert.equal(asked.length, 0);
});

test('Docker that is slow: each call gives up in its time', { skip, timeout: 180_000 }, async (t) => {
  // It answers `/version` late, so that `ready` has 30 seconds for both of its questions and not for each. Nothing else gets an answer.
  const { socket } = await fakeDocker(t, async ({ path }) => {
    if (path !== '/version') return { text: '', stays: true };
    await new Promise((r) => setTimeout(r, 12_000));
    return VERSION;
  });
  const timed = async (call: unknown[], from: number, to: number, want = 'Unavailable'): Promise<void> => {
    const began = Date.now();
    const [it] = await callDocker(socket, [call], 170_000);
    const took = (Date.now() - began) / 1000;
    assert.equal(bad(it!), want, JSON.stringify(call));
    assert.ok(took >= from && took < to, `${JSON.stringify(call)} took ${took} s`);
  };
  await Promise.all([
    timed(CALLS.ready!, 29, 34), timed(CALLS.running!, 29, 34), timed(CALLS.volumeDevice!, 29, 34), timed(CALLS.copyOut!, 2.9, 6),
    // With no head of an answer nothing is known of the box, so this is not `it still runs`.
    timed(CALLS.wait!, 2.9, 6),
    timed(CALLS.create!, 119, 126), timed(CALLS.start!, 119, 126), timed(CALLS.remove!, 119, 126), timed(CALLS.volumeMake!, 119, 126), timed(CALLS.volumeRemove!, 119, 126),
  ]);
});

test('a wait ends when Docker does, and holds up no other call', { skip }, async (t) => {
  let isAsked = (): void => {};
  const waiting = new Promise<void>((r) => { isAsked = r; });
  const { socket, stop } = await fakeDocker(t, ({ path }) => {
    if (!path.endsWith('/wait')) return { status: 200, json: { State: { Running: true } } };
    isAsked();
    // As Docker does: the head at once, and the rest when the box has ended.
    return { text: 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n', stays: true };
  });
  // The head came and the box did not end in time: it still runs.
  assert.deepEqual(await callDocker(socket, [['wait', NAME, 1_000]]), [{ ok: null }]);
  const wait = callDocker(socket, [['wait', NAME, 50_000]]);
  await waiting;
  assert.deepEqual(await callDocker(socket, [CALLS.running!]), [{ ok: true }]);
  const began = Date.now();
  stop();
  assert.equal(bad((await wait)[0]!), 'Unavailable');
  assert.ok(Date.now() - began < 5_000);
  // Its own word that the wait failed.
  const failed = await fakeDocker(t, () => ({ status: 200, json: { StatusCode: 0, Error: { Message: 'no' } } }));
  assert.deepEqual(await callDocker(failed.socket, [CALLS.wait!]), [{ bad: 'Refused', why: 'no' }]);
});

test('an answer over its limit is refused', { skip }, async (t) => {
  const { socket } = await fakeDocker(t, ({ path }) => ({ status: 200, bytes: path.includes('/archive') ? Buffer.alloc(1_001) : Buffer.from(JSON.stringify({ State: { Running: true }, x: 'x'.repeat(4 * 1024 * 1024) })) }));
  const [copy, running] = await callDocker(socket, [CALLS.copyOut!, CALLS.running!]);
  assert.deepEqual(copy, { ok: 413 });
  assert.equal(bad(running!), 'Unavailable');
  const none = await fakeDocker(t, () => ({ status: 404, json: { message: `Could not find the file /a in container ${NAME}` } }));
  assert.deepEqual(await callDocker(none.socket, [CALLS.copyOut!]), [{ ok: 404 }]);
});

test('run_once: its container goes whatever happened, and a run that left it is no success', { skip }, async (t) => {
  const ok = (path: string): Reply => (path.endsWith('/wait') ? { status: 200, json: { StatusCode: 0 } } : { status: 200, bytes: Buffer.alloc(0) });
  for (const at of ['/create', '/start', '/wait', '/logs']) {
    const { socket, asked } = await fakeDocker(t, ({ path }) => (path.includes(at) ? { status: 409, json: { message: `no\n\u0007${at}\n` } } : ok(path)));
    assert.deepEqual(await callDocker(socket, [CALLS.runOnce!]), [{ bad: 'Refused', why: `no  ${at}` }]);
    assert.equal(asked.filter(({ method }) => method === 'DELETE').length, 2, at);
    assert.equal(asked.at(-1)!.method, 'DELETE', at);
  }
  let removals = 0;
  const { socket } = await fakeDocker(t, ({ method, path }) => (method === 'DELETE' && ++removals === 2 ? { status: 409, json: { message: 'busy' } } : ok(path)));
  assert.deepEqual(await callDocker(socket, [CALLS.runOnce!]), [{ bad: 'Refused', why: 'busy' }]);
  for (const bytes of [[1, 0, 0], [1, 0, 0, 0, 0, 0, 0, 9, 1], [3, 0, 0, 0, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0, 0, 0]]) {
    const it = await fakeDocker(t, ({ path }) => (path.includes('/logs') ? { status: 200, bytes: Buffer.from(bytes) } : ok(path)));
    assert.equal(bad((await callDocker(it.socket, [CALLS.runOnce!]))[0]!), 'Unavailable', String(bytes));
  }
});

test('to make a box: the folder for the result, the name, and what goes wrong is boot_failed', { skip }, async (t) => {
  const dir = folder(t);
  const env = Object.entries({ ...BOX_ENV, CHARTER_DATA_DIR: dir });
  let reply: Reply = { status: 201, json: {} };
  const { socket, asked } = await fakeDocker(t, ({ path }) => (path.endsWith('/wait') ? { status: 200, json: { StatusCode: 3 } } : path.includes('/logs') ? { status: 200, bytes: Buffer.from([2, 0, 0, 0, 0, 0, 0, 2, 110, 111]) } : reply));
  const box = (job: JobSpec, home: HomeRecord | null = null): unknown[] => ['box', env, false, leaseOf(ID, job), home];
  const python = { image: 'charter-job-python', args: { SCRIPT: 'x' } };
  assert.deepEqual(await callDocker(socket, [box(python)]), [{ ok: true }]);
  assert.equal(asked[0]!.path, `/v1.45/containers/create?name=${NAME}`);
  assert.equal(statSync(join(dir, 'out', ID)).mode & 0o7777, 0o777);
  rmSync(join(dir, 'out'), { recursive: true });
  // A home has no such folder, and a refused job reaches nothing.
  asked.length = 0;
  const [, refused] = await callDocker(socket, [box(homeJob(KEYS[0]!), homeOf(KEYS[0]!)), box({ image: 'alpine', args: {} })]);
  assert.equal(bad(refused!), 'image_not_allowed');
  assert.deepEqual([asked.length, existsSync(join(dir, 'out'))], [1, false]);
  reply = { status: 404, json: { message: 'No such image: charter-job-python:latest' } };
  // DIFFERENT: the `docker` command pulls an image that is not there, since the other host's line does not tell it not to. Here nothing more is asked.
  asked.length = 0;
  assert.deepEqual(await callDocker(socket, [box(python)]), [{ bad: 'boot_failed', why: 'create: No such image: charter-job-python:latest' }]);
  assert.deepEqual(asked.map(({ path }) => path), [`/v1.45/containers/create?name=${NAME}`]);
  const their = await theirs(Object.fromEntries(env), ID, python);
  assert.ok('argvs' in their && !their.argvs[0]!.some((arg) => arg.startsWith('--pull')));
  // The copy of the system folders, with its own words when it fails.
  reply = { status: 201, json: {} };
  asked.length = 0;
  assert.deepEqual(await callDocker(socket, [['seed', homeIdOf(KEYS[0]!), 'charter-home']]), [{ bad: 'boot_failed', why: 'seed: no' }]);
  assert.equal(asked[1]!.path, `/v1.45/containers/create?name=charter-seed-${homeIdOf(KEYS[0]!)}`);
});

test('what goes to the log is one line, whatever an image or an argument is named', { skip }, async (t) => {
  const env = Object.entries({ ...BOX_ENV, CHARTER_DATA_DIR: folder(t) });
  const { socket, asked } = await fakeDocker(t, () => ({ status: 201, json: {} }));
  const box = (job: JobSpec): unknown[] => ['box', env, false, leaseOf(ID, job), null];
  assert.deepEqual(await callDocker(socket, [box({ image: 'a\nb\u001b[2J', args: {} }), box({ image: 'charter-job-python', args: { 'A\nB': 'x' } }), ['seed', homeIdOf(KEYS[0]!), 'a\nb']]), [
    { bad: 'image_not_allowed', why: 'a b [2J' }, { bad: 'arg_not_allowed', why: 'A B' }, { bad: 'image_not_allowed', why: 'a b' },
  ]);
  assert.equal(asked.length, 0);
});

test('what the docker command reads by itself is not read: DOCKER_HOST, a context, and the proxies of its config file', { skip }, async (t) => {
  const home = folder(t);
  mkdirSync(join(home, '.docker'));
  writeFileSync(join(home, '.docker', 'config.json'), JSON.stringify({ currentContext: 'other', proxies: { default: { httpProxy: 'http://10.0.0.1:1' } } }));
  const [ours, other] = [await fakeDocker(t, () => ({ status: 201, json: {} })), await fakeDocker(t, () => ({ status: 201, json: {} }))];
  const env = Object.entries({ ...BOX_ENV, CHARTER_DATA_DIR: folder(t) });
  const call = ['box', env, false, leaseOf(ID, { image: 'charter-job-python', args: { SCRIPT: 'x' } }), null];
  await callDocker(ours.socket, [call]);
  const set = { HOME: home, DOCKER_CONFIG: join(home, '.docker'), DOCKER_HOST: `unix://${other.socket}`, DOCKER_CONTEXT: 'other' };
  const was = Object.keys(set).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, set);
  try {
    await callDocker(ours.socket, [call]);
  } finally {
    for (const [name, value] of was) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  assert.equal(other.asked.length, 0);
  assert.equal(ours.asked.length, 2);
  assert.deepEqual(ours.asked[1], ours.asked[0]);
});

test('the check that a real Docker has nothing of ours left fails when Docker does not say', async () => {
  await nothingLeft(async () => ({ code: 0, stdout: '', stderr: '' }), 'x');
  await assert.rejects(nothingLeft(async () => ({ code: 0, stdout: 'a-x\n', stderr: '' }), 'x'), /still there/);
  await assert.rejects(nothingLeft(async () => ({ code: 1, stdout: '', stderr: 'no daemon' }), 'x'), /no daemon/);
  await assert.rejects(nothingLeft(async ([what]) => ({ code: what === 'volume' ? 1 : 0, stdout: '', stderr: 'no daemon' }), 'x'), /no daemon/);
});

// ---- The version, and the socket for tests

test('a Docker that does not speak 1.45 is refused, by ready and at start', { skip }, async (t) => {
  for (const [least, most, isFit] of [['1.24', '1.44', false], ['1.24', '1.45', true], ['1.45', '1.99', true], ['1.46', '1.60', false], ['1.9', '1.9', false], ['1.40', '2.0', true], ['2.0', '2.1', false]] as const) {
    const { socket } = await fakeDocker(t, ({ path }) => (path === '/version' ? { status: 200, json: { ApiVersion: most, MinAPIVersion: least } } : { status: 200, json: {} }));
    assert.equal(bad((await callDocker(socket, [CALLS.ready!]))[0]!), isFit ? 'ok true' : 'Refused', `${least} to ${most}`);
    if (isFit) continue;
    const { ended } = startProgram(['run', '--test-docker', socket], { ...ENV, CHARTER_HOST_PORT: '1', CHARTER_DATA_DIR: folder(t) });
    const { status, error } = await ended;
    assert.deepEqual([status, error], [1, `charter-host: Docker speaks API ${least} to ${most}, and this host needs 1.45, which is Docker 26 or later\n`]);
  }
});

test('Docker is reached at another socket only in a test', { skip }, async (t) => {
  const { socket, asked } = await fakeDocker(t, () => VERSION);
  const [plainAsk] = await askHost([{ op: '0', bytes: Buffer.from('["ready"]') }]);
  assert.deepEqual([plainAsk!.ok, plainAsk!.bytes.toString()], [false, 'op']);
  const real = { ...ENV, CHARTER_HOST_URL: 'https://host.charterhome.dev', CHARTER_DATA_DIR: folder(t) };
  for (const [args, status, said] of [
    [['ask', '--test-docker', '/var/run/docker.sock'], 2, /^usage: /],
    [['run', '--test-docker', '/var/run/docker.sock'], 2, /^usage: /],
    [['ask', '--test-docker'], 2, /^usage: /],
    [['ask', '--test-docker', socket, '--test-docker', socket], 2, /^usage: /],
    [['ask', '--test-door', `0x${'11'.repeat(20)}`], 2, /^usage: /],
    [['run', '--test-docker', socket], 1, /--test-docker .*\.example/],
  ] as Array<[string[], number, RegExp]>) {
    const { child, ended } = startProgram(args, real);
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    const got = await ended;
    clearTimeout(timer);
    assert.equal(got.status, status, `${args}: ${got.error}`);
    assert.match(got.error, said);
  }
  assert.equal(asked.length, 0);
});
