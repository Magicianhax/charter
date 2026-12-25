import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { rawJson } from './door-auth.js';
import { FETCH_IMAGE, HOME_IMAGES, JOB_IMAGES, MAX_RATTLE_BYTES, MAX_RATTLE_FILES, MAX_SCRIPT_BYTES, MAX_URLS, PYTHON_IMAGE, RATTLE_IMAGE, fetchJob, homeIdOf, homeJob, isScript, jobFromBody, normalizeSshKeys, pythonJob } from './jobs.js';

test('the job images are the only ones a renter can ask for', () => {
  assert.deepEqual(JOB_IMAGES, ['charter-job-fetch', 'charter-job-python', 'charter-job-rattle', 'charter-home', 'charter-hermes', 'charter-rattle-home']);
  assert.deepEqual(fetchJob(['https://a.com', 'http://b.com/x?y=1']), { image: FETCH_IMAGE, args: { URLS: 'https://a.com,http://b.com/x?y=1' } });
  assert.deepEqual(pythonJob('print(1)'), { image: PYTHON_IMAGE, args: { SCRIPT: 'print(1)' } });
});

test('jobFromBody: { urls } is a fetch job of 1 to 5 http(s) URLs with no comma', () => {
  assert.deepEqual(jobFromBody({ urls: ['https://a.com'] }), fetchJob(['https://a.com']));
  const five = Array.from({ length: MAX_URLS }, (_, i) => `https://e${i}.com/`);
  assert.deepEqual(jobFromBody({ urls: five }), fetchJob(five));
  for (const [why, urls] of [
    ['empty', []],
    ['six', [...five, 'https://f.com']],
    ['not an array', 'https://a.com'],
    ['an object', { 0: 'https://a.com' }],
    ['ftp', ['ftp://a.com']],
    ['no scheme', ['a.com']],
    ['not a url', ['not a url']],
    ['a comma, which would split the job arg', ['https://a.com/x,y']],
    ['over 2000 chars', ['https://a.com/' + 'x'.repeat(2000)]],
    ['a number among them', ['https://a.com', 5]],
    ['null among them', ['https://a.com', null]],
    ['javascript', ['javascript:alert(1)']],
    ['data', ['data:text/html,hi']],
  ] as const) {
    assert.equal(jobFromBody({ urls }), null, why);
  }
});

test('jobFromBody: { python: { script } } is a python job of a non-blank script up to 8 KiB with no NUL', () => {
  assert.deepEqual(jobFromBody({ python: { script: 'print("hi")' } }), pythonJob('print("hi")'));
  const max = 'x'.repeat(MAX_SCRIPT_BYTES);
  assert.deepEqual(jobFromBody({ python: { script: max } }), pythonJob(max));
  for (const [why, python] of [
    ['blank', { script: '   \n' }],
    ['empty', { script: '' }],
    ['one byte over, counted in UTF-8', { script: 'é' + 'x'.repeat(MAX_SCRIPT_BYTES - 1) }],
    ['a NUL', { script: 'print(1)\0' }],
    ['not a string', { script: 5 }],
    ['no script', {}],
    ['python not an object', 'print(1)'],
    ['python null', null],
    ['python an array', [{ script: 'print(1)' }]],
  ] as const) {
    assert.equal(jobFromBody({ python: python as never }), null, why);
  }
  assert.equal(isScript('x'.repeat(MAX_SCRIPT_BYTES + 1)), false);
  assert.equal(isScript('ok'), true);
});

test('jobFromBody: neither or both job shapes is null, and other keys are ignored', () => {
  assert.equal(jobFromBody({}), null);
  assert.equal(jobFromBody({ urls: ['https://a.com'], python: { script: 'print(1)' } }), null, 'exactly one of the two');
  assert.equal(jobFromBody({ urls: undefined, python: undefined }), null);
  assert.deepEqual(jobFromBody({ urls: ['https://a.com'], python: undefined }), fetchJob(['https://a.com']));
  assert.deepEqual(jobFromBody({ offerId: 'x', urls: ['https://a.com'] } as { urls: string[] }), fetchJob(['https://a.com']));
  // A prototype-less or odd object is read by its own keys only.
  assert.equal(jobFromBody(Object.create(null) as Record<string, never>), null);
});

test('normalizeSshKeys: comment, order, CRLF and duplicates do not change the key set', () => {
  const a = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1 edison@air\r\n';
  const b = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQC8yoPDCF7LDYWpIV2PQypz2RbO1JJfrmw6rbphmEcZ0CB0XT4dzM1RBfOIZ/LkcNdg+H6ZRBoJCmyMYPHuc8fKy0dPSFlcvYkco85F0NZJcaHSDAbG/X2Sf8ccb+qGRAb/8OsZqSi2qgw0OV5VK0pM3u7XIZCDoBuzJPxJGSNZHQ== x';
  const n1 = normalizeSshKeys([a, b, b]);
  const n2 = normalizeSshKeys([b.replace(' x', ''), a.trim()]);
  assert.deepEqual(n1, n2);
  assert.equal(n1!.length, 2);
  assert.equal(homeIdOf(n1!), homeIdOf(n2!));
  assert.match(homeIdOf(n1!), /^[0-9a-f]{16}$/);
});

test('normalizeSshKeys refuses what the box must not take', () => {
  const ok = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1';
  for (const [why, v] of [
    ['empty', []], ['nine', Array.from({ length: 9 }, (_, i) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ${i}`)],
    ['not an array', ok], ['a number', [5]], ['unknown type', ['ssh-dss AAAA']], ['a security-key type', ['sk-ssh-ed25519@openssh.com AAAAGnNr']],
    ['bad base64', ['ssh-ed25519 not*base64']], ['over 1024 bytes', ['ssh-rsa ' + 'A'.repeat(1100)]],
    ['a NUL', [ok + '\0']], ['a newline inside', ['ssh-ed25519 AAAA\nssh-ed25519 BBBB']],
  ] as const) assert.equal(normalizeSshKeys(v as unknown), null, why);
});

test('normalizeSshKeys takes ecdsa-sha2-nistp256', () => {
  const k = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBHt7GpVzPt4+kVo4+9CGPk+wIaaZDudWGnoHtwR/EcQQPaQqUn4/HnOLlNohJjDLYMSwjzL7hkxYWsLX81tAiNE=';
  assert.deepEqual(normalizeSshKeys([k + ' me']), [k]);
});

test('normalizeSshKeys takes ecdsa-sha2-nistp384 and ecdsa-sha2-nistp521', () => {
  const p384 = 'ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBIdXcrG70OPBH05TgwIFmC7Hh9kLC1pj+orv+iFBvwqxWTvJTMhUhOvclTkF1rW9V7OF+m3ALzHnqQ3twOj7uxnLuhGNv84fDKJp9gTTOLfQtrnZT+6LHKZF+LOxeXTEQQ==';
  const p521 = 'ecdsa-sha2-nistp521 AAAAE2VjZHNhLXNoYTItbmlzdHA1MjEAAAAIbmlzdHA1MjEAAACFBAEWmD1VJvYj3EzGNF3rfXPr+6q1I2OGmhnFh+rTtGqt+M61Ke8fpouy0qkq4CH9EMbf0o+6yWXV3+3oC3TTM68MBwAF0YuVdaK8S6sk/9LhwWqFBXF5O+HVl09X5Yra2rdAMkYKduBc33+scc8pDRmyrwyV7kfAg6+AIcz677eFS65OFQ==';
  assert.deepEqual(normalizeSshKeys([p384, p521]), [p384, p521]);
});

test('normalizeSshKeys without the blob check takes keys the strict check refuses (host restart)', () => {
  // A live home opened with a junk key before the blob check: the host re-validates the stored job on
  // every create, including a restart, so the legacy shape must still pass it.
  const junk = 'ssh-ed25519 AAAA';
  assert.equal(normalizeSshKeys([junk]), null, 'the strict check refuses it');
  assert.deepEqual(normalizeSshKeys([junk], { checkBlob: false }), [junk]);
  // The legacy shape rules still apply: a line that is not a key at all stays refused.
  assert.equal(normalizeSshKeys(['hello'], { checkBlob: false }), null);
  assert.equal(normalizeSshKeys(['ssh-ed25519 ' + 'A'.repeat(2000)], { checkBlob: false }), null);
});

test('normalizeSshKeys refuses a base64 payload that is not an SSH key', () => {
  // A wire-format blob: length-prefixed strings, the first naming the key type.
  const str = (s: string) => {
    const b = Buffer.alloc(4 + Buffer.byteLength(s));
    b.writeUInt32BE(Buffer.byteLength(s), 0);
    b.write(s, 4);
    return b;
  };
  const field = (b: Buffer) => {
    const h = Buffer.alloc(4);
    h.writeUInt32BE(b.length, 0);
    return Buffer.concat([h, b]);
  };
  const blob = (...parts: Buffer[]) => Buffer.concat(parts).toString('base64');
  const ed = (key: Buffer, extra: Buffer[] = []) => 'ssh-ed25519 ' + blob(str('ssh-ed25519'), field(key), ...extra);
  const rsa = (e: Buffer, n: Buffer, extra: Buffer[] = []) => 'ssh-rsa ' + blob(str('ssh-rsa'), field(e), field(n), ...extra);
  const ec = (type: string, curve: string, pt: Buffer, extra: Buffer[] = []) =>
    `${type} ` + blob(str(type), str(curve), field(pt), ...extra);
  const point = (len: number, first = 0x04) => Buffer.concat([Buffer.from([first]), Buffer.alloc(len - 1, 1)]);
  for (const [why, v] of [
    ['a type string and nothing else', ['ssh-ed25519 ' + blob(str('ssh-ed25519'))]],
    ['an embedded type that differs from the declared type',
      ['ssh-ed25519 ' + blob(str('ssh-rsa'), field(Buffer.alloc(32, 1)))]],
    ['an ed25519 key field that is not 32 bytes', [ed(Buffer.alloc(31, 1))]],
    ['trailing bytes after the key', [ed(Buffer.alloc(32, 1), [field(Buffer.from([1]))])]],
    ['non-canonical base64', [ed(Buffer.alloc(32, 1)) + '=']],
    ['a truncated RSA blob', ['ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC0' + 'A'.repeat(300) + '=']],
    ['an RSA key with no modulus', ['ssh-rsa ' + blob(str('ssh-rsa'), field(Buffer.from([1, 0, 1])))]],
    ['an RSA key with an empty exponent', [rsa(Buffer.alloc(0), Buffer.alloc(128, 1))]],
    ['an RSA key with an empty modulus', [rsa(Buffer.from([1, 0, 1]), Buffer.alloc(0))]],
    ['an RSA key with a trailing field', [rsa(Buffer.from([1, 0, 1]), Buffer.alloc(128, 1), [field(Buffer.from([1]))])]],
    ['an ECDSA key with no point', ['ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTY=']],
    ['an ECDSA key naming the wrong curve', [ec('ecdsa-sha2-nistp256', 'nistp384', point(65))]],
    ['an ECDSA point one byte short', [ec('ecdsa-sha2-nistp256', 'nistp256', point(64))]],
    ['an ECDSA point that is not uncompressed', [ec('ecdsa-sha2-nistp256', 'nistp256', point(65, 0x03))]],
    ['an ECDSA key with a trailing field', [ec('ecdsa-sha2-nistp256', 'nistp256', point(65), [field(Buffer.from([1]))])]],
    ['a p384 key with a p256-length point', [ec('ecdsa-sha2-nistp384', 'nistp384', point(65))]],
  ] as const) assert.equal(normalizeSshKeys(v as unknown), null, why);
});

test('normalizeSshKeys refuses an RSA key sshd would refuse', () => {
  // sshd's authorized_keys floor: odd exponent >= 3, odd modulus of at least 1024 bits.
  // A junk key that passes is hashed into a homeId and the renter pays for a box they cannot log into (#1601).
  const field = (b: Buffer) => {
    const h = Buffer.alloc(4);
    h.writeUInt32BE(b.length, 0);
    return Buffer.concat([h, b]);
  };
  const rsa = (e: Buffer, n: Buffer) =>
    'ssh-rsa ' + Buffer.concat([field(Buffer.from('ssh-rsa')), field(e), field(n)]).toString('base64');
  const e = Buffer.from([1, 0, 1]);
  const n1024 = Buffer.concat([Buffer.from([0x00, 0x80]), Buffer.alloc(126, 1)]);
  const n1023 = Buffer.concat([Buffer.from([0x7f]), Buffer.alloc(127, 0xff)]);
  const real =
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQC8yoPDCF7LDYWpIV2PQypz2RbO1JJfrmw6rbphmEcZ0CB0XT4dzM1RBfOIZ/LkcNdg+H6ZRBoJCmyMYPHuc8fKy0dPSFlcvYkco85F0NZJcaHSDAbG/X2Sf8ccb+qGRAb/8OsZqSi2qgw0OV5VK0pM3u7XIZCDoBuzJPxJGSNZHQ==';
  assert.deepEqual(normalizeSshKeys([real]), [real], 'a real 1024-bit RSA key still passes');
  const short =
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAQQD/AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQED';
  for (const [why, v] of [
    ['a 512-bit modulus', [short]],
    ['a 1023-bit modulus', [rsa(e, n1023)]],
    ['a negative exponent', [rsa(Buffer.from([0x80]), n1024)]],
    ['a negative modulus', [rsa(e, Buffer.concat([Buffer.from([0x80]), Buffer.alloc(127, 1)]))]],
    ['a zero exponent', [rsa(Buffer.from([0]), n1024)]],
    ['a zero modulus', [rsa(e, Buffer.alloc(128, 0))]],
    ['an exponent of 1', [rsa(Buffer.from([1]), n1024)]],
    ['an even exponent', [rsa(Buffer.from([2]), n1024)]],
    ['an even 1024-bit modulus', [rsa(e, Buffer.concat([Buffer.from([0x00, 0x80]), Buffer.alloc(125, 1), Buffer.from([0])]))]],
  ] as const) assert.equal(normalizeSshKeys(v as unknown), null, why);
  // A live home opened before this check: the host re-validates with checkBlob: false.
  assert.deepEqual(normalizeSshKeys([short], { checkBlob: false }), [short]);
});

test('jobFromBody: { home: { sshKeys } } is a home job and excludes the other two', () => {
  const ok = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1 c';
  assert.deepEqual(jobFromBody({ home: { sshKeys: [ok] } }), homeJob(normalizeSshKeys([ok])!));
  assert.equal(jobFromBody({ home: { sshKeys: [ok] }, urls: ['https://a.com'] }), null);
  assert.equal(jobFromBody({ home: { sshKeys: [] } }), null);
  assert.equal(jobFromBody({ home: 'x' }), null);
});

test('jobFromBody: home.image picks the hermes image, defaults to the home, and refuses anything else', () => {
  const ok = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1 c';
  const keys = normalizeSshKeys([ok])!;
  assert.deepEqual(jobFromBody({ home: { sshKeys: [ok], image: 'charter-hermes' } }), { image: 'charter-hermes', args: { SSH_KEYS: keys.join('\n') } });
  assert.deepEqual(jobFromBody({ home: { sshKeys: [ok] } }), homeJob(keys));
  assert.equal(jobFromBody({ home: { sshKeys: [ok] } })!.image, 'charter-home');
  for (const image of ['charter-job-python', '', 5, null, 'charter-hermes ']) {
    assert.equal(jobFromBody({ home: { sshKeys: [ok], image } }), null, String(image));
  }
  assert.deepEqual(HOME_IMAGES, ['charter-home', 'charter-hermes', 'charter-rattle-home']);
});

test('jobFromBody: { rattle: { files, prove? } } is a Rattle job, its files sorted so one crate is one job', () => {
  const files = { 'src/main.rt': 'fn main() {}', 'proofs/Lib.antt': 'p', 'specs/a/B.antt': 's' };
  const job = jobFromBody({ rattle: { files } })!;
  assert.equal(job.image, RATTLE_IMAGE);
  assert.equal(job.args.PROVE, '1');
  assert.deepEqual(JSON.parse(job.args.FILES!), files);
  assert.deepEqual(jobFromBody({ rattle: { files: Object.fromEntries(Object.entries(files).reverse()) } }), job);
  assert.equal(jobFromBody({ rattle: { files, prove: false } })!.args.PROVE, '0');
});

test('jobFromBody refuses a Rattle crate with a build file, a path outside its folders, no single root, or too much in it', () => {
  const root = { 'src/main.rt': 'fn main() {}' };
  const bad: [string, unknown][] = [
    ['no files', {}], ['an array', { files: [] }], ['empty', { files: {} }], ['no root', { files: { 'src/lib.rt': '' } }],
    ['two roots', { files: { ...root, 'src/main.rs': '' } }], ['a build file', { files: { ...root, 'BUILD.bazel': '' } }],
    ['a build file in src', { files: { ...root, 'src/BUILD.bazel': '' } }], ['a climb', { files: { ...root, 'src/../x.rt': '' } }],
    ['absolute', { files: { ...root, '/src/x.rt': '' } }], ['a newline', { files: { ...root, 'src/x.rt\n': '' } }],
    ['names that differ by case', { files: { ...root, 'src/A.rt': '', 'src/a.rt': '' } }],
    ['a NUL', { files: { 'src/main.rt': 'a\0' } }], ['not text', { files: { 'src/main.rt': 5 } }],
    ['too many', { files: { ...root, ...Object.fromEntries(Array.from({ length: MAX_RATTLE_FILES }, (_, i) => [`src/f${i}.rt`, ''])) } }],
    ['too big', { files: { 'src/main.rt': 'x'.repeat(MAX_RATTLE_BYTES) } }],
    ['prove not a boolean', { files: root, prove: 'no' }], ['an unknown option', { files: root, axioms: ['x'] }],
  ];
  for (const [why, rattle] of bad) assert.equal(jobFromBody({ rattle }), null, why);
  assert.equal(jobFromBody({ rattle: { files: root }, python: { script: 'print(1)' } }), null, 'one job per lease');
});

test('the largest crate, escaped twice on its way to the host, fits the body a host reads', async () => {
  // A quote is the worst case: two bytes in FILES, four in the body.
  const text = '"'.repeat(32_700);
  const job = jobFromBody({ rattle: { files: { 'src/main.rt': text } } })!;
  const app = express().use(rawJson).post('/', (req, res) => void res.json(req.body));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const body = JSON.stringify({ job });
    assert.ok(body.length > 130_000);
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.deepEqual(await r.json(), { job });
  } finally {
    server.close();
  }
});
