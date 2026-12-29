import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BEFORE_YOU_START, clampAllowance, errorWords, formatUsdc, hoursFor, stateWords, stopWords } from './allow-copy.js';

test('formatUsdc is exact decimal, no dollar sign', () => {
  assert.equal(formatUsdc(5208000n), '5.208');
  assert.equal(formatUsdc(168000n), '0.168');
  assert.equal(formatUsdc(5000000n), '5');
  assert.equal(formatUsdc(1n), '0.000001');
});

test('hoursFor counts whole hours the allowance buys', () => {
  assert.equal(hoursFor(5208000n, 7000n), 744);
  assert.equal(hoursFor(5000000n, 7000n), 714);
  assert.equal(hoursFor(1n, 0n), 0);
});

test('clampAllowance refuses outside the range and names the bound', () => {
  // The minimum is 720 ticks (30 days of the home) at 7000: 5.04 USDC.
  const low = clampAllowance('5.039999', 5040000n, 5208000n);
  assert.equal(typeof low, 'string');
  assert.match(low as string, /5\.04 USDC \(30 days of the home\)/);
  const high = clampAllowance('9', 5040000n, 5208000n);
  assert.match(high as string, /5\.208/);
  assert.equal(clampAllowance('5.1', 5040000n, 5208000n), 5100000n);
  assert.equal(clampAllowance(' 5.208 ', 5040000n, 5208000n), 5208000n);
  assert.equal(clampAllowance('5.04', 5040000n, 5208000n), 5040000n);
});

test('clampAllowance rejects non-numbers and too many decimals', () => {
  for (const s of ['', 'abc', '-1', '1e3', '1.2345678', '1,5']) assert.equal(typeof clampAllowance(s, 5040000n, 5208000n), 'string', s);
});

test('BEFORE_YOU_START names the email, the pop-up and one signature', () => {
  assert.match(BEFORE_YOU_START, /email/);
  assert.match(BEFORE_YOU_START, /pop-up/);
  assert.match(BEFORE_YOU_START, /one signature/);
});

test('stopWords names the Base Account cancel only once it is tested', () => {
  assert.doesNotMatch(stopWords(false), /Base Account|cancel/i);
  assert.match(stopWords(false), /ask the agent to stop it, or contact the operator/);
  assert.match(stopWords(true), /Base Account/);
});

test('the page passes a start an hour back and gates its cancel words', () => {
  const src = readFileSync(new URL('./allow.ts', import.meta.url), 'utf8');
  assert.match(src, /start: new Date\(Date\.now\(\) - START_BACK_MS\)/);
  assert.match(src, /START_BACK_MS = 3_600_000/);
  assert.match(src, /stopWords\(CANCEL_TESTED\)/);
  assert.doesNotMatch(src, /and only to pay for this home/);
  assert.match(src, /Charter uses it only to pay for this home/);
});

test('the allow page cancel button is never rendered hidden', () => {
  const src = readFileSync(new URL('./allow.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /id="cancel"[^>]*hidden/);
  assert.doesNotMatch(src, /hidden[^>]*id="cancel"/);
});

test('the done view only offers cancel while the permission is live', () => {
  const src = readFileSync(new URL('./allow.ts', import.meta.url), 'utf8');
  const done = src.slice(src.indexOf('function doneHtml'), src.indexOf('function waitingHtml'));
  assert.match(done, /includes\(v\.state\)/);
  const states = src.slice(src.indexOf('CANCELLABLE_STATES = ['), src.indexOf('];', src.indexOf('CANCELLABLE_STATES = [')));
  for (const s of ['approved', 'active', 'short', 'spent_for_period']) assert.ok(states.includes(`'${s}'`), s);
  for (const s of ['expired', 'refused', 'ended', 'stopping']) assert.ok(!states.includes(`'${s}'`), s);
});

test('the done view shows the cancel button', () => {
  const src = readFileSync(new URL('./allow.ts', import.meta.url), 'utf8');
  const done = src.slice(src.indexOf('function doneHtml'), src.indexOf('function waitingHtml'));
  assert.match(done, /id="cancel"/);
  assert.match(done, /id="cancel-status"/);
});

test('showDone re-attaches the revoke listener on every render', () => {
  const src = readFileSync(new URL('./allow.ts', import.meta.url), 'utf8');
  const showDone = src.slice(src.indexOf('const showDone'), src.indexOf('if (view.state'));
  assert.match(showDone, /#cancel/);
  assert.match(showDone, /requestRevoke/);
});

test('the waiting cancel handler says when there is nothing to cancel yet', () => {
  const src = readFileSync(new URL('./allow.ts', import.meta.url), 'utf8');
  assert.match(src, /Nothing to cancel yet/);
});

test('no copy has an em dash', () => {
  const all = [BEFORE_YOU_START, stopWords(false), stopWords(true), ...['waiting', 'approved', 'active', 'short', 'spent_for_period', 'stopping', 'refused', 'ended', 'expired'].map((s) => stateWords(s)), ...['not_waiting', 'permission_in_use', 'not_found', 'x'].map((e) => errorWords(e))];
  for (const s of all) assert.ok(!s.includes(String.fromCharCode(0x2014)) && !s.includes(String.fromCharCode(0x2013)), s);
});

test('the cancel status strings carry no em dash', () => {
  const src = readFileSync(new URL('./allow.ts', import.meta.url), 'utf8');
  for (const line of src.split('\n').filter((l) => l.includes('Nothing to cancel'))) {
    assert.ok(!line.includes(String.fromCharCode(0x2014)) && !line.includes(String.fromCharCode(0x2013)), line);
  }
  assert.match(src, /Nothing to cancel from this page/);
  assert.match(src, /Nothing to cancel yet/);
});

test('a state or error named like an Object.prototype member reads the fallback copy (#627)', () => {
  for (const k of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.equal(stateWords(k), 'Charter reported a state this page does not know.', k);
    assert.match(errorWords(k), /Charter did not accept the approval/, k);
  }
  assert.equal(stateWords('active'), 'On. Charter pays for the home hour by hour from your allowance.', 'control: a known state');
});
