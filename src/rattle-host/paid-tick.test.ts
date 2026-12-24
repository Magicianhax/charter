import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Channel } from '@x402/evm/batch-settlement/server';
import { FileChannelStorage } from '@x402/evm/batch-settlement/server/file-storage';
import { httpHostApi } from '../door/host-http.js';
import { HostQueue } from '../door/host-queue.js';
import { coreRunsHere } from '../door/test-core.js';
import { signDoorRequest } from '../door-auth.js';
import { freePort } from '../rattle-base/serve.js';
import type { Asked, Reply } from './facilitator.js';
import { CLAIM, NETWORK, STRANGER, headerOf, idOf, payment, recordOf, signVoucher, type Sent } from './payments.js';
import { DOOR, ORIGIN, startProgram } from './programs.js';
import { CHANNEL, DONE, ID, LEASE, PAID_ENV, PRICE, ourTill, recordFile, offerOf, theirTill, type Said, type Till } from './tills.js';
import { Town } from './town.js';

const skip = coreRunsHere();
const TICKS = `/v1/leases/${LEASE}/ticks`;
const LAST_ID = 'f'.repeat(32);
/** What the door sends for the tick that these tests call `n`: the lease had one before. */
const body = (n: number): { index: number } => ({ index: n + 1 });

const unpack = (header: string | undefined): unknown => (header === undefined ? undefined : JSON.parse(Buffer.from(header, 'base64').toString()));
type Required402 = { error: string; accepts: Array<{ extra: Record<string, unknown> }> };
const required = (said: Said): Required402 => unpack(said.headers['payment-required']) as Required402;

/** An answer with its headers decoded, but for the port, which is each host's own, and for headers of HTTP itself. */
const plain = (said: Said): unknown => {
  const { 'payment-required': wanted, 'payment-response': paid, 'cache-control': cache, 'content-type': type } = said.headers;
  const strip = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null).replace(/127\.0\.0\.1:\d+/g, 'host'));
  return { status: said.status, body: JSON.parse(said.body), required: strip(unpack(wanted)), paid: strip(unpack(paid)), cache, type: type?.replace(/; ?charset=utf-8/i, '') };
};
/** A question to the facilitator, but for what is random in a deposit, and the port. */
const asked = (it: { path: string; body: Asked }): unknown => JSON.parse(JSON.stringify(it).replace(/127\.0\.0\.1:\d+/g, 'host'), (name, v: unknown) => (name === 'erc3009Authorization' ? Object.keys(v as object) : v));
const settled = (record: Channel | undefined): unknown => ({ ...record, onchainSyncedAt: typeof record?.onchainSyncedAt, lastRequestTimestamp: typeof record?.lastRequestTimestamp });

/** What the door makes of a tick: null if it was paid and answered, or else why not. */
const tick = async (it: Till, n: number, lease = LEASE): Promise<string | null> => it.api.tick(lease, lease === LEASE ? n + 1 : n).then(() => null, (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)));
const paths = (it: Till): string[] => it.facilitator.calls.map((c) => c.path);
const vouchers = async (it: Till, signed: bigint): Promise<Sent> => {
  const { accepts } = required(await it.post(TICKS, body(0)));
  return payment({ ...accepts[0], extra: Object.fromEntries(Object.entries(accepts[0]!.extra).filter(([name]) => !name.endsWith('State'))) } as never, signed, undefined, CHANNEL);
};
/** A new lease, whose first tick starts its box. */
const opened = async (it: Till): Promise<string> => (JSON.parse((await it.post('/v1/leases', { job: { image: 'charter-job-python', args: { SCRIPT: 'print(1)' } } })).body) as { leaseId: string }).leaseId;
const change = (it: Till, by: (record: Channel) => unknown): void => writeFileSync(recordFile(it.dataDir), JSON.stringify(by(it.record()!)));
const lockFile = (it: Till): string => `${recordFile(it.dataDir)}.lock`;
const both = async (t: TestContext): Promise<Till[]> => Promise.all([theirTill(t), ourTill(t)]);

test('a deposit, then 20 vouchers: both hosts answer the same, ask the facilitator the same, and keep the same record', { skip }, async (t) => {
  const hosts = await both(t);
  for (const it of hosts) for (let n = 0; n <= 20; n++) assert.equal(await tick(it, n), null, `tick ${n}`);
  const [theirs, ours] = hosts as [Till, Till];
  assert.equal(ours.said.length, 42);
  assert.deepEqual(ours.said.map(plain), theirs.said.map(plain));
  assert.deepEqual(ours.facilitator.calls.map(asked), theirs.facilitator.calls.map(asked));
  // A deposit pays nine ticks, so there are three, and the facilitator is asked about nothing else.
  assert.deepEqual(paths(ours), ['/verify', '/settle', '/verify', '/settle', '/verify', '/settle']);
  // What the door sent is what the facilitator gets, to the last member.
  const deposits = ours.said.map((s) => unpack(s.paid ?? undefined) as Sent | undefined).filter((sent) => sent?.payload.type === 'deposit');
  assert.deepEqual(ours.facilitator.calls.map((c) => c.body.paymentPayload), deposits.flatMap((sent) => [sent, sent]));
  assert.deepEqual(settled(ours.record()), settled(theirs.record()));
  assert.equal(ours.record()!.chargedCumulativeAmount, (21n * PRICE).toString());
  assert.deepEqual([ours.lease(), ours.counted()], [theirs.lease(), 21]);
  assert.equal(await ours.payer.charged(CHANNEL.salt.slice(2)), 21n * PRICE);
  assert.deepEqual(ours.deposits, [100_000n, 100_000n, 100_000n]);
});

test('Rattle checks each signature, though the facilitator says yes to all', { skip }, async (t) => {
  const it = await ourTill(t);
  assert.equal(await tick(it, 0), null);
  const [before, lease] = [it.record(), it.lease()];
  it.facilitator.calls.length = 0;
  it.facilitator.reply = async (path, { paymentPayload: { payload } }): Promise<Reply> => ({ body: path === '/verify'
    ? { isValid: true, payer: DOOR.address, extra: { channelId: payload.voucher.channelId, balance: '100000', totalClaimed: '0', withdrawRequestedAt: 0, refundNonce: '0' } }
    : { success: true, transaction: `0x${'7'.repeat(64)}`, network: NETWORK, payer: DOOR.address } });
  const right = await vouchers(it, 2n * PRICE);
  const { accepted } = right;
  const bad = async (sent: Sent, about: string, status = 402, error?: string) => {
    const said = await it.post(TICKS, body(1), { 'payment-signature': headerOf(sent) });
    assert.equal(said.status, status, about);
    if (error) assert.equal(required(said).error, error, about);
  };
  const signature = 'invalid_batch_settlement_evm_voucher_signature';
  const deposit = await payment(accepted, 2n * PRICE, 50_000n, CHANNEL);
  // First with numbers that are fresh, then with stale ones, for which the facilitator would be asked.
  for (const isStale of [false, true]) {
    if (isStale) change(it, ({ onchainSyncedAt: _, ...record }) => record);
    for (const sent of [right, deposit]) {
      for (const wrong of [await signVoucher(STRANGER, ID, 2n * PRICE), await signVoucher(DOOR, ID, 3n * PRICE), `0x${'00'.repeat(65)}`]) {
        const copy = structuredClone(sent);
        copy.payload.voucher.signature = wrong;
        await bad(copy, `${sent.payload.type}, stale ${isStale}`, 402, signature);
      }
    }
  }
  const strangers = structuredClone(right);
  strangers.payload.channelConfig = { ...CHANNEL, payer: STRANGER.address, payerAuthorizer: STRANGER.address };
  strangers.payload.voucher.channelId = idOf(strangers.payload.channelConfig);
  strangers.payload.voucher.signature = await signVoucher(STRANGER, strangers.payload.voucher.channelId, 2n * PRICE);
  await bad(strangers, 'a stranger', 403);
  assert.deepEqual(it.facilitator.calls, []);
  assert.deepEqual(it.lease(), lease);
  assert.deepEqual({ ...it.record(), onchainSyncedAt: before!.onchainSyncedAt }, before);
});

test('the facilitator is asked when the numbers are older than 5 minutes, and not before', { skip }, async (t) => {
  const hosts = await both(t);
  for (const it of hosts) {
    for (let n = 0; n < 3; n++) assert.equal(await tick(it, n), null);
    change(it, (record) => ({ ...record, onchainSyncedAt: Date.now() - 285_000 }));
    assert.equal(await tick(it, 3), null);
    assert.deepEqual(paths(it), ['/verify', '/settle']);
    const old = Date.now() - 300_001;
    change(it, (record) => ({ ...record, onchainSyncedAt: old }));
    assert.equal(await tick(it, 4), null);
    assert.deepEqual(paths(it), ['/verify', '/settle', '/verify']);
    assert.ok(it.record()!.onchainSyncedAt! > old + 300_000);
    assert.equal(await tick(it, 5), null);
    assert.equal(it.facilitator.calls.length, 3);
  }
  assert.deepEqual(hosts[1]!.facilitator.calls.map(asked), hosts[0]!.facilitator.calls.map(asked));
  assert.deepEqual(hosts[1]!.said.map(plain), hosts[0]!.said.map(plain));
});

test('402 tells the door the host\'s total, so that it pays rightly at once', { skip }, async (t) => {
  const hosts = await both(t);
  for (const it of hosts) {
    for (let n = 0; n < 3; n++) assert.equal(await tick(it, n), null);
    // The host charges this one, and the door never has the answer.
    it.loses = true;
    assert.notEqual(await tick(it, 3), null);
    it.loses = false;
    assert.equal(it.record()!.chargedCumulativeAmount, (4n * PRICE).toString());
    assert.equal(await it.payer.charged(CHANNEL.salt.slice(2)), 3n * PRICE);
    it.said.length = 0;
    assert.equal(await tick(it, 4), null);
    assert.deepEqual(it.said.map((s) => s.status), [402, 402, 200]);
    assert.equal(required(it.said[1]!).error, 'invalid_batch_settlement_evm_cumulative_amount_mismatch');
    assert.equal(it.record()!.chargedCumulativeAmount, (5n * PRICE).toString());
    assert.equal(await it.payer.charged(CHANNEL.salt.slice(2)), 5n * PRICE);
    assert.equal(await tick(it, 5), null);
  }
  assert.equal(hosts[1]!.api.spent(), hosts[0]!.api.spent());
  assert.deepEqual(hosts[1]!.said.map(plain), hosts[0]!.said.map(plain));
});

test('each refusal is the one of the TypeScript host', { skip }, async (t) => {
  const hosts = await both(t);
  const out: unknown[][] = [[], []];
  for (const [n, it] of hosts.entries()) {
    const send = async (about: string, headers: Record<string, string>, sent: unknown = body(1)) => void out[n]!.push([about, plain(await it.post(TICKS, sent, headers))]);
    await send('none', {});
    await send('an empty one', { 'payment-signature': '' });
    await send('not base64', { 'payment-signature': '{}' });
    await send('not JSON', { 'payment-signature': 'e30x' });
    await send('two, which Node joins', { 'payment-signature': 'e30=, e30=' });
    await send('the old header alone', { 'x-payment': headerOf(await vouchers(it, PRICE)) });
    assert.equal(await tick(it, 0), null);
    const right = await vouchers(it, 2n * PRICE);
    await send('another price', { 'payment-signature': headerOf({ ...right, accepted: { ...right.accepted, amount: '1' } }) });
    await send('an old total', { 'payment-signature': headerOf(await vouchers(it, PRICE)) });
    // The library frees a reservation only when the answer is out.
    await sleep(50);
    change(it, (record) => ({ ...record, balance: (2n * PRICE - 1n).toString() }));
    await send('over the balance', { 'payment-signature': headerOf(right) });
    change(it, (record) => ({ ...record, balance: '100000', totalClaimed: (2n * PRICE).toString() }));
    await send('as much is claimed', { 'payment-signature': headerOf(right) });
    change(it, (record) => ({ ...record, totalClaimed: '0', pendingRequest: { pendingId: `0x${'1'.repeat(64)}`, signedMaxClaimable: '1', expiresAt: Date.now() + 60_000 } }));
    await send('busy', { 'payment-signature': headerOf(right) });
    change(it, ({ pendingRequest: _, onchainSyncedAt: __, ...record }) => record);
    it.facilitator.reply = async () => ({ body: { isValid: false, invalidReason: 'invalid_batch_settlement_evm_rpc_read_failed', payer: DOOR.address } });
    await send('the facilitator says no', { 'payment-signature': headerOf(right) });
    it.facilitator.reply = undefined;
    // The library takes this one as far as the reservation before the door's check refuses it.
    await send('both headers', { 'payment-signature': headerOf(right), 'x-payment': headerOf(right) });
    assert.equal(it.record()!.chargedCumulativeAmount, PRICE.toString());
    assert.equal(it.counted(), 1);
    assert.equal((await it.post(`/v1/leases/${LAST_ID}/ticks`, { index: 0 })).status, 404);
  }
  for (const [n, theirs] of out[0]!.entries()) assert.deepEqual(out[1]![n], theirs);
});

test('a payment header that comes twice, or beside the old one, is refused, and nothing is asked', { skip }, async (t) => {
  const it = await ourTill(t);
  assert.equal(await tick(it, 0), null);
  const header = headerOf(await vouchers(it, 2n * PRICE));
  const before = it.record();
  it.facilitator.calls.length = 0;
  const raw = async (lines: string[]): Promise<number> => {
    const text = JSON.stringify(body(1));
    const auth = await signDoorRequest(DOOR, ORIGIN, 'POST', TICKS, text, Date.now());
    const socket = connect(it.port, '127.0.0.1');
    socket.end([`POST ${TICKS} HTTP/1.1`, 'Host: a.example', 'Content-Type: application/json', `Content-Length: ${text.length}`, 'Connection: close', ...Object.entries(auth).map((h) => h.join(': ')), ...lines, '', text].join('\r\n'));
    let said = '';
    for await (const part of socket) said += String(part);
    return Number(said.split(' ')[1]);
  };
  assert.equal(await raw([`payment-signature: ${header}`, `Payment-Signature: ${header}`]), 402);
  assert.equal(await raw([`x-payment: ${header}`, `x-payment: ${header}`]), 402);
  assert.equal(await raw([`payment-signature: ${header}`, `x-payment: ${header}`]), 403);
  assert.equal(await raw([`payment-signature: ${header}`, 'x-payment: ']), 403);
  assert.deepEqual([it.record(), it.counted(), it.facilitator.calls], [before, 1, []]);
  assert.equal(await raw([`payment-signature: ${header}`]), 200);
});

const PENDING = { success: false, errorReason: 'settlement_pending', transaction: `0x${'7'.repeat(64)}`, network: NETWORK, payer: DOOR.address };

/** What may go wrong with a deposit after its `/verify`: `lands` says whether it is on the chain all the same, `asked` how often `/settle` is, if not once. */
const FAILURES: Array<{ name: string; lands: boolean; asked?: number; reply(it: Till, usual: () => Promise<Record<string, unknown>>): Promise<Reply> }> = [
  { name: '/settle says no', lands: false, reply: async () => ({ body: { success: false, errorReason: 'invalid_batch_settlement_evm_deposit_transaction_failed', transaction: '', network: NETWORK, payer: DOOR.address } }) },
  { name: '/settle gives a 500', lands: false, reply: async () => ({ status: 500, body: { error: 'no' } }) },
  { name: '/settle says yes for another network', lands: true, reply: async (_, usual) => ({ body: { ...(await usual()), network: 'eip155:84532' } }) },
  { name: '/settle says yes for no network', lands: true, reply: async (_, usual) => ({ body: { ...(await usual()), network: undefined } }) },
  { name: '/settle says yes for a network that is null', lands: true, reply: async (_, usual) => ({ body: { ...(await usual()), network: null } }) },
  { name: '/settle says yes for another payer', lands: true, reply: async (_, usual) => ({ body: { ...(await usual()), payer: STRANGER.address } }) },
  { name: '/settle says yes with a 500', lands: true, reply: async (_, usual) => ({ status: 500, body: await usual() }) },
  { name: '/settle sends half an answer', lands: true, reply: async (_, usual) => ({ half: await usual() }) },
  { name: '/settle takes the deposit and hangs up', lands: true, reply: async (_, usual) => { await usual(); return 'leave'; } },
  { name: '/settle takes the deposit and is slow', lands: true, reply: async (_, usual) => { await usual(); return 'hang'; } },
  { name: '/settle is still waiting for the chain, twice', lands: true, asked: 2, reply: async (it, usual) => {
    // The second time it finds the transaction that it has sent, so nothing more goes to the chain.
    if (it.facilitator.calls.filter((call) => call.path === '/settle').length === 1) await usual();
    return { body: PENDING };
  } },
  { name: 'the deposit is settled and the charge fails', lands: true, reply: async (it, usual) => {
    const body = await usual();
    // `commit` gives up after 5 seconds, and `clear` then gets the lock.
    writeFileSync(lockFile(it), '');
    setTimeout(() => rmSync(lockFile(it), { force: true }), 7_000);
    return { body };
  } },
];

for (const isFirst of [true, false]) {
  test(`${isFirst ? 'the first deposit' : 'a later deposit'}: after each failure the tick is taken back, and the door's next try is charged once`, { skip, timeout: 170_000 }, async (t) => {
    await Promise.all(FAILURES.map(async ({ name, lands, asked: times = 1, reply }) => {
      const it = await ourTill(t);
      // One deposit of the door's pays nine ticks.
      const first = isFirst ? 0 : 9;
      for (let n = 0; n < first; n++) assert.equal(await tick(it, n), null);
      const [was, had] = [BigInt(it.record()?.chargedCumulativeAmount ?? 0), it.facilitator.chain.get(ID)?.balance ?? 0n];
      it.facilitator.calls.length = 0;
      it.said.length = 0;
      const before = it.lease();
      const whileSettling: number[] = [];
      it.facilitator.reply = async (path, _, usual) => {
        if (path !== '/settle') return { body: await usual() };
        whileSettling.push(it.counted());
        return reply(it, usual);
      };
      const started = Date.now();
      assert.match((await tick(it, first)) ?? 'paid', /^HostError/, name);
      assert.ok(Date.now() - started < 95_000, `${name}: ${Date.now() - started} ms`);
      const last = it.said.at(-1)!;
      assert.deepEqual([last.status, JSON.parse(last.body), last.headers['payment-response']], [500, { error: 'internal' }, undefined], name);
      assert.deepEqual(paths(it), ['/verify', ...Array<string>(times).fill('/settle')], name);
      // It was counted before the deposit was settled, and is not any more.
      assert.deepEqual([whileSettling, it.lease()], [Array<number>(times).fill(first + 1), before], name);
      const record = it.record()!;
      assert.deepEqual([record.chargedCumulativeAmount, record.pendingRequest, record.onchainSyncedAt], [was.toString(), undefined, undefined], name);
      assert.equal(await it.payer.charged(CHANNEL.salt.slice(2)), was, `${name}: the door books nothing`);
      assert.equal(it.facilitator.chain.get(ID)?.balance ?? 0n, had + (lands ? 100_000n : 0n), name);
      assert.match(it.errors(), /charter-host: a paid tick failed/, name);

      // The same tick again, as the door's own loop does it.
      it.facilitator.reply = undefined;
      it.facilitator.calls.length = 0;
      if (!lands) {
        // It may land until its authorization ends, so until then the door makes no other.
        assert.match((await tick(it, first)) ?? 'paid', /^DepositPendingError/, name);
        assert.deepEqual(it.facilitator.calls, [], name);
        it.ahead = 301_000;
      }
      assert.equal(await tick(it, first), null, name);
      const now = (was + PRICE).toString();
      assert.equal(it.record()!.chargedCumulativeAmount, now, name);
      assert.equal((await it.payer.charged(CHANNEL.salt.slice(2))).toString(), now, `${name}: the door books one price`);
      assert.equal(it.api.spent(), BigInt(first + 1) * PRICE, `${name}: the door spent one price`);
      assert.equal(it.counted(), first + 1, name);
      // What it repeats: see below. A deposit that landed first is seen, and the voucher alone pays.
      t.diagnostic(`${name}: ${it.deposits.length} deposits signed, ${it.facilitator.chain.get(ID)!.balance} on the chain, then ${paths(it).join(' ')}`);
      assert.equal(await tick(it, first + 1), null, name);
      assert.equal(it.record()!.chargedCumulativeAmount, (was + 2n * PRICE).toString(), name);
    }));
  });
}

test('a deposit that is settled with no numbers is charged, and the facilitator is asked about the next tick', { skip }, async (t) => {
  const it = await ourTill(t);
  it.facilitator.reply = async (path, _, usual) => {
    const said = await usual();
    return { body: path === '/settle' ? { ...said, extra: undefined } : said };
  };
  assert.equal(await tick(it, 0), null);
  const record = it.record()!;
  assert.deepEqual([record.chargedCumulativeAmount, record.balance, record.onchainSyncedAt], [PRICE.toString(), '100000', undefined]);
  it.facilitator.reply = undefined;
  it.facilitator.calls.length = 0;
  assert.equal(await tick(it, 1), null);
  assert.deepEqual(paths(it), ['/verify']);
  assert.equal(it.record()!.chargedCumulativeAmount, (2n * PRICE).toString());
});

test('a settlement is a yes by its status, `success` and its network, whatever else is missing or odd in it', { skip }, async (t) => {
  const state = (said: Record<string, unknown>) => (said.extra as { channelState: Record<string, unknown> }).channelState;
  const cases: Record<string, { isTheirs: boolean; transaction?: string; change(said: Record<string, unknown>): Record<string, unknown> }> = {
    'no payer': { isTheirs: true, change: ({ payer: _, ...said }) => said },
    'null for a payer': { isTheirs: true, change: (said) => ({ ...said, payer: null }) },
    'a payer in lower case': { isTheirs: true, change: (said) => ({ ...said, payer: DOOR.address.toLowerCase() }) },
    'an odd transaction': { isTheirs: true, transaction: 'sent, ask later', change: (said) => ({ ...said, transaction: 'sent, ask later' }) },
    'an empty transaction': { isTheirs: true, transaction: '', change: (said) => ({ ...said, transaction: '' }) },
    // The answer's header has room for 16 KiB at the door.
    'a transaction that is far too long': { isTheirs: false, transaction: '', change: (said) => ({ ...said, transaction: 'x'.repeat(20_000) }) },
    'numbers in part': { isTheirs: false, change: (said) => ({ ...said, extra: { channelState: { channelId: state(said).channelId, balance: state(said).balance } } }) },
    'a number that is none': { isTheirs: false, change: (said) => ({ ...said, extra: { channelState: { ...state(said), balance: 'many' } } }) },
    'numbers of another channel': { isTheirs: false, change: (said) => ({ ...said, extra: { channelState: { ...state(said), channelId: `0x${'2'.repeat(64)}` } } }) },
  };
  await Promise.all(Object.entries(cases).map(async ([name, { isTheirs, transaction, change: changed }]) => {
    for (const it of isTheirs ? await both(t) : [await ourTill(t)]) {
      it.facilitator.reply = async (path, _, usual) => ({ body: path === '/settle' ? changed(await usual()) : await usual() });
      assert.equal(await tick(it, 0), null, name);
      const receipt = JSON.parse(Buffer.from(String(it.said.at(-1)!.headers['payment-response']), 'base64').toString()) as Record<string, unknown>;
      assert.deepEqual([receipt.success, receipt.transaction], [true, transaction ?? `0x${'7'.repeat(64)}`], name);
      assert.deepEqual([it.record()!.chargedCumulativeAmount, it.record()!.balance], [PRICE.toString(), '100000'], name);
      it.facilitator.reply = undefined;
      it.facilitator.calls.length = 0;
      assert.equal(await tick(it, 1), null, name);
      // Numbers that can't be used are none, so the facilitator is asked about the next tick.
      assert.deepEqual(paths(it), name.includes('number') ? ['/verify'] : [], name);
      assert.equal(it.record()!.chargedCumulativeAmount, (2n * PRICE).toString(), name);
      assert.equal(it.counted(), 2, name);
    }
  }));
});

test('a settlement that names no network is no yes to either host', { skip }, async (t) => {
  await Promise.all([undefined, null].map(async (network) => {
    for (const it of await both(t)) {
      it.facilitator.reply = async (path, _, usual) => ({ body: path === '/settle' ? { ...(await usual()), network } : await usual() });
      assert.match((await tick(it, 0)) ?? 'paid', /^HostError/);
      assert.equal(it.counted(), 0);
    }
  }));
});

test('settlement_pending: the facilitator is asked once more with the same words, at once, as by the library', { skip }, async (t) => {
  await Promise.all([200, 402].map(async (status) => {
    for (const it of await both(t)) {
      let settled: Record<string, unknown> | undefined;
      it.facilitator.reply = async (path, _, usual) => {
        if (path === '/verify') return { body: await usual() };
        if (settled) return { body: settled };
        settled = await usual();
        return { status, body: PENDING };
      };
      assert.equal(await tick(it, 0), null, `with a ${status}`);
      assert.deepEqual(paths(it), ['/verify', '/settle', '/settle']);
      assert.deepEqual(it.facilitator.calls[2], it.facilitator.calls[1]);
      assert.equal(it.record()!.chargedCumulativeAmount, PRICE.toString());
      assert.deepEqual([it.counted(), it.deposits], [1, [100_000n]]);
    }
  }));
  // With no transaction there is nothing to wait for.
  for (const it of await both(t)) {
    it.facilitator.reply = async (path, _, usual) => ({ body: path === '/verify' ? await usual() : { ...PENDING, transaction: '' } });
    assert.match((await tick(it, 0)) ?? 'paid', /^HostError/);
    assert.deepEqual(paths(it), ['/verify', '/settle']);
  }
});

test('a settlement that takes 45 seconds is charged within the 60 that the door gives it', { skip, timeout: 90_000 }, async (t) => {
  const it = await ourTill(t);
  it.facilitator.reply = async (path, _, usual) => {
    if (path === '/settle') await sleep(45_000);
    return { body: await usual() };
  };
  // With the door's own time limits. The lease has one paid interval before the test.
  const api = httpHostApi(offerOf(), { payer: it.payer, queue: new HostQueue(), tickPrice: PRICE });
  await api.tick(LEASE, 1);
  assert.equal(it.record()!.chargedCumulativeAmount, PRICE.toString());
  assert.equal(it.counted(), 1);
});

test('/verify fails: nothing is reserved or credited, and the door\'s next try pays', { skip, timeout: 170_000 }, async (t) => {
  const yes = (usual: () => Promise<Record<string, unknown>>, more: Record<string, unknown>) => async (): Promise<Reply> => ({ body: { ...(await usual()), ...more } });
  const cases: Record<string, (usual: () => Promise<Record<string, unknown>>) => Promise<Reply>> = {
    'a 500': async () => ({ status: 500, body: {} }),
    'yes with a 402': async (usual) => ({ status: 402, body: await usual() }),
    'half': async (usual) => ({ half: await usual() }),
    'leaves': async () => 'leave',
    'slow': async () => 'hang',
    'yes in a text': (usual) => yes(usual, { isValid: 'true' })(),
    'no payer': (usual) => yes(usual, { payer: undefined })(),
    'another payer': (usual) => yes(usual, { payer: STRANGER.address })(),
    'no numbers': (usual) => yes(usual, { extra: undefined })(),
    'a number that is none': async (usual) => { const said = await usual(); return { body: { ...said, extra: { ...(said.extra as object), balance: '-1' } } }; },
    'a number over 64 bits': async (usual) => { const said = await usual(); return { body: { ...said, extra: { ...(said.extra as object), balance: '18446744073709551616' } } }; },
    'another channel': async (usual) => { const said = await usual(); return { body: { ...said, extra: { ...(said.extra as object), channelId: `0x${'2'.repeat(64)}` } } }; },
    'an array': async () => ({ body: [] }),
    'far too long': async (usual) => ({ body: { ...(await usual()), more: 'x'.repeat(200_000) } }),
  };
  await Promise.all(Object.entries(cases).map(async ([name, reply]) => {
    const it = await ourTill(t);
    assert.equal(await tick(it, 0), null, name);
    change(it, ({ onchainSyncedAt: _, ...record }) => record);
    const before = it.record();
    it.facilitator.calls.length = 0;
    it.facilitator.reply = async (_, __, usual) => reply(usual);
    assert.match((await tick(it, 1)) ?? 'paid', /^HostError/, name);
    assert.equal(it.said.at(-1)!.status, 500, name);
    assert.deepEqual([paths(it), it.record(), it.counted()], [['/verify'], before, 1], name);
    it.facilitator.reply = undefined;
    assert.equal(await tick(it, 1), null, name);
    assert.equal(it.record()!.chargedCumulativeAmount, (2n * PRICE).toString(), name);
    assert.equal(it.api.spent(), 2n * PRICE, name);
  }));
});

test('no numbers come from a no', { skip }, async (t) => {
  const it = await ourTill(t);
  assert.equal(await tick(it, 0), null);
  change(it, ({ onchainSyncedAt: _, ...record }) => record);
  const before = it.record();
  it.facilitator.reply = async (_, __, usual) => ({ body: { ...(await usual()), isValid: false, invalidReason: 'x"\r\nno code' } });
  const said = await it.post(TICKS, body(1), { 'payment-signature': headerOf(await vouchers(it, 2n * PRICE)) });
  assert.equal(said.status, 402);
  assert.equal(required(said).error, 'invalid_payment');
  assert.deepEqual([it.record(), it.counted()], [before, 1]);
});

test('a tick that is answered with 409 or 500 charges nothing, for a voucher and for a deposit', { skip }, async (t) => {
  const hosts = await both(t);
  // A lease that is done, and a folder in which `leases.json` can't be replaced.
  const refused = async (it: Till, n: number, status: number): Promise<string | null> => {
    if (status === 409) return tick(it, 1, DONE);
    chmodSync(it.dataDir, 0o500);
    try {
      return await tick(it, n);
    } finally {
      chmodSync(it.dataDir, 0o700);
    }
  };
  for (const it of hosts) {
    for (const n of [0, 1]) {
      for (const status of [409, 500]) {
        const before = [it.lease(), it.lease(DONE)];
        assert.match((await refused(it, n, status)) ?? 'paid', /^HostError/);
        await sleep(50);
        assert.equal(it.said.at(-1)!.status, status);
        assert.equal(it.said.at(-1)!.headers['payment-response'], undefined);
        assert.deepEqual([it.record()?.chargedCumulativeAmount ?? '0', it.record()?.pendingRequest], [(BigInt(n) * PRICE).toString(), undefined]);
        assert.deepEqual([it.lease(), it.lease(DONE)], before);
        it.ahead += 301_000;
      }
      assert.equal(paths(it).filter((path) => path === '/settle').length, n);
      assert.equal(await tick(it, n), null);
    }
    assert.equal(it.api.spent(), 2n * PRICE);
    assert.equal(it.counted(), 2);
  }
  assert.deepEqual(hosts[1]!.said.map(plain), hosts[0]!.said.map(plain));
});

test('a refund on the tick route changes nothing, and /settle is never called', { skip }, async (t) => {
  const it = await ourTill(t);
  assert.equal(await tick(it, 0), null);
  const right = await vouchers(it, PRICE);
  for (const isStale of [false, true]) {
    if (isStale) change(it, ({ onchainSyncedAt: _, ...record }) => record);
    const before = it.record();
    it.facilitator.calls.length = 0;
    for (const more of [{}, { amount: '1000' }]) {
      const said = await it.post(TICKS, body(1), { 'payment-signature': headerOf({ ...right, payload: { ...right.payload, type: 'refund', ...more } }) });
      assert.equal(said.status, 402);
      assert.equal(required(said).error, 'Payment required');
    }
    assert.deepEqual([it.record(), it.counted(), it.facilitator.calls], [before, 1, []]);
  }
});

test('the door hangs up: what was credited is charged all the same, once, and the next tick pays', { skip }, async (t) => {
  const it = await ourTill(t);
  // During /settle of the first deposit, and then while a lease takes its time over a voucher.
  // Each of the two ends only once the door has left, however long that takes.
  let settling!: () => void;
  let settle!: () => void;
  let start!: () => void;
  const isSettling = new Promise<void>((resolve) => { settling = resolve; });
  const hasLeft = new Promise<void>((resolve) => { settle = resolve; });
  const hasLeftAgain = new Promise<void>((resolve) => { start = resolve; });
  const until = async (what: string, is: () => boolean): Promise<void> => {
    for (const end = Date.now() + 20_000; !is(); await sleep(20)) assert.ok(Date.now() < end, `${what}: not in 20 s`);
  };
  it.facilitator.reply = async (path, _, usual) => {
    if (path === '/settle') {
      settling();
      await hasLeft;
    }
    return { body: await usual() };
  };
  const leave = async (lease: string, index: number, moment: () => Promise<unknown>) => {
    const text = JSON.stringify({ index });
    const path = `/v1/leases/${lease}/ticks`;
    const auth = await signDoorRequest(DOOR, ORIGIN, 'POST', path, text, Date.now());
    const call = it.payer.paidFetch(offerOf(), PRICE, undefined, undefined, { tick: () => ({ lease, index }) })(ORIGIN + path, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: text });
    call.catch(() => undefined);
    await moment();
    it.hangUp();
    await assert.rejects(call);
  };
  await leave(LEASE, 1, () => isSettling);
  assert.equal(it.record()!.chargedCumulativeAmount, '0');
  settle();
  await until('the deposit is charged', () => it.record()!.chargedCumulativeAmount === PRICE.toString() && it.record()!.pendingRequest === undefined);
  const fresh = await opened(it);
  it.town.takes = { start: hasLeftAgain };
  // It is credited, and its box starts.
  await leave(fresh, 0, () => until('the tick is credited', () => it.lease(fresh).paidIntervals === 1));
  assert.deepEqual([it.record()!.chargedCumulativeAmount, it.lease(fresh).paidIntervals], [PRICE.toString(), 1]);
  start();
  await until('the voucher is charged', () => it.record()!.chargedCumulativeAmount === (2n * PRICE).toString() && it.record()!.pendingRequest === undefined);
  assert.deepEqual(it.deposits, [100_000n]);
  assert.equal(await tick(it, 1), null);
  assert.equal(it.record()!.chargedCumulativeAmount, (3n * PRICE).toString());
  assert.deepEqual([it.counted(), it.lease(fresh).paidIntervals], [2, 1]);
});

test('a reservation that can\'t be cleared: no 2xx, a line in the log, and it is cleared as soon as it can be, or by a start', { skip, timeout: 60_000 }, async (t) => {
  await Promise.all(['once the lock is gone', 'by a start'].map(async (ends) => {
    const it = await ourTill(t);
    assert.equal(await tick(it, 0), null);
    // The box of a first tick takes long enough to start for the lock to be there when the tick is charged.
    const fresh = await opened(it);
    it.town.takes = { start: 500 };
    const paid = tick(it, 0, fresh);
    await sleep(300);
    writeFileSync(lockFile(it), '');
    assert.match((await paid) ?? 'paid', /^HostError/);
    assert.equal(it.said.at(-1)!.status, 500);
    assert.match(it.errors(), /can't free channel 0x[0-9a-f]{8}(?![0-9a-f])/);
    assert.deepEqual([it.lease(fresh).state, it.lease(fresh).closedReason, it.lease(fresh).paidIntervals], ['closed', 'missed_tick', 0]);
    assert.ok(!it.town.names().includes(`charter-${fresh}`));
    // It would hold the channel for 5 minutes, and with it each home on this host.
    const { expiresAt } = it.record()!.pendingRequest!;
    assert.ok(expiresAt <= Date.now() + 300_000 && expiresAt > Date.now() + 270_000);
    // While the lock is there nobody can reserve the channel either.
    assert.match((await tick(it, 1)) ?? 'paid', /^HostError/);
    assert.equal(it.said.at(-1)!.status, 500);
    if (ends === 'by a start') await it.stop();
    rmSync(lockFile(it));
    if (ends === 'by a start') await it.restart();
    else {
      for (let n = 0; n < 80 && it.record()!.pendingRequest; n++) await sleep(100);
      assert.match(it.errors(), /freed channel 0x[0-9a-f]{8}(?![0-9a-f])/);
    }
    assert.equal(it.record()!.pendingRequest, undefined, ends);
    assert.equal(it.record()!.onchainSyncedAt, undefined);
    assert.equal(await tick(it, 1), null, ends);
    assert.equal(it.record()!.chargedCumulativeAmount, (2n * PRICE).toString());
    assert.equal(it.api.spent(), 2n * PRICE);
  }));
});

test('a deposit that is settled, and whose reservation can\'t be ended: the channel is busy until it is, and not short of money', { skip, timeout: 60_000 }, async (t) => {
  await Promise.all([true, false].map(async (isFirst) => {
    const it = await ourTill(t);
    const first = isFirst ? 0 : 9;
    for (let n = 0; n < first; n++) assert.equal(await tick(it, n), null);
    const was = BigInt(it.record()?.chargedCumulativeAmount ?? 0);
    it.facilitator.reply = async (path, _, usual) => {
      const said = await usual();
      // As a collector that dies leaves it: neither the charge nor the end of the reservation gets the lock.
      if (path === '/settle') writeFileSync(lockFile(it), '');
      return { body: said };
    };
    assert.match((await tick(it, first)) ?? 'paid', /^HostError/);
    assert.equal(it.said.at(-1)!.status, 500);
    assert.equal(it.counted(), first);
    assert.ok(it.record()!.pendingRequest);
    it.facilitator.reply = undefined;
    it.facilitator.calls.length = 0;
    // The door sees its deposit on the chain and pays with a voucher alone. The record still has the balance from before it.
    assert.match((await tick(it, first)) ?? 'paid', /^HostError/);
    assert.equal(required(it.said.at(-1)!).error, 'invalid_batch_settlement_evm_channel_busy');
    rmSync(lockFile(it));
    for (let n = 0; n < 80 && it.record()!.pendingRequest; n++) await sleep(100);
    assert.equal(await tick(it, first), null);
    assert.deepEqual(paths(it), ['/verify']);
    assert.equal(it.record()!.chargedCumulativeAmount, (was + PRICE).toString());
    assert.equal(await it.payer.charged(CHANNEL.salt.slice(2)), was + PRICE);
    assert.equal(it.api.spent(), BigInt(first + 1) * PRICE);
    assert.equal(it.deposits.length, isFirst ? 1 : 2);
    assert.equal(it.counted(), first + 1);
  }));
});

test('no lock on a record is held while the facilitator is asked', { skip }, async (t) => {
  const it = await ourTill(t);
  const storage = new FileChannelStorage({ directory: join(it.dataDir, 'x402-channels') });
  const waited: number[] = [];
  it.facilitator.reply = async (_, __, usual) => {
    const start = Date.now();
    await storage.updateChannel(ID, (record) => record && { ...record });
    waited.push(Date.now() - start);
    return { body: await usual() };
  };
  assert.equal(await tick(it, 0), null);
  assert.equal(waited.length, 2);
  assert.ok(waited.every((ms) => ms < 1_000), waited.join(' '));
});

test('a record that comes or goes while the facilitator is asked: the payment is judged again, by the record that is there', { skip }, async (t) => {
  // Another payment is charged on the channel in the meantime, so this one is for an old total.
  const it = await ourTill(t);
  const { accepted } = await vouchers(it, PRICE);
  it.facilitator.chain.set(ID, { balance: 100_000n, claimed: 0n });
  const storage = new FileChannelStorage({ directory: join(it.dataDir, 'x402-channels') });
  it.facilitator.reply = async (_, __, usual) => {
    const said = await usual();
    await storage.updateChannel(ID, () => recordOf(ID, 5n * PRICE, 100_000n, 0n, Date.now(), CHANNEL));
    return { body: said };
  };
  const said = await it.post(TICKS, body(0), { 'payment-signature': headerOf(await payment(accepted, PRICE, undefined, CHANNEL)) });
  assert.equal(said.status, 402);
  assert.equal(required(said).error, 'invalid_batch_settlement_evm_cumulative_amount_mismatch');
  assert.equal((required(said).accepts[0]!.extra.channelState as { chargedCumulativeAmount: string }).chargedCumulativeAmount, (5n * PRICE).toString());
  assert.equal(it.counted(), 0);
  // The other way: the record goes, and the payment is right by what the facilitator said.
  it.facilitator.reply = async (_, __, usual) => {
    rmSync(recordFile(it.dataDir), { force: true });
    return { body: await usual() };
  };
  change(it, ({ onchainSyncedAt: _, ...record }) => record);
  assert.equal((await it.post(TICKS, body(0), { 'payment-signature': headerOf(await payment(accepted, 6n * PRICE, undefined, CHANNEL)) })).status, 200);
  assert.equal(it.record()!.chargedCumulativeAmount, (6n * PRICE).toString());
  assert.equal(it.counted(), 1);
});

test('a record that can\'t be read takes no payment, and says so with a 500', { skip }, async (t) => {
  const it = await ourTill(t);
  assert.equal(await tick(it, 0), null);
  const header = headerOf(await vouchers(it, 2n * PRICE));
  writeFileSync(recordFile(it.dataDir), '{');
  assert.equal((await it.post(TICKS, body(1), { 'payment-signature': header })).status, 500);
  assert.equal(readFileSync(recordFile(it.dataDir), 'utf8'), '{');
  assert.equal(it.counted(), 1);
});

test('a claim address on record that is another stops the host at start', { skip }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'charter-other-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const storage = new FileChannelStorage({ directory: join(dataDir, 'x402-channels') });
  await storage.updateChannel(ID, () => ({ ...recordOf(ID, PRICE, 100_000n, 0n, 1, CHANNEL), pendingRequest: { pendingId: '0x1', signedMaxClaimable: '1', expiresAt: 1 } }));
  const env = { ...PAID_ENV, CHARTER_DATA_DIR: dataDir, CHARTER_HOST_PORT: String(await freePort()) };
  const theirs = { ...CHANNEL, receiverAuthorizer: STRANGER.address };
  const id = idOf(theirs);
  await storage.updateChannel(id, () => recordOf(id, PRICE, 100_000n, 0n, 1, theirs));
  const docker = ['--test-docker', (await Town.start(t)).socket];
  const { status, error } = await startProgram(['run', ...docker], env).ended;
  assert.equal(status, 1);
  assert.equal(error, `charter-host: the record of channel ${id.slice(0, 10)} names the claim address ${STRANGER.address}, and CHARTER_CLAIM_ADDRESS is ${CLAIM}\n`);
  assert.ok((await storage.get(ID))!.pendingRequest, 'nothing was changed');
  // With that record gone it starts.
  rmSync(recordFile(dataDir, id));
  const { child, ended } = startProgram(['run', ...docker], env);
  await new Promise((resolve) => child.stdout!.once('data', resolve));
  child.kill('SIGKILL');
  await ended;
});

test('what is there for tests can\'t be had by a host that a door can reach', { skip }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'charter-guard-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const env = { ...PAID_ENV, CHARTER_DATA_DIR: dataDir, CHARTER_HOST_PORT: String(await freePort()) };
  const each = [['--test-door', DOOR.address], ['--test-docker', '/there/is/no.test.sock'], ['--test-times', '1', '2', '3'], ['--test-gib', '1048576'], ['--test-every', '1', '1']];
  for (const args of each) {
    const real = await startProgram(['run', ...args], { ...env, CHARTER_HOST_URL: 'https://a.example.com' }).ended;
    assert.deepEqual([real.status, real.error], [1, 'charter-host: the options --test-.. are for tests: the name in CHARTER_HOST_URL has to end with .example\n'], args.join(' '));
    // Each once, with all that it needs.
    for (const bad of [[...args, ...args], args.slice(0, -1)]) assert.equal((await startProgram(['run', ...bad], env).ended).status, 2, bad.join(' '));
  }
  assert.equal((await startProgram(['run', '--test-lease', dataDir], env).ended).status, 2);
});
