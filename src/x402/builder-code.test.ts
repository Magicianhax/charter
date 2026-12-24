// Charter's Base Builder Code on the transactions the door and the biller send, and on the renter's payment.
// The RPC is a stub in this file: it keeps the signed transaction, and the test decodes the calldata Base would get.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { decodeFunctionData, erc20Abi, keccak256, parseTransaction, toFunctionSelector, type Hex, type TransactionSerialized } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { baseChain } from '../allow/chain.js';
import { baseChannelChain } from '../door/channel-chain.js';
import { baseReferralSend } from '../door/referral-payouts.js';
import { baseUsdcWallet } from '../door/sweep.js';
import { BUILDER_CODE, BUILDER_CODE_SUFFIX, withBuilderCode } from './builder-code.js';
import { BASE_USDC } from './seller.js';

const TO = '0x00000000000000000000000000000000000000aa' as const;
const KEY = generatePrivateKey();

/** A JSON-RPC node that accepts one transaction at a time and answers that it succeeded. */
async function rpc(): Promise<{ url: string; sent: Hex[]; close: () => void }> {
  const sent: Hex[] = [];
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'eth_chainId': return '0x2105';
      case 'eth_getTransactionCount': return '0x0';
      case 'eth_estimateGas': return '0x186a0';
      case 'eth_gasPrice':
      case 'eth_maxPriorityFeePerGas': return '0x1';
      case 'eth_blockNumber': return '0x1';
      case 'eth_call': return `0x${'0'.repeat(63)}1`;
      case 'eth_getBlockByNumber': return { number: '0x1', baseFeePerGas: '0x1', timestamp: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', transactions: [] };
      case 'eth_sendRawTransaction': sent.push(params[0] as Hex); return keccak256(params[0] as Hex);
      case 'eth_getTransactionReceipt': return {
        transactionHash: params[0], status: '0x1', blockNumber: '0x1', blockHash: `0x${'1'.repeat(64)}`, transactionIndex: '0x0', from: TO, to: TO,
        cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', contractAddress: null, logs: [], logsBloom: `0x${'0'.repeat(512)}`, type: '0x2',
      };
      default: return null;
    }
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { id: number; method: string; params?: unknown[] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: answer(body.method, body.params ?? []) }));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent, close: () => { server.closeAllConnections(); server.close(); } };
}

const calldata = (raw: Hex): Hex => parseTransaction(raw as TransactionSerialized).data!;
const times = (data: Hex): number => data.split(BUILDER_CODE_SUFFIX.slice(2)).length - 1;

test('the suffix is the ERC-8021 one Base issues for this code', () => {
  assert.equal(BUILDER_CODE, 'bc_v9i1kzti');
  // Attribution.toDataSuffix({ codes: ['bc_v9i1kzti'] }) of ox/erc8021 0.14.56: the code, its length, schema 0, the marker.
  assert.equal(BUILDER_CODE_SUFFIX, '0x62635f763969316b7a74690b0080218021802180218021802180218021');
  assert.equal(withBuilderCode('0x1234'), `0x1234${BUILDER_CODE_SUFFIX.slice(2)}`);
});

for (const [name, send] of [
  ['the daily sweep', (url: string) => baseUsdcWallet(url, KEY).transfer(TO, 25n)],
  ['a referral payout', async (url: string) => assert.equal((await baseReferralSend(url, KEY)(TO, 25n)).status, 'sent')],
  ["the biller's refund", (url: string) => baseChain({ key: KEY, rpcUrl: url }).refund(TO, 25n)],
] as const) {
  test(`${name} carries the code once, and is still the same transfer`, async () => {
    const node = await rpc();
    try {
      await send(node.url);
      assert.equal(node.sent.length, 1);
      const data = calldata(node.sent[0]!);
      assert.ok(data.endsWith(BUILDER_CODE_SUFFIX.slice(2)));
      assert.equal(times(data), 1);
      const call = decodeFunctionData({ abi: erc20Abi, data });
      assert.equal(call.functionName, 'transfer');
      assert.deepEqual([String(call.args![0]).toLowerCase(), call.args![1]], [TO, 25n]);
      assert.equal(parseTransaction(node.sent[0] as TransactionSerialized).to?.toLowerCase(), BASE_USDC.toLowerCase());
    } finally {
      node.close();
    }
  });
}

test("the door's channel withdrawals carry the code once", async () => {
  const node = await rpc();
  try {
    const me = privateKeyToAccount(KEY).address;
    const c = {
      channelId: `0x${'2'.repeat(64)}` as Hex,
      config: { payer: me, payerAuthorizer: me, receiver: TO, receiverAuthorizer: TO, token: BASE_USDC, withdrawDelay: 3600, salt: `0x${'3'.repeat(64)}` as Hex },
    };
    const chain = baseChannelChain(node.url, KEY);
    await chain.initiateWithdraw(c, 25n);
    await chain.finalizeWithdraw(c);
    const tuple = '(address,address,address,address,address,uint40,bytes32)';
    assert.deepEqual(node.sent.map((r) => calldata(r).slice(0, 10)), [toFunctionSelector(`initiateWithdraw(${tuple},uint128)`), toFunctionSelector(`finalizeWithdraw(${tuple})`)]);
    for (const raw of node.sent) {
      assert.ok(calldata(raw).endsWith(BUILDER_CODE_SUFFIX.slice(2)));
      assert.equal(times(calldata(raw)), 1);
    }
  } finally {
    node.close();
  }
});
