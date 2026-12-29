import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect as connectHttp2 } from 'node:http2';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import { rawJson } from '../door-auth.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { finish } from '../host/server.js';
import { BAD_CHUNKS } from './bad-chunks.js';
import { PROGRAM, SLACK, caddy, freePort } from './serve.js';

const skip = coreRunsHere();
const LIMIT = 163_840;

type Limits = { head: number; body: number; idle: number; connections: number; requests: number };
/** Long enough that nothing here meets one by chance. */
const LONG: Limits = { head: 60_000, body: 60_000, idle: 60_000, connections: 512, requests: 1_000_000 };

type Server = { port: number; pid: number; alive: () => boolean };

/** A base-serve on a free port of 127.0.0.1, which is stopped when the test ends. With a folder it also keeps files there. */
async function serve(t: TestContext, limits: Partial<Limits> = {}, folder?: string): Promise<Server> {
  const { head, body, idle, connections, requests } = { ...LONG, ...limits };
  const child = spawn(PROGRAM, [...(folder === undefined ? [] : ['keep', folder]), '0', head, body, idle, connections, requests].map(String), { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  });
  const [line] = (await once(child.stdout, 'data')) as [Buffer];
  return { port: Number(line.toString()), pid: child.pid!, alive: () => child.exitCode === null && child.signalCode === null };
}

type Got = { status: number; headers: Record<string, string>; body: string };

/**
 * The answers that some bytes are, each with one length and the body of that length, but for an answer to a request in
 * `heads`, by its number. It fails on anything else, an answer that is cut short among it.
 */
function parse(text: string, heads: number[] = []): Got[] {
  const answers: Got[] = [];
  let at = 0;
  while (at < text.length) {
    const end = text.indexOf('\r\n\r\n', at);
    assert.ok(end >= 0, `a head without end: ${JSON.stringify(text.slice(at, at + 200))}`);
    const [first, ...lines] = text.slice(at, end).split('\r\n');
    const status = /^HTTP\/1\.1 ([1-5]\d\d) $/.exec(first!) ?? /^HTTP\/1\.1 (100) Continue$/.exec(first!);
    assert.ok(status, JSON.stringify(first));
    const headers = Object.fromEntries(lines.map((line) => { const i = line.indexOf(': '); return [line.slice(0, i).toLowerCase(), line.slice(i + 2)]; }));
    assert.equal(Object.keys(headers).length, lines.length, 'a header comes twice');
    at = end + 4;
    if (status[1] === '100') {
      answers.push({ status: 100, headers, body: '' });
      continue;
    }
    assert.match(headers['content-length'] ?? '', /^\d+$/);
    const length = heads.includes(answers.length) ? 0 : Number(headers['content-length']);
    assert.ok(text.length >= at + length, 'a body is cut short');
    answers.push({ status: Number(status[1]), headers, body: text.slice(at, at + length) });
    at += length;
  }
  return answers;
}

/** One connection, by hand. */
class Client {
  text = '';
  /** Milliseconds to its end, by either side, from before it was opened, so not less than the server counts. */
  ended: Promise<number>;
  private constructor(readonly socket: Socket, started: number) {
    socket.setNoDelay(true).setEncoding('latin1').on('data', (part: string) => { this.text += part; });
    socket.on('error', () => {});
    this.ended = new Promise((done) => { socket.once('close', () => done(performance.now() - started)); });
  }
  /** `stays`: it does not close when the server does. */
  static async open(port: number, { localAddress, stays = false }: { localAddress?: string; stays?: boolean } = {}): Promise<Client> {
    const started = performance.now();
    const socket = connect({ port, host: '127.0.0.1', localAddress, allowHalfOpen: stays });
    await once(socket, 'connect');
    return new Client(socket, started);
  }
  send(text: string | Buffer): this {
    this.socket.write(typeof text === 'string' ? Buffer.from(text, 'latin1') : text);
    return this;
  }
  /** The answers, once there are this many. */
  async answers(count: number, heads: number[] = []): Promise<Got[]> {
    for (const until = performance.now() + 30_000; ;) {
      let got: Got[] = [];
      try { got = parse(this.text, heads); } catch { /* they have not all come */ }
      if (got.length >= count) return got;
      assert.ok(performance.now() < until && !this.socket.closed, `${got.length} of ${count} answers: ${JSON.stringify(this.text.slice(0, 500))}`);
      await sleep(5);
    }
  }
  /** Every answer, once the server has closed. */
  async all(heads: number[] = []): Promise<Got[]> {
    await this.ended;
    return parse(this.text, heads);
  }
}

const HEALTH = 'GET /v1/health HTTP/1.1\r\nHost: a\r\n\r\n';
const post = (body: string, ...headers: string[]): string => ['POST /echo HTTP/1.1', 'Host: a', ...headers, `Content-Length: ${body.length}`, '', body].join('\r\n');
const chunked = (chunks: string[], ...headers: string[]): string =>
  ['POST /echo HTTP/1.1', 'Host: a', ...headers, 'Transfer-Encoding: chunked', '', ''].join('\r\n') + [...chunks, ''].map((c) => `${c.length.toString(16)}\r\n${c}\r\n`).join('');
/** A body over the limit, and so long that some of it is not read when the answer is sent. */
const LARGE = Buffer.from(post('x'.repeat(900_000)));
const brief = (answers: Got[]): Array<[number, string]> => answers.map((a) => [a.status, a.body]);
const OK: [number, string] = [200, '{"ok":true}'];
const BAD: [number, string] = [400, '{"error":"bad_request"}'];

async function isAnswered(port: number): Promise<boolean> {
  const client = await Client.open(port).catch(() => undefined);
  if (!client) return false;
  client.send(HEALTH.replace('\r\n\r\n', '\r\nConnection: close\r\n\r\n'));
  await client.ended;
  // One that was refused may be cut short by a reset.
  return client.text.startsWith('HTTP/1.1 200 ') && client.text.endsWith(OK[1]);
}
async function isAnsweredWithin(port: number, ms: number): Promise<boolean> {
  for (const until = performance.now() + ms; performance.now() < until; await sleep(50)) if (await isAnswered(port)) return true;
  return false;
}

/** So many clients that send half a head, once each has its place. A connection is open for its client before the server
 *  takes it, and when many come at once the server may take a later one first. */
async function stalling(server: { port: number; pid: number }, count: number): Promise<Client[]> {
  const clients = await Promise.all(Array.from({ length: count }, async () => (await Client.open(server.port)).send('GET /v1')));
  for (const until = performance.now() + 30_000; measure(server.pid).threads < 1 + count; await sleep(20)) assert.ok(performance.now() < until, 'not all have a place');
  return clients;
}

/** The CPU time that a process has used, in user and system. Linux counts it in hundredths of a second here. */
function cpuMs(pid: number): number {
  const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.split(' ');
  return (Number(fields[11]) + Number(fields[12])) * 10;
}

// ---- What it answers

type Call = { name: string; method: string; path: string; body?: string };
const CALLS: Call[] = [
  { name: 'health', method: 'GET', path: '/v1/health' },
  { name: 'health with a query', method: 'GET', path: '/v1/health?a=b' },
  { name: 'HEAD', method: 'HEAD', path: '/v1/health' },
  { name: 'HEAD of an unknown path', method: 'HEAD', path: '/nothing' },
  { name: 'an unknown path', method: 'GET', path: '/nothing' },
  { name: 'a wrong method on health', method: 'POST', path: '/v1/health', body: '{}' },
  { name: 'a wrong method on echo', method: 'GET', path: '/echo' },
  { name: 'another wrong method', method: 'DELETE', path: '/echo' },
  { name: 'JSON', method: 'POST', path: '/echo', body: '{"a":[1,true,null,"caf\u00e9 \u{1f980}"],"b":{"c":"\\n"}}' },
  { name: '64 arrays', method: 'POST', path: '/echo', body: '['.repeat(64) + ']'.repeat(64) },
  { name: 'a body of the most bytes', method: 'POST', path: '/echo', body: `["${'x'.repeat(LIMIT - 4)}"]` },
  { name: 'a body that is not JSON', method: 'POST', path: '/echo', body: '{"a":' },
  { name: 'a body over the limit', method: 'POST', path: '/echo', body: `["${'x'.repeat(LIMIT - 3)}"]` },
];
type Seen = { status: number; type: string | undefined; length: string | undefined; body: string };

/** One call on a connection of its own. */
async function call(port: number, { method, path, body }: Call, hasLength = true): Promise<Seen> {
  const length = body === undefined || !hasLength ? {} : { 'content-length': Buffer.byteLength(body) };
  const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { 'content-type': 'application/json', ...length } });
  if (body !== undefined && !hasLength) req.write(body.slice(0, 1));
  req.end(hasLength ? body : body?.slice(1));
  const [res] = (await once(req, 'response')) as [import('node:http').IncomingMessage];
  return seen(res.statusCode!, res.headers, res);
}
async function seen(status: number, headers: IncomingHttpHeaders, body: AsyncIterable<Buffer>): Promise<Seen> {
  const parts: Buffer[] = [];
  for await (const part of body) parts.push(part);
  return { status, type: headers['content-type'], length: headers['content-length'], body: Buffer.concat(parts).toString() };
}

/** The host's own way to answer (src/host/http.ts), with the routes of base-serve. */
async function host(t: TestContext): Promise<number> {
  const app = express();
  app.get('/v1/health', (_req, res) => void res.json({ ok: true }));
  app.post('/echo', rawJson, (req, res) => void res.json(req.body));
  const server = finish(app).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

test('answers what the host\'s Express app answers', { skip }, async (t) => {
  const [{ port }, theirs] = await Promise.all([serve(t), host(t)]);
  for (const it of CALLS) {
    const want = await call(theirs, it);
    assert.deepEqual(await call(port, it), want, it.name);
    if (it.body !== undefined) assert.deepEqual(await call(port, it, false), want, `${it.name}, in chunks`);
    if (it.method === 'HEAD') assert.ok(want.body === '' && Number(want.length) > 0);
  }
  const statuses = await Promise.all(CALLS.map(async (it) => (await call(port, it)).status));
  assert.deepEqual(statuses, [200, 200, 200, 404, 404, 404, 404, 404, 200, 200, 200, 400, 413]);
});

test('base-serve takes a port, or a port and five limits, and nothing else', { skip }, () => {
  for (const args of [[], ['x'], ['65536'], ['-1'], ['0', '1'], ['0', '1', '2', '3'], ['0', '1', '2', '3', '4'], ['0', '1', '2', '3', '4', '5', '6'], ['call', '0'], ['sign', 'x'], ['0', 'call'], ['keep'], ['keep', 'x'], ['keep', 'x', 'y'], ['0', 'keep', 'x'], ['keep', 'keep', 'x', '0']]) {
    assert.equal(spawnSync(PROGRAM, args, { timeout: 10_000 }).status, 2, JSON.stringify(args));
  }
});

// ---- What it keeps, with a folder

test('with a folder, `/saved` replaces one file and `/records` adds to another, each whole, from many connections at once', { skip }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'base-serve-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const { port } = await serve(t, {}, folder);
  const send = async (path: string, body: string): Promise<[number, string]> => {
    const got = await call(port, { name: path, method: 'POST', path, body });
    return [got.status, got.body];
  };
  const file = (name: string): string => readFileSync(join(folder, name), 'utf8');
  // Writes that overlapped would lose a record, tear a line, or fail on the temporary file.
  const long = 'x'.repeat(20_000);
  const all = Array.from({ length: 200 }, (_, i) => i);
  await Promise.all(all.map(async (i) => {
    assert.deepEqual(await send('/records', JSON.stringify({ i, long })), OK);
    assert.deepEqual(await send('/saved', JSON.stringify([i, long])), OK);
  }));
  const lines = file('records.jsonl').split('\n');
  assert.equal(lines.pop(), '');
  const records = lines.map((line) => JSON.parse(line) as { i: number; long: string });
  assert.deepEqual(records.map(({ i }) => i).sort((a, b) => a - b), all);
  assert.ok(records.every((it) => it.long === long));
  const [last, text] = JSON.parse(file('saved.json')) as [number, string];
  assert.ok(all.includes(last) && text === long);
  assert.deepEqual(readdirSync(folder).sort(), ['records.jsonl', 'saved.json']);

  // What is refused changes nothing. A number that was cut short would be another number.
  const before = [file('saved.json'), file('records.jsonl')];
  for (const [path, body] of [['/saved', '{"a":'], ['/records', '{"a":'], ['/records', '12']] as const) assert.deepEqual(await send(path, body), BAD);
  assert.equal((await call(port, { name: '', method: 'GET', path: '/saved' })).status, 404);
  assert.deepEqual([file('saved.json'), file('records.jsonl')], before);
  rmSync(folder, { recursive: true });
  for (const path of ['/saved', '/records']) assert.deepEqual(await send(path, '[1]'), [500, '{"error":"internal"}']);
  // Without a folder there are no such routes.
  const without = await serve(t);
  for (const path of ['/saved', '/records']) assert.equal((await call(without.port, { name: '', method: 'POST', path, body: '[1]' })).status, 404);
});

// ---- One connection

test('two requests in one write get two answers, in order', { skip }, async (t) => {
  const { port } = await serve(t);
  const client = (await Client.open(port)).send(HEALTH + post('[1]'));
  assert.deepEqual(brief(await client.answers(2)), [OK, [200, '[1]']]);
  // More of them, of every kind, on the same connection.
  const many = Array.from({ length: 300 }, (_, i) => [post(`[${i}]`), chunked([`[${i}`, ',2]']), 'HEAD /v1/health HTTP/1.1\r\nHost: a\r\n\r\n', 'GET /no HTTP/1.1\r\nHost: a\r\n\r\n'][i % 4]!);
  client.send(many.join(''));
  const heads = many.flatMap((_, i) => (i % 4 === 2 ? [i + 2] : []));
  assert.deepEqual(brief(await client.answers(302, heads)).slice(2), many.map((_, i) => [[200, `[${i}]`], [200, `[${i},2]`], [200, ''], [404, '{"error":"not_found"}']][i % 4]));
  client.socket.destroy();
});

test('half a request, then the rest', { skip }, async (t) => {
  const { port } = await serve(t);
  const requests = [post('{"a":1}'), chunked(['{"a"', ':1}']), chunked(['["\r\n\r\n']).replace('0\r\n\r\n', '') + '2;a=b\r\n"]\r\n0\r\nb: c\r\n\r\n'];
  const answers = [[200, '{"a":1}'], [200, '{"a":1}'], BAD];
  // At every place, and the next request comes with the second half.
  await Promise.all(requests.flatMap((it, n) => Array.from({ length: it.length - 1 }, async (_, i) => {
    const client = (await Client.open(port)).send(it.slice(0, i + 1));
    await sleep(20);
    client.send(it.slice(i + 1) + HEALTH);
    assert.deepEqual(brief(await client.answers(2)), [answers[n], OK], `${JSON.stringify(it)} after ${i + 1} bytes`);
    client.socket.destroy();
  })));
  // One byte at a time.
  const client = await Client.open(port);
  for (const byte of requests.join('')) {
    client.send(byte);
    await sleep(1);
  }
  assert.deepEqual(brief(await client.answers(3)), answers);
  client.socket.destroy();
});

test('a wrong chunk that comes late is refused when its line or its data ends', { skip }, async (t) => {
  const { port } = await serve(t);
  const start = chunked(['x'.repeat(1_000)]).replace(/0\r\n\r\n$/, '');
  await Promise.all(['2;\r\n', '2 \r\n', '1\r\nabc', `${LIMIT.toString(16)}\r\n`, '0\r\na b: c\r\n', '0\r\nContent-Length: 1\r\n'].map(async (wrong) => {
    const client = (await Client.open(port)).send(start);
    await sleep(100);
    // The client then waits, and the time for the body is far from over.
    client.send(wrong);
    assert.deepEqual(brief(await client.all()), [[wrong.startsWith(LIMIT.toString(16)) ? 413 : 400, BAD[1]]], JSON.stringify(wrong));
    assert.ok(await client.ended < LONG.body / 2);
  }));
});

test('chunks that come in random pieces are refused, or taken, as those that come at once', { skip }, async (t) => {
  const seed = Number(process.env.RATTLE_SEED ?? 7);
  const below = seeded(seed);
  const { port } = await serve(t);
  const x = (n: number): string => 'x'.repeat(n);
  const start = 'POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n';
  // 8,192 bytes of extensions and trailers over the whole body, each trailer with its CR LF, and then one more.
  const spare = (last: number): string => `1;${x(2_000)}\r\n[\r\n1;${x(3_000)}\r\n1\r\n1;a=b\r\n]\r\n0;${x(100)}\r\na:${x(1_000)}\r\nb:${x(last)}\r\n\r\n`;
  const most = 8_192 - (2_001 + 3_001 + 4 + 101 + 1_004) - 4;
  const cases: Array<[sent: string, status: number]> = [
    ...BAD_CHUNKS.flatMap(([sent, name]): Array<[string, number]> => (name === null ? [] : [[sent, name === 'TooLong' ? 413 : 400]])),
    [spare(most), 200],
    [spare(most + 1), 413],
    [`1\r\n1\r\n0\r\n${'a:\r\n'.repeat(2_048)}\r\n`, 200],
    [`1\r\n1\r\n0\r\n${'a:\r\n'.repeat(2_049)}\r\n`, 413],
  ];
  await Promise.all(cases.flatMap(([sent, status]) => Array.from({ length: 5 }, async () => {
    const client = await Client.open(port);
    const cuts = [0, ...Array.from({ length: Math.min(sent.length, 1 + below(12)) }, () => below(sent.length + 1)).sort((a, b) => a - b), sent.length];
    client.send(start);
    for (let i = 1; i < cuts.length; i++) {
      // Each piece is a read of its own.
      await sleep(10);
      client.send(sent.slice(cuts[i - 1], cuts[i]));
    }
    // After a body that is taken comes the next request. After a refusal nothing does.
    if (status === 200) client.send(HEALTH);
    const got = status === 200 ? await client.answers(2) : await client.all();
    assert.deepEqual(got.map((it) => it.status), status === 200 ? [200, 200] : [status], `seed ${seed}, ${JSON.stringify([sent.slice(0, 100), cuts])}`);
    client.socket.destroy();
  })));
});

test('a body in small chunks costs time for the bytes that come, and not for those before them', { skip }, async (t) => {
  const { port, pid } = await serve(t);
  const client = (await Client.open(port)).send('POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n');
  // Space, and then a number: only a body that was taken to its end, and rightly, is answered with it.
  client.send('1\r\n \r\n'.repeat(100_000));
  // Each of these holds a blank line, and comes alone.
  for (let i = 0; i < 4_000; i++) {
    client.send('2\r\n\r\n\r\n');
    await sleep(1);
  }
  client.send('1\r\n7\r\n0\r\n\r\n');
  assert.deepEqual(brief(await client.answers(1)), [[200, '7']]);
  const ms = cpuMs(pid);
  t.diagnostic(`${ms} ms of CPU`);
  // One that reads the body again for each packet takes some 4,000 ms.
  assert.ok(ms < 1_000, `${ms} ms of CPU`);
  client.socket.destroy();
});

test('Expect: 100-continue gets its 100 before the body is sent', { skip }, async (t) => {
  const { port } = await serve(t);
  for (const whole of [post('[1]', 'Expect: 100-continue'), chunked(['[1]'], 'expect: 100-Continue')]) {
    const at = whole.indexOf('\r\n\r\n') + 4;
    const client = (await Client.open(port)).send(whole.slice(0, at));
    assert.deepEqual(brief(await client.answers(1)), [[100, '']]);
    client.send(whole.slice(at));
    assert.deepEqual(brief(await client.answers(2)), [[100, ''], [200, '[1]']]);
    // One that did not wait is not asked, nor is one with no body.
    client.send(whole + HEALTH.replace('\r\n\r\n', '\r\nExpect: 100-continue\r\n\r\n'));
    assert.deepEqual(brief(await client.answers(4)).slice(2), [[200, '[1]'], OK]);
    client.socket.destroy();
  }
  // A body that would be refused is not asked for.
  const over = await Client.open(port);
  over.send(`POST /echo HTTP/1.1\r\nHost: a\r\nExpect: 100-continue\r\nContent-Length: ${LIMIT + 1}\r\n\r\n`);
  assert.deepEqual(brief(await over.all()), [[413, BAD[1]]]);
});

test('after a 400 or a 413 it closes, and takes nothing that follows', { skip }, async (t) => {
  const { port } = await serve(t);
  const head = (...lines: string[]): string => [...lines, '', ''].join('\r\n');
  const refused: Array<[text: string, status: number]> = [
    [head('GET /v1/health HTTP/1.1'), 400],
    [head('GET /v1/health HTTP/1.1', 'Host: a', 'host: a'), 400],
    [head('GET /v1/health HTTP/1.0', 'Host: a', 'Host: b'), 400],
    [head('GET /v1/health HTTP/2.0', 'Host: a'), 400],
    [head('GET /v1/health', 'Host: a'), 400],
    [head('GET /v1/health HTTP/1.1', 'Host: a', 'a : b'), 400],
    [head('POST /echo HTTP/1.1', 'Host: a', 'Content-Length: 1', 'Content-Length: 1'), 400],
    [head('POST /echo HTTP/1.1', 'Host: a', 'Content-Length: 5', 'Transfer-Encoding: chunked'), 400],
    [head('POST /echo HTTP/1.1', 'Host: a', 'Content-Length: +1'), 400],
    [head('POST /echo HTTP/1.1', 'Host: a', 'Transfer-Encoding: gzip, chunked'), 400],
    [`${head('POST /echo HTTP/1.1', 'Host: a', 'Transfer-Encoding: chunked')}x\r\n`, 400],
    [`${head('POST /echo HTTP/1.1', 'Host: a', 'Transfer-Encoding: chunked')}1\r\nab\r\n0\r\n\r\n`, 400],
    [`GET /v1/health HTTP/1.1\r\nHost: a\r\na: ${'b'.repeat(16_384)}`, 400],
    [head('POST /echo HTTP/1.1', 'Host: a', `Content-Length: ${LIMIT + 1}`), 413],
    [`${head('POST /echo HTTP/1.1', 'Host: a', 'Transfer-Encoding: chunked')}${(LIMIT + 1).toString(16)}\r\n`, 413],
    // One byte in each chunk, so that only all of them together are over the limit.
    [chunked(Array.from({ length: LIMIT + 1 }, () => 'x')), 413],
  ];
  await Promise.all(refused.map(async ([text, status]) => {
    const client = (await Client.open(port)).send(HEALTH + text + HEALTH);
    const [first, last, ...more] = await client.all();
    assert.deepEqual([brief([first!, last!]), more], [[OK, [status, BAD[1]]], []], JSON.stringify(text.slice(0, 200)));
    assert.deepEqual([first!.headers.connection, last!.headers.connection], [undefined, 'close']);
  }));
  // A head has at most 16,384 bytes, with its blank line.
  const longest = `GET /v1/health HTTP/1.1\r\nHost: a\r\na: ${'b'.repeat(16_384 - 41)}\r\n\r\n`;
  assert.equal(longest.length, 16_384);
  const [most, over] = await Promise.all([longest, longest.replace('a: b', 'a: bb')].map(async (text) => (await Client.open(port)).send(text)));
  assert.deepEqual(brief(await most!.answers(1)), [OK]);
  assert.deepEqual(brief(await over!.all()), [BAD]);
  most!.socket.destroy();
});

test('closes after HTTP/1.0 and after Connection: close, and says so', { skip }, async (t) => {
  const { port } = await serve(t);
  const closing = [
    'GET /v1/health HTTP/1.0\r\n\r\n',
    'GET /v1/health HTTP/1.0\r\nHost: a\r\nConnection: keep-alive\r\n\r\n',
    'GET /v1/health HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n',
    'GET /v1/health HTTP/1.1\r\nHost: a\r\nConnection: te\r\nconnection: keep-alive ,\tClose\r\n\r\n',
  ];
  for (const text of closing) {
    const got = await (await Client.open(port)).send(text + HEALTH).all();
    assert.deepEqual([brief(got), got[0]!.headers.connection], [[OK], 'close'], JSON.stringify(text));
  }
  for (const value of ['keep-alive', 'closed', 'not-close', '']) {
    const client = (await Client.open(port)).send(HEALTH.replace('\r\n\r\n', `\r\nConnection: ${value}\r\n\r\n`) + HEALTH);
    assert.deepEqual((await client.answers(2)).map((it) => it.headers.connection), [undefined, undefined], value);
    client.socket.destroy();
  }
});

test('the last request that a connection may bring is answered with a close, and those behind it are not', { skip }, async (t) => {
  const { port } = await serve(t, { requests: 5 });
  const whole = [HEALTH, post('[1]'), chunked(['[1', ',2]']), HEALTH, post('[3]')];
  const wanted = [OK, [200, '[1]'], [200, '[1,2]'], OK, [200, '[3]']];
  const check = (got: Got[], what: string): void => {
    assert.deepEqual(brief(got), wanted, what);
    assert.deepEqual(got.map((it) => it.headers.connection), [undefined, undefined, undefined, undefined, 'close'], what);
  };
  // One after another. A client that then stays silent, and open, is told of the close.
  const slow = await Client.open(port, { stays: true });
  const end = once(slow.socket, 'end');
  for (const [i, it] of whole.entries()) await slow.send(it).answers(i + 1);
  await end;
  check(await slow.answers(5), 'one after another');
  slow.socket.destroy();
  // With more behind it, up to what a server reads before it closes, in one write or while the last answer is on its way.
  // The client leaves its side open until then: Node would else end it at the close, and send nothing more. A server that closed
  // with bytes unread would reset the connection, which can destroy an answer that is on its way.
  for (let i = 0; i < 20; i++) {
    const behind = [HEALTH, HEALTH.repeat(1_000), post('x'.repeat(100_000)).repeat(8)][i % 3]!;
    const what = `round ${i}, ${behind.length} bytes behind it`;
    const client = await Client.open(port, { stays: true });
    let failed: unknown;
    client.socket.on('error', (error) => { failed = error; });
    if (i % 2) client.send(whole.join('') + behind);
    else {
      client.send(whole.join(''));
      await client.answers(5);
      client.send(behind);
    }
    client.socket.end();
    check(await client.all(), what);
    assert.equal(failed, undefined, what);
  }
  // A refusal still closes at once, and with one request, or none, each connection has one answer.
  for (const requests of [1, 0]) {
    const one = await serve(t, { requests });
    const got = await (await Client.open(one.port)).send(HEALTH + HEALTH).all();
    assert.deepEqual([brief(got), got[0]!.headers.connection], [[OK], 'close']);
  }
});

test('with no limits given a connection may bring 1,000 requests, and 128 may be open', { skip }, async (t) => {
  const child = spawn(PROGRAM, ['0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const [line] = (await once(child.stdout, 'data')) as [Buffer];
  const port = Number(line.toString());
  const got = await (await Client.open(port)).send(HEALTH.repeat(1_001)).all();
  assert.deepEqual([got.length, got.findIndex((it) => it.headers.connection === 'close')], [1_000, 999]);
  // The thread of the first connection has to be gone, or it is counted as one of the 128 below.
  for (const until = performance.now() + SLACK; measure(child.pid!).threads > 1; await sleep(20)) assert.ok(performance.now() < until);
  const open = await stalling({ port, pid: child.pid! }, 128);
  assert.deepEqual(brief(await (await Client.open(port)).all()), [[503, '{"error":"capacity"}']]);
  for (const client of open) client.socket.destroy();
});

test('a client that is still sending gets its 413', { skip }, async (t) => {
  const { port } = await serve(t);
  for (let i = 0; i < 20; i++) {
    const client = (await Client.open(port)).send(LARGE);
    assert.deepEqual(brief(await client.all()), [[413, BAD[1]]]);
  }
});

test('a client that leaves in the middle of an answer ends nothing but its own connection', { skip }, async (t) => {
  const server = await serve(t);
  const other = (await Client.open(server.port)).send('POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length: 3\r\n\r\n[');
  const big = post(`["${'x'.repeat(LIMIT - 4)}"]`);
  await Promise.all(Array.from({ length: 50 }, async (_, i) => {
    const client = await Client.open(server.port);
    // Many answers, of which it reads the start of the first, so the server is still writing.
    client.socket.on('error', () => {});
    client.send(big.repeat(40));
    await once(client.socket, 'data');
    if (i % 2) client.socket.resetAndDestroy(); else client.socket.destroy();
    await client.ended;
  }));
  other.send('1]');
  assert.deepEqual(brief(await other.answers(1)), [[200, '[1]']]);
  assert.ok(await isAnswered(server.port) && server.alive());
  other.socket.destroy();
});

// ---- Time

/** Sends one byte again and again until the server closes, and says how long that took. It leaves after 20 seconds. */
async function drip(client: Client, everyMs: number): Promise<number> {
  const timer = setInterval(() => client.socket.write('a'), everyMs);
  const late = setTimeout(() => client.socket.destroy(), 20_000);
  return client.ended.finally(() => { clearInterval(timer); clearTimeout(late); });
}
function assertTook(ms: number, limit: number, what: string): void {
  assert.ok(ms >= limit && ms < limit + SLACK, `${what}: closed after ${Math.round(ms)} ms, and the limit is ${limit}`);
}

test('one byte a second: closed at head_ms, not later', { skip }, async (t) => {
  const { port } = await serve(t, { head: 1_000 });
  // Bytes that come more often than the limit too: each read has only the time that is left.
  const times = await Promise.all([1_000, 200, 50].map(async (every) => {
    const client = (await Client.open(port)).send('GET /');
    const took = await drip(client, every);
    assert.equal(client.text, '');
    return took;
  }));
  for (const took of times) assertTook(took, 1_000, 'the head');
  assertTook(await (await Client.open(port)).ended, 1_000, 'no byte at all');
});

test('a slow body is closed at body_ms, and a connection in no use at idle_ms', { skip }, async (t) => {
  const { port } = await serve(t, { head: 500, body: 1_500, idle: 3_000 });
  const head = 'POST /echo HTTP/1.1\r\nHost: a\r\n';
  await Promise.all([`${head}Content-Length: 1000\r\n\r\n`, `${head}Transfer-Encoding: chunked\r\n\r\n3e8\r\n`].map(async (text) => {
    const client = (await Client.open(port)).send(text);
    assertTook(await drip(client, 100), 1_500, 'the body');
    assert.equal(client.text, '');
  }));
  const client = (await Client.open(port)).send(HEALTH);
  assertTook(await client.ended, 3_000, 'no second request');
  assert.deepEqual(brief(parse(client.text)), [OK]);
  // A second head has head_ms from its first byte, however long that took to come.
  const second = (await Client.open(port)).send(HEALTH);
  await sleep(1_000);
  second.send('GET /');
  assertTook(await second.ended, 1_500, 'the second head');
});

test('a client that never reads holds its place no longer than body_ms', { skip }, async (t) => {
  const { port } = await serve(t, { body: 5_000, connections: 1 });
  const client = await Client.open(port);
  client.socket.pause();
  const big = post(`["${'x'.repeat(LIMIT - 4)}"]`);
  for (let i = 0; i < 200; i++) client.send(big);
  assert.equal(await isAnswered(port), false);
  assert.ok(await isAnsweredWithin(port, 5_000 + SLACK));
  client.socket.destroy();
});

// ---- Number

/** Its threads, its open files, and how much memory it holds. */
function measure(pid: number): { threads: number; files: number; kib: number } {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const field = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(status)![1]);
  return { threads: field('Threads'), files: readdirSync(`/proc/${pid}/fd`).length, kib: field('VmRSS') };
}

test('512 stalled clients: the 513th gets 503, and once they are gone a request is answered', { skip }, async (t) => {
  const server = await serve(t);
  const before = measure(server.pid);
  const stalled = await stalling(server, 512);
  // As many as get time to read it: each gets it whole, though it is still sending.
  const refused = await Promise.all(Array.from({ length: 64 }, async () => (await Client.open(server.port)).send(LARGE)));
  for (const client of refused) {
    const [only, ...more] = await client.all();
    assert.deepEqual([only!.status, only!.body, only!.headers.connection, more], [503, '{"error":"capacity"}', 'close', []]);
  }
  // Clients that take the 503 and stay can't stop the others from being told.
  const staying = await Promise.all(Array.from({ length: 200 }, () => Client.open(server.port, { stays: true })));
  const started = performance.now();
  assert.equal(await isAnswered(server.port), false);
  assert.ok(performance.now() - started < SLACK);
  // At most 64 tell others that there is no place. One that is done gives up its own a moment before it ends, so as many again may be on their way out: far from one for each of the 200.
  assert.ok(measure(server.pid).threads <= 1 + 512 + 64 + 64);
  for (const client of [...stalled, ...staying]) client.socket.destroy();
  assert.ok(await isAnsweredWithin(server.port, SLACK));
  for (const until = performance.now() + SLACK; measure(server.pid).threads > 1 && performance.now() < until;) await sleep(50);
  const after = measure(server.pid);
  assert.deepEqual([after.threads, after.files], [1, before.files]);
  t.diagnostic(`after 512 connections: ${JSON.stringify(after)}, and before ${JSON.stringify(before)}`);
});

// ---- Anything at all

const STREAMS = Number(process.env.RATTLE_STREAMS ?? 4_000);

test(`${STREAMS} random byte streams: every answer is whole, and the server goes on`, { skip }, async (t) => {
  const seed = Number(process.env.RATTLE_SEED ?? 5);
  const below = seeded(seed);
  const server = await serve(t, { head: 10_000, body: 10_000, idle: 10_000 });
  const pick = <T>(from: T[]): T => from[below(from.length)]!;
  const noise = (length: number): string => Array.from({ length }, () => String.fromCharCode(below(256))).join('');
  const parts = ['\r\n', '\r\n\r\n', '\n', '\r', '\0', ' ', ':', ',', '0', 'fffffff', 'HTTP/1.0', 'Host: a\r\n', 'Content-Length: 5\r\n', 'Transfer-Encoding: chunked\r\n', 'Connection: close\r\n', 'Expect: 100-continue\r\n'];
  const requests = (): string => Array.from({ length: 1 + below(4) }, () => pick([
    () => HEALTH, () => post(`[${below(1000)}]`), () => chunked(['[1', ',2]']), () => post(noise(below(50))), () => chunked([noise(1 + below(300)), noise(1 + below(9))]),
    () => 'HEAD /v1/health HTTP/1.1\r\nHost: a\r\n\r\n', () => post('[1]', 'Expect: 100-continue'), () => 'GET /v1/health HTTP/1.0\r\n\r\n',
  ])()).join('');
  const damaged = (): string => {
    let text = requests();
    for (let n = 1 + below(4); n > 0; n--) {
      const at = below(text.length);
      text = text.slice(0, at) + pick([() => noise(1 + below(3)), () => pick(parts), () => ''])() + text.slice(at + below(4));
    }
    return below(4) ? text : text.slice(0, below(text.length));
  };
  const statuses = new Map<number, number>();
  const count = (status: number): void => void statuses.set(status, (statuses.get(status) ?? 0) + 1);
  const one = async (i: number): Promise<void> => {
    const text = i % 4 ? damaged() : noise(below(600));
    // Many addresses, since one runs out of ports.
    const client = await Client.open(server.port, { localAddress: `127.0.0.${2 + (i % 250)}` });
    const cut = below(3) ? text.length : below(text.length + 1);
    client.send(text.slice(0, cut));
    if (cut < text.length) await new Promise((done) => setImmediate(done));
    client.socket.end(Buffer.from(text.slice(cut), 'latin1'));
    await client.ended;
    // A `HEAD` may stand anywhere in it, so the bodies are cut out by what they are, and not by the length.
    const rest = client.text.replaceAll(/HTTP\/1\.1 (\d{3}) (?:Continue)?\r\n(?:[A-Za-z-]+: [^\r\n]*\r\n)*\r\n/g, (_, status: string) => { count(Number(status)); return '\n'; });
    for (const line of rest.split('\n')) if (line) assert.doesNotThrow(() => JSON.parse(line), `seed ${seed}, stream ${i}: ${JSON.stringify([text, client.text])}`);
  };
  let next = 0;
  await Promise.all(Array.from({ length: 64 }, async () => { while (next < STREAMS) await one(next++); }));
  assert.ok(server.alive() && (await isAnswered(server.port)));
  assert.deepEqual([...statuses.keys()].filter((status) => ![100, 200, 400, 404, 413].includes(status)), []);
  assert.ok([200, 400, 404].every((status) => (statuses.get(status) ?? 0) > STREAMS / 200), JSON.stringify([...statuses]));
  t.diagnostic(`process ${server.pid} answered ${JSON.stringify(Object.fromEntries(statuses))}, and now has ${JSON.stringify(measure(server.pid))}`);
});

// ---- Caddy

test('behind Caddy', { skip: skip || (caddy() ? false : 'there is no caddy in PATH or CADDY') }, async (t) => {
  // Each connection of Caddy ends after 7 requests, so it meets that many hundreds of times below.
  const folder = mkdtempSync(join(tmpdir(), 'base-serve-'));
  const [server, theirs, port] = await Promise.all([serve(t, { requests: 7 }, folder), host(t), freePort()]);
  // HTTP/2 without TLS, so that no certificate is made. Nothing listens on another address.
  writeFileSync(join(folder, 'Caddyfile'), `{
  admin off
  auto_https off
  persist_config off
  servers {
    protocols h1 h2c
  }
}
http://127.0.0.1:${port} {
  bind 127.0.0.1
  reverse_proxy 127.0.0.1:${server.port}
}
`);
  const child = spawn(caddy()!, ['run', '--config', join(folder, 'Caddyfile')], { stdio: 'ignore', env: { ...process.env, HOME: folder, XDG_CONFIG_HOME: folder, XDG_DATA_HOME: folder } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    rmSync(folder, { recursive: true, force: true });
  });
  assert.ok(await isAnsweredBy(port, 30_000), 'Caddy did not start');
  // The server sends no `Date`, and leaves it to Caddy.
  assert.ok((await fetch(`http://127.0.0.1:${port}/v1/health`)).headers.has('date'));

  const session = connectHttp2(`http://127.0.0.1:${port}`);
  t.after(() => session.destroy());
  const callHttp2 = async ({ method, path, body }: Call, hasLength: boolean): Promise<Seen> => {
    const stream = session.request({ ':method': method, ':path': path, 'content-type': 'application/json', ...(body !== undefined && hasLength ? { 'content-length': Buffer.byteLength(body) } : {}) }, { endStream: body === undefined });
    if (body !== undefined) stream.end(body);
    const [headers] = (await once(stream, 'response')) as [IncomingHttpHeaders & { ':status': number }];
    return seen(headers[':status'], headers, stream);
  };
  for (const it of CALLS) {
    const want = await call(theirs, it);
    assert.deepEqual(await callHttp2(it, true), want, `${it.name}, HTTP/2`);
    if (it.body !== undefined) assert.deepEqual(await callHttp2(it, false), want, `${it.name}, HTTP/2 with no length`);
    assert.deepEqual(await call(port, it), want, `${it.name}, HTTP/1.1`);
    if (it.body !== undefined) assert.deepEqual(await call(port, it, false), want, `${it.name}, HTTP/1.1 in chunks`);
  }
  // Caddy keeps its connections to the server and uses them again, until the server says that one closes. No call fails then,
  // a POST, which Caddy would not send twice, among them.
  const calls = CALLS.filter((it) => ['JSON', 'health', 'a body of the most bytes'].includes(it.name));
  const wants = await Promise.all(calls.map((it) => call(theirs, it)));
  let next = 0;
  await Promise.all(Array.from({ length: 20 }, async () => {
    while (next < 5_000) {
      const i = next++;
      const n = i % 50 ? i % 2 : 2;
      assert.deepEqual(await callHttp2(calls[n]!, i % 4 < 2), wants[n], `call ${i}, ${calls[n]!.name}`);
    }
  }));
  // Nor is one made twice, or answered and not made: each record is in the file once.
  let id = 0;
  await Promise.all(Array.from({ length: 20 }, async () => {
    while (id < 2_000) {
      const record: Call = { name: 'a record', method: 'POST', path: '/records', body: JSON.stringify({ id: id++ }) };
      assert.equal((await callHttp2(record, id % 2 === 0)).status, 200, `record ${id}`);
    }
  }));
  const ids = readFileSync(join(folder, 'records.jsonl'), 'utf8').trimEnd().split('\n').map((line) => (JSON.parse(line) as { id: number }).id);
  assert.deepEqual(ids.sort((a, b) => a - b), Array.from({ length: 2_000 }, (_, i) => i));
});

async function isAnsweredBy(port: number, ms: number): Promise<boolean> {
  for (const until = performance.now() + ms; performance.now() < until; await sleep(100)) {
    if (await call(port, CALLS[0]!).then((it) => it.status === 200, () => false)) return true;
  }
  return false;
}
