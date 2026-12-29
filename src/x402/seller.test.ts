import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Response } from 'express';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, numberToHex, parseAbi } from 'viem';
import { BASE_USDC, facilitatorOffersBatch, settleTxOf, usdcArrival } from './seller.js';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');
const res = (h: unknown) => ({ getHeader: () => h }) as unknown as Response;
const TX = '0x' + 'ab'.repeat(32);

test('settleTxOf returns the hash from a successful PAYMENT-RESPONSE', () => {
  assert.equal(settleTxOf(res(b64({ success: true, transaction: TX, network: 'eip155:8453' }))), TX);
});

test('settleTxOf ignores a failed or malformed response', () => {
  assert.equal(settleTxOf(res(b64({ success: false, transaction: TX }))), undefined);
  assert.equal(settleTxOf(res(b64({ success: true, transaction: '' }))), undefined);
  assert.equal(settleTxOf(res(b64({ success: true, transaction: '0x1234' }))), undefined);
  assert.equal(settleTxOf(res(b64({ success: true }))), undefined);
  assert.equal(settleTxOf(res('not base64!')), undefined);
  assert.equal(settleTxOf(res(['a'])), undefined);
  assert.equal(settleTxOf(res(undefined)), undefined);
});

test('facilitatorOffersBatch counts a facilitator that accepts then stalls as no, instead of hanging boot', async () => {
  // Accepts the connection and never answers: the unbounded await this replaces never settled.
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    assert.equal(await facilitatorOffersBatch(`http://127.0.0.1:${port}`, 'eip155:8453', 50), false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const USDC_ABI = parseAbi([
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
type Hex = `0x${string}`;
const hex = (c: string, bytes: number) => `0x${c.repeat(bytes)}` as Hex;
const PAYER = hex('a1', 20);
const OTHER = hex('b2', 20);
const DOOR = hex('d0', 20);
const NONCE = hex('07', 32);
const TX_1 = hex('11', 32);
const TX_2 = hex('22', 32);
interface Raw { address: Hex; topics: Hex[]; data: Hex }
const used = (from = PAYER, nonce = NONCE): Raw => ({ address: BASE_USDC, topics: encodeEventTopics({ abi: USDC_ABI, eventName: 'AuthorizationUsed', args: { authorizer: from, nonce } }) as Hex[], data: '0x' });
const canceled = (): Raw => ({ ...used(), topics: encodeEventTopics({ abi: USDC_ABI, eventName: 'AuthorizationCanceled', args: { authorizer: PAYER, nonce: NONCE } }) as Hex[] });
const moved = (o: { from?: Hex; to?: Hex; value?: bigint; address?: Hex } = {}): Raw => ({
  address: o.address ?? BASE_USDC,
  topics: encodeEventTopics({ abi: USDC_ABI, eventName: 'Transfer', args: { from: o.from ?? PAYER, to: o.to ?? DOOR } }) as Hex[],
  data: encodeAbiParameters([{ type: 'uint256' }], [o.value ?? 5000n]),
});

const LATEST = 10_000n;
interface Tx { hash: Hex; logs: Raw[]; block?: bigint }

/**
 * Base as a node answers for it, under a real viem client: `txs` mined at a block, their logs numbered through it, and
 * the nonce spent from block `since` on (left out: from the first block that has it in a log). `over` answers in the place of the node.
 */
function base(txs: Tx[], o: { since?: bigint; latest?: bigint; over?: (method: string, params: unknown[]) => unknown } = {}) {
  const latest = o.latest ?? LATEST;
  const spends = (l: Raw) => [used(), canceled()].some((x) => x.topics.every((y, i) => y === l.topics[i]));
  const since = o.since ?? txs.filter((t) => t.logs.some(spends)).map((t) => t.block ?? latest).sort((x, y) => Number(x - y))[0];
  const asked: string[] = [];
  const request = async ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    asked.push(method);
    const p = (params ?? []) as unknown[];
    const other = o.over?.(method, p);
    if (other !== undefined) return other;
    if (method === 'eth_blockNumber') return numberToHex(latest);
    if (method === 'eth_call') {
      const [call, block] = p as [{ to: Hex; data: Hex }, Hex];
      assert.equal(call.to, BASE_USDC);
      const { functionName, args } = decodeFunctionData({ abi: USDC_ABI, data: call.data });
      assert.equal(functionName, 'authorizationState');
      const mine = args[0].toLowerCase() === PAYER && args[1] === NONCE;
      return encodeAbiParameters([{ type: 'bool' }], [mine && since !== undefined && BigInt(block) >= since]);
    }
    if (method === 'eth_getBlockReceipts') {
      let n = 7;
      return txs.filter((t) => (t.block ?? latest) === BigInt(p[0] as Hex)).map((t) => ({
        transactionHash: t.hash,
        logs: t.logs.map((l) => ({ ...l, address: l.address.toLowerCase(), logIndex: numberToHex(n++), transactionHash: t.hash })),
      }));
    }
    throw new Error(`${method} refused`);
  };
  return { client: createPublicClient({ transport: custom({ request }, { retryCount: 0 }) }), asked };
}
const read = (...a: Parameters<typeof base>) => usdcArrival(base(...a).client, DOOR)(PAYER, NONCE, 5000n);
const PAID: Raw[] = [used(), moved()];

test('usdcArrival: the nonce used and the exact transfer to payTo directly after it is arrived, with its tx', async () => {
  assert.deepEqual(await read([{ hash: TX_1, logs: PAID }]), { state: 'arrived', tx: TX_1 });
  assert.deepEqual(await read([{ hash: TX_2, logs: [moved({ from: OTHER })] }, { hash: TX_1, logs: [used(OTHER), moved({ from: OTHER }), ...PAID, moved({ to: OTHER })] }]), { state: 'arrived', tx: TX_1 }, 'among other payments');
});

test('usdcArrival: the block is found wherever it is in the last 600, and eth_getLogs is never asked', async () => {
  for (const block of [LATEST - 599n, LATEST - 598n, LATEST - 301n, LATEST - 300n, LATEST - 299n, LATEST - 77n, LATEST - 1n, LATEST]) {
    const { client, asked } = base([{ hash: TX_1, logs: PAID, block }]);
    assert.deepEqual(await usdcArrival(client, DOOR)(PAYER, NONCE, 5000n), { state: 'arrived', tx: TX_1 }, String(block));
    assert.deepEqual([...new Set(asked)], ['eth_blockNumber', 'eth_call', 'eth_getBlockReceipts']);
    assert.ok(asked.length <= 14, `${asked.length} calls`);
  }
  assert.deepEqual(await read([{ hash: TX_1, logs: PAID, block: 3n }], { latest: 10n }), { state: 'arrived', tx: TX_1 }, 'a chain of fewer blocks');
});

test('usdcArrival: a nonce used or cancelled in any other way is gone', async () => {
  for (const [what, txs] of [
    ['cancelled', [{ hash: TX_1, logs: [canceled()] }]],
    ['cancelled, beside a transfer', [{ hash: TX_1, logs: [canceled(), moved()] }]],
    ['to another address', [{ hash: TX_1, logs: [used(), moved({ to: OTHER })] }]],
    ['of another value', [{ hash: TX_1, logs: [used(), moved({ value: 4999n })] }]],
    ['by another payer', [{ hash: TX_1, logs: [used(), moved({ from: OTHER })] }]],
    ['of another token', [{ hash: TX_1, logs: [used(), moved({ address: OTHER })] }]],
    ['with no transfer', [{ hash: TX_1, logs: [used()] }]],
    ['not directly after', [{ hash: TX_1, logs: [used(), moved({ to: OTHER }), moved()] }]],
    ['directly before', [{ hash: TX_1, logs: [moved(), used()] }]],
    ['in another transaction', [{ hash: TX_1, logs: [used()] }, { hash: TX_2, logs: [moved()] }]],
  ] as Array<[string, Tx[]]>) {
    assert.deepEqual(await read(txs), { state: 'gone' }, what);
  }
  const before = base([{ hash: TX_1, logs: PAID, block: LATEST - 600n }]);
  assert.deepEqual(await usdcArrival(before.client, DOOR)(PAYER, NONCE, 5000n), { state: 'gone' }, 'used already 600 blocks before');
  assert.ok(!before.asked.includes('eth_getBlockReceipts'));
});

test('usdcArrival: an unused nonce is none, after one state read', async () => {
  const { client, asked } = base([{ hash: TX_1, logs: [used(PAYER, hex('08', 32)), moved(), used(OTHER), moved({ from: OTHER })] }]);
  assert.deepEqual(await usdcArrival(client, DOOR)(PAYER, NONCE, 5000n), { state: 'none' }, 'whatever else the payer and others paid');
  assert.deepEqual(asked, ['eth_blockNumber', 'eth_call']);
});

test('usdcArrival: a read that fails, is empty, or lacks the log its state promises, rejects', async () => {
  const txs = [{ hash: TX_1, logs: PAID, block: LATEST - 40n }];
  for (const method of ['eth_blockNumber', 'eth_call', 'eth_getBlockReceipts']) {
    await assert.rejects(read(txs, { over: (m) => { if (m === method) throw new Error('refused'); } }), method);
    await assert.rejects(read(txs, { over: (m) => (m === method ? null : undefined) }), `${method} null`);
  }
  let calls = 0;
  await assert.rejects(read(txs, { over: (m) => { if (m === 'eth_call' && ++calls === 5) throw new Error('header not found'); } }), 'a node behind, half way');
  await assert.rejects(read(txs, { over: (m) => (m === 'eth_call' ? '0x' : undefined) }), 'no contract there');
  await assert.rejects(read([], { since: LATEST - 40n }), 'a block without the log');
  await assert.rejects(read(txs, { over: (m) => (m === 'eth_getBlockReceipts' ? [null] : undefined) }), 'a receipt that is none');
});
