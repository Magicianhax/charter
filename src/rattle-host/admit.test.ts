// Who is let in: the same bytes to the host in TypeScript and to the one in Rattle. A yes of Rattle where TypeScript says no would
// let a stranger command a host, so no list may hold one.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { gzipSync } from 'node:zlib';
import express from 'express';
import type { LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { DOOR_AUTH_WINDOW_MS, rawJson, requireDoor, signDoorRequest } from '../door-auth.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { finish } from '../host/server.js';
import { askHost } from './ask.js';
import { DOOR, exchange, ORIGIN, startHosts } from './programs.js';

const skip = coreRunsHere();
const NOW = 1_766_000_000_000;
const STRANGER = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const ID = '0123456789abcdef0123456789abcdef';
/** The routes of a lease. Neither host has the lease, so a request that is let in gets 404 there. */
const [READ, WAKE] = [`/v1/leases/${ID}`, `/v1/leases/${ID}/wake`];
const JSON_TYPE = 'Content-Type: application/json';
const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

interface Sent {
  method: string;
  path: string;
  headers: string[];
  body: Buffer;
  /** The body goes in chunks, of 5 bytes. */
  isChunked?: boolean;
}

/** The two headers that the door sends for a request. What is signed can be another than what is sent. */
async function signature(now: number, it: { by?: LocalAccount; origin?: string; method?: string; path?: string; body?: string }): Promise<[sig: string, ts: string]> {
  const signed = await signDoorRequest(it.by ?? DOOR, it.origin ?? ORIGIN, it.method ?? 'POST', it.path ?? WAKE, it.body ?? '', now);
  return [signed['x-charter-door-sig']!, signed['x-charter-door-ts']!];
}
const both = ([sig, ts]: [string, string]): string[] => [`X-Charter-Door-Sig: ${sig}`, `X-Charter-Door-Ts: ${ts}`];

/** A POST of `body` as JSON, signed, with what is changed in it. */
async function post(now: number, body: string | Buffer, o: { signed?: Parameters<typeof signature>[1]; type?: string[]; path?: string; change?: (sig: string, ts: string) => string[] } = {}): Promise<Sent> {
  const [sig, ts] = await signature(now, { path: o.path ?? WAKE, body: body.toString('utf8'), ...o.signed });
  return { method: 'POST', path: o.path ?? WAKE, headers: [...(o.type ?? [JSON_TYPE]), ...(o.change ?? ((s, t) => both([s, t])))(sig, ts)], body: Buffer.from(body) };
}
async function get(now: number, o: { signed?: Parameters<typeof signature>[1]; headers?: string[]; path?: string; method?: string; body?: string } = {}): Promise<Sent> {
  const [method, path] = [o.method ?? 'GET', o.path ?? READ];
  return { method, path, headers: [...(o.headers ?? []), ...both(await signature(now, { method, path, ...o.signed }))], body: Buffer.from(o.body ?? '') };
}

const headOf = (it: Sent): Buffer => {
  const length = it.isChunked ? ['Transfer-Encoding: chunked'] : it.method === 'POST' || it.body.length > 0 ? [`Content-Length: ${it.body.length}`] : [];
  return Buffer.from([`${it.method} ${it.path} HTTP/1.1`, 'Host: a', 'Connection: close', ...it.headers, ...length, '', ''].join('\r\n'), 'latin1');
};
function wire(it: Sent): Buffer {
  if (!it.isChunked) return Buffer.concat([headOf(it), it.body]);
  const parts: Buffer[] = [headOf(it)];
  for (let at = 0; at < it.body.length; at += 5) {
    const part = it.body.subarray(at, at + 5);
    parts.push(Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from('\r\n'));
  }
  return Buffer.concat([...parts, Buffer.from('0\r\n\r\n')]);
}

/** Let in, with the body as it was read, or refused. */
type Verdict = { value: unknown } | { status: number; json: unknown };
const isYes = (v: Verdict): v is { value: unknown } => 'value' in v;

/** `rawJson` and `requireDoor` as src/host/http.ts puts them together, at the time `NOW`. */
async function theirsAt(t: TestContext, door: `0x${string}` | undefined): Promise<(it: Sent) => Promise<Verdict>> {
  const app = express();
  app.all('/{*any}', rawJson, requireDoor(() => door, () => ORIGIN, () => NOW), (req, res) => void res.json({ value: (req.body as unknown) ?? null }));
  const server = finish(app).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return async (it) => {
    const { status, json } = await exchange(port, wire(it));
    if (it.method === 'HEAD') return status === 200 ? { value: null } : { status, json };
    return status === 200 ? { value: (json as { value: unknown }).value } : { status, json };
  };
}
const STATUS: Record<string, number> = { bad_request: 400, not_door: 401 };
async function oursAt(cases: Sent[], door: string | null): Promise<Verdict[]> {
  const got = await askHost(cases.map((it) => ({ op: 'a', bytes: Buffer.concat([Buffer.from(`${JSON.stringify([ORIGIN, door, NOW])}\n`), headOf(it), it.body]) })));
  return got.map(({ ok, bytes }, i) => {
    if (ok) return { value: JSON.parse(bytes.toString()) as unknown };
    const error = bytes.toString();
    assert.ok(STATUS[error], `${error} of ${headOf(cases[i]!).toString()}`);
    return { status: STATUS[error]!, json: cases[i]!.method === 'HEAD' ? undefined : { error } };
  });
}

// ---- The cases

const A = '{"a":1}';
const flip = (sig: string): string => sig.slice(0, 20) + (sig[20] === '0' ? '1' : '0') + sig.slice(21);
/** The other signature that anyone can make of one, with s in the upper half. */
const high = (sig: string): string => sig.slice(0, 66) + (ORDER - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, '0') + (sig.endsWith('1b') ? '1c' : '1b');
const wide = Buffer.from(A, 'utf16le');
const torn = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);

/** Both hosts give the same answer to these. */
const SAME: Record<string, (now: number) => Promise<Sent>> = {
  // Let in.
  'a POST': (now) => post(now, A),
  'a POST of {}': (now) => post(now, '{}'),
  'a POST of an array': (now) => post(now, '[]'),
  'a POST with space around its JSON': (now) => post(now, ` \r\n\t${A} `),
  'a key that comes twice': (now) => post(now, '{"a":1,"b":2,"a":3}'),
  'text past ASCII': (now) => post(now, '{"a":"\u00e9\u{1f600}\\u00e9"}'),
  'a POST in chunks': async (now) => ({ ...await post(now, A), isChunked: true }),
  'a query': (now) => post(now, A, { path: `${WAKE}?a=1&b=%20` }),
  'charset=utf-8': (now) => post(now, A, { type: ['content-type: Application/JSON; Charset=UTF-8'] }),
  'charset=utf-8 with no space': (now) => post(now, A, { type: ['Content-Type: application/json;charset=utf-8'] }),
  'headers in capitals, with space': (now) => post(now, A, { change: (sig, ts) => [`X-CHARTER-DOOR-SIG:  ${sig} \t`, `X-CHARTER-DOOR-TS:${ts}`] }),
  'a time with zeros before it': (now) => post(now, A, { change: (sig, ts) => both([sig, `00000000000000000000000000${ts}`]) }),
  'a GET with no body': (now) => get(now),
  'a GET with a query': (now) => get(now, { path: `${READ}?a` }),
  'a GET with a Content-Type and no body': (now) => get(now, { headers: [JSON_TYPE] }),
  'a HEAD': (now) => get(now, { method: 'HEAD' }),
  // Not signed, or not all of it.
  'no signature': (now) => post(now, A, { change: () => [] }),
  'no signature header': (now) => post(now, A, { change: (_, ts) => [`X-Charter-Door-Ts: ${ts}`] }),
  'no time header': (now) => post(now, A, { change: (sig) => [`X-Charter-Door-Sig: ${sig}`] }),
  'an empty signature': (now) => post(now, A, { change: (_, ts) => both(['', ts]) }),
  'an empty time': (now) => post(now, A, { change: (sig) => both([sig, '']) }),
  'the signature header twice': (now) => post(now, A, { change: (sig, ts) => [...both([sig, ts]), `X-Charter-Door-Sig: ${sig}`] }),
  'the signature header twice, the wrong one first': (now) => post(now, A, { change: (sig, ts) => [`X-Charter-Door-Sig: ${flip(sig)}`, ...both([sig, ts])] }),
  'the time header twice': (now) => post(now, A, { change: (sig, ts) => [...both([sig, ts]), `x-charter-door-ts: ${ts}`] }),
  'no signature on a GET': async (now) => ({ ...await get(now), headers: [] }),
  // Another request than was signed.
  'another origin': (now) => post(now, A, { signed: { origin: 'https://b.example' } }),
  'the origin over http': (now) => post(now, A, { signed: { origin: 'http://a.example' } }),
  'another path': (now) => post(now, A, { signed: { path: `/v1/leases/${ID}/sleep` } }),
  'a query that was not signed': (now) => post(now, A, { path: `${WAKE}?a=1`, signed: { path: WAKE } }),
  'a query that was signed and is not there': (now) => post(now, A, { signed: { path: `${WAKE}?a=1` } }),
  'another method': (now) => post(now, A, { signed: { method: 'GET' } }),
  'a HEAD signed as a GET': (now) => get(now, { method: 'HEAD', signed: { method: 'GET' } }),
  'another body': (now) => post(now, A, { signed: { body: '{"a":2}' } }),
  'a body that only means the same': (now) => post(now, A, { signed: { body: '{"a": 1}' } }),
  'the signature of an empty body': (now) => post(now, A, { signed: { body: '' } }),
  'a GET whose signature is for a body': (now) => get(now, { signed: { body: '{}' } }),
  'another signer': (now) => post(now, A, { signed: { by: STRANGER } }),
  'another signer of a GET': (now) => get(now, { signed: { by: STRANGER } }),
  'another time than was signed': (now) => post(now, A, { change: (sig, ts) => both([sig, String(Number(ts) + 1)]) }),
  // Signatures and times that are none.
  'a damaged signature': (now) => post(now, A, { change: (sig, ts) => both([flip(sig), ts]) }),
  'a signature with the other v': (now) => post(now, A, { change: (sig, ts) => both([sig.slice(0, 130) + (sig.endsWith('1b') ? '1c' : '1b'), ts]) }),
  'a signature cut short': (now) => post(now, A, { change: (sig, ts) => both([sig.slice(0, 130), ts]) }),
  'a signature that is no hex': (now) => post(now, A, { change: (_, ts) => both(['x', ts]) }),
  'a signature of zeros': (now) => post(now, A, { change: (_, ts) => both([`0x${'0'.repeat(130)}`, ts]) }),
  ...Object.fromEntries(['x', '-1', '1.5', '1e13', '9007199254740992', '18446744073709551617', '0'].map((ts) => [`the time ${ts}`, (now: number) => post(now, A, { change: (sig) => both([sig, ts]) })])),
  'a time with a + before it': (now) => post(now, A, { change: (sig, ts) => both([sig, `+${ts}`]) }),
  'a time in seconds': (now) => post(Math.floor(now / 1000), A),
  // Bodies that are no JSON object or array, signed and not.
  ...Object.fromEntries(['x', '{', '{"a":1}x', "{'a':1}", '1', '"x"', 'null', 'true', '{"a":01}', ' '].flatMap((body) => [
    [`the body ${body}`, (now: number) => post(now, body)],
    [`the body ${body}, not signed`, (now: number) => post(now, body, { change: () => [] })],
  ])),
};

/** Rattle refuses these. The TypeScript host lets in those that say so, and refuses the rest in another way. rattle/README.md lists them too. */
const DIFFERENT: Record<string, { why: string; theirs: 'yes' | number; ours: number; make: (now: number) => Promise<Sent> }> = Object.fromEntries(([
  ['Express unpacks a body, and any Content-Encoding is refused here', 400, [
    ['gzip, signed over what is in it', 'yes', async (now) => ({ ...await post(now, A, { type: [JSON_TYPE, 'Content-Encoding: gzip'] }), body: gzipSync(A) })],
    ['Content-Encoding: identity', 'yes', (now) => post(now, A, { type: [JSON_TYPE, 'Content-Encoding: identity'] })],
    ['a Content-Encoding that nobody knows', 415, (now) => post(now, A, { type: [JSON_TYPE, 'Content-Encoding: x'] })],
    ['a GET with a Content-Encoding', 'yes', (now) => get(now, { headers: ['Content-Encoding: gzip'] })],
    ['gzip, not signed', 401, async (now) => ({ ...await post(now, A, { type: [JSON_TYPE, 'Content-Encoding: gzip'], change: () => [] }), body: gzipSync(A) })],
  ]],
  ['Node takes the first Content-Type and passes over the rest', 400, [
    ['the same Content-Type twice', 'yes', (now) => post(now, A, { type: [JSON_TYPE, JSON_TYPE] })],
    ['a second Content-Type', 'yes', (now) => post(now, A, { type: [JSON_TYPE, 'Content-Type: text/plain'] })],
    ['a GET with two Content-Types', 'yes', (now) => get(now, { headers: [JSON_TYPE, JSON_TYPE] })],
    ['a second Content-Type that is JSON', 401, (now) => post(now, A, { type: ['Content-Type: text/plain', JSON_TYPE] })],
  ]],
  ['Express does not read a body that is not said to be JSON, and hashes the empty text', 400, [
    ['text/plain, signed as empty', 'yes', (now) => post(now, A, { type: ['Content-Type: text/plain'], signed: { body: '' } })],
    ['text/plain', 401, (now) => post(now, A, { type: ['Content-Type: text/plain'] })],
    ['no Content-Type, signed as empty', 'yes', (now) => post(now, A, { type: [], signed: { body: '' } })],
    ['no Content-Type', 401, (now) => post(now, A, { type: [] })],
  ]],
  ['Express reads other charsets and parameters', 400, [
    ['charset=utf-16le', 'yes', (now) => post(now, wide, { type: [`${JSON_TYPE}; charset=utf-16le`] })],
    ['charset=latin1', 415, (now) => post(now, A, { type: [`${JSON_TYPE}; charset=latin1`] })],
    ['another parameter', 'yes', (now) => post(now, A, { type: [`${JSON_TYPE}; a=b`] })],
  ]],
  ['Express reads an empty body as {}', 400, [
    ['an empty body', 'yes', (now) => post(now, '')],
  ]],
  ['JavaScript passes over a byte order mark, and puts U+FFFD for bytes that are no UTF-8', 400, [
    ['a byte order mark', 'yes', (now) => post(now, `\ufeff${A}`)],
    ['a body that is not UTF-8', 'yes', (now) => post(now, torn)],
  ]],
  ['JSON.parse takes these', 400, [
    ['half of a surrogate pair', 'yes', (now) => post(now, '{"a":"\\ud800"}')],
    ['65 arrays, one in another', 'yes', (now) => post(now, '['.repeat(65) + ']'.repeat(65))],
  ]],
  ['Express reads the body of a GET', 400, [
    ['a GET with a body as JSON', 'yes', (now) => get(now, { headers: [JSON_TYPE], body: A, signed: { body: A } })],
    ['a GET with a body of no type', 'yes', (now) => get(now, { body: A })],
  ]],
  ['viem takes more than one text for a signature', 401, [
    ['s in the upper half', 'yes', (now) => post(now, A, { change: (sig, ts) => both([high(sig), ts]) })],
    ['v as 0 or 1', 'yes', (now) => post(now, A, { change: (sig, ts) => both([sig.slice(0, 130) + (sig.endsWith('1b') ? '00' : '01'), ts]) })],
    ['a signature in capitals', 'yes', (now) => post(now, A, { change: (sig, ts) => both([`0x${sig.slice(2).toUpperCase()}`, ts]) })],
  ]],
] as Array<[string, number, Array<[string, 'yes' | number, (now: number) => Promise<Sent>]>]>).flatMap(([why, ours, cases]) => cases.map(([name, theirs, make]) => [name, { why, ours, theirs, make }])));

/** Judged at `NOW` alone, since a server's own clock goes on. */
const EDGES: Record<string, (now: number) => Promise<Sent>> = Object.fromEntries([-1, 1].flatMap((side) => [
  [`${side * DOOR_AUTH_WINDOW_MS} ms off`, (now: number) => post(now + side * DOOR_AUTH_WINDOW_MS, A)],
  [`${side * (DOOR_AUTH_WINDOW_MS + 1)} ms off`, (now: number) => post(now + side * (DOOR_AUTH_WINDOW_MS + 1), A)],
]));

test('the same requests to both hosts', { skip }, async (t) => {
  const cases = { ...SAME, ...Object.fromEntries(Object.entries(DIFFERENT).map(([name, d]) => [name, d.make])) };
  const names = Object.keys(cases);
  assert.equal(names.length, Object.keys(SAME).length + Object.keys(DIFFERENT).length, 'a name comes twice');
  const judge = (name: string, their: Verdict, our: Verdict): void => {
    const why = `${name}: ${JSON.stringify({ their, our })}`;
    const d = DIFFERENT[name];
    if (!d) return assert.deepEqual(our, their, why);
    assert.deepEqual(our, { status: d.ours, json: { error: d.ours === 400 ? 'bad_request' : 'not_door' } }, why);
    assert.equal(isYes(their) ? 'yes' : their.status, d.theirs, why);
  };

  // First what `admit` alone says, and the body as it was read.
  const ask = await theirsAt(t, DOOR.address);
  const fixed = await Promise.all([...names.map((name) => cases[name]!), ...Object.values(EDGES)].map((make) => make(NOW)));
  const judged = await oursAt(fixed, DOOR.address);
  const all = [...names, ...Object.keys(EDGES)];
  let let_in = 0;
  for (const [i, name] of all.entries()) {
    const their = await ask(fixed[i]!);
    judge(name, their, judged[i]!);
    if (isYes(judged[i]!)) let_in++;
  }
  assert.equal(let_in, 18, 'the first 16 of SAME, and 60,000 ms either side');

  // Then the same through both hosts. One that is let in finds no lease.
  const { theirs, ours } = await startHosts(t);
  for (const name of names) {
    const bytes = wire(await cases[name]!(Date.now()));
    const [their, our] = await Promise.all([theirs, ours].map(async ({ port }): Promise<Verdict> => {
      const { status, json } = await exchange(port, bytes);
      return status === 404 ? { value: json } : { status, json };
    }));
    // A listed difference: nobody waits for the body of a request without the door's headers, so what is in it does not count.
    if (/^the body .*, not signed$/.test(name)) assert.deepEqual([our, their], [{ status: 401, json: { error: 'not_door' } }, { status: 400, json: { error: 'bad_request' } }], name);
    else judge(name, their!, our!);
    const judgedAlone = judged[names.indexOf(name)]!;
    assert.equal(isYes(our!), isYes(judgedAlone), name);
  }
});

test('a method that only looks like POST, or that no route has, is not let in', { skip }, async () => {
  // Node knows no `post`, so the TypeScript host never sees one. The text that is signed has POST for both.
  const it = await post(NOW, A);
  const [yes, ...no] = await oursAt([it, ...['post', 'Post', 'BREW', 'PUT', 'get', 'DELETE'].map((method) => ({ ...it, method }))], DOOR.address);
  assert.deepEqual(yes, { value: { a: 1 } });
  for (const verdict of no) assert.deepEqual(verdict, { status: 400, json: { error: 'bad_request' } });
});

test('while the door is not known, everybody is refused', { skip }, async (t) => {
  const makes = [SAME['a POST']!, SAME['a GET with no body']!, SAME['no signature']!];
  const ask = await theirsAt(t, undefined);
  const refused = { status: 401, json: { error: 'not_door' } };
  const sent = await Promise.all(makes.map((make) => make(NOW)));
  assert.deepEqual(await oursAt(sent, null), sent.map(() => refused));
  for (const it of sent) assert.deepEqual(await ask(it), refused);
  // And in a host that nobody has told: `run` with no --test-door.
  const { theirs, ours } = await startHosts(t, {}, false);
  for (const make of makes) for (const { port } of [theirs, ours]) assert.deepEqual(await exchange(port, wire(await make(Date.now()))), refused);
});

test('5,000 random requests, with a part of each changed after it was signed or before: both say the same', { skip }, async (t) => {
  const below = seeded(20261231);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const digit = (text: string): string => {
    const at = below(text.length);
    return text.slice(0, at) + pick([...'0123456789abcdef']) + text.slice(at + 1);
  };
  const BODIES = ['{}', A, '{"index":0}', '{"index":12,"x":[1,2,{"y":null}]}', '[]', '{"a":"\\n\\u0041\\"","b":-1.5e3}', '{"a":1,}', '{"a" 1}', '[1', 'x', '7', '{"a":"\u00e9"}', '{"a":"\t"}'];
  const PATHS = [WAKE, READ, `/v1/leases/${ID}/ticks`, '/v1/leases', `${WAKE}?x=1`, '/', '//a.example/x'];
  const sent = await Promise.all(Array.from({ length: 5_000 }, async (): Promise<Sent> => {
    const [path, method] = [pick(PATHS), pick(['POST', 'POST', 'GET'])];
    const body = method === 'GET' ? '' : pick(BODIES);
    const late = pick([0, 0, 0, 1, -1]) * (DOOR_AUTH_WINDOW_MS + below(5) - 2);
    const it = { by: DOOR as LocalAccount, origin: ORIGIN, method, path, body };
    let [sig, ts] = ['', ''];
    const change = below(14);
    const signed = change === 0 ? { ...it, path: pick(PATHS) } : change === 1 ? { ...it, body: pick(BODIES) } : change === 2 ? { ...it, method: pick(['GET', 'POST', 'post']) } : change === 3 ? { ...it, by: STRANGER } : change === 4 ? { ...it, origin: pick([`${ORIGIN}:8443`, ORIGIN, 'https://A.example', `${ORIGIN}/x`]) } : it;
    [sig, ts] = await signature(NOW + late, signed);
    if (change === 5) sig = `0x${digit(sig.slice(2))}`;
    if (change === 6) ts = digit(ts);
    return { method, path, headers: [...(method === 'POST' ? [JSON_TYPE] : []), ...both([sig, ts])], body: Buffer.from(body) };
  }));
  const ask = await theirsAt(t, DOOR.address);
  const judged = await oursAt(sent, DOOR.address);
  let yes = 0;
  for (let at = 0; at < sent.length; at += 50) {
    const their = await Promise.all(sent.slice(at, at + 50).map(ask));
    their.forEach((it, i) => {
      const [request, our] = [sent[at + i]!, judged[at + i]!];
      const why = JSON.stringify({ request: wire(request).toString('latin1'), it, our });
      assert.deepEqual(our, it, why);
      if (isYes(our)) yes++;
    });
  }
  assert.ok(yes > 1_500 && yes < 4_000, `${yes} of ${sent.length} were let in`);
});

// ---- Which paths there are

/** The answer of each host to a request with no body, or with `{}` in a POST. */
async function ends(t: TestContext, requests: Array<[method: string, path: string]>, isSigned: boolean): Promise<Array<[{ status: number; json: unknown }, { status: number; json: unknown }]>> {
  const { theirs, ours } = await startHosts(t);
  const out: Array<[{ status: number; json: unknown }, { status: number; json: unknown }]> = [];
  for (const [method, path] of requests) {
    const body = method === 'POST' ? '{}' : '';
    const headers = [...(body ? [JSON_TYPE] : []), ...(isSigned ? both(await signature(Date.now(), { method, path, body })) : [])];
    const bytes = wire({ method, path, headers, body: Buffer.from(body) });
    out.push([await exchange(theirs.port, bytes), await exchange(ours.port, bytes)]);
  }
  return out;
}

test('GET /v1/offer and /v1/health match, and an unknown path is not_found on both', { skip }, async (t) => {
  const open: Array<[string, string]> = [
    ['GET', '/v1/health'], ['GET', '/v1/health?x=1'], ['HEAD', '/v1/health'], ['HEAD', '/v1/offer'],
    ['POST', '/v1/health'], ['POST', '/v1/offer'], ['DELETE', '/v1/offer'], ['OPTIONS', '/v1/offer'], ['OPTIONS', READ], ['GET', '/'], ['GET', '/v1'], ['GET', '/v1/offers'],
    ['GET', '/v1/leases'], ['GET', '/v1/leases/'], ['PUT', READ], ['POST', READ], ['GET', WAKE], ['GET', `/v1/leases/${ID}/output`], ['GET', `/v1/leases/${ID}/output/0/1`], ['POST', `/v1/leases/${ID}/output/0`],
    ['POST', `/v1/leases/${ID}/what`], ['GET', '//v1/offer'], ['GET', '/v1//offer'], ['GET', '/x/../v1/offer'],
  ];
  for (const [i, [their, our]] of (await ends(t, open, false)).entries()) {
    const why = `${open[i]!.join(' ')}: ${JSON.stringify({ their, our })}`;
    assert.deepEqual(our, their, why);
    assert.equal(our.status, i < 4 ? 200 : 404, why);
    if (i >= 4) assert.deepEqual(our.json, { error: 'not_found' }, why);
  }
  const env = { CHARTER_ALLOW_IMAGES: 'charter-job-python,charter-home', CHARTER_MAX_LEASES: '3', CHARTER_MAX_HOMES: '2', CHARTER_HOME_PUBLIC_HOST: '8.8.8.8', CHARTER_HOST_X_HANDLE: '@drew', CHARTER_RATTLE: 'run' };
  for (const extra of [{}, env]) {
    const { theirs, ours } = await startHosts(t, extra);
    const [before, their, our] = [Date.now(), ...await Promise.all([theirs, ours].map(async ({ port }) => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/offer`);
      assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
      return { status: res.status, offer: await res.json() as { expiresAt: number } };
    }))] as [number, { status: number; offer: { expiresAt: number } }, { status: number; offer: { expiresAt: number } }];
    assert.ok(Math.abs(our.offer.expiresAt - their.offer.expiresAt) <= 2_000 && Math.abs(our.offer.expiresAt - before - 2_700_000) <= 2_000);
    assert.deepEqual({ ...our, offer: { ...our.offer, expiresAt: 0 } }, { ...their, offer: { ...their.offer, expiresAt: 0 } });
  }
});

test('each route of a lease answers the door 404 while there is no lease, and anyone else 401', { skip }, async (t) => {
  const routes: Array<[string, string]> = [
    ['GET', READ], ['HEAD', READ], ['GET', `/v1/leases/${ID}/output/0`], ['GET', '/v1/leases/x'], ['GET', '/v1/leases/a%20b'],
    ...['ticks', 'web', 'sleep', 'wake'].map((name): [string, string] => ['POST', `/v1/leases/${ID}/${name}`]),
  ];
  for (const [isSigned, status, error] of [[true, 404, 'not_found'], [false, 401, 'not_door']] as const) {
    for (const [i, [their, our]] of (await ends(t, routes, isSigned)).entries()) {
      const why = `${routes[i]!.join(' ')}: ${JSON.stringify({ their, our })}`;
      assert.deepEqual(our, their, why);
      assert.deepEqual(our, { status, json: routes[i]![0] === 'HEAD' ? undefined : { error } }, why);
    }
  }
});

test('paths that Express takes for others, and Rattle does not have', { skip }, async (t) => {
  const paths: Array<[string, string, number]> = [
    ['GET', '/v1/offer/', 200], ['GET', '/V1/Offer', 200], ['GET', '/v1/health/', 200], ['GET', `${READ}/`, 401], ['GET', `/v1/Leases/${ID}`, 401], ['POST', `${WAKE}/`, 401], ['POST', '/v1/leases/', 401],
  ];
  for (const [i, [their, our]] of (await ends(t, paths.map(([method, path]) => [method, path]), false)).entries()) {
    assert.equal(their.status, paths[i]![2], paths[i]![1]);
    assert.deepEqual(our, { status: 404, json: { error: 'not_found' } }, paths[i]![1]);
  }
  // A path that can't be decoded: 400 there, and judged as any other here.
  const [[their, our]] = await ends(t, [['GET', '/v1/leases/%zz']], false) as [[{ status: number }, { status: number; json: unknown }]];
  assert.equal(their.status, 400);
  assert.deepEqual(our, { status: 401, json: { error: 'not_door' } });
});

test('a body over 163,840 bytes is refused by both, and one of just that is read', { skip }, async (t) => {
  const { theirs, ours } = await startHosts(t);
  for (const [length, status] of [[163_840, 404], [163_841, 413]] as const) {
    const bytes = wire(await post(Date.now(), `{"a":"${'x'.repeat(length - 8)}"}`));
    for (const { port } of [theirs, ours]) assert.equal((await exchange(port, bytes)).status, status, `${length}`);
  }
});

/** Sends a head and a part of its body, and gives the status that comes back, or `waits` if none does for a second. */
async function early(t: TestContext, port: number, it: Sent, sent: number): Promise<{ status: number | 'waits'; json?: unknown; socket: Socket }> {
  const socket = connect(port, '127.0.0.1');
  t.after(() => { socket.destroy(); });
  await once(socket, 'connect');
  let said = '';
  socket.on('data', (part: Buffer) => { said += String(part); }).on('error', () => {});
  const isOver = once(socket, 'end').then(() => true);
  socket.write(Buffer.concat([headOf(it), it.body.subarray(0, sent)]));
  const came = await Promise.race([isOver, new Promise<false>((resolve) => { setTimeout(resolve, 1_000, false); })]);
  if (!came) return { status: 'waits', socket };
  return { status: Number(said.split(' ')[1]), json: JSON.parse(said.slice(said.indexOf('\r\n\r\n') + 4) || 'null'), socket };
}

test('a request without the headers of the door is answered before its body is there', { skip }, async (t) => {
  const { ours: { port } } = await startHosts(t);
  const now = Date.now();
  const no = (change: Parameters<typeof post>[2] = {}): Promise<Sent> => post(now, A, { change: () => [], ...change });
  const at = (method: string, path: string, headers = [JSON_TYPE]): Sent => ({ method, path, headers, body: Buffer.from(A) });
  const [bad, stranger, nowhere] = [[400, { error: 'bad_request' }], [401, { error: 'not_door' }], [404, { error: 'not_found' }]];
  const cases: Array<[string, Sent, unknown]> = [
    ['no signature', await no(), stranger],
    ['an open', at('POST', '/v1/leases'), stranger],
    ['in chunks', { ...await no(), isChunked: true }, stranger],
    ['no time', await no({ change: (sig) => [`X-Charter-Door-Sig: ${sig}`] }), stranger],
    ['a signature cut short', await no({ change: (sig, ts) => both([sig.slice(0, 131), ts]) }), stranger],
    ['a time that is none', await no({ change: (sig) => both([sig, 'x']) }), stranger],
    ['the signature twice', await no({ change: (sig, ts) => [...both([sig, ts]), `X-Charter-Door-Sig: ${sig}`] }), stranger],
    ['text/plain', at('POST', WAKE, ['Content-Type: text/plain']), bad],
    ['gzip', at('POST', WAKE, [JSON_TYPE, 'Content-Encoding: gzip']), bad],
    ['a GET of a lease with a body', at('GET', READ), bad],
    ['a path that is not there', at('POST', '/v1/offer'), nowhere],
    ['a method that is not there', at('PUT', READ), nowhere],
  ];
  for (const [name, it, want] of cases) for (const sent of it.isChunked ? [0] : [0, 3]) {
    const { status, json } = await early(t, port, it, sent);
    assert.deepEqual([status, json], want, `${name}, ${sent} bytes of its body`);
  }
  assert.equal((await early(t, port, at('GET', '/v1/health'), 0)).status, 200);
  // What may be the door's is waited for, and then judged as ever.
  for (const [it, status] of [[await post(now, A), 404], [await post(now, A, { signed: { by: STRANGER } }), 401]] as const) {
    const { status: first, socket } = await early(t, port, it, 3);
    assert.equal(first, 'waits');
    const answer = once(socket, 'data') as Promise<[Buffer]>;
    socket.write(it.body.subarray(3));
    assert.match(String((await answer)[0]), new RegExp(`^HTTP/1.1 ${status} `));
  }
  // So 200 of them that never send a body keep nobody out.
  await Promise.all(Array.from({ length: 200 }, async () => early(t, port, await no(), 3)));
  assert.equal((await exchange(port, wire(await get(Date.now())))).status, 404);
});
