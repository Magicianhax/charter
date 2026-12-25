// The calls to Docker of the host in Rattle, on a real Docker, with small containers of their own that have no network. Only with
// CHARTER_REAL_DOCKER=1. boxes.test.ts has what a real Docker can't be made to do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { coreRunsHere } from '../door/test-core.js';
import { parseSite } from '../host/site.js';
import { callDocker, realDocker, realSkip, type Said } from './fake-docker.js';

const skip = coreRunsHere() || realSkip();
const small = (script: string, more: object = {}): object => ({
  Image: 'charter-job-python', User: '0', Entrypoint: ['/bin/sh', '-c'], Cmd: [script],
  HostConfig: { NetworkMode: 'none', Memory: 64 * 2 ** 20, PidsLimit: 32, NanoCpus: 1e9, CapDrop: ['ALL'], ...more },
});
const ok = (it: Said): unknown => { assert.ok('ok' in it, JSON.stringify(it)); return it.ok; };

test('the life of a container', { skip, timeout: 90_000 }, async (t) => {
  const { socket, name, cli } = realDocker(t);
  const [a, none] = [name('life'), name('none')];
  const said = await callDocker(socket, [
    ['ready'], ['running', a], ['start', a], ['wait', a, 5_000], ['remove', a], ['copyOut', a, '/x', 1_000, 5_000],
    ['create', a, small('sleep 3; exit 7')], ['create', a, small('')], ['running', a], ['wait', a, 5_000],
    ['start', a], ['start', a], ['running', a], ['wait', a, 500], ['wait', a, 2_592_000_000], ['running', a], ['remove', a], ['running', a],
    ['create', none, { ...small(''), Image: 'charter-stage3-t9-no-such-image' }], ['running', none],
  ]);
  const short = said.map((it) => ('ok' in it ? it.ok : it.bad));
  assert.deepEqual(short, [
    true, 'Missing', 'Missing', 'Missing', true, 'Missing',
    // One that was made and never started counts as ended, with status 0.
    true, 'Refused', false, 0,
    true, true, true, null, 7, false, true, 'Missing',
    'Refused', 'Missing',
  ], JSON.stringify(said));
  // The command says the same of what is gone.
  assert.match((await cli(['inspect', '-f', '{{.State.Running}}', a], {})).stderr, /no such object/i);
});

test('Docker sends the head of its answer to a wait at once, and the rest when the container has ended', { skip, timeout: 60_000 }, async (t) => {
  const { socket, name } = realDocker(t);
  const a = name('head');
  assert.deepEqual((await callDocker(socket, [['create', a, small('sleep 4; exit 5')], ['start', a]])).map(ok), [true, true]);
  const began = Date.now();
  const [head, end, body] = await new Promise<[number, number, string]>((resolve, reject) => {
    request({ socketPath: socket, method: 'POST', path: `/v1.45/containers/${a}/wait` }, (res) => {
      const head = Date.now() - began;
      let body = '';
      res.on('data', (part: Buffer) => { body += part.toString(); });
      res.on('end', () => resolve([head, Date.now() - began, body]));
    }).on('error', reject).end();
  });
  t.diagnostic(`head after ${head} ms, end after ${end} ms`);
  assert.ok(head < 1_000 && end > 2_000, `${head} ${end}`);
  assert.equal((JSON.parse(body) as { StatusCode: number }).StatusCode, 5);
});

test('run_once gives the status and both outputs, and leaves nothing', { skip, timeout: 90_000 }, async (t) => {
  const { socket, name, cli } = realDocker(t);
  const a = name('once');
  const text = (it: Said): unknown => { const { code, out, err } = ok(it) as { code: number; out: string; err: string }; return [code, Buffer.from(out, 'base64').toString(), Buffer.from(err, 'base64').toString()]; };
  const [first, slow, big, last] = await callDocker(socket, [
    ['runOnce', a, small('echo é; echo no >&2; exit 3'), 30_000],
    ['runOnce', a, small('sleep 60'), 1_000],
    ['runOnce', a, small('head -c 2000000 /dev/zero'), 30_000],
    ['runOnce', a, small('printf x'), 30_000],
  ], 80_000);
  assert.deepEqual(text(first!), [3, 'é\n', 'no\n']);
  assert.deepEqual(slow, { bad: 'Unavailable', why: 'it did not end in time' });
  assert.deepEqual(big, { bad: 'Unavailable', why: "Docker's answer is too long" });
  assert.deepEqual(text(last!), [0, 'x', '']);
  assert.equal((await cli(['ps', '-a', '--filter', `name=${a}`, '--format', '{{.Names}}'], {})).stdout, '');
});

test('copy_out gives the tar that docker cp gives', { skip, timeout: 90_000 }, async (t) => {
  const { socket, name, cli } = realDocker(t);
  const a = name('copy');
  const made = await callDocker(socket, [
    ['create', a, small('mkdir -p /srv/site/b; echo hi > /srv/site/index.html; echo é > /srv/site/b/c.txt; ln -s /etc/passwd /srv/site/link; head -c 3000000 /dev/zero > /srv/big')], ['start', a], ['wait', a, 30_000],
  ]);
  assert.deepEqual(made.map(ok), [true, true, 0]);
  const [site, none, big, link] = await callDocker(socket, [
    ['copyOut', a, '/srv/site', 1_000_000, 20_000], ['copyOut', a, '/srv/none', 1_000_000, 20_000], ['copyOut', a, '/srv/big', 1_000_000, 20_000], ['copyOut', a, '/srv/site/link', 1_000_000, 20_000],
  ]);
  assert.deepEqual([ok(none!), ok(big!)], [404, 413]);
  const tar = Buffer.from(ok(site!) as string, 'base64');
  assert.ok(tar.equals(Buffer.from((await cli(['cp', `${a}:/srv/site`, '-'], {})).stdout)));
  assert.notEqual(parseSite(tar), 'too_big');
  // A link is copied as a link: the type of the entry is 2, and it has no bytes of /etc/passwd.
  const linked = Buffer.from(ok(link!) as string, 'base64');
  assert.deepEqual([String.fromCharCode(linked[156]!), linked.includes('root:')], ['2', false]);
});

test('volumes', { skip, timeout: 60_000 }, async (t) => {
  const { socket, name, volume, cli } = realDocker(t);
  const [a, plain, holder] = [volume('vol'), volume('plain'), name('holder')];
  // No such device is there, and none is looked for before a container starts with the volume.
  const device = '/dev/charter-stage3-t9-none';
  assert.equal((await cli(['volume', 'create', plain], {})).code, 0);
  const said = await callDocker(socket, [
    ['volumeDevice', a], ['volumeRemove', a], ['volumeMake', a, device], ['volumeDevice', a], ['volumeDevice', plain],
    ['create', holder, small('', { Mounts: [{ Type: 'volume', Source: plain, Target: '/disk' }] })], ['volumeRemove', plain], ['remove', holder], ['volumeDevice', plain], ['volumeRemove', plain], ['volumeDevice', plain],
  ]);
  assert.deepEqual(said.map((it) => ('ok' in it ? it.ok : it.bad)), ['Missing', true, true, device, '', true, 'Refused', true, '', true, 'Missing'], JSON.stringify(said));
  // As `ensureVolume` of src/host/homes.ts makes it.
  const [ours] = JSON.parse((await cli(['volume', 'inspect', a], {})).stdout) as [{ Driver: string; Options: object }];
  assert.deepEqual([ours.Driver, ours.Options], ['local', { type: 'ext4', device }]);
  assert.deepEqual((await callDocker(socket, [['volumeRemove', a]])).map(ok), [true]);
});
