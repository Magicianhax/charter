import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { fileRequestSink, logRequests, redactPath, visitorCodes, MAX_PATH, MAX_UA, VISITOR_HEX, type RequestEntry, type RequestSink } from './reqlog.js';

async function serve(sink: RequestSink, go: (base: string) => Promise<void>): Promise<void> {
  let t = 1_000_000;
  const app = express();
  app.use(logRequests(sink, () => (t += 7)));
  app.use('/v1', express.Router().get('/rent', (_req, res) => void res.status(402).end()));
  app.use((_req, res) => void res.status(404).end());
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    await go(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

/** An entry lands when the response finishes, which can be just after fetch resolves. */
async function settle(got: unknown[], n: number): Promise<void> {
  for (let i = 0; i < 100 && got.length < n; i++) await new Promise((r) => setTimeout(r, 5));
}

test('an entry names the path, status and agent, and nothing that identifies the caller', async () => {
  const got: RequestEntry[] = [];
  await serve((e) => got.push(e), async (base) => {
    await fetch(`${base}/v1/rent?secret=abc`, {
      headers: { 'user-agent': 'x402scan/1', referer: 'https://www.x402scan.com/some/page?q=1', 'x-forwarded-for': '203.0.113.9', 'payment-signature': 'abc' },
    });
    await settle(got, 1);
  });
  assert.equal(got.length, 1);
  const e = got[0]!;
  assert.deepEqual(
    { m: e.m, p: e.p, s: e.s, ua: e.ua, ref: e.ref, paid: e.paid, ms: e.ms },
    { m: 'GET', p: '/v1/rent', s: 402, ua: 'x402scan/1', ref: 'www.x402scan.com', paid: true, ms: 7 },
  );
  const line = JSON.stringify(e);
  assert.ok(!line.includes('203.0.113.9'));
  assert.ok(!line.includes('127.0.0.1'));
  assert.ok(!line.includes('secret'));
  assert.ok(!line.includes('some/page'));
});

test('a lease id in the path is logged as :id, never raw (issue #72)', async () => {
  const got: RequestEntry[] = [];
  const id = '0123456789abcdef0123456789abcdef'; // 32-hex lease id, a bearer token
  await serve((e) => got.push(e), async (base) => {
    await fetch(`${base}/v1/leases/${id}/ticks`);
    await fetch(`${base}/v1/leases/${id}/receipt`);
    await settle(got, 2);
  });
  assert.equal(got.length, 2);
  assert.deepEqual(
    got.map((e) => e.p),
    ['/v1/leases/:id/ticks', '/v1/leases/:id/receipt'],
  );
  for (const e of got) assert.ok(!JSON.stringify(e).includes(id));
});

test('a respelled lease id is logged as :id through the live request log, never raw (issue #750)', async () => {
  const got: RequestEntry[] = [];
  const id = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const upper = id.toUpperCase();
  await serve((e) => got.push(e), async (base) => {
    // The route only accepts the lowercase spelling, so these all 404 — the log still records them.
    await fetch(`${base}/v1/leases/${upper}/ticks`);
    await fetch(`${base}/v1/leases/%411b2c3d4e5f60718293a4b5c6d7e8f90/ticks`);
    await fetch(`${base}/v1/leases/%2561bcdef0123456789abcdef0123456789/ticks`);
    await settle(got, 3);
  });
  assert.equal(got.length, 3);
  assert.deepEqual(
    got.map((e) => e.p),
    ['/v1/leases/:id/ticks', '/v1/leases/:id/ticks', '/v1/leases/:id/ticks'],
  );
  for (const e of got) {
    const line = JSON.stringify(e);
    assert.ok(!line.includes(id));
    assert.ok(!line.includes(upper));
    assert.ok(!line.includes('%41'));
    assert.ok(!line.includes('%2561'));
  }
});

test('redactPath gives up on a segment nested past its limit, and hides it', () => {
  const nested = (rounds: number): string => `/v1/%${'25'.repeat(rounds)}61/x`;
  assert.equal(redactPath(nested(20)), nested(20), 'a short word stays as requested');
  assert.equal(redactPath(nested(7000)), '/v1/:id/x');
});

test('redactPath only redacts 32+ hex segments, leaving short ids and words alone', () => {
  assert.equal(redactPath('/v1/leases/0123456789abcdef0123456789abcdef/output/2'), '/v1/leases/:id/output/2');
  assert.equal(redactPath('/v1/grants/0123456789abcdef0123456789abcdef0123456789abcdef'), '/v1/grants/:id');
  assert.equal(redactPath('/v1/rent'), '/v1/rent');
  assert.equal(redactPath('/v1/leases/abc123'), '/v1/leases/abc123');
  assert.equal(redactPath('/v1/leases/0123456789abcdef0123456789abcdeg'), '/v1/leases/0123456789abcdef0123456789abcdeg');
  // Express decodes a percent-encoded segment before the route sees the id, so the log must not keep it either.
  assert.equal(redactPath('/v1/leases/%61bcdef0123456789abcdef0123456789/ticks'), '/v1/leases/:id/ticks');
  assert.equal(redactPath('/v1/grants/abcdef0123456789abcdef012345678%39'), '/v1/grants/:id');
  assert.equal(redactPath('/v1/leases/%zz'), '/v1/leases/%zz');
  // A respelled id decodes straight back to the same bearer id, so the log must not keep it either (issue #750).
  assert.equal(redactPath('/v1/leases/A1B2C3D4E5F60718293A4B5C6D7E8F90/ticks'), '/v1/leases/:id/ticks');
  assert.equal(redactPath('/v1/leases/%411b2c3d4e5f60718293a4b5c6d7e8f90/ticks'), '/v1/leases/:id/ticks');
  assert.equal(redactPath('/v1/leases/%2561bcdef0123456789abcdef0123456789/ticks'), '/v1/leases/:id/ticks');
  assert.equal(redactPath('/v1/leases/%25411b2c3d4e5f60718293a4b5c6d7e8f90/ticks'), '/v1/leases/:id/ticks');
  // An invalid escape after the id does not shield it, plain or encoded.
  assert.equal(redactPath('/v1/leases/A1B2C3D4E5F60718293A4B5C6D7E8F90%zz/ticks'), '/v1/leases/:id/ticks');
  assert.equal(redactPath('/v1/leases/%61bcdef0123456789abcdef0123456789%zz/ticks'), '/v1/leases/:id/ticks');
  // A respelling at any encoding depth is judged by the id it ultimately spells: the first
  // byte of this id is percent-encoded nine times, and twenty times in the deeper case.
  assert.equal(redactPath('/v1/leases/%2525252525252525611b2c3d4e5f60718293a4b5c6d7e8f90/ticks'), '/v1/leases/:id/ticks');
  const deep = '/v1/leases/%25' + '25'.repeat(19) + '611b2c3d4e5f60718293a4b5c6d7e8f90/ticks';
  assert.equal(redactPath(deep), '/v1/leases/:id/ticks');
  // ...but a respelling of something that is not an id stays untouched.
  assert.equal(redactPath('/v1/leases/%2541BC'), '/v1/leases/%2541BC');
  assert.equal(redactPath('/v1/leases/HELLO'), '/v1/leases/HELLO');
});

test('long paths and agents are cut, a bare request has no agent or referrer, and a bad referrer is dropped', async () => {
  const got: RequestEntry[] = [];
  await serve((e) => got.push(e), async (base) => {
    await fetch(`${base}/${'x'.repeat(MAX_PATH + 50)}`, { headers: { 'user-agent': 'b'.repeat(MAX_UA + 50), referer: 'not a url' } });
    await settle(got, 1);
  });
  assert.equal(got[0]!.p.length, MAX_PATH);
  assert.equal(got[0]!.ua!.length, MAX_UA);
  assert.equal(got[0]!.ref, undefined);
  assert.equal(got[0]!.paid, false);
  assert.equal(got[0]!.s, 404);
});

test('a sink that throws does not disturb the response', async () => {
  let called = 0;
  await serve(() => { called++; throw new Error('disk full'); }, async (base) => {
    const r = await fetch(`${base}/v1/rent`);
    assert.equal(r.status, 402);
    for (let i = 0; i < 100 && called === 0; i++) await new Promise((res) => setTimeout(res, 5));
  });
  assert.equal(called, 1);
});

const entry = (p: string): RequestEntry => ({ t: '2026-11-08T00:00:00.000Z', m: 'GET', p, s: 200, ms: 1, paid: false });

test('the file sink writes JSON lines and rolls once past its cap, keeping one old file', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'reqlog-')), 'requests.jsonl');
  const one = Buffer.byteLength(`${JSON.stringify(entry('/a'))}\n`);
  const sink = fileRequestSink(file, one * 2);
  sink(entry('/a'));
  sink(entry('/b'));
  assert.ok(!existsSync(`${file}.1`));
  sink(entry('/c'));
  assert.deepEqual(readFileSync(`${file}.1`, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as RequestEntry).p), ['/a', '/b']);
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as RequestEntry).p), ['/c']);
});

test('the file sink picks up the size of a log left by the last run', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'reqlog-')), 'requests.jsonl');
  const one = Buffer.byteLength(`${JSON.stringify(entry('/a'))}\n`);
  fileRequestSink(file, one * 2)(entry('/a'));
  const again = fileRequestSink(file, one * 2);
  again(entry('/b'));
  assert.ok(!existsSync(`${file}.1`));
  again(entry('/c'));
  assert.ok(existsSync(`${file}.1`));
});

test('a visitor code is short, steady within a UTC day, new the next day, and never the IP', () => {
  let t = Date.UTC(2026, 11, 14, 1);
  let n = 0;
  const code = visitorCodes(() => t, () => Buffer.alloc(32, ++n));
  const a = code('203.0.113.9')!;
  assert.match(a, new RegExp(`^[0-9a-f]{${VISITOR_HEX}}$`));
  assert.equal(code('203.0.113.9'), a);
  assert.notEqual(code('203.0.113.10'), a);
  assert.equal(code(undefined), undefined);
  t = Date.UTC(2026, 11, 14, 23, 59);
  assert.equal(code('203.0.113.9'), a);
  t = Date.UTC(2026, 11, 15, 0, 1);
  assert.notEqual(code('203.0.113.9'), a);
  assert.equal(n, 2);
});

test('an entry carries the visitor code of its client', async () => {
  const got: RequestEntry[] = [];
  await serve((e) => got.push(e), async (base) => {
    await fetch(`${base}/v1/rent`);
    await fetch(`${base}/v1/rent`);
    await settle(got, 2);
  });
  assert.equal(got.length, 2);
  assert.match(got[0]!.v ?? '', /^[0-9a-f]{10}$/);
  assert.equal(got[0]!.v, got[1]!.v);
});
