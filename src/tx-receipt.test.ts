import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { NotSent, receiptOrNotSent } from './allow/chain.js';
import { receiptSucceeded } from './tx-receipt.js';

const TX = ('0x' + '12'.repeat(32)) as `0x${string}`;
const OTHER = ('0x' + '34'.repeat(32)) as `0x${string}`;

test('receiptSucceeded: our own success is true, our own revert is false', () => {
  assert.equal(receiptSucceeded(TX, { transactionHash: TX, status: 'success' }), true);
  assert.equal(receiptSucceeded(TX, { transactionHash: TX, status: 'reverted' }), false);
});

test('receiptSucceeded: a replacement receipt throws, whatever its status', () => {
  for (const status of ['success', 'reverted'] as const) {
    assert.throws(() => receiptSucceeded(TX, { transactionHash: OTHER, status }), /replaced by/);
  }
});

test('receiptSucceeded: hash comparison is case-insensitive', () => {
  const upper = ('0x' + 'AB'.repeat(32)) as `0x${string}`;
  const lower = upper.toLowerCase() as `0x${string}`;
  assert.equal(receiptSucceeded(upper, { transactionHash: lower, status: 'success' }), true);
  assert.equal(receiptSucceeded(lower, { transactionHash: upper, status: 'reverted' }), false);
});

test('receiptSucceeded: the replacement error carries the replacement status', () => {
  assert.throws(() => receiptSucceeded(TX, { transactionHash: OTHER, status: 'success' }), /replaced by .*\(replacement success\)/);
  assert.throws(() => receiptSucceeded(TX, { transactionHash: OTHER, status: 'reverted' }), /replaced by .*\(replacement reverted\)/);
});

test('receiptOrNotSent (allow/chain seam): replacement is never NotSent, own revert is', () => {
  for (const status of ['success', 'reverted'] as const) {
    assert.throws(
      () => receiptOrNotSent(TX, { transactionHash: OTHER, status }),
      (e: unknown) => e instanceof Error && !(e instanceof NotSent) && /replaced by/.test(e.message),
    );
  }
  assert.throws(() => receiptOrNotSent(TX, { transactionHash: TX, status: 'reverted' }), NotSent);
  receiptOrNotSent(TX, { transactionHash: TX, status: 'success' });
});

test('pin: every waitForTransactionReceipt in src/ goes through receiptSucceeded', () => {
  const srcDir = fileURLToPath(new URL('.', import.meta.url));
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && entry.name !== 'tx-receipt.ts') {
        const text = readFileSync(path, 'utf8');
        if (text.includes('.waitForTransactionReceipt(') && !text.includes('receiptSucceeded')) offenders.push(path);
      }
    }
  };
  walk(srcDir);
  assert.deepEqual(offenders, []);
});
