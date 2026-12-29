// Published files on the host in Rattle (rattle/host/src/site.rt), against parseSite and serveSite of src/host/site.ts on the same bytes. The cases are those of
// src/host/site.test.ts. How often the files are read, and what Docker is asked, is in web.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { parseSite, serveSite, type SiteRead } from '../host/site.js';
import { SITE_MAX_BYTES, SITE_MAX_FILES, tarOf } from '../publish.js';
import { askHost } from './ask.js';
import { archive } from './webs.js';

const skip = coreRunsHere();
type Files = Record<string, string>;
/** The files, or why there are none. */
type Read = Files | 'too_big' | 'bad';

function theirs(tar: Buffer): Read {
  try {
    const it = parseSite(tar);
    return it === 'too_big' ? it : Object.fromEntries([...it].map(([name, data]) => [name, data.toString('base64')]));
  } catch {
    return 'bad';
  }
}
/** Reads a few MiB of questions at a time. */
async function ours(tars: Buffer[]): Promise<Read[]> {
  const got = await askHost(tars.map((bytes) => ({ op: 'w', bytes })), 120_000);
  return got.map((a) => {
    if (a.ok) return Object.fromEntries(JSON.parse(a.bytes.toString()) as Array<[string, string]>);
    assert.match(a.bytes.toString(), /^(too_big|bad)$/);
    return a.bytes.toString() as Read;
  });
}
const both = async (tar: Buffer): Promise<Read> => {
  const [our] = await ours([tar]);
  assert.deepEqual(our, theirs(tar));
  return our!;
};
const texts = (it: Read): Read => (typeof it === 'string' ? it : Object.fromEntries(Object.entries(it).map(([name, data]) => [name, Buffer.from(data, 'base64').toString()])));

test('regular files are kept by their path in the folder, long and non-ASCII names too', { skip }, async () => {
  const files = { 'index.html': 'hi', 'a/b.css': 'x', [`${'d'.repeat(90)}/${'f'.repeat(90)}.html`]: 'long', '\u00e9t\u00e9.html': 'e', empty: '' };
  assert.deepEqual(texts(await both(archive(files))), files);
});

test('a real tar with symlinks and hard links gives only the regular files', { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'site-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pub = join(dir, 'charter-public');
  mkdirSync(join(pub, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'secret'), 'secret');
  writeFileSync(join(pub, 'a.txt'), 'a');
  writeFileSync(join(pub, 'sub', 'b.txt'), 'b');
  for (const [to, name] of [['/etc/passwd', 'passwd'], ['../secret', 'secret'], ['/etc', 'etc']] as const) symlinkSync(to, join(pub, name));
  linkSync(join(pub, 'a.txt'), join(pub, 'z-hard.txt'));
  execFileSync('mkfifo', [join(pub, 'pipe')]);
  for (const format of ['ustar', 'pax', 'gnu']) {
    const got = texts(await both(execFileSync('tar', ['--format', format, '-cf', '-', '-C', dir, 'charter-public'])));
    assert.deepEqual(Object.values(got).sort(), ['a', 'b'], format);
  }
});

test('names that climb out, hidden names and names outside the folder are left out; .well-known stays', { skip }, async () => {
  const names = ['charter-public/../evil', 'other/file', '/charter-public/a', './charter-public/a', 'charter-public', 'charter-public/', 'charter-public//a', 'charter-public/a/../../b', 'charter-public/./a', '..', '/etc/passwd', 'charter-publicx/a',
    'charter-public/.env', 'charter-public/.git/config', 'charter-public/a/.b/c', 'charter-public/...', 'charter-public/.well-known/card.json', 'charter-public/a\\..\\b'];
  const got = texts(await both(tarOf(names.map((path) => ({ path, data: Buffer.from('x') })))));
  assert.deepEqual(got, { '.well-known/card.json': 'x', 'a\\..\\b': 'x' });
});

test('over the file cap the whole site is too big, and a cut or damaged archive is refused', { skip }, async () => {
  const many = (n: number): Buffer => archive(Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, ''])));
  assert.equal(Object.keys(await both(many(SITE_MAX_FILES))).length, SITE_MAX_FILES);
  assert.equal(await both(many(SITE_MAX_FILES + 1)), 'too_big');
  const tar = archive({ a: 'x'.repeat(2000) });
  assert.equal(await both(tar.subarray(0, 1024)), 'bad');
  assert.equal(await both(Buffer.alloc(0)), 'bad');
  const bad = Buffer.from(tar);
  bad.write('zzzzzzzz', 124);
  assert.equal(await both(bad), 'bad');
  // A size that is only said takes no memory: it is over what came.
  bad.write('77777777777\0', 124);
  assert.equal(await both(bad), 'bad');
  bad.write('777777777777', 124);
  assert.equal(await both(bad), 'bad');
  // Exactly the most, and a byte more, are in the next test.
});

/** One header block, with fields of any form. */
function header(fields: { name?: Buffer; size?: string; type?: string; prefix?: Buffer }): Buffer {
  const h = Buffer.alloc(512);
  (fields.name ?? Buffer.alloc(0)).copy(h, 0, 0, 100);
  h.write(fields.size ?? '00000000000\0', 124, 12, 'latin1');
  h.write(fields.type ?? '0', 156, 1, 'latin1');
  h.write('ustar\u000000', 257);
  (fields.prefix ?? Buffer.alloc(0)).copy(h, 345, 0, 155);
  return h;
}

test('20,000 damaged archives give what TypeScript gives, or are refused', { skip, timeout: 240_000 }, async (t) => {
  const seed = 20261224;
  const below = seeded(seed);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const part = (): Buffer => pick([Buffer.from('a'), Buffer.from('index.html'), Buffer.from('b.c'), Buffer.from('..'), Buffer.from('.x'), Buffer.from('.well-known'), Buffer.from(''), Buffer.from('\u00e9'), Buffer.from([0xff]), Buffer.from([0xe2, 0x82]), Buffer.from('d'.repeat(60)), Buffer.from(' ')]);
  const name = (): Buffer => Buffer.concat([Buffer.from(pick(['charter-public', 'charter-public', 'charter-public', 'charter-public', 'other', ''])), ...Array.from({ length: below(4) }, () => Buffer.concat([Buffer.from('/'), part()]))]);
  const pax = (): Buffer => Buffer.concat(Array.from({ length: 1 + below(3) }, () => {
    const rest = Buffer.concat([Buffer.from(` ${pick(['path', 'path', 'path', 'size', 'linkpath', 'x'])}=`), name(), Buffer.from(pick(['\n', '\n', '\n', '\n', '']))]);
    let n = rest.length + 1;
    while (String(n).length + rest.length !== n) n = String(n).length + rest.length;
    return Buffer.concat([Buffer.from(below(20) ? String(n) : pick(['0', '1', '3', '-5', ' 9', '0x1f', '1e1', '+9', '9.0', 'x', '', '99999999999999999999', String(n + 1), String(n - 1), `0${n}`])), rest]);
  }));
  const octal = (n: number): string => (below(30) ? `${n.toString(8).padStart(11, '0')}\0` : pick([`${n.toString(8)} `, `  ${n.toString(8)}\0`, `${n.toString(8)}\n`, `${n.toString(8)}\0zz`, `${n.toString(8).padStart(12, '0')}`, '', ' ', '8', '-1', `\u00a0${n.toString(8)}\0`, `${n.toString(8)}\v`, '\x80\0\0\0\0\0\0\0\0\0\0\x01', '1 1']));
  const entry = (): Buffer => {
    const type = pick(['0', '0', '0', '0', '\0', 'x', 'x', 'g', 'L', '5', '2', '1', '3', '7', 'X']);
    const data = type === 'x' ? pax() : type === 'L' ? Buffer.concat([name(), Buffer.alloc(1)]) : Buffer.alloc(pick([0, 1, 5, 511, 512, 513, 1100]), pick(['x', 'yz', '\0']));
    const n = name();
    return Buffer.concat([header({ name: n, type, size: octal(data.length), prefix: below(8) ? undefined : name() }), data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  };
  const damage = (tar: Buffer): Buffer => {
    const it = Buffer.from(tar);
    const at = below(it.length);
    switch (below(6)) {
      case 0: return it.subarray(0, at);
      case 1: it[at] = below(256); return it;
      case 2: { const block = 512 * below(it.length / 512); it[block + pick([124, 130, 134, 135, 156, 0, 14, 15, 345])]! ^= 1 << below(8); return it; }
      case 3: return Buffer.concat([it.subarray(0, at), it.subarray(at + 1 + below(600))]);
      case 4: { const [x, y] = [512 * below(it.length / 512), 512 * below(it.length / 512)]; it.copyWithin(x, y, y + 512); return it; }
      default: return Buffer.concat([it.subarray(0, at), Buffer.from([below(256)]), it.subarray(at)]);
    }
  };
  const tars = Array.from({ length: 20_000 }, (_, i) => {
    const whole = Buffer.concat([...Array.from({ length: 1 + below(5) }, entry), Buffer.alloc(pick([1024, 1024, 1024, 512, 0]))]);
    return i % 4 === 0 ? whole : damage(whole);
  });
  const counts = { files: 0, empty: 0, bad: 0, stricter: 0 };
  const got: Read[] = [];
  for (let at = 0; at < tars.length; at += 4_000) got.push(...(await ours(tars.slice(at, at + 4_000))));
  const reasons: Record<string, number> = {};
  tars.forEach((tar, i) => {
    const [our, their] = [got[i]!, theirs(tar)];
    if (our === 'bad' && their !== 'bad') {
      counts.stricter++;
      // Only for a number in another form than digits: JavaScript takes `1e1` and `0x1f` as the length of a record, and trims more than spaces from a size.
      const why = /[^0-7\0 -~]|[\t\n\v\f\r]/.test(tar.toString('latin1')) || /(^|[\0\n])(\+\d+|0x[0-9a-f]+|\d+e\d+|\d+\.0*)? [a-z]+=/.test(tar.toString('latin1'));
      assert.ok(why, `${i}: ${tar.toString('base64')}`);
      reasons.numbers = (reasons.numbers ?? 0) + 1;
      return;
    }
    assert.deepEqual(our, their, `${i}: ${tar.toString('base64')}`);
    if (our === 'bad') counts.bad++;
    else if (Object.keys(our).length === 0) counts.empty++;
    else counts.files++;
  });
  t.diagnostic(`seed ${seed}: ${JSON.stringify(counts)}`);
  assert.ok(counts.files > 2_000 && counts.bad > 3_000 && counts.stricter < 400, JSON.stringify(counts));
});

// ---- Answers

type Given = { status: number; headers: Record<string, string>; body: string };
/** What serveSite does to a request. */
function given(site: SiteRead, method: string, url: string): Given {
  const it: Given = { status: 0, headers: {}, body: '' };
  const res = {
    writeHead: (status: number, headers: Record<string, string | number>) => { it.status = status; it.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)])); },
    end: (body?: Buffer | string) => { it.body = Buffer.from(body ?? '').toString('base64'); },
  };
  serveSite(site, { method, url } as IncomingMessage, res as unknown as ServerResponse);
  // Its server adds the length to a note, and leaves its body out for HEAD.
  if (it.headers['content-length'] === undefined) it.headers['content-length'] = String(Buffer.from(it.body, 'base64').length);
  if (method === 'HEAD') it.body = '';
  return it;
}

test('10,000 requests to published files get the answers of the TypeScript host', { skip, timeout: 120_000 }, async (t) => {
  const seed = 20261225;
  const below = seeded(seed);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const types = ['html', 'htm', 'css', 'js', 'mjs', 'json', 'txt', 'md', 'csv', 'xml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'woff', 'woff2', 'ttf', 'otf', 'wasm', 'pdf', 'mp3', 'mp4', 'webm', 'webmanifest'];
  const names = ['index.html', 'docs/index.html', 'docs/a b.txt', 'a%b', "x!~*'()-_.y", '\u00e9/index.html', '\u00e9.HTML', '.well-known/card.json', 'plain', 'a.', 'a.b-c', 'constructor', 'x.constructor', 'x.__proto__', 'deep/er/index.html', 'deep/er/b.tar.GZ', ...types.map((it) => `f.${it}`)];
  const tar = archive(Object.fromEntries(names.map((it) => [it, `(${it})`])));
  const site = parseSite(tar);
  const pieces = ['/', '//', '..', '.', '.env', '%2e', '%2E%2e', '%2f', '%', '%zz', '%C3%A9', '%c3', '%00', '%20', '%25', 'docs', 'index.html', '?', '?a=1', '&', '%ED%A0%80', '%C0%AF', '%F4%90%80%80', '+', 'x', ...names.map(encodeURIComponent)];
  const cases = Array.from({ length: 10_000 }, (_, i) => {
    const file = names[i % names.length]!.split('/').map(encodeURIComponent).join('/');
    const target = i % 3 === 0 ? `/${file}` : i % 3 === 1 ? `/${file.replace(/index\.html$/, '').replace(/\/$/, pick(['', '/']))}${pick(['', '?', '?x', '?x?y'])}` : `/${Array.from({ length: below(5) }, () => pick(pieces)).join(pick(['/', '']))}`;
    return { method: pick(['GET', 'GET', 'GET', 'HEAD', 'POST', 'get', 'OPTIONS']), target, state: below(20) ? 'files' : pick(['none', 'too_big'] as const) };
  });
  const got = await askHost(cases.map(({ method, target, state }) => ({ op: 'W', bytes: Buffer.concat([Buffer.from(`${JSON.stringify([method, target, state])}\n`), state === 'files' ? tar : Buffer.alloc(0)]) })), 120_000);
  const counts: Record<number, number> = {};
  cases.forEach(({ method, target, state }, i) => {
    assert.ok(got[i]!.ok, `${method} ${target}: ${got[i]!.bytes}`);
    const [status, headers, body] = JSON.parse(got[i]!.bytes.toString()) as [number, Array<[string, string]>, string];
    const their = given(state === 'files' ? site : state as SiteRead, method, target);
    assert.deepEqual({ status, headers: Object.fromEntries(headers), body }, their, `${method} ${target} ${state}`);
    counts[status] = (counts[status] ?? 0) + 1;
  });
  t.diagnostic(`seed ${seed}: ${JSON.stringify(counts)}`);
  assert.ok(counts[200]! > 3_000 && counts[308]! > 50 && counts[404]! > 500 && counts[405]! > 1_000 && counts[503]! > 50, JSON.stringify(counts));
});

test('names that are no UTF-8 are read and found as TypeScript does, long ones too', { skip }, async () => {
  const entry = (h: Parameters<typeof header>[0], data: Buffer): Buffer => Buffer.concat([header({ ...h, size: `${data.length.toString(8).padStart(11, '0')}\0` }), data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  const at = (...bytes: number[]): Buffer => Buffer.concat([Buffer.from('charter-public/'), Buffer.from(bytes)]);
  const long = Buffer.concat([at(), Buffer.alloc(300, 0xff), Buffer.from('.txt')]);
  const record = Buffer.concat([Buffer.from(`${long.length + 10} path=`), long, Buffer.from('\n')]);
  // The first two read the same, so the second is served.
  const tar = Buffer.concat([entry({ name: at(0xff) }, Buffer.from('one')), entry({ name: at(0xfe) }, Buffer.from('two')), entry({ name: at(0xe2, 0x82, 0x2f, 0x61) }, Buffer.from('three')),
    entry({ name: Buffer.from([0xe9]), prefix: Buffer.from('charter-public/p') }, Buffer.from('four')), entry({ type: 'x' }, record), entry({ name: Buffer.from('short') }, Buffer.from('five')), Buffer.alloc(1024)]);
  const names = { '\ufffd': 'two', '\ufffd/a': 'three', 'p/\ufffd': 'four', [`${'\ufffd'.repeat(300)}.txt`]: 'five' };
  assert.deepEqual(texts(await both(tar)), names);
  const site = parseSite(tar);
  const targets = [...Object.keys(names).map((it) => `/${it.split('/').map(encodeURIComponent).join('/')}`), '/%ff', '/%fe', '/%EF%BF'];
  const got = await askHost(targets.map((target) => ({ op: 'W', bytes: Buffer.concat([Buffer.from(`${JSON.stringify(['GET', target, 'files'])}\n`), tar]) })), 60_000);
  targets.forEach((target, i) => {
    const [status, headers, body] = JSON.parse(got[i]!.bytes.toString()) as [number, Array<[string, string]>, string];
    assert.deepEqual({ status, headers: Object.fromEntries(headers), body }, given(site, 'GET', target), target);
  });
});

test('a whole site of 20 MiB is served, and one byte more is too big', { skip, timeout: 60_000 }, async (t) => {
  const { call, up, webHost } = await import('./webs.js');
  const { w, port } = await webHost(t, 'ours');
  const half = Buffer.alloc(SITE_MAX_BYTES / 2, 'ab');
  const [full, over] = [await up(w, 0, 'static'), await up(w, 1, 'static')];
  w.town.published.set(`charter-${full.id}`, archive({ a: half, b: half }));
  w.town.published.set(`charter-${over.id}`, archive({ a: half, b: half, c: 'x' }));
  const it = await call(port, full.name, { path: '/b' });
  assert.deepEqual([it.status, it.body.length], [200, half.length]);
  assert.ok(it.body === half.toString());
  assert.deepEqual([(await call(port, over.name, { path: '/a' })).body], ['The files published here are over the limit (20 MiB or 1000 files).\n']);
  // Over what an archive may have, so Docker is hung up on while it still writes.
  const third = await up(w, 2, 'static');
  w.town.published.set(`charter-${third.id}`, Buffer.alloc(40 * 1024 * 1024, 1));
  assert.match((await call(port, third.name)).body, /over the limit/);
});
