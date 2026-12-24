import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Channel, ChannelStorage } from '@x402/evm/batch-settlement/server';
import { FileChannelStorage } from '@x402/evm/batch-settlement/server/file-storage';
import { coreRunsHere } from '../door/test-core.js';
import { askProgram } from '../rattle-base/check.js';
import { freePort } from '../rattle-base/serve.js';
import { HOST_PROGRAM } from './ask.js';
import { CLAIM, CONFIG, STRANGER, headerOf, idOf, library, payment, recordOf, signVoucher, termsOf, type Config, type Seen } from './payments.js';
import { ENV, startProgram } from './programs.js';

const skip = coreRunsHere();
const NOW = 1_766_500_000_000;
const PRICE = 10n;
const ID = idOf(CONFIG);
const TERMS = termsOf(PRICE);
const other = (n: number): Config => ({ ...CONFIG, salt: `0x${n.toString(16).padStart(64, '0')}` });

/** A data folder, the folder of the records in it, and the library's storage on it, made as src/x402/seller.ts makes it. */
function place(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), 'rattle-channels-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const folder = join(data, 'x402-channels', 'server');
  mkdirSync(folder, { recursive: true });
  const file = (id: string): string => join(folder, `${id}.json`);
  return { data, folder, file, storage: new FileChannelStorage({ directory: join(data, 'x402-channels') }), bytes: (id: string) => readFileSync(file(id), 'utf8') };
}

/** What `charter-host ask` answers with this data folder, in turn: JSON, or the name of a refusal after a `!`. */
async function asks(data: string, questions: Array<[string, unknown]>, limits: number[] = []): Promise<unknown[]> {
  const got = await askProgram(HOST_PROGRAM, ['ask', data, ...limits.map(String)], questions.map(([op, q]) => ({ op, bytes: Buffer.from(JSON.stringify(q)) })));
  return got.map((a) => (a.ok ? (JSON.parse(a.bytes.toString()) as unknown) : `!${a.bytes.toString()}`));
}
const load = async (data: string, id: string): Promise<unknown> => (await asks(data, [['B', id]]))[0];
const list = async (data: string): Promise<unknown> => (await asks(data, [['C', null]]))[0];
/** `hadRecord`: whether there was one when the payment was judged. If it is not given, whether there is one now. */
const reserve = async (data: string, header: string, seen: Seen | null = null, now = NOW, hadRecord?: boolean): Promise<string> => {
  const { payload } = JSON.parse(Buffer.from(header, 'base64').toString()) as { payload: { channelConfig: Config } };
  const had = hadRecord ?? existsSync(join(data, 'x402-channels', 'server', `${idOf(payload.channelConfig)}.json`));
  return (await asks(data, [['D', [TERMS, had, seen, now, header]]]))[0] as string;
};
const commit = async (data: string, header: string, pending: string, settled: Seen | null = null, now = NOW): Promise<unknown> => (await asks(data, [['E', [TERMS, settled, now, header, pending]]]))[0];
const clear = async (data: string, id: string, pending: string, now = NOW): Promise<unknown> => (await asks(data, [['F', [id, now, pending]]]))[0];
const clearAll = async (data: string, now = NOW): Promise<unknown> => (await asks(data, [['G', now]]))[0];
const sweep = async (data: string, now: number): Promise<unknown> => (await asks(data, [['H', now]]))[0];

const numbers = (balance: bigint, totalClaimed = 0n): Seen => ({ balance: balance.toString(), totalClaimed: totalClaimed.toString(), withdrawRequestedAt: 0, refundNonce: 0 });
const text = (record: unknown): string => `${JSON.stringify(record, null, 2)}\n`;
const wanted = async () => (await library()).requirements(PRICE);

test('records both ways: for the same payments the two write the same bytes, step by step', { skip }, async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const [a, b] = [place(t), place(t)];
  // The library's, with each state that it leaves on disk.
  const states: string[] = [];
  const watched: ChannelStorage = {
    get: (id) => a.storage.get(id),
    list: () => a.storage.list(),
    updateChannel: async (id, update) => {
      const out = await a.storage.updateChannel(id, update);
      if (out.status === 'updated') states.push(a.bytes(ID));
      return out;
    },
  };
  const theirs = await library(watched);
  const accepted = await theirs.requirements(PRICE);
  const same = (text: string): string => text.replace(/"pendingId": "0x[0-9a-f]{64}"/, '"pendingId": "0x"');
  const steps: Array<[bigint, bigint | undefined, Seen | null, Seen | null]> = [
    [10n, 500n, numbers(0n), numbers(500n)],
    [20n, undefined, null, null],
    [30n, undefined, null, null],
    [40n, 100n, numbers(500n), numbers(600n)],
    [50n, undefined, null, null],
  ];
  for (const [signed, deposit, seen, settled] of steps) {
    states.length = 0;
    const header = headerOf(await payment(accepted, signed, deposit));
    assert.equal((await theirs.take(header, PRICE)).total, signed);
    const pending = await reserve(b.data, header, seen);
    assert.match(pending, /^0x[0-9a-f]{64}$/);
    const reserved = b.bytes(ID);
    assert.equal((await b.storage.get(ID))!.pendingRequest!.pendingId, pending);
    assert.equal(await commit(b.data, header, pending, settled), signed.toString());
    assert.deepEqual([same(reserved), b.bytes(ID)], states.map(same), `at ${signed}`);
    assert.deepEqual(await load(a.data, ID), await a.storage.get(ID));
    assert.deepEqual(await b.storage.get(ID), await a.storage.get(ID));
  }
  assert.deepEqual(readdirSync(b.folder), [`${ID}.json`], 'no lock and no other file is left');
  assert.equal(statSync(b.file(ID)).mode, statSync(a.file(ID)).mode);
  // Each goes on from where the other stopped.
  const next = headerOf(await payment(accepted, 60n));
  assert.equal(await commit(a.data, next, await reserve(a.data, next)), '60');
  assert.equal((await theirs.take(headerOf(await payment(accepted, 70n)), PRICE)).total, 70n);
  assert.deepEqual(await list(a.data), (await a.storage.list()).map((r) => [r.channelId, r]));
});

test('members that Rattle does not know are kept, in their place and in the library\'s form', { skip }, async (t) => {
  const p = place(t);
  const accepted = await wanted();
  const record = {
    first: { a: [], b: {}, c: [1, [true, null], { d: 'é\n"\\' }] },
    ...recordOf(ID, 100n, 1000n, 5n, NOW),
    channelConfig: { ...CONFIG, more: 'x' }, withdrawRequestedAt: 7, refundNonce: 3, last: '<>&\u2028',
  };
  await p.storage.updateChannel(ID, () => record as unknown as Channel);
  assert.equal(p.bytes(ID), text(record));
  assert.deepEqual(await load(p.data, ID), record);
  const header = headerOf(await payment(accepted, 110n));
  assert.equal(await commit(p.data, header, await reserve(p.data, header)), '110');
  const sent = JSON.parse(Buffer.from(header, 'base64').toString()) as { payload: { voucher: { signature: string } } };
  const { signature } = sent.payload.voucher;
  assert.equal(p.bytes(ID), text({ ...record, channelConfig: CONFIG, chargedCumulativeAmount: '110', signedMaxClaimable: '110', signature, lastRequestTimestamp: NOW }));
});

test('one reservation at a time: another payment is busy until it ends or is 5 minutes old', { skip }, async (t) => {
  t.mock.method(Date, 'now', () => NOW + 299_999);
  const p = place(t);
  const accepted = await wanted();
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 0n, NOW + 1));
  const header = headerOf(await payment(accepted, 110n));
  const first = await reserve(p.data, header);
  const held = p.bytes(ID);
  assert.equal(await reserve(p.data, header, null, NOW + 299_999), '!busy');
  const theirs = await library(p.storage);
  assert.match((await theirs.take(header, PRICE)).why!, /channel_busy/, 'the library sees it too');
  assert.equal(p.bytes(ID), held);
  assert.equal(await commit(p.data, header, `0x${'0'.repeat(64)}`), '!not_reserved');
  assert.equal(await clear(p.data, ID, `0x${'0'.repeat(64)}`), '!not_reserved');
  assert.equal(p.bytes(ID), held);

  const second = await reserve(p.data, header, null, NOW + 300_000);
  assert.notEqual(second, first);
  assert.equal(await commit(p.data, header, first), '!not_reserved', 'the first is over');
  assert.equal(await clear(p.data, ID, first), '!not_reserved');
  assert.equal(await commit(p.data, header, second), '110');
  assert.equal(await commit(p.data, header, second), '!not_reserved', 'once');
  assert.equal(await reserve(p.data, header), '!amount', 'the same voucher again');
});

test('a reservation that is cleared charges nothing, and the facilitator is asked about the next payment', { skip }, async (t) => {
  const p = place(t);
  const accepted = await wanted();
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 0n, NOW));
  const header = headerOf(await payment(accepted, 110n));
  assert.equal(await clear(p.data, ID, await reserve(p.data, header)), null);
  const record = (await p.storage.get(ID))!;
  assert.deepEqual([record.chargedCumulativeAmount, record.pendingRequest, record.onchainSyncedAt], ['100', undefined, undefined]);
  assert.equal(await reserve(p.data, header), '!ask');
  assert.match(await reserve(p.data, header, numbers(1000n)), /^0x/);
});

test('no record: nothing is reserved until the facilitator was asked, and nothing is written', { skip }, async (t) => {
  const p = place(t);
  const accepted = await wanted();
  const header = headerOf(await payment(accepted, 50n));
  rmSync(join(p.data, 'x402-channels'), { recursive: true });
  assert.equal(await load(p.data, ID), null);
  assert.deepEqual(await list(p.data), []);
  assert.equal(await commit(p.data, header, `0x${'0'.repeat(64)}`), '!not_reserved');
  assert.equal(await clear(p.data, ID, `0x${'0'.repeat(64)}`), '!not_reserved');
  assert.deepEqual([await sweep(p.data, NOW), await clearAll(p.data)], [[[], []], [0, []]]);
  assert.equal(existsSync(p.folder), false);
  assert.equal(await reserve(p.data, header), '!ask');
  assert.equal(await reserve(p.data, header, numbers(49n)), '!balance');
  assert.deepEqual(readdirSync(p.folder), []);
  // Slashes after the folder's name change nothing.
  const pending = await reserve(`${p.data}///`, header, numbers(50n, 40n));
  assert.equal((await p.storage.get(ID))!.chargedCumulativeAmount, '40');
  assert.equal(await commit(`${p.data}/`, header, pending), '50');
  assert.equal(await reserve(p.data, header, numbers(50n, 40n)), '!amount');
});

test('what the collector claims between two steps of a payment stays claimed', { skip }, async (t) => {
  const p = place(t);
  const theirs = await library(p.storage);
  const accepted = await theirs.requirements(PRICE);
  const claimed = async (): Promise<string> => (await p.storage.get(ID))!.totalClaimed;
  theirs.chain.set(ID, { balance: 1000n, claimed: 0n });
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 0n, undefined));

  // The facilitator answers, then the collector claims the 100, and then the payment is reserved.
  const voucher = headerOf(await payment(accepted, 110n));
  let said = theirs.says(ID);
  assert.deepEqual([await theirs.collect(), await claimed(), said.totalClaimed], [1, '100', '0']);
  let pending = await reserve(p.data, voucher, said);
  assert.match(pending, /^0x/);
  assert.equal(await claimed(), '100');
  assert.equal(await commit(p.data, voucher, pending), '110');
  assert.equal(await claimed(), '100');

  // The same with a deposit, and the claim between what `settle` said and the commit.
  const deposit = headerOf(await payment(accepted, 120n, 500n));
  pending = await reserve(p.data, deposit, theirs.says(ID));
  theirs.chain.set(ID, { ...theirs.chain.get(ID)!, balance: 1500n });
  said = theirs.says(ID);
  assert.deepEqual([await theirs.collect(), await claimed(), said.totalClaimed], [1, '110', '100']);
  assert.equal(await commit(p.data, deposit, pending, said), '120');
  assert.deepEqual([await claimed(), (await p.storage.get(ID))!.balance], ['110', '1500']);
  // So nothing is claimed a second time but what is new.
  assert.deepEqual([await theirs.collect(), await claimed()], [1, '120']);

  // And it is judged by the larger number too.
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 110n, undefined));
  assert.equal(await reserve(p.data, voucher, numbers(1000n)), '!claimed');
});

test('commit charges only the payment that was reserved', { skip }, async (t) => {
  const p = place(t);
  const accepted = await wanted();
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 0n, NOW));
  const header = headerOf(await payment(accepted, 110n));
  const pending = await reserve(p.data, header);
  const before = p.bytes(ID);
  // Right in all else, and signed by somebody else, which `commit` has no other look at.
  const sent = await payment(accepted, 110n);
  sent.payload.voucher.signature = await signVoucher(STRANGER, ID, 110n);
  assert.equal(await commit(p.data, headerOf(sent), pending), '!other_payment');
  assert.equal(p.bytes(ID), before);
  assert.equal(await commit(p.data, header, pending), '110');
});

test('a deposit that was settled is charged, also when the facilitator still says the old balance', { skip }, async (t) => {
  const accepted = await wanted();
  const header = headerOf(await payment(accepted, 110n, 500n));
  for (const [says, balance] of [[100n, '600'], [0n, '600'], [599n, '600'], [600n, '600'], [700n, '700']] as const) {
    const p = place(t);
    await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 90n, 0n, NOW));
    const pending = await reserve(p.data, header, numbers(100n));
    assert.equal(await commit(p.data, header, pending, numbers(says)), '110', `${says}`);
    const record = (await p.storage.get(ID))!;
    assert.deepEqual([record.balance, record.onchainSyncedAt], [balance, NOW], `${says}`);
  }
  // A balance and a deposit that together are over 64 bits are refused before anything is settled.
  const p = place(t);
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 90n, 0n, NOW));
  const before = p.bytes(ID);
  assert.equal(await reserve(p.data, header, numbers(2n ** 64n - 500n)), '!balance');
  assert.equal(p.bytes(ID), before);
  assert.match(await reserve(p.data, header, numbers(2n ** 64n - 501n)), /^0x/);
});

test('a record that came or went since the payment was judged: judge again', { skip }, async (t) => {
  const p = place(t);
  const header = headerOf(await payment(await wanted(), 110n));
  // Without this the earlier total would come from the voucher.
  assert.equal(await reserve(p.data, header, numbers(1000n), NOW, true), '!changed');
  assert.deepEqual(readdirSync(p.folder), []);
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 0n, NOW));
  const before = p.bytes(ID);
  assert.equal(await reserve(p.data, header, numbers(1000n), NOW, false), '!changed');
  assert.equal(p.bytes(ID), before);
  assert.match(await reserve(p.data, header, null, NOW, true), /^0x/);
});

test('the times of a lock can be given to ask, and run has its own', { skip }, async (t) => {
  const p = place(t);
  const header = headerOf(await payment(await wanted(), 110n));
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 0n, NOW));
  const before = p.bytes(ID);
  const question: [string, unknown] = ['D', [TERMS, true, null, NOW, header]];
  // No lock is held for less than no time, so nothing is changed.
  assert.deepEqual(await asks(p.data, [question], [5000, 0, 60_000]), ['!locked']);
  assert.equal(p.bytes(ID), before);
  assert.deepEqual(readdirSync(p.folder), [`${ID}.json`]);
  writeFileSync(`${p.file(ID)}.lock`, '');
  const start = performance.now();
  assert.deepEqual(await asks(p.data, [question], [300, 200, 400]), ['!locked']);
  const took = performance.now() - start;
  assert.ok(took >= 300 && took < 3000, `${took} ms`);
  const now = Math.floor(Date.now() / 1000) * 1000;
  utimesSync(`${p.file(ID)}.lock`, now / 1000, now / 1000);
  assert.deepEqual(await asks(p.data, [['H', now + 400], ['H', now + 401]], [300, 200, 400]), [[[], []], [[ID], []]]);
});

test('a lock that can\'t be removed does not end the sweep, and the host says so', { skip }, async (t) => {
  const p = place(t);
  const ids = [1, 2, 3, 4, 5, 6].map((n) => idOf(other(n)));
  const bad = ids[2]!;
  for (const id of ids) {
    // A folder in place of a file can't be unlinked.
    if (id === bad) mkdirSync(`${p.file(id)}.lock`);
    else writeFileSync(`${p.file(id)}.lock`, '');
    utimesSync(`${p.file(id)}.lock`, 1, 1);
  }
  const [removed, failed] = ((await asks(p.data, [['H', NOW]]))[0]) as [string[], string[]];
  assert.deepEqual([removed.sort(), failed], [ids.filter((id) => id !== bad).sort(), [bad]]);
  const { child, ended } = startProgram(['run'], { ...ENV, CHARTER_HOST_PORT: String(await freePort()), CHARTER_DATA_DIR: p.data });
  await Promise.race([once(child.stdout!, 'data'), ended]);
  child.kill('SIGKILL');
  assert.match((await ended).error, new RegExp(`can't remove an abandoned lock of channel ${bad.slice(0, 10)}, so`));
});

test('at start only a channel with a reservation is locked', { skip }, async (t) => {
  const p = place(t);
  await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 0n, NOW));
  const damaged = idOf(other(2));
  writeFileSync(p.file(damaged), '{');
  for (const id of [ID, damaged]) writeFileSync(`${p.file(id)}.lock`, '');
  const start = performance.now();
  assert.deepEqual(await clearAll(p.data), [0, [damaged]]);
  assert.ok(performance.now() - start < 3000);
  assert.equal(existsSync(`${p.file(ID)}.lock`), true);
});

test('commit judges again, by the record and the numbers as they are then', { skip }, async (t) => {
  const p = place(t);
  const accepted = await wanted();
  const header = headerOf(await payment(accepted, 110n, 500n));
  const start = async (): Promise<string> => {
    await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 100n, 0n, NOW));
    return reserve(p.data, header, numbers(100n));
  };
  for (const [settled, why] of [[numbers(600n, 110n), '!claimed']] as const) {
    const pending = await start();
    const before = p.bytes(ID);
    assert.equal(await commit(p.data, header, pending, settled), why);
    assert.equal(p.bytes(ID), before);
  }
  let pending = await start();
  await p.storage.updateChannel(ID, (r) => ({ ...r!, chargedCumulativeAmount: '110' }));
  assert.equal(await commit(p.data, header, pending, numbers(600n)), '!amount', 'it was charged meanwhile');
  // Settled, and nobody said what is in the channel now: the deposit is added, and the numbers are stale.
  pending = await start();
  assert.equal(await commit(p.data, header, pending), '110');
  const record = (await p.storage.get(ID))!;
  assert.deepEqual([record.balance, record.onchainSyncedAt], ['600', undefined]);
});

const DAMAGED: Record<string, string | ((r: Record<string, unknown>) => void)> = {
  'an empty file': '',
  'half a file': text(recordOf(ID, 100n, 1000n, 0n, NOW)).slice(0, 300),
  'an array': '[]',
  'null': 'null',
  'the record of another channel': (r) => { r.channelId = idOf(other(9)); },
  'its id in capitals': (r) => { r.channelId = `0x${ID.slice(2).toUpperCase()}`; },
  'no total': (r) => { delete r.chargedCumulativeAmount; },
  'a total over 64 bits': (r) => { r.chargedCumulativeAmount = (2n ** 64n).toString(); },
  'a total under zero': (r) => { r.chargedCumulativeAmount = '-1'; },
  'a total that is a number': (r) => { r.chargedCumulativeAmount = 100; },
  'a balance over 64 bits': (r) => { r.balance = (2n ** 64n).toString(); },
  'no balance': (r) => { delete r.balance; },
  'no total of what is collected': (r) => { delete r.totalClaimed; },
  'a time that is no whole number': (r) => { r.onchainSyncedAt = 1.5; },
  'a time as text': (r) => { r.onchainSyncedAt = String(NOW); },
  'a time that is null': (r) => { r.onchainSyncedAt = null; },
  'a nonce under zero': (r) => { r.refundNonce = -1; },
  'a reservation without an end': (r) => { r.pendingRequest = { pendingId: '0x1' }; },
  'a reservation that is null': (r) => { r.pendingRequest = null; },
};

test('a record that can\'t be read is an error that charges nothing and changes nothing, and never "no record"', { skip }, async (t) => {
  const p = place(t);
  const accepted = await wanted();
  const header = headerOf(await payment(accepted, 110n));
  for (const [name, damage] of Object.entries(DAMAGED)) {
    const record = { ...recordOf(ID, 100n, 1000n, 0n, NOW) } as unknown as Record<string, unknown>;
    if (typeof damage === 'function') damage(record);
    const bytes = typeof damage === 'string' ? damage : text(record);
    writeFileSync(p.file(ID), bytes);
    const got = await asks(p.data, [
      ['B', ID], ['D', [TERMS, true, null, NOW, header]], ['D', [TERMS, true, numbers(1000n), NOW, header]],
      ['E', [TERMS, null, NOW, header, '0x1']], ['F', [ID, NOW, '0x1']], ['C', null], ['G', NOW],
    ]);
    assert.deepEqual(got, ['!unreadable', '!unreadable', '!unreadable', '!unreadable', '!unreadable', [[ID, null]], [0, [ID]]], name);
    assert.equal(p.bytes(ID), bytes, name);
  }
  rmSync(p.file(ID));
  mkdirSync(p.file(ID));
  assert.match(await reserve(p.data, header, numbers(1000n)), /^!(file|unreadable)$/, 'a folder in its place');
  assert.deepEqual(readdirSync(p.folder), [`${ID}.json`]);
});

test('only files that are named for a channel are listed', { skip }, async (t) => {
  const p = place(t);
  const record = recordOf(ID, 1n, 2n, 0n, NOW);
  const id2 = idOf(other(2));
  for (const id of [ID, id2]) writeFileSync(p.file(id), text({ ...record, channelId: id }));
  for (const name of ['notes.json', `${ID}.json.lock`, `.1.2.0x3.tmp`, `0x${ID.slice(2).toUpperCase()}.json`, `${ID.slice(2)}.json`, `${ID}0.json`]) writeFileSync(join(p.folder, name), '{}');
  assert.deepEqual(((await list(p.data)) as Array<[string, unknown]>).map(([id]) => id).sort(), [ID, id2].sort());
});

test('a lock held for 5 seconds gives an error and changes nothing', { skip }, async (t) => {
  const accepted = await wanted();
  const header = headerOf(await payment(accepted, 110n));
  const places = [place(t), place(t), place(t), place(t)];
  const calls = [
    (data: string, pending: string) => commit(data, header, pending),
    (data: string, pending: string) => clear(data, ID, pending),
    (data: string) => reserve(data, header, null, NOW + 400_000),
    (data: string) => clearAll(data),
  ];
  await Promise.all(places.map(async (p, i) => {
    await p.storage.updateChannel(ID, () => recordOf(ID, 100n, 1000n, 0n, NOW + 200_000));
    const pending = await reserve(p.data, header);
    const before = p.bytes(ID);
    writeFileSync(`${p.file(ID)}.lock`, '');
    const start = performance.now();
    assert.equal(await calls[i]!(p.data, pending), '!locked', `call ${i}`);
    const took = performance.now() - start;
    assert.ok(took >= 5000 && took < 7500, `call ${i} took ${took} ms`);
    assert.equal(p.bytes(ID), before);
    assert.deepEqual(readdirSync(p.folder).sort(), [`${ID}.json`, `${ID}.json.lock`], 'the lock is not ours to remove');
    // It is free again within the 5 seconds.
    setTimeout(() => rmSync(`${p.file(ID)}.lock`), 1000);
    assert.notEqual(await calls[i]!(p.data, pending), '!locked', `call ${i}`);
  }));
});

test('a lock older than 60 seconds goes in the next sweep, a younger one stays', { skip }, async (t) => {
  const p = place(t);
  // Whole seconds, so that a file's time is exactly what it is set to.
  const now = Math.floor(Date.now() / 1000) * 1000;
  const lock = (n: number, age: number): string => {
    const id = idOf(other(n));
    writeFileSync(`${p.file(id)}.lock`, '');
    utimesSync(`${p.file(id)}.lock`, (now - age) / 1000, (now - age) / 1000);
    return id;
  };
  const [old, atLimit, young, future] = [lock(1, 61_000), lock(2, 60_000), lock(3, 1000), lock(4, -100_000)];
  const notes = join(p.folder, 'notes.json.lock');
  writeFileSync(notes, '');
  utimesSync(notes, 1, 1);
  assert.deepEqual(await sweep(p.data, now), [[old], []]);
  assert.deepEqual(readdirSync(p.folder).sort(), [...[atLimit, young, future].map((id) => `${id}.json.lock`), 'notes.json.lock'].sort());
  assert.deepEqual(await sweep(p.data, now + 1), [[atLimit], []]);
  assert.deepEqual(await sweep(p.data, now + 59_001), [[young], []]);
});

test('the host sweeps every 10 seconds while it runs', { skip }, async (t) => {
  const p = place(t);
  const { child, ended } = startProgram(['run'], { ...ENV, CHARTER_HOST_PORT: String(await freePort()), CHARTER_DATA_DIR: p.data });
  try {
    await Promise.race([once(child.stdout!, 'data'), ended.then(({ error }) => { throw new Error(error); })]);
    const [old, young] = [`${p.file(ID)}.lock`, `${p.file(idOf(other(2)))}.lock`];
    writeFileSync(old, '');
    utimesSync(old, 1, 1);
    const start = performance.now();
    while (existsSync(old) && performance.now() - start < 15_000) {
      writeFileSync(young, '');
      utimesSync(young, new Date(), new Date());
      await sleep(500);
    }
    assert.deepEqual([existsSync(old), existsSync(young)], [false, true]);
  } finally {
    child.kill('SIGKILL');
    await ended;
  }
});

test('a program whose lock was taken from it while it was slow changes nothing, and leaves the new lock alone', { skip }, async (t) => {
  const p = place(t);
  const header = headerOf(await payment(await wanted(), 110n));
  // A large record, so that there is time to stop the program between the lock and the change.
  const before = text({ ...recordOf(ID, 100n, 1000n, 0n, NOW), large: Array.from({ length: 200_000 }, (_, i) => `item ${i}`) });
  const lock = `${p.file(ID)}.lock`;
  const question = Buffer.from(JSON.stringify([TERMS, true, null, NOW, header]));
  const head = Buffer.alloc(5);
  head.write('D');
  head.writeUInt32LE(question.length, 1);
  let lost = 0;
  for (let i = 0; i < 40 && lost < 3; i++) {
    writeFileSync(p.file(ID), before);
    rmSync(lock, { force: true });
    const child = spawn(HOST_PROGRAM, ['ask', p.data], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = Buffer.alloc(0);
    child.stdout.on('data', (part: Buffer) => { out = Buffer.concat([out, part]); });
    child.stdin.end(Buffer.concat([head, question]));
    const start = performance.now();
    while (!existsSync(lock) && performance.now() - start < 5000) await new Promise(setImmediate);
    child.kill('SIGSTOP');
    while (child.exitCode === null && !/\) T /.test(readFileSync(`/proc/${child.pid}/stat`, 'utf8'))) await sleep(1);
    const isStopped = child.exitCode === null && existsSync(lock) && p.bytes(ID) === before;
    if (isStopped) {
      rmSync(lock);
      writeFileSync(lock, 'of another');
    }
    child.kill('SIGCONT');
    if (child.exitCode === null) await once(child, 'close');
    // It may have been stopped just before the rename, with its last look at the lock behind it.
    if (!isStopped || out[0] === 0) continue;
    lost++;
    assert.equal(out.subarray(5).toString(), 'locked');
    assert.ok(p.bytes(ID) === before, 'the record is as it was');
    assert.equal(readFileSync(lock, 'utf8'), 'of another');
    assert.deepEqual(readdirSync(p.folder).sort(), [`${ID}.json`, `${ID}.json.lock`]);
  }
  assert.equal(lost, 3);
});

test('eight programs and the library at once: one of them gets each voucher, and no change is lost', { skip, timeout: 60_000 }, async (t) => {
  const p = place(t);
  const accepted = await wanted();
  await p.storage.updateChannel(ID, () => recordOf(ID, 0n, 10_000n, 0n, NOW));
  let isDone = false;
  let added = 0;
  const adding = (async () => {
    while (!isDone) {
      await p.storage.updateChannel(ID, (r) => ({ ...r!, count: ((r as unknown as { count?: number }).count ?? 0) + 1 }) as Channel);
      added++;
    }
  })();
  // Awaited below, unless something else fails first.
  adding.catch(() => {});
  try {
    for (let signed = PRICE; signed <= 100n; signed += PRICE) {
      const header = headerOf(await payment(accepted, signed));
      const got = await Promise.all(Array.from({ length: 8 }, () => reserve(p.data, header)));
      const won = got.filter((it) => it.startsWith('0x'));
      assert.equal(won.length, 1, got.join(' '));
      assert.ok(got.every((it) => it.startsWith('0x') || it === '!busy'), got.join(' '));
      const charged = await Promise.all(Array.from({ length: 4 }, () => commit(p.data, header, won[0]!)));
      assert.deepEqual(charged.map(String).sort(), ['!not_reserved', '!not_reserved', '!not_reserved', signed.toString()].sort());
    }
  } finally {
    isDone = true;
  }
  await adding;
  const record = (await p.storage.get(ID))! as Channel & { count: number };
  assert.deepEqual([record.chargedCumulativeAmount, record.count], ['100', added]);
  assert.ok(added > 10, `${added}`);
});

test('at start every reservation is cleared and onchainSyncedAt removed, before the port opens', { skip }, async (t) => {
  const p = place(t);
  const ids = [1, 2, 3, 4].map((n) => idOf(other(n)));
  const pendingRequest = (expiresAt: number) => ({ pendingId: `0x${'1'.repeat(64)}`, signedMaxClaimable: '110', expiresAt });
  const now = Date.now();
  const holding = { ...recordOf(ids[0]!, 100n, 1000n, 0n, now, other(1)), pendingRequest: pendingRequest(now + 200_000), more: 1 };
  const over = { ...recordOf(ids[1]!, 100n, 1000n, 0n, now, other(2)), pendingRequest: pendingRequest(1) };
  const free = recordOf(ids[2]!, 100n, 1000n, 0n, now, other(3));
  for (const it of [holding, over, free]) writeFileSync(p.file(it.channelId), text(it));
  writeFileSync(p.file(ids[3]!), '{');
  // One that a program left, which would hold the start back.
  const lock = `${p.file(ids[0]!)}.lock`;
  writeFileSync(lock, '');
  utimesSync(lock, 1, 1);

  // The port is taken, so this one ends when it comes to open it, and the records are ready by then.
  const env = { ...ENV, CHARTER_CLAIM_ADDRESS: CLAIM, CHARTER_HOST_PORT: String(await freePort()), CHARTER_DATA_DIR: p.data };
  const { createServer } = await import('node:net');
  const taken = createServer().listen(Number(env.CHARTER_HOST_PORT), '127.0.0.1');
  await once(taken, 'listening');
  const ended = await startProgram(['run'], env).ended;
  taken.close();
  assert.equal(ended.status, 1, ended.error);
  const cleared = (it: object): string => {
    const { pendingRequest: _, onchainSyncedAt: __, ...rest } = it as Channel;
    return text(rest);
  };
  assert.equal(p.bytes(ids[0]!), cleared(holding));
  assert.equal(p.bytes(ids[1]!), cleared(over));
  assert.equal(p.bytes(ids[2]!), text(free), 'nothing was under way on this one');
  assert.equal(p.bytes(ids[3]!), '{');
  assert.equal(existsSync(lock), false);
  assert.match(ended.error, new RegExp(`removed an abandoned lock of channel ${ids[0]!.slice(0, 10)}\\n`));
  assert.match(ended.error, new RegExp(`can't read the record of channel ${ids[3]!.slice(0, 10)},`));

  // A lock that is not a minute old is somebody's: the host does not start over it, and opens no port.
  writeFileSync(p.file(ids[1]!), text(over));
  writeFileSync(`${p.file(ids[1]!)}.lock`, '');
  const refused = await startProgram(['run'], env).ended;
  assert.equal(refused.status, 1);
  assert.match(refused.error, /stayed locked/);
  assert.equal(p.bytes(ids[1]!), text(over));
});
