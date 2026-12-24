import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { isAddress, keccak256, recoverAddress, recoverMessageAddress, type Hex } from 'viem';
import { privateKeyToAccount, publicKeyToAddress, sign } from 'viem/accounts';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { ask } from './check.js';

const skip = coreRunsHere();
const MANY = 100_000;

/** The order of secp256k1, and the prime of its field. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
/** The x of its base point G. */
const G_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;

/** What base-check answers, or the name of its refusal after a `!`. */
async function answers(op: string, questions: Array<string | Uint8Array>, limitMs?: number): Promise<string[]> {
  const got = await ask(questions.map((q) => ({ op, bytes: typeof q === 'string' ? Buffer.from(q) : q })), [], limitMs);
  return got.map((a) => (a.ok ? '' : '!') + a.bytes.toString('latin1'));
}

const word = (n: bigint): string => n.toString(16).padStart(64, '0');
const compact = (r: bigint, s: bigint, v: number): Hex => `0x${word(r)}${word(s)}${v.toString(16).padStart(2, '0')}`;

/** What viem gives, in lower case, or `!None` when it throws. */
const orNone = (address: Promise<string>): Promise<string> => address.then((a) => a.toLowerCase(), () => '!None');

/**
 * The value of `code`, some JavaScript, for each item, which it has as `it`, with viem as `viem` and viem/accounts as `accounts`.
 * viem takes over a millisecond for a signature, so four threads share them.
 */
async function withViem(code: string, items: unknown[]): Promise<string[]> {
  const script = `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const [viem, accounts] = await Promise.all(workerData.modules.map((m) => import(m)));
      const out = [];
      for (const it of workerData.items) out.push(await (${code}));
      parentPort.postMessage(out);
    })();`;
  const modules = ['viem', 'viem/accounts'].map((m) => import.meta.resolve(m));
  const each = Math.ceil(items.length / 4);
  const parts = await Promise.all([0, 1, 2, 3].map((n) => new Promise<string[]>((resolve, reject) => {
    const worker = new Worker(script, { eval: true, workerData: { modules, items: items.slice(n * each, (n + 1) * each) } });
    worker.on('message', resolve).on('error', reject).on('exit', () => reject(new Error('a thread ended with no answer')));
  })));
  return parts.flat();
}

/**
 * Whether a signature is in the one form that viem writes, and so the one that `signer` takes: `0x`, 130 hex digits in lower
 * case, v as 27 or 28, and s in the lower half. rattle/README.md lists what viem takes beside it.
 */
const inForm = (signature: string): boolean => /^0x[0-9a-f]{128}1[bc]$/.test(signature) && BigInt(`0x${signature.slice(66, 130)}`) <= N / 2n;

// ---- Base64

test('base64 as Buffer writes it, and reads it back: 5,000 inputs of 0 to 300 bytes', { skip }, async () => {
  const below = seeded(20261225);
  const inputs = Array.from({ length: 5_000 }, (_, i) => Buffer.from(Array.from({ length: i <= 300 ? i : below(301) }, () => below(256))));
  const written = await answers('b', inputs);
  inputs.forEach((bytes, i) => assert.equal(written[i], bytes.toString('base64'), `input ${i}`));
  const read = await ask(written.map((text) => ({ op: 'B', bytes: Buffer.from(text) })));
  inputs.forEach((bytes, i) => assert.ok(read[i]!.ok && read[i]!.bytes.equals(bytes), `input ${i}: ${written[i]}`));
});

test('50,000 damaged base64 texts: only what Buffer writes is read', { skip }, async () => {
  const below = seeded(20261226);
  const any = 'ABCxyz019+/=-_ \n\u00e9';
  const texts = Array.from({ length: 50_000 }, () => {
    const text = Buffer.from(Array.from({ length: below(12) }, () => below(256))).toString('base64');
    const at = below(text.length + 1);
    return text.slice(0, at) + (below(3) ? any[below(any.length)] : '') + text.slice(at + below(3));
  });
  const got = await ask(texts.map((text) => ({ op: 'B', bytes: Buffer.from(text) })));
  let taken = 0;
  texts.forEach((text, i) => {
    const theirs = Buffer.from(text, 'base64');
    const canonical = theirs.toString('base64') === text;
    if (canonical) taken++;
    assert.equal(got[i]!.ok, canonical, `text ${i}: ${JSON.stringify(text)}`);
    assert.deepEqual(got[i]!.bytes, canonical ? theirs : Buffer.from('None'), `text ${i}: ${JSON.stringify(text)}`);
  });
  assert.ok(taken > 2_000 && taken < 40_000, `${taken} taken: the texts test too little`);
});

test('base64 that JavaScript reads and Rattle refuses', { skip }, async () => {
  // Bits that are lost, no padding, the other alphabet, space, and text after the padding.
  const texts = ['QQ', 'QUI', 'QR==', 'QUJ=', '-_-_', ' QUJD', 'QUJD\n', 'QU JD', 'QQ==QQ=='];
  assert.deepEqual(await answers('B', texts), texts.map(() => '!None'));
  for (const text of texts) assert.ok(Buffer.from(text, 'base64').length > 0, text);
  // And what neither can read whole.
  assert.deepEqual(await answers('B', ['=', '====', 'Q===', 'A=BC', 'QUJD=', Buffer.from([0xff, 0x51, 0x51, 0x51])]), ['!None', '!None', '!None', '!None', '!None', '!Utf8']);
});

// ---- Keccak-256

test('the published Keccak-256 vectors', { skip }, async () => {
  // Of the Keccak team's ShortMsgKAT_256.txt the first two, and three that Ethereum's documents use.
  const vectors: Array<[Buffer, string]> = [
    [Buffer.alloc(0), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'],
    [Buffer.from('cc', 'hex'), 'eead6dbfc7340a56caedc044696a168870549a6a7f6f56961e84a54bd9970b8a'],
    [Buffer.from('abc'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'],
    [Buffer.from('testing'), '5f16f4c7f149ac4f9510d9cf8cf384038ad348b3bcdc01915f95de12df9d1b02'],
    [Buffer.from('The quick brown fox jumps over the lazy dog'), '4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15'],
  ];
  assert.deepEqual(await answers('k', vectors.map(([bytes]) => bytes)), vectors.map(([, digest]) => digest));
});

test("20,000 random inputs match viem's keccak256, every length from 0 to 300 among them", { skip }, async () => {
  const below = seeded(20261227);
  const inputs = Array.from({ length: 20_000 }, (_, i) => Buffer.from(Array.from({ length: i <= 300 ? i : below(301) }, () => below(256))));
  inputs.push(Buffer.alloc(1_000_000, 'a'));
  const got = await answers('k', inputs);
  inputs.forEach((bytes, i) => assert.equal(`0x${got[i]}`, keccak256(bytes), `input ${i}, ${bytes.length} bytes`));
});

// ---- Who signed

/** Keys for tests, each a hash of its number. The first is that of the development accounts of Hardhat and Anvil. */
const KEYS: Hex[] = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  ...Array.from({ length: 63 }, (_, i): Hex => `0x${createHash('sha256').update(`test key ${i}`).digest('hex')}`),
];

test("100,000 signatures: the signer is the one viem's recoverMessageAddress gives, or both refuse", { skip }, async () => {
  const below = seeded(20261228);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const addresses = KEYS.map((key) => privateKeyToAccount(key).address.toLowerCase());
  const EDGES = [0n, N, N - 1n, N + 1n];
  // Each takes a good signature and gives a damaged one.
  const damages: Record<string, (good: Hex) => string> = {
    'a bit': (good) => {
      const bytes = Buffer.from(good.slice(2), 'hex');
      const at = below(65);
      bytes.writeUInt8(bytes.readUInt8(at) ^ (1 << below(8)), at);
      return `0x${bytes.toString('hex')}`;
    },
    'r at an edge': (good) => `0x${word(pick(EDGES))}${good.slice(66)}`,
    's at an edge': (good) => `${good.slice(0, 66)}${word(pick(EDGES))}${good.slice(130)}`,
    // The same signer by the other s, as anyone can make it from the first.
    's in the upper half': (good) => compact(BigInt(good.slice(0, 66)), N - BigInt(`0x${good.slice(66, 130)}`), good.endsWith('1b') ? 28 : 27),
    'another v': (good) => good.slice(0, 130) + pick(['00', '01', '1a', '1b', '1c', '1d']),
    'v as 0 or 1 for the same signer': (good) => good.slice(0, 130) + (good.endsWith('1b') ? '00' : '01'),
    '64 bytes': (good) => good.slice(0, 130),
    '66 bytes': (good) => good + pick(['00', '1b', good.slice(-2)]),
    'no 0x': (good) => good.slice(2),
    'upper case': (good) => `0x${good.slice(2).toUpperCase()}`,
  };
  const kinds = Object.keys(damages);
  const text = (): string => Array.from({ length: below(40) }, () => String.fromCodePoint(
    pick([() => below(0x80), () => below(0x80), () => below(0x800), () => 0xe000 + below(0x2000), () => 0x10000 + below(0x100000)])(),
  )).join('');

  const signed = Array.from({ length: MANY }, (_, i) => ({ message: `${text()}${i}`, key: below(KEYS.length) }));
  const goods = await withViem("accounts.sign({ hash: viem.hashMessage(it.message), privateKey: it.privateKey, to: 'hex' })", signed.map(({ message, key }) => ({ message, privateKey: KEYS[key]! })));
  const asked = signed.map(({ message, key }, i) => {
    const kind = i % 3 === 0 ? kinds[(i / 3) % kinds.length]! : 'good';
    return { message, signature: kind === 'good' ? goods[i]! : damages[kind]!(goods[i] as Hex), kind, signer: addresses[key]! };
  });
  const [got, viems] = await Promise.all([
    answers('e', asked.map((it) => JSON.stringify([it.message, it.signature])), 300_000),
    withViem("viem.recoverMessageAddress(it).then((a) => a.toLowerCase(), () => '!None')", asked.map(({ message, signature }) => ({ message, signature }))),
  ]);
  assert.deepEqual([got.length, viems.length], [MANY, MANY]);

  // How many of each kind viem gave a signer for, and how many Rattle did.
  const taken: Record<string, [number, number]> = Object.fromEntries(['good', ...kinds].map((kind) => [kind, [0, 0]]));
  for (const [i, { message, signature, kind, signer }] of asked.entries()) {
    const theirs = viems[i]!;
    const why = `case ${i}, ${kind}: ${JSON.stringify([message, signature])}`;
    assert.equal(got[i], inForm(signature) ? theirs : '!None', why);
    if (kind === 'good') assert.equal(got[i], signer, why);
    if (theirs !== '!None') taken[kind]![0]++;
    if (got[i] !== '!None') taken[kind]![1]++;
  }
  const each = Math.floor(MANY / 3 / kinds.length);
  const [viem, rattle] = [0, 1].map((side) => (kind: string) => taken[kind]![side]!) as [(kind: string) => number, (kind: string) => number];
  const said = JSON.stringify(taken);
  assert.deepEqual(taken.good, [MANY - Math.ceil(MANY / 3), MANY - Math.ceil(MANY / 3)], said);
  // Where the two may differ, viem did give a signer, so the refusal is one of ours.
  for (const kind of ['s in the upper half', 'v as 0 or 1 for the same signer', 'upper case']) assert.ok(viem(kind) >= each && rattle(kind) === 0, said);
  // Of 0, n - 1, n and n + 1, no r is the x of a point, and s as n - 1 is a signature with s in the upper half.
  assert.ok(viem('r at an edge') === 0 && rattle('r at an edge') === 0, said);
  assert.ok(viem('s at an edge') > each / 5 && rattle('s at an edge') === 0, said);
  for (const kind of ['64 bytes', '66 bytes', 'no 0x']) assert.ok(viem(kind) === 0 && rattle(kind) === 0, said);
  // And of a changed r or v some are still a signature, of someone else.
  for (const kind of ['a bit', 'another v']) assert.ok(rattle(kind) > each / 5 && rattle(kind) < each, said);
});

test('a digest at the edges: 0, n and beyond, and sums that are a point twice, or none', { skip }, async () => {
  // R is k times G, so the signer is (s k - digest) / r times G: none at all when the two are equal.
  const xOf = new Map<bigint, { r: bigint; v: number }>();
  for (const k of [1n, 2n, 3n, 5n, N - 1n, N - 2n, 0x1234567890abcdefn]) {
    const uncompressed = privateKeyToAccount(`0x${word(k)}`).publicKey;
    xOf.set(k, { r: BigInt(uncompressed.slice(0, 2) + uncompressed.slice(4, 68)), v: 27 + (parseInt(uncompressed.at(-1)!, 16) & 1) });
  }
  assert.equal(xOf.get(1n)!.r, G_X);
  const mod = (n: bigint): bigint => ((n % N) + N) % N;
  const questions: Array<[Hex, Hex]> = [];
  let none = 0;
  for (const [k, { r, v }] of xOf) {
    for (const s of [1n, 2n, N / 2n, 0xfedcba9876543210n]) {
      // Of the last six, two make the multiple of G the same as that of R, and its opposite. Two are one step of G from the first, and
      // two are the digests beside it.
      for (const digest of [0n, 1n, N - 1n, N, N + 1n, 2n ** 256n - 1n, mod(s * k), mod(-s * k), mod(s * k - r), mod(s * k + r), mod(s * k - 1n), mod(s * k + 1n)]) {
        questions.push([`0x${word(digest)}`, compact(r, s, v)], [`0x${word(digest)}`, compact(r, s, 55 - v)]);
      }
      none++;
    }
  }
  // And r as each of the smallest numbers, of which about half are the x of a point.
  for (let r = 1n; r <= 50n; r++) for (const v of [27, 28]) questions.push([`0x${word(7n)}`, compact(r, 3n, v)]);
  // r whose cube is just under p, so that x^3 + 7 passes it: y^2 is then 1, 2 and so on. As p is 7 modulo 9, a cube to the power
  // of (p + 2) / 9 is one of its roots.
  const power = (base: bigint, exponent: bigint): bigint => {
    let out = 1n;
    for (const digit of exponent.toString(2)) out = ((out * out) % P) * (digit === '1' ? base : 1n) % P;
    return out;
  };
  let passing = 0;
  for (let square = 1n; square < 7n; square++) {
    const r = power(P + square - 7n, (P + 2n) / 9n);
    if (power(r, 3n) !== P + square - 7n || power(square, (P - 1n) / 2n) !== 1n) continue;
    passing++;
    for (const v of [27, 28]) questions.push([`0x${word(7n)}`, compact(r, 3n, v)]);
  }
  assert.ok(passing > 0);
  // s as 0 or n is no signature.
  for (const s of [0n, N]) questions.push([`0x${word(7n)}`, compact(G_X, s, 27)]);
  // r between n and p is the x of some point, but no signature has it.
  for (let r = N; r < N + 50n; r++) questions.push([`0x${word(7n)}`, compact(r, 3n, 27)]);
  assert.ok(N + 50n < P);
  const got = await answers('E', questions.map((q) => JSON.stringify(q)));
  let refused = 0;
  for (const [i, [hash, signature]] of questions.entries()) {
    assert.equal(got[i], await orNone(recoverAddress({ hash, signature })), `case ${i}: ${hash} ${signature}`);
    if (got[i] === '!None') refused++;
  }
  assert.ok(refused >= none + 50 + 30 && refused < questions.length / 2, `${refused} of ${questions.length} refused`);
});

test('s may be (n - 1) / 2, and (n + 1) / 2 is refused', { skip }, async () => {
  const [last, first] = [N / 2n, N / 2n + 1n].map((s) => ({ hash: `0x${word(7n)}` as Hex, signature: compact(G_X, s, 27) }));
  const signer = await recoverAddress(last!);
  assert.match(await recoverAddress(first!), /^0x/);
  assert.deepEqual(await answers('E', [last!, first!].map((q) => JSON.stringify([q.hash, q.signature]))), [signer.toLowerCase(), '!None']);
});

test('the signatures that viem takes and Rattle refuses', { skip }, async () => {
  const account = privateKeyToAccount(KEYS[0]!);
  const signer = account.address.toLowerCase();
  for (const bit of [0, 1]) {
    // The first message whose signature has this v.
    let [message, good]: [string, Hex] = ['', '0x'];
    for (let i = 0; !good.endsWith(bit ? '1c' : '1b'); i++) {
      message = `hello ${i}`;
      good = await account.signMessage({ message });
    }
    const [r, s] = [BigInt(good.slice(0, 66)), BigInt(`0x${good.slice(66, 130)}`)];
    const theirs = [
      compact(r, N - s, 28 - bit),
      `${good.slice(0, 130)}0${bit}`,
      // One digit for v, so 129 in all, which viem counts as 65 bytes.
      `${good.slice(0, 130)}${bit}`,
      `0x${good.slice(2).toUpperCase()}`,
      good.slice(0, 131) + good.slice(131).toUpperCase(),
    ];
    for (const signature of theirs) assert.equal(await orNone(recoverMessageAddress({ message, signature: signature as Hex })), signer, signature);
    assert.deepEqual(await answers('e', [good, ...theirs].map((x) => JSON.stringify([message, x]))), [signer, ...theirs.map(() => '!None')]);
  }
  // A text of 65 bytes that is not hex at all: viem takes its characters for r, s and v.
  let taken = 0;
  const raw = Array.from({ length: 40 }, (_, i) => `${createHash('sha256').update(`${i}`).digest('hex')}\u001b`);
  for (const signature of raw) if (await orNone(recoverMessageAddress({ message: '', signature: signature as Hex })) !== '!None') taken++;
  assert.ok(taken > 0);
  assert.deepEqual(await answers('e', raw.map((x) => JSON.stringify(['', x]))), raw.map(() => '!None'));
});

test('text that is no signature is refused by both', { skip }, async () => {
  const good = await privateKeyToAccount(KEYS[0]!).signMessage({ message: 'x' });
  const bad = ['', '0x', '0', `0X${good.slice(2)}`, ` ${good}`, `${good} `, `${good}\n`, `${good.slice(0, 40)}g${good.slice(41)}`, `${good.slice(0, 40)}\u00e9${good.slice(42)}`, `${good.slice(0, 131)}\u0000`, `0x${good}`, good.repeat(2)];
  for (const signature of bad) assert.equal(await orNone(recoverMessageAddress({ message: 'x', signature: signature as Hex })), '!None', signature);
  assert.deepEqual(await answers('e', bad.map((x) => JSON.stringify(['x', x]))), bad.map(() => '!None'));
});

test("Wycheproof's secp256k1 cases", { skip }, async () => {
  // Each case has a key, a message, r and s together, and whether they are that key's signature. It has no v. `valid` means
  // that some point with an x of r, or of r + n, gives the key. v as 27 and 28 name the two points with an x of r, so a
  // valid case gives the key's address for one of the two and never both, and an invalid one for neither. Two forms
  // are left: an x of r + n, which v would name as 29 or 30, which viem refuses too, and s in the upper half, which gives
  // the key by n - s and the other v. No case of the file is left out: one of another length than 64 bytes is refused as it is.
  const file = JSON.parse(readFileSync(new URL('./vectors/ecdsa_secp256k1_sha256_p1363_test.json', import.meta.url), 'utf8')) as {
    numberOfTests: number;
    testGroups: Array<{ publicKey: { uncompressed: string }; tests: Array<{ tcId: number; comment: string; msg: string; sig: string; result: string }> }>;
  };
  const cases = file.testGroups.flatMap((g) => g.tests.map((t) => ({ ...t, address: publicKeyToAddress(`0x${g.publicKey.uncompressed}`).toLowerCase() })));
  assert.equal(cases.length, file.numberOfTests);
  const digest = (msg: string): Hex => `0x${createHash('sha256').update(Buffer.from(msg, 'hex')).digest('hex')}`;
  const both = async (sigs: string[]): Promise<string[][]> => {
    const got = await answers('E', cases.flatMap((t, i) => ['1b', '1c'].map((v) => JSON.stringify([digest(t.msg), `0x${sigs[i]}${v}`]))));
    return cases.map((_, i) => got.slice(2 * i, 2 * i + 2));
  };
  const asIs = await both(cases.map((t) => t.sig));
  const isHigh = cases.map((t) => t.sig.length === 128 && BigInt(`0x${t.sig.slice(64)}`) > N / 2n && BigInt(`0x${t.sig.slice(64)}`) < N);
  const lowered = await both(cases.map((t, i) => (isHigh[i] ? t.sig.slice(0, 64) + word(N - BigInt(`0x${t.sig.slice(64)}`)) : t.sig)));
  // Of the valid cases whose r is small enough for it, these two do have an x of r + n.
  const BEYOND = [115, 247];
  const counts = { low: 0, high: 0, beyond: 0, invalid: 0 };
  cases.forEach((t, i) => {
    const why = `case ${t.tcId}: ${t.comment}`;
    const times = (pair: string[]): number => pair.filter((a) => a === t.address).length;
    if (isHigh[i] || t.sig.length !== 128) assert.deepEqual(asIs[i], ['!None', '!None'], why);
    if (t.result !== 'valid') {
      counts.invalid++;
      assert.equal(times(asIs[i]!) + times(lowered[i]!), 0, why);
    } else if (BEYOND.includes(t.tcId)) {
      counts.beyond++;
      assert.equal(times(lowered[i]!), 0, why);
    } else {
      counts[isHigh[i] ? 'high' : 'low']++;
      assert.equal(times(lowered[i]!), 1, why);
    }
  });
  assert.deepEqual(counts, { low: 95, high: 70, beyond: 2, invalid: 85 });
});

test('what is not a message or a digest with a signature is refused by name', { skip }, async () => {
  const signature = compact(G_X, 1n, 27);
  assert.deepEqual(await answers('e', ['["x"]', `["x","${signature}",1]`, `[1,"${signature}"]`, '["x",null]', '{}', '["x"', '["\\ud800",""]']), ['!shape', '!shape', '!shape', '!shape', '!shape', '!Syntax', '!Utf8']);
  assert.deepEqual(await answers('E', [`["0x${'0'.repeat(63)}","${signature}"]`, `["${'0'.repeat(66)}","${signature}"]`, `["0x${'g'.repeat(64)}","${signature}"]`, '[]']), ['!shape', '!shape', '!shape', '!shape']);
});

test("an address is read as viem's isAddress judges it: in lower case, or with the right checksum", { skip }, async () => {
  const below = seeded(20261229);
  const good = KEYS.map((key) => privateKeyToAccount(key).address);
  const texts = good.flatMap((a) => [
    a, a.toLowerCase(), `0x${a.slice(2).toUpperCase()}`, a.slice(2), `0X${a.slice(2)}`, a.slice(0, -1), `${a}0`, ` ${a}`, `${a.slice(0, 41)}g`, `${a.slice(0, 40)}\u00e9`,
    // Each letter's case, one at a time.
    ...Array.from({ length: 40 }, (_, i) => a.slice(0, i + 2) + (a[i + 2]! === a[i + 2]!.toLowerCase() ? a[i + 2]!.toUpperCase() : a[i + 2]!.toLowerCase()) + a.slice(i + 3)),
    `0x${Array.from({ length: 40 }, () => below(10)).join('')}`,
  ]);
  const got = await answers('A', texts);
  texts.forEach((text, i) => assert.equal(got[i], isAddress(text) ? text.toLowerCase() : '!None', text));
});

test('1,000 signers are found in under a second', { skip }, async () => {
  const digests = Array.from({ length: 1_000 }, (_, i): Hex => `0x${createHash('sha256').update(`${i}`).digest('hex')}`);
  const signatures = await Promise.all(digests.map((hash) => sign({ hash, privateKey: KEYS[0]!, to: 'hex' })));
  const questions = digests.map((hash, i) => JSON.stringify([hash, signatures[i]]));
  // `ask` fails after the second. A machine that is busy with other tests has three tries.
  const once = (): Promise<string[]> => answers('E', questions, 1_000);
  const got = await once().catch(once).catch(once);
  assert.deepEqual(new Set(got), new Set([privateKeyToAccount(KEYS[0]!).address.toLowerCase()]));
});
