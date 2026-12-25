import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PaymentRequirements } from '@x402/core/types';
import { getAddress, type Hex } from 'viem';
import { doorPayer } from '../door/host-http.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import type { Offer } from '../types.js';
import { askHost } from './ask.js';
import { CLAIM, CONFIG, STRANGER, WRONG, headerOf, idOf, library, payment, recordOf, signVoucher, termsOf, type Compared, type Config, type Sent } from './payments.js';
import { DOOR } from './programs.js';

const skip = coreRunsHere();
const MANY = 100_000;
const NOW = 1_766_500_000_000;

/** What `charter-host ask` answers, as JSON, or the name of its refusal after a `!`. */
async function answers(op: string, questions: unknown[]): Promise<unknown[]> {
  const got = await askHost(questions.map((q) => ({ op, bytes: Buffer.from(typeof q === 'string' ? q : JSON.stringify(q)) })));
  return got.map((a) => (a.ok ? (JSON.parse(a.bytes.toString()) as unknown) : `!${a.bytes.toString()}`));
}
const one = async (op: string, question: unknown): Promise<unknown> => (await answers(op, [question]))[0];
const judge = (price: bigint, header: string, record: unknown = null, seen: unknown = null, now = NOW): Promise<unknown> => one('J', [termsOf(price), record, seen, now, header]);

test('the rule: one price over the old total, as it is signed, within the balance, over what is collected', { skip }, async () => {
  const below = seeded(20261223);
  const top = 2n ** 64n - 1n;
  const near = (n: bigint): bigint => { const it = n + BigInt(below(3) - 1); return it < 0n ? 0n : it > top ? top : it; };
  const questions = Array.from({ length: 20_000 }, () => {
    const old = [0n, BigInt(below(50)), top - BigInt(below(50)), BigInt(below(2 ** 31)) << 31n][below(4)]!;
    const price = below(5) === 0 ? BigInt(below(60)) : BigInt(1 + below(20_000));
    const signed = below(2) === 0 && old + price <= top ? old + price : near(old + price > top ? (old + price) & top : old + price);
    return [old, price, signed, below(2) ? top : near(signed), below(2) ? 0n : near(signed)] as const;
  });
  const got = await answers('g', questions.map((q) => q.map(String)));
  const counts: Record<string, number> = {};
  questions.forEach(([old, price, signed, balance, claimed], i) => {
    const expected = signed !== old + price ? '!amount' : signed > balance ? '!balance' : signed <= claimed ? '!claimed' : signed.toString();
    assert.equal(got[i], expected, questions[i]!.join(' '));
    const kind = expected.startsWith('!') ? expected : 'yes';
    counts[kind] = (counts[kind] ?? 0) + 1;
  });
  assert.ok(['yes', '!amount', '!balance', '!claimed'].every((k) => counts[k]! > 500), JSON.stringify(counts));
});

test('channel ids and who signed a voucher: 3,000 random channels, as the library and viem say', { skip }, async () => {
  const below = seeded(20261224);
  const hex = (bytes: number): Hex => `0x${Array.from({ length: bytes }, () => below(256).toString(16).padStart(2, '0')).join('')}`;
  const configs: Config[] = Array.from({ length: 3_000 }, () => ({
    payer: hex(20), payerAuthorizer: hex(20), receiver: hex(20), receiverAuthorizer: hex(20), token: hex(20),
    withdrawDelay: below(4) === 0 ? 2 ** 40 - 1 - below(9) : below(2 ** 31), salt: hex(32),
  }));
  const ids = configs.map((c) => idOf(c));
  assert.deepEqual(await answers('c', configs), ids);
  const totals = ids.map((_, i) => (i % 5 === 0 ? 2n ** 64n - 1n - BigInt(below(9)) : BigInt(below(2 ** 31)) * BigInt(below(2 ** 31))));
  const signatures = await Promise.all(ids.map((id, i) => signVoucher(i % 2 ? DOOR : STRANGER, id, totals[i]!)));
  const got = await answers('v', ids.map((id, i) => [id, totals[i]!.toString(), signatures[i]]));
  got.forEach((who, i) => assert.equal(who, (i % 2 ? DOOR : STRANGER).address.toLowerCase(), `voucher ${i}`));
});

test('100,000 random payments: whatever Rattle charges the library charges the same, and each kind of wrong one is refused', { skip }, async (t) => {
  // The library takes milliseconds for each, so four processes share them.
  const program = fileURLToPath(new URL('./payments.ts', import.meta.url));
  const parts = await Promise.all([1, 2, 3, 4].map((seed) => new Promise<Compared>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', program, String(seed), String(MANY / 4)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let text = '';
    child.stdout.on('data', (part: Buffer) => { text += part.toString(); });
    child.on('error', reject);
    child.on('close', (status) => (status === 0 ? resolve(JSON.parse(text) as Compared) : reject(new Error(`a part ended with ${status}`))));
  })));
  assert.deepEqual(parts.flatMap((p) => p.faults), []);
  const sum = (of: 'accepted' | 'refused' | 'stricter' | 'reasons'): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const p of parts) for (const [k, n] of Object.entries(p[of])) out[k] = (out[k] ?? 0) + n;
    return out;
  };
  const [accepted, refused, stricter, reasons] = [sum('accepted'), sum('refused'), sum('stricter'), sum('reasons')];
  t.diagnostic(JSON.stringify({ accepted, refused, stricter, reasons }));
  const total = (it: Record<string, number>): number => Object.values(it).reduce((a, b) => a + b, 0);
  assert.equal(total(accepted) + total(refused) + total(stricter), MANY);
  for (const kind of ['voucher', 'deposit']) {
    for (const record of ['fresh', 'stale', 'never synced', 'none']) assert.ok(accepted[`${kind}, ${record}`]! > 1_000, `${kind}, ${record}`);
  }
  for (const wrong of Object.keys(WRONG)) assert.ok((refused[wrong] ?? 0) + (stricter[wrong] ?? 0) > 1_000, wrong);
  for (const reason of ['terms', 'channel', 'amount', 'receiver', 'claimer', 'token', 'delay', 'payer', 'signature', 'balance', 'claimed', 'facilitator']) assert.ok(reasons[reason]! > 100, reason);
});

test('no record: the earlier total is the voucher\'s less the price, and the facilitator is to be asked; charged once, the same voucher is refused', { skip }, async () => {
  const theirs = await library();
  const wanted = await theirs.requirements(7000n);
  const header = headerOf(await payment(wanted, 50_000n));
  assert.equal(await judge(7000n, header), 'ask');
  const seen = { balance: '50000', totalClaimed: '43000', withdrawRequestedAt: 0, refundNonce: 0 };
  assert.equal(await judge(7000n, header, null, seen), '50000');
  assert.equal(await judge(7000n, header, null, { ...seen, balance: '49999' }), '!balance');
  assert.equal(await judge(7000n, header, null, { ...seen, totalClaimed: '50000' }), '!claimed');
  const id = idOf(CONFIG);
  const charged = recordOf(id, 50_000n, 100_000n, 0n, NOW);
  assert.equal(await judge(7000n, header, charged), '!amount');
  assert.equal(await judge(7000n, header, charged, seen), '!amount', 'whatever the facilitator says');
  // A voucher under one price: there is no earlier total.
  assert.equal(await judge(7000n, headerOf(await payment(wanted, 6999n))), '!amount');
  assert.equal(await judge(7000n, headerOf(await payment(wanted, 7000n))), 'ask');
});

test('the facilitator is asked by the library\'s rule: numbers over 5 minutes old, and each deposit', { skip }, async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const theirs = await library();
  const wanted = await theirs.requirements(10n);
  const id = idOf(CONFIG);
  for (const [age, asks] of [[0, false], [299_999, false], [300_000, false], [300_001, true], [-1, false], [-1_000_000_000, false], [undefined, true]] as const) {
    const record = recordOf(id, 100n, 1000n, 0n, age === undefined ? undefined : NOW - age);
    for (const deposit of [undefined, 5n]) {
      const header = headerOf(await payment(wanted, 110n, deposit));
      theirs.chain.set(id, { balance: 1000n, claimed: 0n });
      await theirs.storage.updateChannel(id, () => record);
      const said = await theirs.take(header, 10n);
      assert.deepEqual({ total: said.total, asked: said.asked }, { total: 110n, asked: asks || deposit !== undefined }, `${age}`);
      assert.equal(await judge(10n, header, record), said.asked ? 'ask' : '110', `${age} ${deposit}`);
    }
  }
});

test('what this host asks for is what the library asks for, byte for byte', { skip }, async () => {
  const theirs = await library();
  for (const price of [1n, 11_000n, 999_999n, 1_000_000n, 123_456_789n]) assert.equal(JSON.stringify(await one('A', termsOf(price))), JSON.stringify(await theirs.requirements(price)));
  // The claim address with its checksum, however it was written.
  const below = seeded(20261225);
  const claims = Array.from({ length: 300 }, () => `0x${Array.from({ length: 40 }, () => below(16).toString(16)).join('')}`);
  const got = (await answers('A', claims.map((c) => [DOOR.address, CONFIG.receiver, c, '1']))) as PaymentRequirements[];
  got.forEach((it, i) => assert.equal(it.extra!.receiverAuthorizer, getAddress(claims[i]!)));
  // The price times ten is over 64 bits.
  assert.equal(((await one('A', termsOf(2n ** 64n - 1n))) as PaymentRequirements).extra!.minDeposit, '184467440737095516150');
  assert.equal(await one('A', termsOf(0n)), '!None', 'a price of nothing');
});

test('the door\'s own payments are read, and pay: a deposit first, and then vouchers', { skip }, async () => {
  const theirs = await library();
  const wanted = await theirs.requirements(7000n);
  const headers: string[] = [];
  let charged = 0n;
  // As a host answers: 402 with what it asks for, and then the settlement.
  const server = createServer((req, res) => {
    const header = req.headers['payment-signature'];
    if (typeof header !== 'string') {
      res.writeHead(402, { 'payment-required': headerOf({ x402Version: 2, error: 'Payment required', resource: { url: 'https://a.example/t', description: 'd', mimeType: 'm' }, accepts: [wanted] }) });
      return void res.end('{}');
    }
    headers.push(header);
    charged += 7000n;
    const channelState = { channelId: (JSON.parse(Buffer.from(header, 'base64').toString()) as Sent).payload.voucher.channelId, balance: '500000', totalClaimed: '0', withdrawRequestedAt: 0, refundNonce: '0', chargedCumulativeAmount: charged.toString() };
    res.writeHead(200, { 'payment-response': headerOf({ success: true, transaction: '', network: wanted.network, payer: DOOR.address, extra: { channelState, chargedAmount: '7000' } }) });
    res.end('{}');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const channelDir = mkdtempSync(join(tmpdir(), 'door-pays-'));
  try {
    const payer = doorPayer({ key: `0x${'11'.repeat(32)}`, channelDir, depositFor: () => 500_000n, atRisk: () => 0n });
    const pay = payer.paidFetch({ hostId: 'ab'.repeat(32), payTo: wanted.payTo } as Offer, 7000n);
    for (let i = 0; i < 3; i++) assert.equal((await pay(`http://127.0.0.1:${(server.address() as AddressInfo).port}/t`, { method: 'POST', body: '{}' })).status, 200);
  } finally {
    server.close();
    rmSync(channelDir, { recursive: true, force: true });
  }
  const read = (await answers('p', headers)) as Array<{ deposit?: string; signed: string; channelId: string }>;
  assert.deepEqual(read.map((r) => [r.deposit, r.signed]), [['500000', '7000'], [undefined, '14000'], [undefined, '21000']]);
  const record = (n: bigint) => ({ ...recordOf(read[0]!.channelId, n, 500_000n, 0n, NOW) });
  assert.equal(await judge(7000n, headers[0]!), 'ask');
  assert.equal(await judge(7000n, headers[0]!, null, { balance: '0', totalClaimed: '0', withdrawRequestedAt: 0, refundNonce: 0 }), '7000', 'the deposit is not on the chain yet');
  assert.equal(await judge(7000n, headers[1]!, record(7000n)), '14000');
  assert.equal(await judge(7000n, headers[2]!, record(14_000n)), '21000');
});

type Change = (sent: Sent & Record<string, unknown>, sign: (max: bigint, id?: string) => Promise<Hex>) => string | void | Promise<string | void>;
const cut = (text: string, from: string, to: string): string => { assert.equal(text.split(from).length, 2, from); return text.replace(from, to); };
const b64 = (text: string | Buffer): string => Buffer.from(text).toString('base64');

/** Payments that the library takes and Rattle refuses, each with Rattle's reason. rattle/README.md has the same list. */
const DIFFERENT: Record<string, [Change, string]> = {
  'a total in hex': [(s) => { s.payload.voucher.maxClaimableAmount = '0x3e8'; }, '!None'],
  'a total with a zero before it': [(s) => { s.payload.voucher.maxClaimableAmount = '01000'; }, '!None'],
  'a total with a space': [(s) => { s.payload.voucher.maxClaimableAmount = ' 1000'; }, '!None'],
  'a total that is a number': [(s) => { s.payload.voucher.maxClaimableAmount = 1000 as never; }, '!None'],
  'a total over 64 bits': [async (s, sign) => { s.payload.voucher.maxClaimableAmount = (2n ** 64n).toString(); s.payload.voucher.signature = await sign(2n ** 64n); }, '!None'],
  'a channel id in capitals': [(s) => { s.payload.voucher.channelId = `0x${s.payload.voucher.channelId.slice(2).toUpperCase()}`; }, '!None'],
  'a salt in capitals': [async (s, sign) => {
    s.payload.channelConfig = { ...CONFIG, salt: `0x${'AB'.repeat(32)}` };
    s.payload.voucher.channelId = idOf(s.payload.channelConfig);
    s.payload.voucher.signature = await sign(1000n, s.payload.voucher.channelId);
  }, '!None'],
  'a delay as 3600.0': [(s) => b64(cut(JSON.stringify(s), '"withdrawDelay":3600,"salt"', '"withdrawDelay":3600.0,"salt"')), '!None'],
  'a member more in the payload': [(s) => { (s.payload as unknown as Record<string, unknown>).more = 1; }, '!None'],
  'an authorization beside a voucher': [(s) => { (s.payload as unknown as Record<string, unknown>).authorization = {}; }, '!None'],
  'a member more in the voucher': [(s) => { (s.payload.voucher as Record<string, unknown>).more = 1; }, '!None'],
  'a member more in the settings': [(s) => { s.payload.channelConfig = { ...CONFIG, more: 1 } as Config; }, '!None'],
  'a member more beside the payload': [(s) => { s.more = 1; }, '!None'],
  'a member twice': [(s) => b64(cut(JSON.stringify(s), '"type":"voucher"', '"type":"refund","type":"voucher"')), '!None'],
  'a member twice in what is accepted': [(s) => b64(cut(JSON.stringify(s), '"payTo":', '"payTo":"0x","payTo":')), '!None'],
  'a member twice in its extra': [(s) => b64(cut(JSON.stringify(s), '"minDeposit":', '"minDeposit":"1","minDeposit":')), '!None'],
  'a member twice in the resource': [(s) => { s.resource = { url: 'a' }; return b64(cut(JSON.stringify(s), '"url":', '"url":"b","url":')); }, '!None'],
  'an extension': [(s) => { s.extensions = { more: {} }; }, '!None'],
  'version 1': [(s) => { s.x402Version = 1; }, '!None'],
  'base64 with no padding': [(s) => { s.resource = ''; let h = headerOf(s); while (!h.endsWith('=')) { s.resource += 'a'; h = headerOf(s); } return h.replaceAll('=', ''); }, '!None'],
  'bytes that are not UTF-8': [(s) => { s.resource = '~'; const bytes = Buffer.from(JSON.stringify(s)); bytes[bytes.indexOf('~')] = 0xff; return b64(bytes); }, '!None'],
  'a signature in capitals': [(s) => { s.payload.voucher.signature = `0x${s.payload.voucher.signature.slice(2).toUpperCase()}`; }, '!signature'],
  'a signature with v as 0 or 1': [(s) => { const it = s.payload.voucher.signature; s.payload.voucher.signature = `${it.slice(0, -2)}${it.endsWith('1b') ? '00' : '01'}`; }, '!signature'],
  'the other s of a signature': [(s) => {
    const it = s.payload.voucher.signature;
    const other = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n - BigInt(`0x${it.slice(66, 130)}`);
    s.payload.voucher.signature = `${it.slice(0, 66)}${other.toString(16).padStart(64, '0')}${it.endsWith('1b') ? '1c' : '1b'}`;
  }, '!signature'],
};

async function changed(wanted: PaymentRequirements, change: Change, deposit?: bigint): Promise<string> {
  const sent = structuredClone(await payment(wanted, 1000n, deposit)) as Sent & Record<string, unknown>;
  const made = await change(sent, (max, id = idOf(CONFIG)) => signVoucher(DOOR, id, max));
  return typeof made === 'string' ? made : headerOf(sent);
}

test('what only Rattle refuses', { skip }, async (t) => {
  for (const [name, [change, reason]] of Object.entries(DIFFERENT)) {
    await t.test(name, async () => {
      const theirs = await library();
      theirs.chain.set(idOf(CONFIG), { balance: 2n ** 65n, claimed: 0n });
      theirs.chain.set(idOf({ ...CONFIG, salt: `0x${'ab'.repeat(32)}` }), { balance: 2000n, claimed: 0n });
      const header = await changed(await theirs.requirements(10n), change);
      const said = await theirs.take(header, 10n);
      assert.ok(said.total !== undefined, `the library: ${said.why}`);
      assert.equal(await judge(10n, header), reason);
    });
  }
});

test('what is no voucher and no deposit of the door is not read', { skip }, async () => {
  const theirs = await library();
  const wanted = await theirs.requirements(10n);
  const inside = (s: Sent): Record<string, unknown> => s.payload.deposit!.authorization as unknown as Record<string, unknown>;
  const erc3009 = (s: Sent): Record<string, unknown> => inside(s).erc3009Authorization as Record<string, unknown>;
  const changes: Array<[string, Change, bigint?]> = [
    ['a refund', (s) => { s.payload.type = 'refund'; }],
    ['a claim', (s) => { s.payload.type = 'claim'; }],
    ['no type', (s) => { delete (s.payload as Partial<Sent['payload']>).type; }],
    ['no voucher', (s) => { delete (s.payload as Partial<Sent['payload']>).voucher; }],
    ['no settings', (s) => { delete (s.payload as Partial<Sent['payload']>).channelConfig; }],
    ['no terms', (s) => { delete (s as Partial<Sent>).accepted; }],
    ['a deposit in a voucher', (s) => { s.payload.type = 'voucher'; }, 500n],
    ['no deposit in a deposit', (s) => { s.payload.type = 'deposit'; }],
    ['a Permit2 deposit', (s) => { s.payload.deposit!.authorization = { permit2Authorization: {} } as never; }, 500n],
    ['both kinds of authorization', (s) => { inside(s).permit2Authorization = {}; }, 500n],
    ['a deposit with 16 digits of seconds', (s) => { erc3009(s).validBefore = '1'.repeat(16); }, 500n],
    ['a deposit with a longer signature', (s) => { erc3009(s).signature = `${String(erc3009(s).signature)}00`; }, 500n],
    ['a negative total', (s) => { s.payload.voucher.maxClaimableAmount = '-1000'; }],
    ['a total with an exponent', (s) => { s.payload.voucher.maxClaimableAmount = '1e3'; }],
    ['an empty total', (s) => { s.payload.voucher.maxClaimableAmount = ''; }],
    ['a deposit over 64 bits', (s) => { s.payload.deposit!.amount = (2n ** 64n).toString(); }, 500n],
    ['an id that is a path', (s) => { s.payload.voucher.channelId = '../../leases'; }],
    ['an id with a path at its end', (s) => { s.payload.voucher.channelId = `${s.payload.voucher.channelId.slice(0, 60)}/../..`; }],
    ['an address in the wrong capitals', (s) => { s.payload.channelConfig = { ...CONFIG, payer: `0x${CONFIG.payer.slice(2).toUpperCase()}` }; }],
    ['a delay over 40 bits', (s) => { s.payload.channelConfig = { ...CONFIG, withdrawDelay: 2 ** 40 }; }],
    ['a delay under zero', (s) => { s.payload.channelConfig = { ...CONFIG, withdrawDelay: -1 }; }],
    ['nothing', () => ''],
    ['an array', () => b64('[]')],
    ['no JSON', () => b64('{')],
    ['no base64', () => '{}'],
    ['a longer header than a head may be', (s) => { s.resource = 'a'.repeat(16_384); }],
  ];
  const headers = await Promise.all(changes.map(([, change, deposit]) => changed(wanted, change, deposit)));
  const got = await answers('p', headers);
  changes.forEach(([name], i) => assert.equal(got[i], '!None', name));
  // And with nothing changed both are read.
  for (const deposit of [undefined, 500n]) assert.notEqual(await one('p', await changed(wanted, () => {}, deposit)), '!None');
});

test('the terms have to be the same: each member that the payment accepts, and no other', { skip }, async () => {
  const theirs = await library();
  const wanted = await theirs.requirements(10n);
  theirs.chain.set(idOf(CONFIG), { balance: 2000n, claimed: 0n });
  const accepts = async (change: (it: Record<string, unknown> & { extra: Record<string, unknown> }) => void): Promise<[unknown, bigint | undefined]> => {
    const header = await changed(wanted, (s) => change(s.accepted as never));
    await theirs.storage.updateChannel(idOf(CONFIG), () => undefined);
    return [await judge(10n, header), (await theirs.take(header, 10n)).total];
  };
  for (const name of Object.keys(wanted)) assert.deepEqual(await accepts((it) => { delete it[name]; }), ['!terms', undefined], name);
  for (const name of Object.keys(wanted.extra!)) assert.deepEqual(await accepts((it) => { delete it.extra[name]; }), ['!terms', undefined], name);
  assert.deepEqual(await accepts((it) => { it.more = 1; }), ['!terms', undefined]);
  assert.deepEqual(await accepts((it) => { it.scheme = 'exact'; }), ['!terms', undefined]);
  assert.deepEqual(await accepts((it) => { it.amount = 10; }), ['!terms', undefined]);
  assert.deepEqual(await accepts((it) => { it.asset = String(it.asset).toLowerCase(); }), ['!terms', undefined]);
  assert.deepEqual(await accepts((it) => { it.extra.more = 1; }), ['ask', 1000n], 'what a client adds to extra is passed over');
  assert.equal(CLAIM, wanted.extra!.receiverAuthorizer);
});
