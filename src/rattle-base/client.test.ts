import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { DOOR_SIG_HEADER, DOOR_TS_HEADER, verifyDoorRequest } from '../door-auth.js';
import { coreRunsHere } from '../door/test-core.js';
import { ask } from './check.js';
import { PROGRAM, SLACK, caddy, freePort } from './serve.js';

const skip = coreRunsHere();

type Request = {
  tcp?: string; unix?: string; host: string; method: string; target: string; headers: Array<[string, string]>; body: string; ms: number; limit: number;
};
type Got = { status: number; headers: Array<[string, string]>; body: Buffer };

/** Gives `base-serve call` or `sign` its input, and what it wrote. The status has to be 0 and there has to be one line. */
async function run(name: 'call' | 'sign' | 'descriptors', input: string, status = 0): Promise<Record<string, unknown>> {
  const child = spawn(PROGRAM, [name], { stdio: ['pipe', 'pipe', 'inherit'] });
  const parts: Buffer[] = [];
  child.stdout.on('data', (part: Buffer) => parts.push(part));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const [ended] = (await once(child, 'close')) as [number | null];
  const text = Buffer.concat(parts).toString();
  assert.equal(ended, status, text);
  if (status !== 0) {
    assert.equal(text, '');
    return {};
  }
  assert.match(text, /^[^\n]*\n$/);
  return JSON.parse(text) as Record<string, unknown>;
}

const USUAL: Request = { host: 'a', method: 'GET', target: '/', headers: [], body: '', ms: 30_000, limit: 1_000 };

/** The answer to one call, or the name of its error. */
async function call(to: number | string, options: Partial<Request> = {}): Promise<Got | string> {
  const got = await run('call', JSON.stringify({ ...USUAL, ...(typeof to === 'number' ? { tcp: `127.0.0.1:${to}` } : { unix: to }), ...options }));
  if (typeof got.error === 'string') return got.error;
  return { status: got.status as number, headers: got.headers as Array<[string, string]>, body: Buffer.from(got.body as string, 'hex') };
}
/** The same, with the status and the body as text. */
async function brief(to: number | string, options: Partial<Request> = {}): Promise<string> {
  const got = await call(to, options);
  return typeof got === 'string' ? got : `${got.status} ${got.body.toString('latin1')}`;
}

function folder(t: TestContext): string {
  const it = mkdtempSync(join(tmpdir(), 'base-client-'));
  t.after(() => rmSync(it, { recursive: true, force: true }));
  return it;
}

/** What connects to a server of this test: how many, what each sent, and how long it stayed. */
type Peer = { port: number; count: number; got: string[]; stayed: number[] };

/**
 * A server on a free port, or on a Unix socket, that does what `on` says once a whole head came, and the body that its length
 * says, or as soon as it is connected if `at` is 'connection'.
 */
async function peer(t: TestContext, on: (socket: Socket) => unknown, { at = 'request', path, host = '127.0.0.1' }: { at?: 'request' | 'connection'; path?: string; host?: string } = {}): Promise<Peer> {
  const it: Peer = { port: 0, count: 0, got: [], stayed: [] };
  const open = new Set<Socket>();
  const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
    const n = it.count++;
    const started = performance.now();
    it.got[n] = '';
    open.add(socket.setNoDelay(true));
    let told = at === 'connection';
    socket.on('error', () => {});
    socket.on('close', () => open.delete(socket));
    // The client closes when it is done, and never before.
    socket.on('end', () => { it.stayed[n] ??= performance.now() - started; socket.end(); });
    socket.on('close', () => { it.stayed[n] ??= performance.now() - started; });
    socket.on('data', (part: Buffer) => {
      it.got[n] += part.toString('latin1');
      const end = it.got[n]!.indexOf('\r\n\r\n');
      if (told || end < 0 || it.got[n]!.length < end + 4 + Number(/^Content-Length: (\d+)/m.exec(it.got[n]!)![1])) return;
      told = true;
      void on(socket);
    });
    if (told) void on(socket);
  });
  t.after(() => { for (const socket of open) socket.destroy(); server.close(); });
  if (path === undefined) server.listen(0, host); else server.listen(path);
  await once(server, 'listening');
  if (path === undefined) it.port = (server.address() as AddressInfo).port;
  return it;
}

const answer = (...lines: string[]): string => [...lines, '', ''].join('\r\n');
const OK = 'HTTP/1.1 200 OK';
const CLOSED = 'closed';
const RESET = 'reset';

/** Asks a server that answers with `text`, and then closes, resets or stays. */
async function answered(t: TestContext, text: string | Buffer, then: 'closed' | 'reset' | 'stays', options: Partial<Request> = {}, bytewise = false): Promise<string> {
  const it = await peer(t, async (socket) => {
    const bytes = typeof text === 'string' ? Buffer.from(text, 'latin1') : text;
    if (bytewise) for (const byte of bytes) { socket.write(Buffer.from([byte])); await sleep(1); }
    else socket.write(bytes);
    if (then === CLOSED) socket.end();
    // Once the bytes have arrived.
    if (then === RESET) { await sleep(200); socket.resetAndDestroy(); }
  });
  const got = await brief(it.port, options);
  assert.equal(it.count, 1, 'one connection for each call');
  return got;
}

/** Runs each case, and compares what came of all. */
async function each<T extends { name: string; want: string }>(cases: T[], one: (it: T) => Promise<string>): Promise<void> {
  const got = await Promise.all(cases.map(async (it) => [it.name, await one(it)]));
  assert.deepEqual(got, cases.map((it) => [it.name, it.want]));
}

// ---- What is sent

test('a request is written as it is given, with Host, Connection and Content-Length', { skip }, async (t) => {
  const it = await peer(t, (socket) => socket.end(answer(OK, 'Content-Length: 0')));
  await call(it.port, { host: 'door.example:81', method: 'POST', target: '/a?b=c', headers: [['Content-Type', 'text/plain'], ['X-A', '1'], ['x-a', '2']], body: 'caf\u00e9 \r\n' });
  await call(it.port);
  assert.deepEqual(it.got, [
    'POST /a?b=c HTTP/1.1\r\nHost: door.example:81\r\nContent-Type: text/plain\r\nX-A: 1\r\nx-a: 2\r\nConnection: close\r\nContent-Length: 8\r\n\r\ncaf\u00c3\u00a9 \r\n',
    'GET / HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
  ]);
});

test('a request that can\'t be written is NotSent, and nothing is connected', { skip }, async (t) => {
  const it = await peer(t, (socket) => socket.end());
  const headers = ['Host', 'hOST', 'Connection', 'connection', 'Content-Length', 'content-length', 'Transfer-Encoding', 'TRANSFER-encoding', '', 'a b', 'a:', 'a\r\nb'].map((name) => ({ headers: [['a', 'b'], [name, '0']] as Array<[string, string]> }));
  const others: Array<Partial<Request>> = [
    { headers: [['a', 'b\r\nc: d']] }, { headers: [['a', 'b\nc']] }, { headers: [['a', 'caf\u00e9']] }, { host: 'a\r\nb: c' }, { host: 'a\n' },
    { method: '' }, { method: 'GET /' }, { method: 'G\r\nT' }, { target: '' }, { target: 'a' }, { target: '/a b' }, { target: '/#' }, { target: '/\r\n' }, { target: 'http://a/' },
  ];
  const all = [...headers, ...others];
  assert.deepEqual(await Promise.all(all.map((options) => call(it.port, options))), all.map(() => 'NotSent'));
  assert.equal(it.count, 0);
});

test('base-serve call and sign take one object with their members, and nothing else', { skip }, async (t) => {
  const it = await peer(t, (socket) => socket.end());
  const right = { ...USUAL, tcp: `127.0.0.1:${it.port}` };
  const wrong: unknown[] = [
    [], {}, { ...right, more: 1 }, { ...right, unix: '/a' }, { ...right, tcp: 1 }, { ...right, ms: -1 }, { ...right, ms: 1.5 }, { ...right, limit: '1' }, { ...right, body: null },
    { ...right, headers: {} }, { ...right, headers: [['a']] }, { ...right, headers: [['a', 1]] }, { ...right, host: undefined }, { ...right, tcp: undefined },
  ];
  await Promise.all([...wrong.map((input) => JSON.stringify(input)), '', '{', `${JSON.stringify(right)} 1`].map((input) => run('call', input, 2)));
  await Promise.all([{}, { socket: '/a', message: 'b' }, { socket: '/a', message: 'b', ms: 1, more: 1 }, { socket: 1, message: 'b', ms: 1 }].map((input) => run('sign', JSON.stringify(input), 2)));
  assert.equal(it.count, 0);
});

// ---- What is read

test('reads a fixed, a chunked and a closed-at-the-end answer', { skip }, async (t) => {
  const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i)).toString('latin1');
  const cases = [
    { name: 'fixed', text: `${answer(OK, 'Content-Length: 256')}${all}`, then: 'stays', want: `200 ${all}` },
    { name: 'fixed, and more after it', text: `${answer(OK, 'Content-Length: 2')}hello`, then: 'stays', want: '200 he' },
    { name: 'of length 0', text: answer(OK, 'Content-Length: 0'), then: 'stays', want: '200 ' },
    { name: 'chunked', text: `${answer(OK, 'Transfer-Encoding: chunked')}80;a=b\r\n${all.slice(0, 128)}\r\n80\r\n${all.slice(128)}\r\n0\r\nb: c\r\n\r\n`, then: 'stays', want: `200 ${all}` },
    { name: 'closed at the end', text: `${answer(OK)}${all}`, then: CLOSED, want: `200 ${all}` },
    { name: 'closed at the end, and empty', text: answer('HTTP/1.0 200 OK'), then: CLOSED, want: '200 ' },
    { name: 'an error', text: `${answer('HTTP/1.1 503 ', 'Content-Length: 2')}no`, then: CLOSED, want: '503 no' },
    { name: 'a redirect', text: answer('HTTP/1.1 302 Found', 'Location: http://127.0.0.1/', 'Content-Length: 0'), then: CLOSED, want: '302 ' },
  ] as const;
  await each([...cases], (it) => answered(t, it.text, it.then));
  await each([...cases], (it) => answered(t, it.text, it.then, {}, true));
  // The headers in order, with their names in lower case.
  const it = await peer(t, (socket) => socket.end(answer(OK, 'Set-Cookie: a', 'X:', 'SET-COOKIE:  b ', 'Content-Length: 0')));
  assert.deepEqual(await call(it.port), { status: 200, headers: [['set-cookie', 'a'], ['x', ''], ['set-cookie', 'b'], ['content-length', '0']], body: Buffer.alloc(0) });
});

test('an answer over the limit is Over', { skip }, async (t) => {
  const x = (n: number): string => 'x'.repeat(n);
  // Where the server stays, it is refused for what came, since there are 30 seconds.
  const started = performance.now();
  await each([
    { name: 'fixed, at the limit', text: `${answer(OK, 'Content-Length: 1000')}${x(1_000)}`, then: 'stays', want: `200 ${x(1_000)}` },
    { name: 'fixed, from its length alone', text: answer(OK, 'Content-Length: 1001'), then: 'stays', want: 'Over' },
    { name: 'fixed, and far over', text: answer(OK, 'Content-Length: 9999999999999999999'), then: 'stays', want: 'Over' },
    { name: 'chunked, at the limit', text: `${answer(OK, 'Transfer-Encoding: chunked')}1f4\r\n${x(500)}\r\n1f4\r\n${x(500)}\r\n0\r\n\r\n`, then: 'stays', want: `200 ${x(1_000)}` },
    { name: 'chunked', text: `${answer(OK, 'Transfer-Encoding: chunked')}1f4\r\n${x(500)}\r\n1f5\r\n`, then: 'stays', want: 'Over' },
    { name: 'closed at the end, at the limit', text: `${answer(OK)}${x(1_000)}`, then: CLOSED, want: `200 ${x(1_000)}` },
    { name: 'closed at the end', text: `${answer(OK)}${x(1_001)}`, then: 'stays', want: 'Over' },
  ] as const, (it) => answered(t, it.text, it.then));
  assert.ok(performance.now() - started < USUAL.ms / 2);
});

test('a body that is cut, late or malformed is Body', { skip }, async (t) => {
  await each([
    { name: 'fixed, cut', text: `${answer(OK, 'Content-Length: 5')}hell`, then: CLOSED },
    { name: 'fixed, reset', text: `${answer(OK, 'Content-Length: 5')}hell`, then: RESET },
    { name: 'fixed, late', text: `${answer(OK, 'Content-Length: 5')}hell`, then: 'stays', ms: 500 },
    { name: 'chunked, cut before its last chunk', text: `${answer(OK, 'Transfer-Encoding: chunked')}5\r\nhello\r\n`, then: CLOSED },
    { name: 'chunked, cut before its blank line', text: `${answer(OK, 'Transfer-Encoding: chunked')}5\r\nhello\r\n0\r\n`, then: CLOSED },
    { name: 'chunked, late', text: `${answer(OK, 'Transfer-Encoding: chunked')}5\r\nhello\r\n`, then: 'stays', ms: 500 },
    { name: 'chunked, malformed', text: `${answer(OK, 'Transfer-Encoding: chunked')}5\r\nhello!\r\n`, then: 'stays' },
    { name: 'to the end, reset', text: `${answer(OK)}hello`, then: RESET },
    { name: 'to the end, late', text: `${answer(OK)}hello`, then: 'stays', ms: 500 },
    { name: 'two lengths', text: `${answer(OK, 'Content-Length: 5', 'Content-Length: 5')}hello`, then: 'stays' },
    { name: 'a length and chunks', text: `${answer(OK, 'Content-Length: 5', 'Transfer-Encoding: chunked')}hello`, then: 'stays' },
    { name: 'another coding', text: `${answer(OK, 'Transfer-Encoding: gzip')}hello`, then: 'stays' },
  ].map((it) => ({ ms: USUAL.ms, ...it, want: 'Body' })), (it) => answered(t, it.text, it.then as 'closed', { ms: it.ms }));
});

test('a 204 and a HEAD have no body', { skip }, async (t) => {
  // The server stays, so whoever waits for a body gets `Body`, or `Over` for a length over the limit.
  const lengths = [['Content-Length: 5'], ['Transfer-Encoding: chunked'], [], ['Content-Length: 5000000']];
  await each(lengths.flatMap((lines) => [
    { name: `204 ${lines}`, text: answer('HTTP/1.1 204 No Content', ...lines), method: 'GET', want: '204 ' },
    { name: `304 ${lines}`, text: answer('HTTP/1.1 304 Not Modified', ...lines), method: 'GET', want: '304 ' },
    { name: `HEAD ${lines}`, text: answer(OK, ...lines), method: 'HEAD', want: '200 ' },
    // The method is a word of its own in lower case.
    { name: `head ${lines}`, text: answer(OK, ...lines), method: 'head', want: String(lines).includes('5000000') ? 'Over' : 'Body' },
  ]), (it) => answered(t, it.text, 'stays', { method: it.method, ms: 3_000 }));
});

test('answers from 100 to 199 are passed over, but 101, and all heads together have 16,384 bytes', { skip }, async (t) => {
  const early = answer('HTTP/1.1 100 Continue') + answer('HTTP/1.1 103 Early Hints', 'Link: </a>') + answer('HTTP/1.1 199 ', 'Content-Length: 5');
  const last = `${answer(OK, 'Content-Length: 2')}ok`;
  const heads = (bytes: number): string => {
    const rest = bytes - (last.length - 2) - 'HTTP/1.1 100 \r\na: \r\n\r\n'.length;
    return answer('HTTP/1.1 100 ', `a: ${'b'.repeat(rest)}`) + last;
  };
  assert.equal(heads(16_384).length, 16_386);
  const one = (bytes: number): string => { const start = `${OK}\r\nContent-Length: 2\r\na: `; return `${start}${'b'.repeat(bytes - start.length - 4)}\r\n\r\nok`; };
  await each([
    { name: 'three', text: early + last, then: 'stays', want: '200 ok' },
    { name: '101', text: answer('HTTP/1.1 101 Switching Protocols', 'Upgrade: a') + last, then: 'stays', want: 'Head' },
    { name: '100, and then 101', text: early + answer('HTTP/1.1 101 '), then: 'stays', want: 'Head' },
    { name: '100, and then nothing', text: early, then: CLOSED, want: 'NoAnswer' },
    { name: 'without end', text: answer('HTTP/1.1 100 ').repeat(2_000), then: 'stays', want: 'Head' },
    { name: 'as many bytes as there may be', text: heads(16_384), then: 'stays', want: '200 ok' },
    { name: 'one more', text: heads(16_385), then: 'stays', want: 'Head' },
    { name: 'one head of 16,384 bytes', text: one(16_384), then: 'stays', want: '200 ok' },
    { name: 'one more byte in it', text: one(16_385), then: 'stays', want: 'Head' },
    { name: 'a head without end', text: `${OK}\r\na: ${'b'.repeat(16_384)}`, then: 'stays', want: 'Head' },
  ] as const, (it) => answered(t, it.text, it.then));
});

test('what is not the head of an answer is Head', { skip }, async (t) => {
  await each(['SSH-2.0-a\r\n\r\n', '\r\n\r\n', answer('GET / HTTP/1.1', 'Host: a'), answer('HTTP/2 200'), answer('HTTP/2.0 200 '), answer('HTTP/1.1 600 '), answer('HTTP/1.1 20 '), answer(OK, 'a b: c'), answer(OK, 'a: b', ' c'), answer(OK, 'a: b\nc: d')]
    .map((text) => ({ name: text, want: 'Head' })), (it) => answered(t, it.name, 'stays'));
});

// ---- Sent, or not

test('nobody listens: Connect. Read, then closed with no answer: NoAnswer. Silent past ms: NoAnswer, within ms + 200', { skip }, async (t) => {
  const nowhere = await freePort();
  const it = await peer(t, () => {});
  const file = join(folder(t), 'file');
  writeFileSync(file, '');
  assert.deepEqual(await Promise.all([
    call(nowhere),
    // A name is not looked up, even one that would do.
    call(0, { tcp: `localhost:${it.port}` }), call(0, { tcp: '127.0.0.1' }), call(0, { tcp: '' }), call(0, { tcp: `http://127.0.0.1:${it.port}` }),
    call(`${file}-not`), call(file), call(''), call(`/${'a'.repeat(107)}`), call('/a\0b'),
    call(it.port, { ms: 0 }),
  ]), Array.from({ length: 11 }, () => 'Connect'));
  // Only this machine is called. The address is one that nobody has (RFC 5737), and it is refused before anything is sent.
  const started = performance.now();
  for (const address of ['192.0.2.1:80', '0.0.0.0:80', '128.0.0.1:80', '[::]:80', '[2001:db8::1]:80', '[::ffff:192.0.2.1]:80', '[::7f00:1]:80']) assert.equal(await call(0, { tcp: address.replace(':80', `:${it.port}`) }), 'Connect', address);
  assert.ok(performance.now() - started < SLACK);
  assert.equal(it.count, 0);
  const hosts = [['127.0.0.1', '127.0.0.1'], ['127.9.8.7', '127.9.8.7'], ['127.0.0.1', '[::ffff:127.0.0.1]'], ...(networkInterfaces().lo?.some((one) => one.address === '::1') ? [['::1', '[::1]']] : [])];
  t.diagnostic(`called ${hosts.map(([, address]) => address)}`);
  for (const [host, address] of hosts) {
    const ours = await peer(t, (socket) => socket.end(answer(OK, 'Content-Length: 0')), { host });
    assert.equal(await brief(0, { tcp: `${address}:${ours.port}` }), '200 ', address);
  }

  await each([
    { name: 'closed', text: '', then: CLOSED, want: 'NoAnswer' },
    { name: 'reset', text: '', then: RESET, want: 'NoAnswer' },
    { name: 'closed inside the head', text: `${OK}\r\nContent-Length: 0\r\n`, then: CLOSED, want: 'NoAnswer' },
    { name: 'closed inside what is no head', text: 'SSH-2.0-a\r\n', then: CLOSED, want: 'NoAnswer' },
  ] as const, (one) => answered(t, one.text, one.then));

  // The time is measured from the connection, by the server. A byte now and then does not put the end off.
  const drip = (text: string) => async (socket: Socket): Promise<void> => {
    socket.write(text);
    while (!socket.destroyed && socket.writable) { socket.write('1'); await sleep(50); }
  };
  // Nor does one that comes late, with nothing after it.
  const late = (socket: Socket): void => void setTimeout(() => socket.write('H'), 600);
  const silence = (): void => {};
  const slow: Array<[string, (socket: Socket) => unknown]> = [['NoAnswer', silence], ['NoAnswer', late], ['NoAnswer', drip(OK)], ['Body', drip(answer(OK, 'Content-Length: 1000'))], ['Body', drip(answer(OK))]];
  for (const [want, on] of slow) {
    const silent = await peer(t, on);
    const from = performance.now();
    assert.equal(await call(silent.port, { ms: 1_000 }), want);
    // Not sooner, which is measured from before the call: the server may see the connection late.
    assert.ok(performance.now() - from >= 1_000);
    await sleep(50);
    assert.equal(silent.count, 1);
    const [ms] = silent.stayed;
    assert.ok(ms! <= (on === silence ? 1_200 : 1_000 + SLACK), `closed after ${ms} ms`);
  }
});

/** A process that listens and never accepts, so that whoever comes once enough others wait has to wait too. */
async function full(t: TestContext, where: string | null): Promise<number> {
  const script = `const s = require('net').createServer(); s.listen(${where === null ? "{ port: 0, host: '127.0.0.1', backlog: 1 }" : `{ path: ${JSON.stringify(where)}, backlog: 1 }`}, () => {
    require('fs').writeSync(1, String(s.address().port ?? 0)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const [port] = (await once(child.stdout, 'data')) as [Buffer];
  return Number(port.toString());
}

test('to connect has the same limit of time, on a Unix socket too', { skip }, async (t) => {
  const path = join(folder(t), 'full');
  const port = await full(t, null);
  await full(t, path);
  for (const to of [port, path]) {
    // The first ones are connected, by Linux, and get no answer. They come one after another, since Linux lets in more than it
    // should when they come at once. The last one comes while they are there, and there is no room.
    const others: Array<Promise<unknown>> = [];
    for (let i = 0; i < 6; i++) {
      others.push(call(to, { ms: 6_000 }));
      await sleep(200);
    }
    const started = performance.now();
    assert.equal(await call(to, { ms: 2_000 }), 'Connect');
    const ms = performance.now() - started;
    assert.ok(ms >= 2_000 && ms < 2_000 + SLACK, `${to}: ${ms} ms`);
    const names = await Promise.all(others);
    assert.ok(names[0] === 'NoAnswer' && names.every((it) => it === 'Connect' || it === 'NoAnswer'), JSON.stringify(names));
  }
});

test('a server that answers before it has read the request: the answer is read, and without one it is NoAnswer', { skip }, async (t) => {
  // More than the two sockets hold, so that only a part is written.
  const body = 'x'.repeat(12_000_000);
  const early = (text: string) => peer(t, async (socket) => {
    socket.pause();
    if (text) socket.write(text);
    // With bytes unread, this resets the connection.
    await sleep(100);
    socket.destroy();
  }, { at: 'connection' });
  for (let i = 0; i < 5; i++) {
    const it = await early(`${answer('HTTP/1.1 413 ', 'Content-Length: 2', 'Connection: close')}no`);
    assert.equal(await brief(it.port, { method: 'POST', body }), '413 no');
    assert.equal(it.count, 1);
  }
  // One with no length ends with the connection. The write that failed was told of the reset, so the end looks like any other.
  for (let i = 0; i < 5; i++) {
    const it = await early(`${answer(OK)}hel`);
    assert.equal(await call(it.port, { method: 'POST', body }), 'Body');
  }
  const silent = await early('');
  assert.equal(await call(silent.port, { method: 'POST', body }), 'NoAnswer');
  // It takes some of it and stays.
  const stuck = await peer(t, (socket) => { socket.pause(); }, { at: 'connection' });
  const started = performance.now();
  assert.equal(await call(stuck.port, { method: 'POST', body, ms: 1_000 }), 'NoAnswer');
  assert.ok(performance.now() - started < 1_000 + SLACK);
  assert.deepEqual([silent.count, stuck.count], [1, 1]);
});

// ---- The signer

const SIGNED = `0x${'aB'.repeat(65)}`;

test('a request signed through a test signer passes verifyDoorRequest', { skip }, async (t) => {
  // Made here and thrown away.
  const account = privateKeyToAccount(generatePrivateKey());
  const path = join(folder(t), 'signer');
  const heard: unknown[] = [];
  const signer = createServer((socket) => {
    let text = '';
    socket.on('error', () => {});
    socket.setEncoding('utf8').on('data', (part: string) => {
      text += part;
      if (!text.endsWith('\n')) return;
      const asked = JSON.parse(text) as { message: string };
      heard.push(asked);
      void account.signMessage({ message: asked.message }).then((signature) => socket.end(`${JSON.stringify({ signature })}\n`));
    });
  }).listen(path);
  t.after(() => signer.close());
  await once(signer, 'listening');

  const seen: Array<{ method: string; path: string; headers: Record<string, string | undefined>; body: string }> = [];
  const host = createHttpServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (part: Buffer) => parts.push(part)).on('end', () => {
      seen.push({ method: req.method!, path: req.url!, headers: req.headers as Record<string, string | undefined>, body: Buffer.concat(parts).toString() });
      res.end('taken');
    });
  }).listen(0, '127.0.0.1');
  t.after(() => host.close());
  await once(host, 'listening');

  const origin = 'https://host.example';
  const now = Date.now();
  for (const [method, target, body] of [['POST', '/v1/leases?a=b', '{"name":"caf\u00e9 \u{1f980}"}'], ['GET', '/v1/leases/1', '']] as const) {
    const [made] = await ask([{ op: 'm', bytes: Buffer.from(JSON.stringify([origin, method, target, body, now])) }]);
    const message = made!.bytes.toString();
    const { signature } = (await run('sign', JSON.stringify({ socket: path, message, ms: 10_000 }))) as { signature: string };
    assert.deepEqual(heard.pop(), { message });
    assert.equal(await brief((host.address() as AddressInfo).port, { method, target, body, headers: [[DOOR_SIG_HEADER, signature], [DOOR_TS_HEADER, String(now)]] }), '200 taken');
    const it = seen.pop()!;
    assert.ok(await verifyDoorRequest({ ...it, origin, door: account.address, now }));
    assert.equal(await verifyDoorRequest({ ...it, body: `${it.body} `, origin, door: account.address, now }), false);
  }
});

test('a signer that gives anything but one signature on one line', { skip }, async (t) => {
  const line = (it: unknown): string => `${JSON.stringify(it)}\n`;
  const message = 'a\n"b"\\ caf\u00e9 \u{1f980}\0';
  const cases: Array<{ name: string; text: string; then: 'closed' | 'stays'; want: string }> = [
    { name: 'right', text: line({ signature: SIGNED }), then: 'stays', want: SIGNED },
    { name: 'right, with space', text: ` { "signature" : "${SIGNED}" }\r\n`, then: 'stays', want: SIGNED },
    { name: 'no line feed, closed', text: JSON.stringify({ signature: SIGNED }), then: CLOSED, want: 'Body' },
    { name: 'no line feed, late', text: JSON.stringify({ signature: SIGNED }), then: 'stays', want: 'Body' },
    { name: 'more after it', text: `${line({ signature: SIGNED })}x`, then: 'stays', want: 'Body' },
    { name: 'two lines', text: line({ signature: SIGNED }).repeat(2), then: 'stays', want: 'Body' },
    { name: 'an empty line first', text: `\n${line({ signature: SIGNED })}`, then: 'stays', want: 'Body' },
    { name: 'a digit too few', text: line({ signature: SIGNED.slice(0, -1) }), then: 'stays', want: 'Body' },
    { name: 'a digit too many', text: line({ signature: `${SIGNED}0` }), then: 'stays', want: 'Body' },
    { name: 'another letter', text: line({ signature: `${SIGNED.slice(0, -1)}g` }), then: 'stays', want: 'Body' },
    { name: '0X', text: line({ signature: `0X${SIGNED.slice(2)}` }), then: 'stays', want: 'Body' },
    { name: 'no 0x', text: line({ signature: `00${SIGNED.slice(2)}` }), then: 'stays', want: 'Body' },
    { name: 'another name', text: line({ Signature: SIGNED }), then: 'stays', want: 'Body' },
    { name: 'one more member', text: line({ signature: SIGNED, a: 1 }), then: 'stays', want: 'Body' },
    { name: 'the same twice', text: `{"signature":"${SIGNED}","signature":"${SIGNED}"}\n`, then: 'stays', want: 'Body' },
    { name: 'a string', text: line(SIGNED), then: 'stays', want: 'Body' },
    { name: 'a number', text: line({ signature: 1 }), then: 'stays', want: 'Body' },
    { name: 'an error', text: line({ error: 'no' }), then: 'stays', want: 'Body' },
    { name: 'no JSON', text: 'no\n', then: 'stays', want: 'Body' },
    { name: '1,024 bytes', text: `${JSON.stringify({ signature: SIGNED }).padEnd(1_024)}\n`, then: 'stays', want: SIGNED },
    { name: '1,025 bytes', text: `${JSON.stringify({ signature: SIGNED }).padEnd(1_025)}\n`, then: 'stays', want: 'Body' },
    { name: 'a line without end', text: 'x'.repeat(100_000), then: 'stays', want: 'Body' },
    { name: 'closed', text: '', then: CLOSED, want: 'NoAnswer' },
    { name: 'silent', text: '', then: 'stays', want: 'NoAnswer' },
  ];
  const at = folder(t);
  await each(cases, async (it) => {
    const path = join(at, String(cases.indexOf(it)));
    const heard: string[] = [];
    const signer = createServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (part: Buffer) => {
        heard.push(part.toString());
        socket.write(it.text);
        if (it.then === CLOSED) socket.end();
      });
    }).listen(path);
    t.after(() => signer.close());
    await once(signer, 'listening');
    const got = await run('sign', JSON.stringify({ socket: path, message, ms: it.want === SIGNED ? 30_000 : 1_000 }));
    // One line, whatever the message has in it.
    assert.deepEqual(heard, [`${JSON.stringify({ message })}\n`]);
    return (got.signature ?? got.error) as string;
  });
  assert.deepEqual(await run('sign', JSON.stringify({ socket: join(at, 'none'), message, ms: 1_000 })), { error: 'Connect' });
});

test('a signer that takes only a part of the message is NoAnswer, though it sends a signature', { skip }, async (t) => {
  const path = join(folder(t), 'signer');
  let count = 0;
  const signer = createServer((socket) => {
    count++;
    socket.on('error', () => {});
    socket.pause();
    socket.write(`${JSON.stringify({ signature: SIGNED })}\n`);
    setTimeout(() => socket.destroy(), 100);
  }).listen(path);
  t.after(() => signer.close());
  await once(signer, 'listening');
  assert.deepEqual(await run('sign', JSON.stringify({ socket: path, message: 'x'.repeat(12_000_000), ms: 30_000 })), { error: 'NoAnswer' });
  assert.equal(count, 1);
});

test('many calls in one process leave no descriptor open', { skip }, async (t) => {
  const at = folder(t);
  const path = join(at, 'socket');
  const local = await peer(t, (socket) => socket.end(answer(OK, 'Content-Length: 0')), { path });
  const tcp = await peer(t, (socket) => socket.end(answer(OK, 'Content-Length: 0')));
  writeFileSync(join(at, 'file'), '');
  const calls = [{ unix: path }, { tcp: `127.0.0.1:${tcp.port}` }, { unix: join(at, 'none') }, { unix: join(at, 'file') }, { unix: 'a'.repeat(108) }, { tcp: `127.0.0.1:${await freePort()}` }];
  const got = (await run('descriptors', JSON.stringify(calls.map((to) => ({ ...USUAL, ...to }))))) as { before: number; after: number; last: Array<{ status?: number; error?: string }> };
  assert.deepEqual(got.last.map((it) => it.status ?? it.error), [200, 200, 'Connect', 'Connect', 'Connect', 'Connect']);
  assert.deepEqual([local.count, tcp.count], [500, 500]);
  assert.ok(got.before > 0 && got.before < 20);
  assert.equal(got.after, got.before);
});

// ---- Docker

const DOCKER = '/var/run/docker.sock';
function docker(): string | false {
  try {
    accessSync(DOCKER, constants.R_OK | constants.W_OK);
    return statSync(DOCKER).isSocket() ? false : `${DOCKER} is no socket`;
  } catch {
    return `there is no Docker socket at ${DOCKER} that this user may use`;
  }
}

test('Docker\'s GET /version over its Unix socket reads as JSON', { skip: skip || docker() }, async () => {
  const got = await call(DOCKER, { host: 'docker', target: '/version', limit: 163_840 });
  assert.ok(typeof got !== 'string', String(got));
  assert.equal(got.status, 200);
  assert.equal(typeof (JSON.parse(got.body.toString()) as { ApiVersion: unknown }).ApiVersion, 'string');
});

// ---- The way out

const EGRESS = fileURLToPath(new URL('../../deploy/egress/Caddyfile', import.meta.url));
const SECRET = 'KEY-0a1b2c3d';

type Egress = { door: number; facilitator: number; rpc: number; log: () => string; home: string; stop: () => Promise<void> };

/** Caddy with the committed file, or another, on free ports. `log` is all that it has written. */
async function egress(t: TestContext, env: Record<string, string>, config = EGRESS): Promise<Egress> {
  const [door, facilitator, rpc] = [await freePort(), await freePort(), await freePort()];
  const home = folder(t);
  const child = spawn(caddy()!, ['run', '--adapter', 'caddyfile', '--config', config], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: home, CHARTER_EGRESS_DOOR_PORT: String(door), CHARTER_EGRESS_FACILITATOR_PORT: String(facilitator), CHARTER_EGRESS_RPC_PORT: String(rpc), ...env },
  });
  let text = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (part: string) => { text += part; });
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    await once(child, 'close');
  };
  t.after(stop);
  for (const until = performance.now() + 30_000; !text.includes('serving initial configuration'); await sleep(50)) assert.ok(performance.now() < until && child.exitCode === null, text);
  return { door, facilitator, rpc, log: () => text, home, stop };
}

/** An HTTPS server with a certificate for `localhost` that it signed itself. It answers what it was asked. */
async function secure(t: TestContext): Promise<{ port: number; certificate: string; asked: Array<{ line: string; headers: string[]; body: string }>; sockets: () => number }> {
  const at = folder(t);
  const [key, certificate] = [join(at, 'key.pem'), join(at, 'certificate.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', certificate], { stdio: 'ignore' });
  const asked: Array<{ line: string; headers: string[]; body: string }> = [];
  let sockets = 0;
  const server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(certificate) }, (req, res) => {
    const parts: Buffer[] = [];
    req.on('error', () => {});
    req.on('data', (part: Buffer) => parts.push(part)).on('end', () => {
      asked.push({ line: `${req.method} ${req.url}`, headers: req.rawHeaders, body: Buffer.concat(parts).toString() });
      if (req.url!.startsWith('/leaves')) req.socket.destroy(); else res.end('the answer');
    });
  });
  server.on('secureConnection', () => { sockets++; });
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, certificate, asked, sockets: () => sockets };
}

const noCaddy = skip || (caddy() ? false : 'there is no caddy in PATH or CADDY');

test('through deploy/egress/Caddyfile: a server with a certificate the machine does not trust gives 502, never its answer', { skip: noCaddy }, async (t) => {
  const it = await secure(t);
  const upstream = `https://localhost:${it.port}`;
  const env = { CHARTER_EGRESS_DOOR: upstream, CHARTER_EGRESS_FACILITATOR: upstream, CHARTER_EGRESS_RPC: `localhost:${it.port}`, CHARTER_EGRESS_RPC_PATH: `/v2/${SECRET}` };
  const post = { method: 'POST', target: '/settle?a=b', body: '{"a":1}', headers: [['Content-Type', 'application/json'], ['X-Forwarded-For', '1.2.3.4']] as Array<[string, string]> };

  const untrusted = await egress(t, env);
  for (const port of [untrusted.door, untrusted.facilitator, untrusted.rpc]) assert.equal(await brief(port, post), '502 ');
  assert.deepEqual([it.asked, it.sockets()], [[], 0]);

  // Go reads the authorities that it trusts from this file if it is set, so the committed Caddyfile is the same.
  const trusted = await egress(t, { ...env, SSL_CERT_FILE: it.certificate });
  for (const port of [trusted.door, trusted.facilitator]) assert.equal(await brief(port, post), '200 the answer');
  // What the caller says after the RPC's address is dropped, a query too.
  assert.equal(await brief(trusted.rpc, { ...post, target: '/a?b=c' }), '200 the answer');
  assert.deepEqual(it.asked.map(({ line, body }) => [line, body]), [['POST /settle?a=b', post.body], ['POST /settle?a=b', post.body], [`POST /v2/${SECRET}`, post.body]]);
  // The upstream's own name, and nothing of who asked, or through what.
  for (const { headers } of it.asked) {
    const pairs = Object.fromEntries(headers.flatMap((name, i) => (i % 2 ? [] : [[name.toLowerCase(), headers[i + 1]]])));
    assert.deepEqual(pairs, { host: 'localhost', 'content-type': 'application/json', 'content-length': '7', connection: 'close', ...('user-agent' in pairs ? { 'user-agent': pairs['user-agent'] } : {}) });
  }
  // A connection for each call, and one that fails after it was sent is not sent again.
  assert.equal(it.sockets(), 3);
  assert.equal(await brief(trusted.door, { ...post, target: '/leaves' }), '502 ');
  assert.equal(await brief(trusted.door, { target: '/leaves' }), '502 ');
  assert.deepEqual([it.asked.length, it.sockets()], [5, 5]);
});

test('through deploy/egress/Caddyfile: no part of the RPC\'s address is written anywhere when a call fails', { skip: noCaddy }, async (t) => {
  // Nobody listens there, so the error names the address.
  const address = '127.86.75.30:1';
  const env = { CHARTER_EGRESS_RPC: address, CHARTER_EGRESS_RPC_PATH: `/v2/${SECRET}` };
  const files = (at: string): string => (readdirSync(at, { recursive: true }) as string[]).map((file) => join(at, file)).filter((file) => statSync(file).isFile()).map((file) => readFileSync(file, 'latin1')).join('\n');
  const written = async (config?: string): Promise<string> => {
    const it = await egress(t, env, config);
    assert.equal(await brief(it.rpc, { method: 'POST', body: '{}' }), '502 ');
    await it.stop();
    return `${it.log()}\n${files(it.home)}`;
  };
  const ours = await written();
  assert.ok(ours.includes('shutdown complete'));
  assert.ok(!ours.includes(SECRET) && !ours.includes(address), ours);
  // The same search finds both parts once Caddy logs all that it can.
  const loud = join(folder(t), 'Caddyfile');
  const text = readFileSync(EGRESS, 'utf8');
  assert.ok(text.includes('\t\texclude http\n'));
  writeFileSync(loud, text.replace('\t\texclude http\n', '\t\tlevel DEBUG\n'));
  const theirs = await written(loud);
  assert.ok(theirs.includes(`/v2/${SECRET}`) && theirs.includes(address), theirs);
});

test('through deploy/egress/Caddyfile: without a path for the RPC, or with one that Caddy would change, nothing is sent', { skip: noCaddy }, async (t) => {
  const it = await secure(t);
  const env = { CHARTER_EGRESS_RPC: `localhost:${it.port}`, SSL_CERT_FILE: it.certificate };
  for (const path of [undefined, '', `v2/${SECRET}`, `/v2?key=${SECRET}`, `/v2/${SECRET}?`, `/v2/${SECRET}%2F`, `/v2/${SECRET}#a`, `/v2/${SECRET}\n`, `/v2/${SECRET}{a}`, `/v2/${SECRET}/{env.HOME}`]) {
    const way = await egress(t, { ...env, ...(path === undefined ? {} : { CHARTER_EGRESS_RPC_PATH: path }) });
    assert.equal(await brief(way.rpc, { method: 'POST', body: '{}' }), '502 ', String(path));
    await way.stop();
    assert.ok(!way.log().includes(SECRET));
  }
  assert.equal(it.sockets(), 0);
  for (const path of ['/', `/v2/a.b_c~d-${SECRET}/`]) {
    const way = await egress(t, { ...env, CHARTER_EGRESS_RPC_PATH: path });
    assert.equal(await brief(way.rpc), '200 the answer');
    assert.equal(it.asked.at(-1)!.line, `GET ${path}`);
  }
});

test('through deploy/egress/Caddyfile: a proxy that the environment names is told nothing', { skip: noCaddy }, async (t) => {
  let heard = '';
  const proxy = createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (part: Buffer) => { heard += part.toString(); socket.destroy(); });
  }).listen(0, '127.0.0.1');
  t.after(() => proxy.close());
  await once(proxy, 'listening');
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  // Go never uses a proxy for `localhost` or 127.0.0.1, but does for 0.0.0.0, which is this machine too. Nobody listens there.
  const env = { CHARTER_EGRESS_DOOR: 'https://0.0.0.0:1', CHARTER_EGRESS_FACILITATOR: 'https://0.0.0.0:1', CHARTER_EGRESS_RPC: '0.0.0.0:1', CHARTER_EGRESS_RPC_PATH: '/', HTTPS_PROXY: url, HTTP_PROXY: url, ALL_PROXY: url };
  const ours = await egress(t, env);
  for (const port of [ours.door, ours.facilitator, ours.rpc]) assert.equal(await brief(port), '502 ');
  assert.equal(heard, '');
  // Without that line it is told.
  const usual = join(folder(t), 'Caddyfile');
  const text = readFileSync(EGRESS, 'utf8');
  assert.ok(text.includes('\t\tnetwork_proxy none\n'));
  writeFileSync(usual, text.replace('\t\tnetwork_proxy none\n', ''));
  assert.equal(await brief((await egress(t, env, usual)).rpc), '502 ');
  assert.match(heard, /^CONNECT 0\.0\.0\.0:1 /);
});

test('deploy/egress/Caddyfile listens on 127.0.0.1 only, and with nothing set goes to the two public addresses', { skip: noCaddy }, () => {
  const text = execFileSync(caddy()!, ['adapt', '--adapter', 'caddyfile', '--config', EGRESS], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH, HOME: tmpdir() } });
  const config = JSON.parse(text) as { admin: unknown; apps: { http: { servers: Record<string, { listen: string[]; logs?: unknown }> } } };
  const servers = Object.values(config.apps.http.servers);
  assert.deepEqual(servers.flatMap((it) => it.listen).sort(), ['127.0.0.1:3781', '127.0.0.1:3782', '127.0.0.1:3783']);
  assert.deepEqual([...text.matchAll(/"dial":"([^"]*)"/g)].map((it) => it[1]).sort(), ['charterhome.dev:443', 'facilitator.payai.network:443', '{env.CHARTER_EGRESS_RPC}']);
  assert.deepEqual((config.admin as { disabled: boolean }).disabled, true);
  assert.ok(servers.every((it) => it.logs === undefined) && !text.includes('insecure_skip_verify'));
});
