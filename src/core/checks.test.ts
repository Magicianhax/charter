import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

// The task which puts a rule in charge adds its kind here.
const PROVED_KINDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

interface Check {
  id: string;
  rule: string;
  state: 'proved' | 'rattle' | 'typescript' | 'by_hand';
  kind?: number;
  setting?: string;
  alwaysOn?: boolean;
  spec?: string;
  source: string;
  says: string;
  doesNotSay: string;
}

const root = new URL('../../', import.meta.url);
const checks: Check[] = JSON.parse(readFileSync(new URL('docs/rattle-checks.json', root), 'utf8'));
const proved = checks.filter((c) => c.state === 'proved');
// A rule of the host in Rattle is part of that program: it has no setting to switch it, and no kind of charter-core.
const inCore = proved.filter((c) => !c.alwaysOn);
const inHost = proved.filter((c) => c.alwaysOn);

test('every row names a source file that exists', () => {
  assert.ok(checks.length > 0);
  for (const c of checks) assert.ok(existsSync(new URL(c.source, root)), `${c.id}: ${c.source}`);
});

test('a proved row of charter-core names a kind, a setting and a spec file under core/specs that exists', () => {
  assert.ok(inCore.length > 0);
  for (const c of inCore) {
    assert.equal(typeof c.kind, 'number', `${c.id} kind`);
    assert.ok(c.setting, `${c.id} setting`);
    assert.ok(c.spec?.startsWith('core/specs/'), `${c.id} spec`);
    assert.ok(existsSync(new URL(c.spec!, root)), `${c.id}: ${c.spec}`);
  }
});

test('a proved row of the host names a file of the host with its contract, and no kind or setting', () => {
  assert.deepEqual(inHost.map((c) => c.id), ['host-charge', 'host-count', 'host-places']);
  for (const c of inHost) {
    assert.equal(c.kind, undefined, `${c.id} kind`);
    assert.equal(c.setting, undefined, `${c.id} setting`);
    assert.ok(c.spec?.startsWith('rattle/host/'), `${c.id} spec`);
    assert.ok(existsSync(new URL(c.spec!, root)), `${c.id}: ${c.spec}`);
  }
});

test("no row's text has an em dash, or the words verified, certified, secure, guaranteed", () => {
  for (const c of checks) {
    const text = JSON.stringify(c);
    assert.ok(!text.includes('\u2014'), `${c.id} has an em dash`);
    assert.ok(!/verified|certified|secure|guaranteed/i.test(text), `${c.id} has a banned word`);
  }
});

test('every says of a proved row contains "given the"', () => {
  for (const c of proved) assert.ok(c.says.includes('given the'), c.id);
});

test("the headlines of the pull, payout and deposit rows claim only what their contracts state", () => {
  const rule = (id: string) => checks.find((c) => c.id === id)!.rule;
  for (const id of ['allowance-pull', 'referral-payout', 'host-deposit', 'capital-at-risk', 'allowance-refund']) {
    assert.match(rule(id), /^For the numbers the program is sent, /, id);
    assert.doesNotMatch(rule(id), /never|one deposit/, id);
  }
});

test('ids are unique', () => {
  const ids = checks.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('state is one of proved, rattle, typescript, by_hand', () => {
  for (const c of checks) assert.ok(['proved', 'rattle', 'typescript', 'by_hand'].includes(c.state), `${c.id}: ${c.state}`);
});

test('kinds 1 to 13 each appear exactly once', () => {
  for (let k = 1; k <= 13; k++) assert.equal(checks.filter((c) => c.kind === k).length, 1, `kind ${k}`);
});

test('the proved kinds are exactly PROVED_KINDS', () => {
  assert.deepEqual(inCore.map((c) => c.kind).sort(), [...PROVED_KINDS].sort());
});

test('a row that is not proved has no spec', () => {
  for (const c of checks) if (c.state !== 'proved') assert.equal(c.spec, undefined, c.id);
});

test('rule, says and doesNotSay are not empty', () => {
  for (const c of checks) for (const k of ['rule', 'says', 'doesNotSay'] as const) assert.ok(c[k].trim().length > 0, `${c.id} ${k}`);
});
