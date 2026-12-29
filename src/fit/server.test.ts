import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FitStore, MAX_RUNS_DAY, type FitJob } from './jobs.js';
import { MAX_BODY_BYTES, fitHandler, usdc, type Payments, type Settled } from './server.js';

const REPORT = { verdict: 'fits' as const, summary: 's' };

async function start(over: { homeFree?: boolean; settle?: () => Promise<Settled> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fit-srv-'));
  writeFileSync(join(dir, 'card.json'), '{"name":"charterresident"}');
  writeFileSync(join(dir, 'facts.md'), 'facts\n');
  const store = new FitStore();
  const ran: FitJob[] = [];
  let settles = 0;
  const payments: Payments = {
    check: async (req) =>
      req.headers['payment-signature'] === 'good'
        ? { kind: 'paid', settle: async () => (settles++, over.settle ? over.settle() : { ok: true, headers: { 'payment-response': 'r' }, payer: '0xabc', tx: '0xtx' }) }
        : { kind: 'reject', answer: { status: 402, headers: { 'payment-required': 'terms' }, body: {} } },
  };
  const handler = fitHandler({
    store, payments, run: (j) => void ran.push(j), homeFree: async () => over.homeFree ?? true,
    cardFile: join(dir, 'card.json'), aboutFile: join(dir, 'facts.md'), priceMicro: 50_000, now: () => Date.UTC(2026, 11, 13, 12), log: () => {},
  });
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, paid = false): Promise<Response> =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(paid ? { 'payment-signature': 'good' } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { base, post, store, ran, settles: () => settles, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('the card, the facts page and the info read are free; anything else is 404', async () => {
  const s = await start();
  try {
    const card = await fetch(s.base + '/.well-known/charter-card.json');
    assert.equal(card.status, 200);
    assert.equal(card.headers.get('access-control-allow-origin'), '*');
    assert.equal((await fetch(s.base + '/about')).status, 200);
    const info = (await (await fetch(s.base + '/v1/fit')).json()) as { price: { usdc: string }; limits: { runsLeftToday: number } };
    assert.equal(info.price.usdc, '0.05');
    assert.equal(info.limits.runsLeftToday, MAX_RUNS_DAY);
    assert.equal((await fetch(s.base + '/etc/passwd')).status, 404);
    assert.equal((await fetch(s.base + '/v1/fit/' + 'a'.repeat(32))).status, 404);
  } finally {
    await s.close();
  }
});

test('an unpaid call with a good body gets the 402; a paid one is taken, settled, started and answered 202', async () => {
  const s = await start();
  try {
    const unpaid = await s.post('/v1/fit', { script: 'echo hi' });
    assert.equal(unpaid.status, 402);
    assert.equal(s.ran.length, 0);
    const paid = await s.post('/v1/fit', { script: 'echo hi', as: 'root' }, true);
    assert.equal(paid.status, 202);
    assert.equal(paid.headers.get('payment-response'), 'r');
    const body = (await paid.json()) as { id: string; status: string; result: string; script?: string };
    assert.equal(body.status, 'running');
    assert.equal(body.result, `/v1/fit/${body.id}`);
    assert.equal(body.script, undefined);
    assert.equal(s.ran.length, 1);
    assert.equal(s.ran[0]!.as, 'root');
    assert.equal(s.store.get(body.id, Date.UTC(2026, 11, 13, 12))!.tx, '0xtx');
    // The result read, while running and once done.
    assert.equal(((await (await fetch(s.base + body.result)).json()) as { status: string }).status, 'running');
    s.store.done(body.id, { report: REPORT, secondsToSsh: 60 }, Date.UTC(2026, 11, 13, 12));
    const done = (await (await fetch(s.base + body.result)).json()) as { status: string; report: { verdict: string }; secondsToSsh: number };
    assert.deepEqual([done.status, done.report.verdict, done.secondsToSsh], ['done', 'fits', 60]);
  } finally {
    await s.close();
  }
});

test('a bad body is 400 and a huge one 413, before any payment is looked at', async () => {
  const s = await start();
  try {
    assert.equal((await s.post('/v1/fit', 'not json', true)).status, 400);
    assert.equal((await s.post('/v1/fit', { script: '' }, true)).status, 400);
    assert.equal((await s.post('/v1/fit', { script: 'a', as: 'admin' }, true)).status, 400);
    assert.equal((await s.post('/v1/fit', 'x'.repeat(MAX_BODY_BYTES + 1), true)).status, 413);
    assert.equal(s.settles(), 0);
    assert.equal(s.ran.length, 0);
  } finally {
    await s.close();
  }
});

test('while a run is going, or with no free home, a paid call is refused 503 and never settled', async () => {
  const s = await start();
  try {
    assert.equal((await s.post('/v1/fit', { script: 'a' }, true)).status, 202);
    const busy = await s.post('/v1/fit', { script: 'b' }, true);
    assert.equal(busy.status, 503);
    assert.equal(((await busy.json()) as { error: string }).error, 'busy');
    assert.equal(s.settles(), 1);
  } finally {
    await s.close();
  }
  const full = await start({ homeFree: false });
  try {
    const r = await full.post('/v1/fit', { script: 'a' }, true);
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { error: string }).error, 'no_free_home');
    assert.equal(full.settles(), 0);
  } finally {
    await full.close();
  }
});

test('a daily_cap refusal carries a Retry-After to the UTC midnight the cap resets at', async () => {
  const s = await start();
  try {
    const now = Date.UTC(2026, 11, 13, 12);
    for (let i = 0; i < MAX_RUNS_DAY; i++) {
      const job = s.store.start({ script: 'a', as: 'tenant' }, now);
      s.store.done(job.id, { report: REPORT }, now);
    }
    const r = await s.post('/v1/fit', { script: 'a' }, true);
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { error: string }).error, 'daily_cap');
    // Noon UTC: the cap resets in 12 hours, not in the hour a fixed 3600 would name.
    assert.equal(r.headers.get('retry-after'), '43200');
    assert.equal(s.settles(), 0);
  } finally {
    await s.close();
  }
});

test('a payment that does not settle starts nothing and frees the run', async () => {
  const s = await start({ settle: async () => ({ ok: false, answer: { status: 402, body: { error: 'insufficient_funds' } } }) });
  try {
    assert.equal((await s.post('/v1/fit', { script: 'a' }, true)).status, 402);
    assert.equal(s.ran.length, 0);
    assert.deepEqual(s.store.left(Date.UTC(2026, 11, 13, 12)), { runsLeftToday: MAX_RUNS_DAY, busy: false });
  } finally {
    await s.close();
  }
});

test('a job whose home never came up is retried free; a done one is not', async () => {
  const s = await start();
  try {
    const now = Date.UTC(2026, 11, 13, 12);
    const { id } = (await (await s.post('/v1/fit', { script: 'a' }, true)).json()) as { id: string };
    s.store.noHome(id, 'the home could not be opened', now);
    const read = (await (await fetch(`${s.base}/v1/fit/${id}`)).json()) as { status: string; retry: string };
    assert.equal(read.status, 'no_home');
    assert.ok(read.retry.includes('/retry'));
    const again = await s.post(`/v1/fit/${id}/retry`, {});
    assert.equal(again.status, 202);
    assert.equal(s.ran.length, 2);
    assert.equal(s.settles(), 1);
    s.store.done(id, { report: REPORT }, now);
    assert.equal((await s.post(`/v1/fit/${id}/retry`, {})).status, 409);
    assert.equal((await s.post(`/v1/fit/${'b'.repeat(32)}/retry`, {})).status, 404);
  } finally {
    await s.close();
  }
});

test('usdc prints micro-USDC as a plain decimal', () => {
  assert.equal(usdc(50_000), '0.05');
  assert.equal(usdc(1_000_000), '1');
});

test('the card example passes the door\'s own card check once payTo is an address', async () => {
  const { readFileSync } = await import('node:fs');
  const { parseCard } = await import('../door/residents.js');
  const raw = readFileSync(new URL('../../deploy/resident/card.json.example', import.meta.url), 'utf8').replace("<the home's wallet address>", '0x' + '1'.repeat(40));
  assert.deepEqual(parseCard(raw), { payTo: '0x' + '1'.repeat(40) });
});
