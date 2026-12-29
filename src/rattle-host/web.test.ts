// Homes' web names on the host in Rattle (rattle/host/src/web.rt, rattle/base/src/http/relay.rt), against src/host/web.ts in src/host/main.ts, and what only
// the first refuses. All of it is in one file, since each home has a port of this machine and files run side by side. The cases are those of src/host/web.test.ts, to a whole host of each kind.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { request as secure } from 'node:https';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import { SITE_MAX_BYTES } from '../publish.js';
import { caddy, freePort } from '../rattle-base/serve.js';
import { DOMAIN, archive, call, keyOf, memory, raw, rawHome, serveAt, times, up, webHost, type Told, type Up, type WebHost } from './webs.js';
import { KINDS, type Kind } from './world.js';

const skip = coreRunsHere();
const NOBODY = `h${'f'.repeat(16)}.${DOMAIN}`;
const FILES = { 'index.html': '<h1>home</h1>', 'docs/index.html': 'docs', 'app.js': '1', 'a b.txt': 'space', '.well-known/card.json': '{}', 'x.CONSTRUCTOR': 'odd', '\u00e9t\u00e9.html': 'e' };
/** Headers that belong to a connection, and the time. */
const OWN = ['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'date'];

/** The bytes of a text in UTF-8, each as one character. */
const utf8 = (text: string): string => Buffer.from(text).toString('latin1');

/** One script to a host with web names: what each request got, and what the home's own server saw. */
async function script(t: TestContext, kind: Kind) {
  const { w, port } = await webHost(t, kind);
  const a = await up(w, 0);
  const steps: Array<[string, unknown]> = [];
  const plain = (text: string): string => text.replaceAll(a.homeId, '<home>').replace(/until \d{4}-[^ ]*Z/, 'until <time>');
  const note = async (about: string, got: Promise<Told>): Promise<Told> => {
    const it = await got.catch((e: unknown) => { throw new Error(`${kind}, ${about}: ${String(e)}`); });
    const headers = Object.fromEntries(Object.entries(it.headers).filter(([name]) => !OWN.includes(name)).map(([name, v]) => [name, name === 'retry-after' ? 'seconds' : v]));
    steps.push([about, { status: it.status, headers, body: plain(it.body) }]);
    return it;
  };
  const get = (about: string, path: string, host = a.name) => note(about, call(port, host, { path }));
  const web = async (v: unknown) => assert.equal((await w.ask('POST', `/v1/leases/${a.id}/web`, { web: v })).status, 200);
  /** A copy of the files is kept for 10 seconds. A new lease has none, so what is published changes with one. */
  const again = async (at: Up, archived?: Buffer | number): Promise<Up> => {
    await w.kill();
    await w.start(kind);
    if (archived === undefined) w.town.published.delete(`charter-${at.id}`);
    else w.town.published.set(`charter-${at.id}`, archived);
    return at;
  };

  const { json: offer } = await w.ask('GET', '/v1/offer');
  steps.push(['the offer', offer.home], ['where the home is', JSON.parse(plain(JSON.stringify(w.lease(a.id).access)))]);

  // The home's own server
  const seen: unknown[] = [];
  const home = await serveAt(t, a.port, (req, res) => {
    let body = '';
    req.on('data', (part) => { body += String(part); });
    req.on('end', () => {
      const { connection: _, ...headers } = req.headers;
      seen.push({ method: req.method, url: req.url, headers: JSON.parse(plain(JSON.stringify(headers))) as unknown, body });
      if (req.url === '/hop') res.writeHead(200, { connection: 'x-up-secret', 'x-up-secret': 'drop', 'x-keep': 'yes', 'proxy-authenticate': 'Basic' });
      else if (req.url === '/two') res.writeHead(200, { 'set-cookie': ['a=1', 'b=2'] });
      else if (req.url === '/none') return res.writeHead(204).end();
      else if (req.url === '/same') return res.writeHead(304, { etag: '"x"' }).end();
      else if (req.url === '/moved') res.writeHead(302, { location: 'https://a.example/x' });
      else res.writeHead(201, { 'content-type': 'application/json', 'x-from-home': 'yes' });
      res.end('{"ok":true}');
    });
  });
  await note('a request with a body', call(port, a.name, { method: 'POST', path: '/pay?x=1&y=%20', body: 'hello', headers: { 'content-type': 'text/plain' } }));
  await note('a body that waits to be asked for', call(port, a.name, { method: 'POST', path: '/pay', body: 'hello', headers: { expect: '100-continue', 'content-length': '5' } }));
  await note('a body in chunks', call(port, a.name, { method: 'PUT', path: '/pay', body: 'hello', headers: { 'transfer-encoding': 'chunked' } }));
  await note('a GET with a body', call(port, a.name, { path: '/get', body: 'hello', headers: { 'content-length': '5' } }));
  await note('HEAD', call(port, a.name, { method: 'HEAD' }));
  await note('a name in capitals, with a port', call(port, `${a.name.toUpperCase()}:443`));
  await note('hop by hop', call(port, a.name, { path: '/hop', headers: { connection: 'x-req-secret, keep-alive', 'x-req-secret': 'drop', 'x-pass': 'ok', te: 'trailers', 'proxy-authorization': 'x', 'x-forwarded-for': '1.2.3.4' } }));
  await note('an upgrade', call(port, a.name, { path: '/ws', headers: { connection: 'upgrade', upgrade: 'websocket' } }));
  for (const path of ['/two', '/none', '/same', '/moved', '//a//../b', '/%zz', '/?', '/a?b?c']) await get(path, path);

  // Names that are no home, and the question of Caddy
  for (const host of [NOBODY, DOMAIN, 'example.com', `x.${a.name}`, `${a.name}.`, a.name.replace('.', 'a.'), '127.0.0.1']) await get(`no home: ${plain(host)}`, '/', host);
  for (const name of [a.name, a.name.toUpperCase(), `${a.name}:443`, NOBODY, DOMAIN, '']) await get(`may it have a certificate: ${plain(name)}`, `/ask?domain=${name}`, '127.0.0.1');
  await get('a question with no name', '/ask', '127.0.0.1');
  await get('a question with two', `/ask?a=1&domain=${a.name}&domain=x`, 'x.example');
  await get('a question to a home', `/ask?domain=${a.name}`);
  await get('a path that is no path', '//[invalid', '127.0.0.1');

  // Off, and files only
  await web(false);
  await get('off', '/');
  await get('off: no certificate', `/ask?domain=${a.name}`, '127.0.0.1');
  w.town.published.set(`charter-${a.id}`, archive(FILES));
  await web('static');
  const before = seen.length;
  for (const path of ['/', '/app.js?v=1', '/a%20b.txt', '/.well-known/card.json', '/docs/', '/docs?x=1', '/docs?x=1?y', '/docs', '/x.CONSTRUCTOR', '/%C3%A9t%C3%A9.html', '/index.html',
    '/../secret', '/%2e%2e/secret', '/docs/..%2f..%2fetc/passwd', '/.env', '/nope', '/%zz', '/%', '/%C3', '/a%00b', '//evil.example/..', '/docs//', '/docs/index.html/', '/?', '//']) await get(`files: ${path}`, path);
  const head = await note('files: HEAD', call(port, a.name, { method: 'HEAD' }));
  assert.equal(head.headers['content-length'], '13');
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) await note(`files: ${method}`, call(port, a.name, { method, body: method === 'POST' ? 'x' : undefined }));
  await get('files: a certificate', `/ask?domain=${a.name}`, '127.0.0.1');
  assert.equal(seen.length, before, 'the home\'s own server is never asked');
  await again(a);
  await get('nothing is published', '/');
  await again(a, archive({ a: Buffer.alloc(SITE_MAX_BYTES), b: 'x' }));
  await get('too much is published', '/index.html');
  await again(a, 500);
  await get('it can\'t be read', '/');
  await again(a, archive({ a: 'x'.repeat(2000) }).subarray(0, 1024));
  await get('the archive is cut short', '/');
  await again(a, archive(FILES));
  w.town.copying = () => web(false);
  await get('taken down while the files are read', '/');
  w.town.copying = () => undefined;

  // Full web: the files when nothing in the home answers
  await web(true);
  await again(a, archive(FILES));
  await get('the home\'s own server is first', '/');
  await home.stop();
  // Values with any byte from 0x80 to 0xff, UTF-8 or not, and a tab. The bytes that arrive on both sides, in lines whose names are in lower case.
  const every = String.fromCharCode(...Array.from({ length: 128 }, (_, i) => 128 + i));
  const lines = (text: string): string[] => text.split('\r\n\r\n')[0]!.split('\r\n').slice(1).map((line) => line.replace(/^[^:]*/, (name) => name.toLowerCase())).filter((line) => /^(cookie|x-|content-disposition|set-cookie)/.test(line)).sort();
  const wide = await rawHome(t, a.port, (socket) => socket.end(Buffer.from(`HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename="${utf8('r\u00e9sum\u00e9 \u4e2d.pdf')}"\r\nX-Every: ${every}\r\nX-Plain: a\tb\r\nSet-Cookie: a=${utf8('\u00e9')}\r\nSet-Cookie: b=\xff\r\nContent-Length: 2\r\n\r\nok`, 'latin1')));
  const answered = await raw(port, Buffer.from(`GET /wide HTTP/1.1\r\nHost: ${a.name}\r\nCookie: name=${utf8('Zo\u00eb \ud83d\ude00')}; x=\xe9\r\nX-Every: ${every}\r\nX-Ends: \xa0 a \x85\r\nConnection: close\r\n\r\n`, 'latin1'));
  steps.push(['bytes over 0x7f', { home: lines(wide.got[0]!), client: lines(answered.text), body: answered.text.slice(-2) }]);
  assert.equal(lines(wide.got[0]!).length, 3, wide.got[0]);
  assert.equal(lines(answered.text).length, 5, answered.text);
  await wide.stop();
  await get('with none, the files', '/');
  await note('with none, HEAD', call(port, a.name, { method: 'HEAD', path: '/app.js' }));
  await note('with none, POST', call(port, a.name, { method: 'POST', body: 'x' }));
  await again(a);
  await get('and no files', '/');

  // Asleep. A request never wakes it, and its files are not read.
  const [copies, day] = [w.town.copies.length, 24 * 3_600_000];
  const wakeAt = Math.floor((Date.now() + day / 24 * 6) / 60_000) * 60_000;
  assert.equal((await w.ask('POST', `/v1/leases/${a.id}/sleep`, { wakeAt, allowShort: true })).status, 200);
  await w.until('it sleeps', () => w.lease(a.id).sleep?.phase === 'asleep');
  const asleep = await note('asleep', call(port, a.name, { method: 'POST', path: '/wake?wake=1', body: 'wake up' }));
  assert.ok(Math.abs(Number(asleep.headers['retry-after']) - (wakeAt - Date.now()) / 1000) < 3, String(asleep.headers['retry-after']));
  await get('asleep: a certificate', `/ask?domain=${a.name}`, '127.0.0.1');
  await web('static');
  await get('asleep, files only', '/');
  await web(false);
  await get('asleep and off', '/');
  await web(true);
  assert.equal(w.lease(a.id).sleep?.phase, 'asleep');
  assert.equal(w.town.copies.length, copies);

  // Over
  await w.kill();
  const records = w.leases();
  assert.equal(records.length, 1);
  writeFileSync(`${w.dataDir}/leases.json`, JSON.stringify(records.map((l) => ({ ...l, state: 'closed', closedAt: Date.now(), closedReason: 'missed_tick' }))));
  await w.start(kind);
  await get('no lease runs in it', '/');
  await get('no lease runs in it: a certificate', `/ask?domain=${a.name}`, '127.0.0.1');
  await w.kill();
  return { steps, seen };
}

test('the same requests get the same answers from both hosts, and a home sees the same', { skip, timeout: 180_000 }, async (t) => {
  // One after the other: the homes of both are at the same ports.
  const theirs = await script(t, 'theirs');
  const ours = await script(t, 'ours');
  for (const [i, step] of theirs.steps.entries()) assert.deepEqual(ours.steps[i], step);
  assert.equal(ours.steps.length, theirs.steps.length);
  for (const [i, it] of theirs.seen.entries()) assert.deepEqual(ours.seen[i], it);
  assert.equal(ours.seen.length, theirs.seen.length);
  // What the first of these say, so that two hosts with one fault do not pass.
  const status = (about: string): unknown => (ours.steps.find(([name]) => name === about)![1] as Told).status;
  assert.deepEqual(['a request with a body', 'no home: example.com', 'off', 'asleep', 'files: /', 'files: /docs', 'files: POST', 'too much is published', 'with none, the files', 'with none, POST'].map(status),
    [201, 404, 404, 503, 200, 308, 405, 503, 200, 502]);
  t.diagnostic(`${ours.steps.length} steps`);
});

test('a home that is down waiting for its disk or Docker is not served', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  let asked = 0;
  await serveAt(t, a.port, (_req, res) => { asked++; res.end('here'); });
  assert.equal((await call(port, a.name)).body, 'here');
  await w.kill();
  w.town.reboot();
  w.town.hook = (call_) => (call_ === 'start' ? 'no such device' : undefined);
  await w.start('ours');
  const got = await call(port, a.name);
  assert.deepEqual([got.status, got.body], [503, 'This home is not running.\n']);
  assert.equal(asked, 1);
  w.town.hook = () => undefined;
});

/** Opens a request whose answer goes on, and says when it is over. */
function follow(port: number, name: string, path = '/'): { parts: string[]; closed: Promise<number>; isClosed: () => boolean; leave: () => void; isWhole: () => boolean } {
  const parts: string[] = [];
  let [over, whole] = [false, false];
  const req = request({ host: '127.0.0.1', port, path, headers: { host: name }, agent: false });
  const closed = new Promise<number>((resolve) => {
    const end = (): void => { if (!over) { over = true; resolve(Date.now()); } };
    req.on('error', end);
    req.on('response', (res) => {
      res.on('data', (part: Buffer) => parts.push(part.toString('latin1')));
      res.on('end', () => { whole = res.complete; });
      res.on('error', () => undefined);
      res.on('close', end);
    });
  });
  req.end();
  return { parts, closed, isClosed: () => over, leave: () => req.destroy(), isWhole: () => whole };
}

test('a home taken down mid-download is cut within 5 seconds', { skip, timeout: 120_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const homes = [await up(w, 0), await up(w, 1), await up(w, 2)];
  let left = 0;
  for (const it of homes) {
    await serveAt(t, it.port, (req, res) => {
      res.on('close', () => left++);
      if (req.url === '/drip') {
        res.writeHead(200);
        const drip = setInterval(() => res.write('drip\n'), 20);
        return void res.on('close', () => clearInterval(drip));
      }
      // Longer than any buffer on the way, to a client that does not read. And one that never comes.
      if (req.url === '/large') return void res.writeHead(200, { 'content-length': 1e9 }).write(Buffer.alloc(3e7));
    });
  }
  const [off, slept, only] = homes as [Up, Up, Up];
  const down = async (it: Up, by: () => Promise<unknown>): Promise<void> => {
    const drip = follow(port, it.name, '/drip');
    const waits = follow(port, it.name, '/never');
    const stuck = connect(port, '127.0.0.1').on('error', () => undefined);
    stuck.write(`GET /large HTTP/1.1\r\nHost: ${it.name}\r\n\r\n`);
    await w.until('it flows', () => drip.parts.length > 3);
    await sleep(300);
    assert.equal(drip.isClosed(), false);
    const before = left;
    const at = Date.now();
    await by();
    const ms = (await drip.closed) - at;
    assert.ok(ms <= 5_000, `cut after ${ms} ms`);
    assert.equal(drip.isWhole(), false, 'a cut answer does not look whole');
    await waits.closed;
    await w.until('the home was let go', () => left >= before + 3, 5_000);
    assert.ok(Date.now() - at <= 5_500);
    stuck.destroy();
  };
  await down(off, () => w.ask('POST', `/v1/leases/${off.id}/web`, { web: false }));
  await down(slept, () => w.ask('POST', `/v1/leases/${slept.id}/sleep`, {}));
  await down(only, () => w.ask('POST', `/v1/leases/${only.id}/web`, { web: 'static' }));
  // A file of the host's own copy, to a client that takes it slowly.
  w.town.published.set(`charter-${only.id}`, archive({ 'large.bin': Buffer.alloc(19 * 1024 * 1024) }));
  const slow = connect(port, '127.0.0.1').on('error', () => undefined);
  let got = 0;
  let isOver = false;
  slow.on('close', () => { isOver = true; });
  slow.write(`GET /large.bin HTTP/1.1\r\nHost: ${only.name}\r\n\r\n`);
  slow.on('data', (part: Buffer) => { got += part.length; slow.pause(); setTimeout(() => slow.resume(), 100); });
  await w.until('the file comes', () => got > 0);
  const at = Date.now();
  await w.ask('POST', `/v1/leases/${only.id}/web`, { web: false });
  // What Linux holds for the client still comes, so it takes the rest quickly after the 5 seconds. The host keeps none of its file open.
  await sleep(5_000 - (Date.now() - at));
  slow.removeAllListeners('data').on('data', (part: Buffer) => { got += part.length; }).resume();
  await w.until('it is cut', () => isOver, 500);
  assert.ok(got < 19 * 1024 * 1024, `${got} bytes`);
});

test('how long a home may take: to start its answer, and not between two parts of it', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours', times({ answer: 500, request: 4_000, taken: 1_500 }));
  const a = await up(w, 0);
  w.town.published.set(`charter-${a.id}`, archive(FILES));
  await serveAt(t, a.port, (req, res) => {
    if (req.url === '/late') return void setTimeout(() => res.end('too late'), 1_500);
    if (req.url === '/take') return void req.on('data', () => undefined).on('end', () => res.end('taken'));
    if (req.url === '/upload') return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('first');
    setTimeout(() => res.end('second'), 2_500);
  });
  await Promise.all([
    call(port, a.name).then((it) => assert.deepEqual([it.status, it.body], [200, 'firstsecond'])),
    // Late is not the same as absent: its files are not given in its place.
    call(port, a.name, { path: '/late' }).then((it) => assert.deepEqual([it.status, it.body], [502, 'Nothing in this home is answering on port 8080.\n'])),
    // A client that sends its body too slowly.
    (async () => {
      const at = Date.now();
      const socket = connect(port, '127.0.0.1').on('error', () => undefined);
      socket.resume();
      socket.write(`POST /upload HTTP/1.1\r\nHost: ${a.name}\r\nContent-Length: 1000\r\n\r\n`);
      const drip = setInterval(() => socket.write('x'), 200);
      await once(socket, 'close');
      clearInterval(drip);
      assert.ok(Date.now() - at >= 3_500 && Date.now() - at < 8_000, `${Date.now() - at} ms`);
    })(),
    // A body that comes slowly, but in time, from a client that waits to be asked for it.
    (async () => {
      const socket = connect(port, '127.0.0.1');
      let text = '';
      socket.on('data', (part: Buffer) => { text += String(part); });
      socket.write(`POST /take HTTP/1.1\r\nHost: ${a.name}\r\nExpect: 100-continue\r\nContent-Length: 6\r\n\r\n`);
      await w.until('it is asked for the body', () => text === 'HTTP/1.1 100 Continue\r\n\r\n');
      for (const part of ['ab', 'cd', 'ef']) { await sleep(300); socket.write(part); }
      await w.until('it is answered', () => text.includes('taken'));
      socket.destroy();
    })(),
  ]);
});

test('a client that takes nothing is let go, and one that leaves lets the home go', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours', times({ answer: 500, request: 4_000, taken: 1_500 }));
  const a = await up(w, 0);
  let left = 0;
  await serveAt(t, a.port, (req, res) => {
    res.on('close', () => left++);
    res.writeHead(200);
    res.write(req.url === '/large' ? Buffer.alloc(3e7) : 'first');
  });
  const stuck = connect(port, '127.0.0.1').on('error', () => undefined);
  stuck.write(`GET /large HTTP/1.1\r\nHost: ${a.name}\r\n\r\n`);
  const at = Date.now();
  await w.until('it is let go', () => left === 1, 8_000);
  assert.ok(Date.now() - at >= 1_400);
  stuck.destroy();
  const it = follow(port, a.name);
  await w.until('it began', () => it.parts.length > 0);
  it.leave();
  await w.until('the home is let go', () => left === 2, 1_000);
});

// ---- What reaches a home, and what comes back

test('a request that could be read in two ways reaches no home', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  const home = await rawHome(t, a.port, (socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
  const head = (lines: string[], first = 'POST / HTTP/1.1', body = ''): string => [first, `Host: ${a.name}`, ...lines, '', body].join('\r\n');
  const bad: Record<string, string> = {
    'both lengths': head(['Content-Length: 5', 'Transfer-Encoding: chunked'], undefined, '0\r\n\r\n'),
    'two lengths': head(['Content-Length: 5', 'Content-Length: 6'], undefined, 'hello!'),
    'one length twice': head(['Content-Length: 5', 'Content-Length: 5'], undefined, 'hello'),
    'a list of lengths': head(['Content-Length: 5, 5'], undefined, 'hello'),
    'a length with a sign': head(['Content-Length: +5'], undefined, 'hello'),
    'another coding': head(['Transfer-Encoding: gzip, chunked'], undefined, '0\r\n\r\n'),
    'a coding twice': head(['Transfer-Encoding: chunked', 'Transfer-Encoding: chunked'], undefined, '0\r\n\r\n'),
    'a coding that is no coding': head(['Transfer-Encoding: xchunked'], undefined, '0\r\n\r\n'),
    'a space before the colon': head(['Content-Length : 5'], undefined, 'hello'),
    'a header in two lines': head(['X-A: b', ' Content-Length: 5'], undefined, 'hello'),
    'line feeds alone': `GET / HTTP/1.1\nHost: ${a.name}\n\n\r\n\r\n`,
    'a line feed alone in one line': `GET / HTTP/1.1\r\nHost: ${a.name}\r\nX: a\nContent-Length: 5\r\n\r\nhello`,
    'a carriage return alone': head(['X: a\rContent-Length: 5'], undefined, 'hello'),
    'a zero byte': head(['X: a\0b']),
    'a control character': head(['X: a\x01b']),
    'the one after 0x7e': head(['X: a\x7fb']),
    'a control character beside UTF-8': head([`X: \xc3\xa9\x1f`]),
    'a byte over 0x7f in a name': head(['X\u00e9: a']),
    'a byte over 0x7f in a method': head([], 'G\u00c9T / HTTP/1.1'),
    'a byte over 0x7f in a target': head([], 'GET /\u00e9 HTTP/1.1'),
    'a byte over 0x7f in a length': head(['Content-Length: 5\u00a0'], undefined, 'hello'),
    'a byte over 0x7f in a coding': head(['Transfer-Encoding: chunked\u0085'], undefined, '0\r\n\r\n'),
    'two hosts': head([`Host: ${NOBODY}`]),
    'one host twice': head([`Host: ${a.name}`]),
    'no host': 'GET / HTTP/1.1\r\n\r\n',
    'a whole address': head([], `GET http://${NOBODY}/ HTTP/1.1`),
    'a star': head([], 'OPTIONS * HTTP/1.1'),
    'a fragment': head([], 'GET /a#b HTTP/1.1'),
    CONNECT: head([], 'CONNECT /a HTTP/1.1'),
    'HTTP/2.0': head([], 'GET / HTTP/2.0'),
    'an old version with chunks': head(['Transfer-Encoding: chunked'], 'POST / HTTP/1.0', '0\r\n\r\n'),
    // Whoever drops these would leave the next one with another length, or another host.
    'a connection that names the length': head(['Connection: content-length', 'Content-Length: 5'], undefined, 'hello'),
    'a connection that names the coding': head(['Connection: close, Transfer-Encoding', 'Transfer-Encoding: chunked'], undefined, '0\r\n\r\n'),
    'a connection that names the host': head(['Connection: host']),
    'a head that is too long': head([`X: ${'a'.repeat(17_000)}`]),
    'too many headers': head(Array.from({ length: 1_100 }, () => 'x:y')),
  };
  for (const [about, bytes] of Object.entries(bad)) {
    const { text, isClosed } = await raw(port, Buffer.from(bytes, 'latin1'));
    assert.match(text, /^HTTP\/1\.1 400 /, about);
    assert.equal(text.match(/HTTP\/1\.1/g)!.length, 1, `${about}: one answer`);
    assert.ok(isClosed, about);
  }
  assert.deepEqual(home.got, []);
});

test('the main listener takes no byte over 0x7e in a header', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const health = (value: string): Buffer => Buffer.from(`GET /v1/health HTTP/1.1\r\nHost: ${NOBODY}\r\nX: ${value}\r\nConnection: close\r\n\r\n`, 'latin1');
  assert.match((await raw(w.port, health('a'))).text, /^HTTP\/1\.1 200 /);
  for (const value of ['\xc3\xa9', '\xe9', '\x80']) {
    assert.match((await raw(w.port, health(value))).text, /^HTTP\/1\.1 400 /);
    assert.match((await raw(port, health(value))).text, /^HTTP\/1\.1 404 /, 'that of the web names does');
  }
});

test('what the two hosts do in two ways: a header that comes twice, another Expect, a client that ends its side', { skip, timeout: 60_000 }, async (t) => {
  const got: Record<string, unknown> = {};
  for (const kind of KINDS) {
    const { w, port } = await webHost(t, kind);
    const a = await up(w, 0);
    const home = await rawHome(t, a.port, (socket) => setTimeout(() => socket.end('HTTP/1.1 200 OK\r\nX-A: 1\r\nX-A: 2\r\nServer: a\r\nServer: b\r\nSet-Cookie: a\r\nSet-Cookie: b\r\nContent-Length: 2\r\n\r\nok'), 300));
    const lines = (text: string): string[] => text.split('\r\n\r\n')[0]!.split('\r\n').slice(1).map((line) => line.toLowerCase()).filter((line) => /^(x-|user-agent|cookie|set-cookie|server|expect)/.test(line));
    const send = (more: string): Promise<{ text: string }> => raw(port, `GET / HTTP/1.1\r\nHost: ${a.name}\r\n${more}Connection: close\r\n\r\n`);
    const twice = await send('X-A: 1\r\nCookie: a=1\r\nX-A: 2\r\nCookie: b=2\r\nUser-Agent: a\r\nUser-Agent: b\r\n');
    const seen = lines(home.got[0]!);
    const expects = await send('Expect: a-pony\r\n');
    const reached = home.got.length - 1;
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true }).on('error', () => undefined);
    let text = '';
    socket.on('data', (part: Buffer) => { text += String(part); });
    socket.end(`GET / HTTP/1.1\r\nHost: ${a.name}\r\n\r\n`);
    await once(socket, 'close');
    got[kind] = { home: seen, client: lines(twice.text), expects: [expects.text.slice(9, 12), reached], half: text.slice(9, 12) };
    await w.kill();
    await home.stop();
  }
  assert.deepEqual(got.theirs, { home: ['x-a: 1, 2', 'cookie: a=1; b=2', 'user-agent: a'], client: ['x-a: 1, 2', 'server: a', 'set-cookie: a', 'set-cookie: b'], expects: ['417', 0], half: '' });
  assert.deepEqual(got.ours, { home: ['x-a: 1', 'cookie: a=1', 'x-a: 2', 'cookie: b=2', 'user-agent: a', 'user-agent: b'], client: ['x-a: 1', 'x-a: 2', 'server: a', 'server: b', 'set-cookie: a', 'set-cookie: b'], expects: ['200', 1], half: '' });
});

test('a request is cut when another lease begins in the same home', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours', [], { CHARTER_INTERVAL_SECONDS: '4' });
  const a = await up(w, 0);
  await serveAt(t, a.port, (_req, res) => { res.writeHead(200); const drip = setInterval(() => res.write('x'), 50); res.on('close', () => clearInterval(drip)); });
  // Each is there for 2 seconds at least before it is asked about again, and one of these begins just before the end of the lease.
  const all: Array<ReturnType<typeof follow>> = [];
  const more = setInterval(() => all.push(follow(port, a.name)), 200);
  t.after(() => clearInterval(more));
  await w.until('the first lease is over', () => w.lease(a.id).state === 'closed', 40_000);
  clearInterval(more);
  const next = await up(w, 0);
  const at = Date.now();
  assert.deepEqual([next.homeId, next.port], [a.homeId, a.port]);
  const open = all.filter((it) => it.parts.length > 0 && !it.isClosed());
  assert.ok(open.length > 0, 'some are open still, though another lease runs');
  await w.until('they are cut', () => all.every((it) => it.isClosed()), 5_000);
  t.diagnostic(`${open.length} were cut within ${Date.now() - at} ms`);
  assert.ok((await new Promise<boolean>((resolve) => { const it = follow(port, a.name); setTimeout(() => { resolve(it.parts.length > 0 && !it.isClosed()); it.leave(); }, 300); })), 'the new one is served');
});

test('a body in chunks is written anew for the home, and one that is wrong is cut off', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  const home = await rawHome(t, a.port, (socket) => setTimeout(() => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'), 100));
  const start = `POST /x HTTP/1.1\r\nHost: ${a.name}\r\nTransfer-Encoding: Chunked\r\nTrailer: X-T\r\nConnection: close\r\n\r\n`;
  const good = await raw(port, `${start}00000005;a=b\r\nhello\r\n1\r\n!\r\n0\r\nX-T: secret\r\n\r\nGET /smuggled HTTP/1.1\r\n\r\n`);
  assert.match(good.text, /^HTTP\/1\.1 200 [^]*ok$/);
  assert.equal(home.got.length, 1);
  const [head, ...body] = home.got[0]!.split('\r\n\r\n');
  assert.deepEqual(head!.split('\r\n').sort(), ['POST /x HTTP/1.1', 'Transfer-Encoding: chunked', 'connection: close', `host: ${a.name}`].sort());
  // How it was cut into chunks does not matter. No extension, no trailer, and nothing of what came after it.
  const text = body.join('\r\n\r\n');
  let [at, whole] = [0, ''];
  for (;;) {
    const size = /^([0-9a-f]+)\r\n/.exec(text.slice(at))!;
    at += size[0].length;
    const n = parseInt(size[1]!, 16);
    whole += text.slice(at, at + n);
    assert.equal(text.slice(at + n, at + n + 2), '\r\n');
    at += n + 2;
    if (n === 0) break;
  }
  assert.deepEqual([whole, at], ['hello!', text.length]);
  for (const chunks of ['5\r\nhelloXY', '5\nhello\r\n0\r\n\r\n', 'x\r\n', '-5\r\nhello\r\n', '5 \r\nhello\r\n0\r\n\r\n', '1\r\na\r\n0\r\nContent-Length: 5\r\n\r\n', '100000000\r\n']) {
    const before: number = home.got.length;
    const { text: said }: { text: string } = await raw(port, start + chunks);
    assert.match(said, /^(HTTP\/1\.1 (400|502) |$)/, JSON.stringify(chunks));
    assert.ok(home.got.length <= before + 1);
    if (home.got.length > before) assert.ok(!home.got.at(-1)!.endsWith('0\r\n\r\n'), 'the home is not told that it ended');
  }
});

test('requests one after another on a connection, each to its own home', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const [a, b] = [await up(w, 0), await up(w, 1)];
  for (const it of [a, b]) await serveAt(t, it.port, (req, res) => { let n = 0; req.on('data', (part: Buffer) => { n += part.length; }).on('end', () => res.end(`${it === a ? 'a' : 'b'} ${req.url} ${n};`)); });
  const one = (it: Up, path: string, more = ''): string => `GET ${path} HTTP/1.1\r\nHost: ${it.name}\r\n${more}\r\n`;
  const { text, isClosed } = await raw(port, `${one(a, '/1')}POST /2 HTTP/1.1\r\nHost: ${b.name}\r\nContent-Length: 40\r\n\r\n${one(a, '/no').slice(0, 40)}${one(b, '/3')}GET /4 HTTP/1.1\r\nHost: ${NOBODY}\r\n\r\n${one(a, '/5', 'Connection: close\r\n')}${one(a, '/6')}`);
  assert.deepEqual(text.match(/[ab] \/\d \d+;|no home/g), ['a /1 0;', 'b /2 40;', 'b /3 0;', 'no home', 'a /5 0;']);
  assert.ok(isClosed);
});

test('a body that nobody read is not taken for the next request', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const [a, b, c] = [await up(w, 0), await up(w, 1, '0'), await up(w, 2, 'static')];
  const home = await rawHome(t, a.port, (socket) => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
  const inner = `GET /inner HTTP/1.1\r\nHost: ${a.name}\r\n\r\n`;
  // No home, one that is off, files only, and the question of Caddy.
  for (const [host, path] of [[NOBODY, '/'], [b.name, '/'], [c.name, '/'], ['127.0.0.1', `/ask?domain=${a.name}`]] as const) {
    for (const [length, body] of [[`Content-Length: ${inner.length}`, inner], ['Transfer-Encoding: chunked', `${inner.length.toString(16)}\r\n${inner}\r\n0\r\n\r\n`]] as const) {
      const { text, isClosed } = await raw(port, `POST ${path} HTTP/1.1\r\nHost: ${host}\r\n${length}\r\n\r\n${body}`);
      assert.deepEqual([text.match(/HTTP\/1\.1/g)?.length, isClosed], [1, true], `${host} ${length}`);
    }
  }
  assert.deepEqual(home.got, []);
});

test('an answer that could be read in two ways, or that is none, is not passed on', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  let answer = '';
  await rawHome(t, a.port, (socket) => socket.end(answer, 'latin1'));
  const get = async (bytes: string, method = 'GET', version = '1.1') => { answer = bytes; return raw(port, `${method} / HTTP/${version}\r\nHost: ${a.name}\r\nConnection: close\r\n\r\n`); };
  for (const [about, bytes] of Object.entries({
    'both lengths': 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
    'two lengths': 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\nabc',
    'one length twice': 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\nab',
    'another coding': 'HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n',
    'a connection that names the length': 'HTTP/1.1 200 OK\r\nConnection: content-length\r\nContent-Length: 2\r\n\r\nab',
    'line feeds alone': 'HTTP/1.1 200 OK\nContent-Length: 2\n\nab\r\n\r\n',
    'the byte after 0x7e in a header': 'HTTP/1.1 200 OK\r\nX: \x7f\r\nContent-Length: 2\r\n\r\nab',
    'a control character beside UTF-8': 'HTTP/1.1 200 OK\r\nX: \xc3\xa9\x00\r\nContent-Length: 2\r\n\r\nab',
    'a line feed alone beside UTF-8': 'HTTP/1.1 200 OK\r\nX: \xc3\xa9\nY: z\r\nContent-Length: 2\r\n\r\nab',
    'a byte over 0x7f in the name of a header': 'HTTP/1.1 200 OK\r\nX\u00e9: a\r\nContent-Length: 2\r\n\r\nab',
    'a header in two lines': 'HTTP/1.1 200 OK\r\nX: a\r\n b\r\nContent-Length: 2\r\n\r\nab',
    '101': 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: upgrade\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nab',
    'a status of 99': 'HTTP/1.1 099 x\r\n\r\n',
    'no HTTP': 'SSH-2.0-x\r\n\r\n',
    'nothing': '',
    'a head without end': `HTTP/1.1 200 OK\r\nX: ${'a'.repeat(20_000)}`,
    'early answers without end': 'HTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\n'.repeat(1_000),
  })) {
    const { text } = await get(bytes);
    assert.match(text, /^HTTP\/1\.1 502 [^]*8080\.\n$/, about);
  }
  const framed = (text: string): string[] => text.split('\r\n\r\n')[0]!.split('\r\n').slice(1).filter((line) => /^(content-length|transfer-encoding|connection)/i.test(line)).sort();
  // Each of these is passed on, and says its length in one way.
  for (const [about, bytes, method, version, lines, body] of [
    ['a length', 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nabGET', 'GET', '1.1', ['Connection: close', 'Content-Length: 2'], 'ab'],
    ['chunks', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: CHUNKED\r\n\r\n2;x=y\r\nab\r\n0\r\nT: x\r\n\r\nGET', 'GET', '1.1', ['Connection: close', 'Transfer-Encoding: chunked'], '2\r\nab\r\n0\r\n\r\n'],
    ['until it closes', 'HTTP/1.1 200 OK\r\n\r\nab', 'GET', '1.1', ['Connection: close', 'Transfer-Encoding: chunked'], '2\r\nab\r\n0\r\n\r\n'],
    ['until it closes, of an old home', 'HTTP/1.0 200 OK\r\n\r\nab', 'GET', '1.1', ['Connection: close', 'Transfer-Encoding: chunked'], '2\r\nab\r\n0\r\n\r\n'],
    ['chunks, to an old client', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n0\r\n\r\n', 'GET', '1.0', ['Connection: close'], 'ab'],
    ['early answers before it', `${'HTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\n'.repeat(3)}HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nab`, 'GET', '1.1', ['Connection: close', 'Content-Length: 2'], 'ab'],
    ['HEAD with a length', 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nab', 'HEAD', '1.1', ['Connection: close', 'Content-Length: 2'], ''],
    ['HEAD with chunks', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n0\r\n\r\n', 'HEAD', '1.1', ['Connection: close', 'Transfer-Encoding: chunked'], ''],
    ['HEAD with neither', 'HTTP/1.1 200 OK\r\n\r\nab', 'HEAD', '1.1', ['Connection: close'], ''],
    ['204 with a body', 'HTTP/1.1 204 No\r\nContent-Length: 2\r\n\r\nab', 'GET', '1.1', ['Connection: close'], ''],
    ['304 with a length', 'HTTP/1.1 304 No\r\nContent-Length: 2\r\n\r\nab', 'GET', '1.1', ['Connection: close'], ''],
  ] as Array<[string, string, string, string, string[], string]>) {
    const { text, isClosed } = await get(bytes, method, version);
    assert.deepEqual([framed(text), text.slice(text.indexOf('\r\n\r\n') + 4), isClosed], [lines, body, true], about);
  }
  // One that ends before its end is cut there too.
  for (const bytes of ['HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nab', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nabX']) {
    const { text, isClosed } = await get(bytes);
    assert.ok(isClosed && !text.endsWith('0\r\n\r\n') && !text.includes('X'), text);
  }
});

test('an answer that comes before the request has ended, and one while it goes on', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  await rawHome(t, a.port, (socket, got) => {
    // It refuses a large body and goes.
    if (got.startsWith('POST /no')) return void socket.end('HTTP/1.1 413 No\r\nContent-Length: 2\r\n\r\nno');
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    socket.on('data', (part: Buffer) => { if (part.includes('0\r\n\r\n')) socket.end('bye'); else socket.write(part.toString().toUpperCase()); });
  });
  const early = await raw(port, `POST /no HTTP/1.1\r\nHost: ${a.name}\r\nContent-Length: 1000000\r\n\r\n${'x'.repeat(100_000)}`);
  assert.match(early.text, /^HTTP\/1\.1 413 [^]*Connection: close[^]*no$/);
  assert.ok(early.isClosed);
  const socket = connect(port, '127.0.0.1');
  let text = '';
  socket.on('data', (part: Buffer) => { text += String(part); });
  socket.write(`POST /echo HTTP/1.1\r\nHost: ${a.name}\r\nTransfer-Encoding: chunked\r\n\r\n`);
  await w.until('the answer began', () => text.includes('\r\n\r\n'));
  for (const word of ['one', 'two', 'three']) {
    socket.write(`${word.length.toString(16)}\r\n${word}\r\n`);
    await w.until(word, () => text.includes(word.toUpperCase()));
  }
  socket.write('0\r\n\r\n');
  await w.until('it ended', () => text.endsWith('3\r\nbye\r\n0\r\n\r\n'));
  socket.destroy();
});

test('a home that closed while it was called is sent nothing, though its port answers', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  // Its server takes no connection at first, and its line is full, so the next one waits in Linux. Then it takes all of them. By then another home may have the port.
  const child = spawn('python3', ['-c', `
import socket, sys, time
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", ${a.port})); s.listen(0)
fill = []
for i in range(3):
    c = socket.socket(); c.setblocking(False)
    c.connect_ex(("127.0.0.1", ${a.port})); fill.append(c)
time.sleep(0.2); print("full", flush=True); sys.stdin.readline()
mine = {c.getsockname()[1] for c in fill}
s.settimeout(6); got = []
try:
    while True:
        c, peer = s.accept()
        if peer[1] in mine: continue
        c.settimeout(3)
        try: got.append(len(c.recv(100)))
        except Exception as e: got.append(str(e))
        break
except Exception as e: got.append("nobody")
print(got, flush=True)
`], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let said = '';
  child.stdout.on('data', (part: Buffer) => { said += String(part); });
  await w.until('its line is full', () => said.includes('full'));
  const got = call(port, a.name);
  await sleep(300);
  assert.equal((await w.ask('POST', `/v1/leases/${a.id}/web`, { web: false })).status, 200);
  child.stdin.write('\n');
  await once(child, 'exit');
  assert.match(said, /\[0\]/, 'it was called, and no byte came');
  const it = await got;
  assert.deepEqual([it.status, it.body], [404, 'This home has no web address.\n']);
});

// ---- Limits

test('one home has at most 64 requests at once, and another is answered all the same', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const [a, b] = [await up(w, 0), await up(w, 1)];
  let open = 0;
  await serveAt(t, a.port, (_req, res) => { open++; res.writeHead(200).write('x'); });
  await serveAt(t, b.port, (_req, res) => res.end('b'));
  const many = Array.from({ length: 64 }, () => follow(port, a.name));
  await w.until('all are open', () => open === 64);
  const over = await call(port, a.name);
  assert.deepEqual([over.status, over.body], [503, 'Too many requests to this home are open.\n']);
  assert.equal((await call(port, b.name)).body, 'b');
  many.pop()!.leave();
  await w.until('there is a place again', async () => { const it = follow(port, a.name); await sleep(50); const isIn = it.parts.length > 0; it.leave(); return isIn; });
  for (const it of many) it.leave();
});

test('the published files are read once for all who ask, and again when they are 10 seconds old', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0, 'static');
  const box = `charter-${a.id}`;
  w.town.published.set(box, archive({ 'index.html': 'one' }));
  w.town.copying = () => sleep(200);
  assert.deepEqual(new Set((await Promise.all(Array.from({ length: 30 }, () => call(port, a.name)))).map((it) => it.body)), new Set(['one']));
  assert.deepEqual(w.town.copies, [box]);
  w.town.published.set(box, archive({ 'index.html': 'two' }));
  assert.equal((await call(port, a.name)).body, 'one');
  await sleep(10_100);
  assert.equal((await call(port, a.name)).body, 'two');
  assert.deepEqual(w.town.copies, [box, box]);
});

test('twelve homes with small files are all served at once', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours', [], { CHARTER_MAX_LEASES: '12', CHARTER_MAX_HOMES: '12' });
  const homes: Up[] = [];
  for (let i = 0; i < 12; i++) homes.push(await up(w, i, 'static'));
  for (const it of homes) w.town.published.set(`charter-${it.id}`, archive({ 'index.html': it.id }));
  // Twice, within the 10 seconds that a copy is fresh.
  for (let i = 0; i < 2; i++) assert.deepEqual((await Promise.all(homes.map((it) => call(port, it.name)))).map((it) => it.body), homes.map((it) => it.id));
  assert.equal(w.town.copies.length, 12);
});

test('Caddy is answered when four homes have all connections, and nobody else gets those places', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours', [], { CHARTER_MAX_LEASES: '5', CHARTER_MAX_HOMES: '5' });
  let open = 0;
  const homes = [await up(w, 0), await up(w, 1), await up(w, 2), await up(w, 3)];
  const last = await up(w, 4);
  for (const it of homes) await serveAt(t, it.port, (_req, res) => { open++; res.writeHead(200).write('x'); });
  await serveAt(t, last.port, (_req, res) => res.end('last'));
  const many = homes.flatMap((it) => Array.from({ length: 64 }, () => follow(port, it.name)));
  await w.until('all are open', () => open === 256);
  const ask = async (name: string): Promise<[number, number]> => { const at = Date.now(); const it = await call(port, '127.0.0.1', { path: `/ask?domain=${name}` }).catch(() => ({ status: 0 })); return [it.status, Date.now() - at]; };
  assert.equal((await ask(last.name))[0], 200);
  assert.equal((await ask(NOBODY))[0], 404);
  const other = await call(port, last.name);
  assert.deepEqual([other.status, other.body], [503, 'Too many connections are open.\n']);
  assert.equal((await call(port, last.name, { path: `/ask?domain=${last.name}` })).status, 503, 'a path of a home is no question');
  // One answer, and then the place is free again.
  assert.ok((await raw(port, `GET /ask?domain=${last.name} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`, 1_000)).isClosed);
  // Who sends nothing has one for a quarter of a second, and who has an answer and stays has it no longer.
  for (const [about, text] of [['silent', ''], ['answered', `GET /ask?domain=${last.name} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`]] as const) {
    const held = Array.from({ length: 8 }, () => connect({ port, host: '127.0.0.1', allowHalfOpen: true }).on('error', () => undefined));
    for (const it of held) if (text) it.write(text);
    await sleep(100);
    if (!text) assert.equal((await ask(last.name))[0], 503, 'they have all eight');
    await sleep(400);
    assert.equal((await ask(last.name))[0], 200, about);
    for (const it of held) it.destroy();
    await sleep(100);
  }
  // So for clients that send a head without an end.
  const slow = Array.from({ length: 20 }, () => connect(port, '127.0.0.1').on('error', () => undefined).on('connect', function (this: Socket) { this.write('GET / HTTP/1.1\r\nHost: '); }));
  const drip = setInterval(() => { for (const it of slow) it.write('a'); }, 200);
  await w.until('Caddy is answered again', async () => (await ask(last.name))[0] === 200, 2_000);
  clearInterval(drip);
  for (const it of slow) it.destroy();
  for (const it of many) it.leave();
  await w.until('the fifth home is served', async () => (await call(port, last.name)).body === 'last', 5_000);
});

test('names that only this host refuses', { skip, timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  const status = async (path: string): Promise<number> => (await call(port, '127.0.0.1', { path })).status;
  assert.equal(await status(`/ask?domain=${a.name}`), 200);
  // Escapes in the name, and other ways to write the path.
  for (const path of [`/ask?domain=%68${a.name.slice(1)}`, `/ask?domain=${a.name}%20`, `/ask?%64omain=${a.name}`, `/./ask?domain=${a.name}`, `/x/../ask?domain=${a.name}`]) assert.equal(await status(path), 404, path);
  for (const path of [`//x.example/ask?domain=${a.name}`, `/\\x.example/ask?domain=${a.name}`]) assert.equal(await status(path), 400, path);
  // A name in an archive that Linux could not open.
  const long = 'd/'.repeat(2_100);
  w.town.published.set(`charter-${a.id}`, Buffer.concat([archive({ ok: 'ok' }).subarray(0, 1024), archive({ [`${long}x`]: 'x' })]));
  assert.equal((await w.ask('POST', `/v1/leases/${a.id}/web`, { web: 'static' })).status, 200);
  assert.deepEqual([(await call(port, a.name, { path: '/ok' })).status], [503]);
});

test('behind Caddy, with the site that install-host.sh writes', { skip: skip || (caddy() ? false : 'there is no caddy in PATH or CADDY'), timeout: 60_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  await serveAt(t, a.port, (req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (part: Buffer) => parts.push(part)).on('end', () => {
      if (req.url === '/drip') { res.write('one'); return void setTimeout(() => res.end('two'), 1_000); }
      res.end(JSON.stringify({ method: req.method, url: req.url, host: req.headers.host, proto: req.headers['x-forwarded-proto'], bytes: Buffer.concat(parts).length }));
    });
  });
  const [https, dir] = [await freePort(), mkdtempSync(join(tmpdir(), 'web-caddy-'))];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The site as it is there, but for the port, the storage, and who signs: Caddy's own authority in place of a public one.
  const script = readFileSync(new URL('../../deploy/host/install-host.sh', import.meta.url), 'utf8');
  const site = script.slice(script.indexOf('*.$HOME_WEB_DOMAIN {')).split('\nCADDY\n')[0]!;
  assert.match(site, /on_demand[^]*reverse_proxy/);
  const file = `{
  admin off
  auto_https disable_redirects
  skip_install_trust
  storage file_system ${dir}
  on_demand_tls {
    ask http://127.0.0.1:${port}/ask
  }
}
${site.replace('*.$HOME_WEB_DOMAIN {', `https://*.${DOMAIN}:${https} {\n\tbind 127.0.0.1`).replace('on_demand', 'on_demand\n\t\tissuer internal').replace('$HOME_WEB_PORT', String(port))}
`;
  writeFileSync(join(dir, 'Caddyfile'), file);
  const child = spawn(caddy()!, ['run', '--config', join(dir, 'Caddyfile'), '--adapter', 'caddyfile'], { stdio: 'ignore', env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir } });
  t.after(() => child.kill('SIGKILL'));
  const get = (name: string, { method = 'GET', path = '/', body, headers = {} }: { method?: string; path?: string; body?: Buffer; headers?: Record<string, string> } = {}) => new Promise<{ status: number; body: string; at: number[] }>((resolve, reject) => {
    const req = secure({ host: '127.0.0.1', port: https, servername: name, method, path, headers: { host: name, ...headers }, rejectUnauthorized: false, agent: false }, (res) => {
      let text = '';
      const at: number[] = [];
      res.on('data', (part: Buffer) => { text += String(part); at.push(Date.now()); }).on('end', () => resolve({ status: res.statusCode!, body: text, at })).on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
  await w.until('Caddy has a certificate for the home', async () => (await get(a.name).catch(() => undefined))?.status === 200, 15_000);
  assert.deepEqual(JSON.parse((await get(a.name, { path: '/x?y=1' })).body), { method: 'GET', url: '/x?y=1', host: a.name, proto: 'https', bytes: 0 });
  for (const headers of [{ 'content-length': '900000' }, { 'transfer-encoding': 'chunked' }] as Array<Record<string, string>>) {
    assert.deepEqual(JSON.parse((await get(a.name, { method: 'POST', path: '/up', body: Buffer.alloc(900_000, 'x'), headers })).body), { method: 'POST', url: '/up', host: a.name, proto: 'https', bytes: 900_000 });
  }
  // A stream comes as it is written.
  const drip = await get(a.name, { path: '/drip' });
  assert.equal(drip.body, 'onetwo');
  assert.ok(drip.at.at(-1)! - drip.at[0]! > 700);
  // No certificate for a name that is no home here, nor for one that is off. Caddy keeps the one it has, and the name says 404.
  await assert.rejects(get(NOBODY));
  const b = await up(w, 1, '0');
  await assert.rejects(get(b.name));
  assert.equal((await w.ask('POST', `/v1/leases/${a.id}/web`, { web: false })).status, 200);
  assert.deepEqual([(await get(a.name)).status, (await get(a.name)).body], [404, 'This home has no web address.\n']);
});

// ---- Large bodies, long streams and many clients

const GIB = 2 ** 30;
const PIECE = 2 ** 20;
/** The most that may be added to what the host takes. */
const MOST_KB = 50 * 1024;

/** A piece of a large body: no two are the same. */
const pieces = Array.from({ length: 16 }, (_, i) => Buffer.alloc(PIECE, createHash('sha512').update(`${i}`).digest()));
const piece = (i: number): Buffer => { const it = pieces[i % 16]!; it.writeUInt32LE(i, 0); return it; };
/** Writes 1 GiB, as fast as it is taken, and gives its hash. */
async function pour(to: NodeJS.WritableStream): Promise<string> {
  const hash = createHash('sha1');
  for (let i = 0; i < GIB / PIECE; i++) {
    const it = Buffer.from(piece(i));
    hash.update(it);
    if (!to.write(it)) await new Promise((resolve) => to.once('drain', resolve));
  }
  to.end();
  return hash.digest('hex');
}
async function drain(from: NodeJS.ReadableStream): Promise<string> {
  const hash = createHash('sha1');
  let n = 0;
  for await (const part of from) { hash.update(part as Buffer); n += (part as Buffer).length; }
  assert.equal(n, GIB);
  return hash.digest('hex');
}
/** How many kB more than before the host took at most while `f` ran. */
async function added(t: TestContext, { w }: WebHost, about: string, f: () => Promise<void>): Promise<void> {
  const pid = w.child!.pid!;
  const before = await memory(pid, 'VmRSS');
  // The most so far starts again from here.
  await writeFile(`/proc/${pid}/clear_refs`, '5');
  const at = Date.now();
  await f();
  const more = (await memory(pid, 'VmHWM')) - before;
  t.diagnostic(`${about}: ${more} kB more than ${before}, in ${Date.now() - at} ms`);
  assert.ok(more < MOST_KB, `${about}: ${more} kB`);
}

test('a 1 GiB answer and a 1 GiB upload pass through', { skip, timeout: 300_000 }, async (t) => {
  const host = await webHost(t, 'ours');
  const a = await up(host.w, 0);
  let sent = '';
  await serveAt(t, a.port, (req, res) => {
    if (req.method === 'POST') return void drain(req).then((hash) => res.end(hash));
    res.writeHead(200, req.url === '/length' ? { 'content-length': GIB } : {});
    void pour(res).then((hash) => { sent = hash; });
  });
  for (const path of ['/length', '/chunks']) {
    await added(t, host, `answer ${path}`, async () => {
      const res = await new Promise<NodeJS.ReadableStream>((resolve, reject) => request({ host: '127.0.0.1', port: host.port, path, headers: { host: a.name }, agent: false }, resolve).on('error', reject).end());
      assert.equal(await drain(res), sent);
    });
  }
  for (const headers of [{ 'content-length': String(GIB) }, { 'transfer-encoding': 'chunked' }]) {
    await added(t, host, `upload with ${Object.keys(headers)[0]}`, async () => {
      let hash = '';
      const said = await new Promise<string>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: host.port, method: 'POST', headers: { host: a.name, ...headers }, agent: false }, (res) => { let all = ''; res.on('data', (part) => { all += String(part); }).on('end', () => resolve(all)); }).on('error', reject);
        void pour(req).then((it) => { hash = it; });
      });
      assert.equal(said, hash);
    });
  }
});

test('a stream that sends a line a minute stays open', { skip, timeout: 180_000 }, async (t) => {
  const { w, port } = await webHost(t, 'ours');
  const a = await up(w, 0);
  // With the times that a real host has. The home sends its head at once, and then a line after a minute.
  await serveAt(t, a.port, (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': hello\n'); setTimeout(() => res.write('a minute\n'), 61_000); setTimeout(() => res.end('and more\n'), 63_000); });
  const at = Date.now();
  assert.equal((await call(port, a.name)).body, ': hello\na minute\nand more\n');
  assert.ok(Date.now() - at >= 63_000);
});

test('500 slow connections to a home\'s page, and a paid tick still answers within 2 seconds', { skip, timeout: 180_000 }, async (t) => {
  const host = await webHost(t, 'ours', [], { CHARTER_MAX_LEASES: '4' });
  const { w, port } = host;
  const [a, b] = [await up(w, 0), await up(w, 1)];
  const large = Buffer.alloc(3e7);
  await serveAt(t, a.port, (req, res) => {
    if (req.url === '/large') return void res.writeHead(200).write(large);
    res.writeHead(200).write('x');
    const drip = setInterval(() => res.write('x'), 50);
    res.on('close', () => clearInterval(drip));
  });
  w.town.published.set(`charter-${b.id}`, archive({ 'large.bin': Buffer.alloc(19 * 1024 * 1024) }));
  const sockets = new Set<Socket>();
  let [isOver, came, refused] = [false, 0, 0];
  t.after(() => { isOver = true; for (const it of sockets) it.destroy(); });
  /** One slow client, that comes back whenever it is let go. */
  const slow = (i: number): void => {
    if (isOver) return;
    came++;
    const it = connect(port, '127.0.0.1');
    sockets.add(it);
    it.on('error', () => undefined);
    it.on('close', () => { sockets.delete(it); setTimeout(() => slow(i), 200); });
    const whole = (name: string, path: string): string => `GET ${path} HTTP/1.1\r\nHost: ${name}\r\n\r\n`;
    it.on('data', (part: Buffer) => { if (part.toString('latin1').startsWith('HTTP/1.1 503')) refused++; if (i % 4 !== 1) it.pause(); });
    if (i % 4 === 0) it.write(whole(a.name, '/large'));
    else if (i % 4 === 1) it.write(whole(a.name, '/drip'));
    else if (i % 4 === 2) it.write(whole(b.name, '/large.bin'));
    // A head that never ends.
    else { it.write('GET / HTTP/1.1\r\nHost: '); const drip = setInterval(() => (it.destroyed ? clearInterval(drip) : it.write('a')), 500); }
  };
  for (let i = 0; i < 500; i++) slow(i);
  await sleep(1_500);
  const seen = sockets.size;
  assert.ok(seen >= 200, `${seen} are connected`);
  // And beside them requests one after another, as fast as they are answered.
  const flood = Array.from({ length: 16 }, async (_, i) => { let n = 0; while (!isOver) { await call(port, i % 2 ? a.name : 'nobody.example').catch(() => undefined); n++; } return n; });
  const took: Record<string, number> = {};
  const timed = async (about: string, f: () => Promise<{ status: number }>, status = 200): Promise<void> => {
    const at = Date.now();
    const got = await f();
    const ms = Date.now() - at;
    assert.equal(got.status, status, `${about}: ${JSON.stringify(got)}`);
    took[about] = Math.max(took[about] ?? 0, ms);
    assert.ok(ms < 2_000, `${about} took ${ms} ms`);
  };
  for (let i = 1; i <= 10; i++) {
    await timed('a paid tick', () => w.tick(a.id, i));
    await timed('health', () => w.ask('GET', '/v1/health'));
    await sleep(200);
  }
  const c = await w.open(homeJob(keyOf(2)));
  await timed('the first tick, which starts a box', () => w.tick(c.json.leaseId, 0));
  await timed('sleep', () => w.ask('POST', `/v1/leases/${c.json.leaseId}/sleep`, {}));
  await w.until('it sleeps', () => w.lease(c.json.leaseId).sleep?.phase === 'asleep', 5_000);
  await timed('wake', () => w.ask('POST', `/v1/leases/${c.json.leaseId}/wake`, {}));
  await w.until('it is awake', () => w.lease(c.json.leaseId).sleep === undefined, 5_000);
  const pid = w.child!.pid!;
  const [files, threads] = [(await readdir(`/proc/${pid}/fd`)).length, (await readdir(`/proc/${pid}/task`)).length];
  t.diagnostic(JSON.stringify({ connected: seen, came, refused, took, files, threads, kB: await memory(pid, 'VmHWM') }));
  isOver = true;
  for (const it of sockets) it.destroy();
  t.diagnostic(`requests beside them: ${(await Promise.all(flood)).reduce((x, y) => x + y, 0)}`);
  assert.ok(files < 900 && threads < 400);
  // When they are gone the name answers again.
  await w.until('a page', async () => (await call(port, b.name, { path: '/none' })).status === 404, 10_000);
});
