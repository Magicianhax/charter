import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { ask, CHECK_PROGRAM } from './check.js';

const skip = coreRunsHere();
const MANY = 200_000;

/** What Rattle writes of each text after reading it, or the name of its refusal after a `!`. */
async function rewritten(texts: Array<string | Uint8Array>): Promise<string[]> {
  const answers = await ask(texts.map((t) => ({ op: 'j', bytes: typeof t === 'string' ? Buffer.from(t) : t })));
  return answers.map((a) => (a.ok ? '' : '!') + a.bytes.toString());
}

/** What `JSON.parse` gives, or undefined when it refuses. */
function parsed(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/**
 * Random JSON, written with any space and any escape that JSON allows, so that reading it is work. It has whole numbers
 * only, no key twice and no key that is a whole number: there the two differ, and the tests below say how.
 */
function texts(seed: number): () => string {
  const below = seeded(seed);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const space = (): string => (below(4) ? '' : pick([' ', '\n', '\r', '\t', '  ', '\r\n\t']));
  const u = (unit: number): string => {
    const hex = unit.toString(16).padStart(4, '0');
    return `\\u${below(2) ? hex : hex.toUpperCase()}`;
  };
  const SHORT: Record<string, string> = { '"': '\\"', '\\': '\\\\', '/': '\\/', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
  const character = (): string => {
    const n = pick([() => below(0x20), () => below(0x80), () => below(0x80), () => below(0x800), () => below(0xd800), () => 0xe000 + below(0x2000), () => 0x10000 + below(0x100000)])();
    return pick(['"', '\\', '/', '\n', '\u007f', '\u2028', '\u2029', '\ufeff', ...Array<string>(8).fill(String.fromCodePoint(n))]);
  };
  const string = (prefix = ''): string => {
    const body = Array.from({ length: below(9) }, character).map((c) => {
      const must = c < ' ' || c === '"' || c === '\\';
      if (SHORT[c] !== undefined && (below(2) || (must && below(2)))) return SHORT[c];
      return must || !below(4) ? Array.from({ length: c.length }, (_, i) => u(c.charCodeAt(i))).join('') : c;
    });
    return `"${prefix}${body.join('')}"`;
  };
  const whole = (): string => {
    const n = pick([() => below(10), () => below(1000), () => below(2 ** 32) * 2 ** 21 + below(2 ** 21), () => Number.MAX_SAFE_INTEGER - below(3)])();
    return `${n && below(2) ? '-' : ''}${n}`;
  };
  // Each key of an object starts with its place and a letter, but for some that JavaScript could take for its own.
  const key = (i: number): string => (i === 0 && !below(4) ? pick(['""', '"__proto__"', '"constructor"', '"-1"', '"01"']) : string(`${i}k`));
  const list = (n: number, one: (i: number) => string): string => Array.from({ length: n }, (_, i) => space() + one(i) + space()).join(',') || space();
  const value = (deep: number): string => {
    const kind = below(deep > 0 ? 9 : 5);
    if (kind < 1) return pick(['null', 'true', 'false']);
    if (kind < 3) return whole();
    if (kind < 5) return string();
    if (kind < 7) return `[${list(below(5), () => value(deep - 1))}]`;
    return `{${list(below(5), (i) => `${key(i)}${space()}:${space()}${value(deep - 1)}`)}}`;
  };
  return () => space() + value(below(6)) + space();
}

test('200,000 random values: what Rattle writes is byte for byte JSON.stringify of what JSON.parse gives', { skip }, async () => {
  const next = texts(20261222);
  const asked = Array.from({ length: MANY }, next);
  const got = await rewritten(asked);
  asked.forEach((text, i) => {
    if (got[i] !== JSON.stringify(JSON.parse(text))) assert.equal(got[i], JSON.stringify(JSON.parse(text)), `text ${i}: ${text}`);
  });
});

test('200,000 damaged texts: Rattle accepts only what JSON.parse accepts', { skip }, async () => {
  const next = texts(7);
  const below = seeded(8);
  const asked = Array.from({ length: MANY }, () => {
    const bytes = Buffer.from(next());
    const at = below(bytes.length);
    // Half of the time a byte that means something in JSON, so that some of the texts are still JSON.
    const byte = Buffer.from([below(2) ? below(256) : '"\\{}[],:0123456789-+.eEnu \n'.charCodeAt(below(27))]);
    const after = [bytes.subarray(at + 1), bytes.subarray(at + 1), bytes.subarray(at), Buffer.alloc(0)];
    const how = below(4);
    return Buffer.concat([bytes.subarray(0, at), how === 0 || how === 2 ? byte : Buffer.alloc(0), after[how]!]);
  });
  const got = await rewritten(asked);
  let accepted = 0;
  asked.forEach((bytes, i) => {
    const text = bytes.toString();
    const answer = got[i]!;
    const theirs = parsed(text);
    if (!answer.startsWith('!')) {
      accepted++;
      assert.ok(theirs, `text ${i} is not JSON, and Rattle accepts it: ${text}`);
      // `text` has U+FFFD for bad bytes, so JSON.parse alone would not notice that Rattle took them.
      assert.ok(Buffer.from(text).equals(bytes), `text ${i} is not UTF-8, and Rattle accepts it: ${bytes.toString('hex')}`);
      assert.deepEqual(JSON.parse(answer), theirs.value, `text ${i}: ${text}`);
    } else if (theirs) {
      // No other difference than the listed ones: bytes that are not UTF-8, and half of a surrogate pair.
      const listed = !Buffer.from(text).equals(bytes) || /\\ud[89a-f]/.test(JSON.stringify(theirs.value));
      assert.ok(answer === '!Utf8' && listed, `text ${i} is JSON, and Rattle says ${answer}: ${text}`);
    }
  });
  assert.ok(accepted > MANY / 100 && accepted < MANY / 2, `${accepted} accepted: the texts test too little`);
});

test('numbers that are not whole keep their text', { skip }, async () => {
  const numbers = ['1.50', '1e3', '-0', '9007199254740993', '9007199254740992', '-9007199254740992', '1E+400', '0.1e-7'];
  assert.deepEqual(await rewritten(numbers), numbers);
  assert.deepEqual(await rewritten([`{"a":[${numbers.join(' , ')}]}`]), [`{"a":[${numbers.join(',')}]}`]);
  // JavaScript writes the number that it took each for.
  assert.equal(JSON.stringify(numbers.map((n) => JSON.parse(n))), '[1.5,1000,0,9007199254740992,9007199254740992,-9007199254740992,null,1e-8]');
});

test('a key that comes twice is kept twice, in order', { skip }, async () => {
  const text = '{"a":1,"b":2,"a":3}';
  assert.deepEqual(await rewritten([text]), [text]);
  assert.equal(JSON.stringify(JSON.parse(text)), '{"a":3,"b":2}');
});

test('a key that is a whole number keeps its place', { skip }, async () => {
  const text = '{"b":1,"2":2,"1":3}';
  assert.deepEqual(await rewritten([text]), [text]);
  assert.equal(JSON.stringify(JSON.parse(text)), '{"1":3,"2":2,"b":1}');
});

test('get gives what JSON.parse gives: 100,000 random objects', { skip }, async () => {
  const below = seeded(20261224);
  const pick = <T>(from: readonly T[]): T => from[below(from.length)]!;
  const KEYS = ['a', 'b', 'ab', 'A', '', '__proto__', 'constructor', 'toString', '0', '10', '\u00e9', 'e\u0301', '\ud83d\ude00', '"', '\\', 'a\u0000', 'a\n'];
  const VALUES = ['0', '-7', '9007199254740991', 'null', 'true', 'false', '""', '"x"', '"\u00e9"', '[]', '[1,[2]]', '{}', '{"a":1}', '{"__proto__":2}'];
  // The same key in other escapes is the same key.
  const written = (key: string): string => (below(3) ? JSON.stringify(key) : `"${Array.from({ length: key.length }, (_, i) => `\\u${key.charCodeAt(i).toString(16).padStart(4, '0')}`).join('')}"`);
  let [repeated, found, missing] = [0, 0, 0];
  const asked = Array.from({ length: 100_000 }, (_, i) => {
    const keys = Array.from({ length: below(7) }, () => pick(KEYS));
    // Of a third, the key that is asked for stands there at least twice, with anything between.
    const key = i % 3 === 0 ? pick(KEYS) : pick([...keys, pick(KEYS)]);
    if (i % 3 === 0) for (let n = 2 + below(3); n > 0; n--) keys.splice(below(keys.length + 1), 0, key);
    if (keys.filter((k) => k === key).length > 1) repeated++;
    return { key, object: `{${keys.map((k) => `${written(k)}:${pick(VALUES)}`).join(',')}}` };
  });
  const got = await ask(asked.map(({ key, object }) => ({ op: 'g', bytes: Buffer.from(`[${object},${JSON.stringify(key)}]`) })));
  asked.forEach(({ key, object }, i) => {
    const theirs = JSON.parse(object) as Record<string, unknown>;
    const has = Object.hasOwn(theirs, key);
    if (has) found++; else missing++;
    const { ok, bytes } = got[i]!;
    assert.deepEqual([ok, bytes.toString()], has ? [true, JSON.stringify(theirs[key])] : [false, 'None'], `object ${i}: ${object}, key ${JSON.stringify(key)}`);
  });
  assert.ok(repeated > 33_000 && found > 50_000 && missing > 5_000, `${repeated} repeated, ${found} found, ${missing} missing`);
});

test('get of anything but an object gives nothing', { skip }, async () => {
  const texts = ['null', 'true', '1', '1.50', '"a"', '[]', '["a",1]', '[{"a":1}]'];
  const got = await ask([...texts.map((v) => `[${v},"a"]`), '[{"a":1}]', '[{"a":1},"a",1]', '[{"a":1},1]', '{"a":1}'].map((text) => ({ op: 'g', bytes: Buffer.from(text) })));
  assert.deepEqual(got.map((a) => [a.ok, a.bytes.toString()]), [...texts.map(() => [false, 'None']), ...Array.from({ length: 4 }, () => [false, 'shape'])]);
});

const nested = (deep: number): string => '['.repeat(deep) + ']'.repeat(deep);

test('the listed differences are refused', { skip }, async () => {
  const objects = (deep: number): string => '{"a":'.repeat(deep) + '1' + '}'.repeat(deep);
  const surrogates = ['"\\ud800"', '"\\udc00"', '"\\ud800\\n"', '"\\ud800\\u0041"', '"\\ud800\\ud800"', '{"\\ud800":1}'];
  const notUtf8 = Buffer.from([0x22, 0xff, 0x22]);
  const deep = [nested(65), objects(65)];
  assert.deepEqual(await rewritten([...surrogates, notUtf8, ...deep]), [...surrogates.map(() => '!Utf8'), '!Utf8', '!Depth', '!Depth']);
  for (const text of [...surrogates, notUtf8.toString(), ...deep]) assert.ok(parsed(text), `JavaScript refuses it too: ${text}`);
  assert.deepEqual(await rewritten([nested(64), objects(64)]), [nested(64), objects(64)]);
});

test('100,000 arrays deep is refused and the next question is still answered', { skip }, async () => {
  assert.deepEqual(await rewritten([nested(100_000), '['.repeat(100_000), '[1, 2]']), ['!Depth', '!Depth', '[1,2]']);
});

test("every line of the repo's own JSON files reads and writes back to an equal value", { skip }, async () => {
  const files = ['package-lock.json', 'docs/rattle-checks.json'].map((f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'));
  const got = await rewritten(files);
  files.forEach((text, i) => assert.deepEqual(JSON.parse(got[i]!), JSON.parse(text)));
});

test('a question of another operation is refused as `op`, and one of over 4 MiB ends the program with status 2', { skip }, async () => {
  const [other, next] = await ask([{ op: '?', bytes: Buffer.from('1') }, { op: 'j', bytes: Buffer.from('1') }]);
  assert.deepEqual([other!.ok, other!.bytes.toString(), next!.ok, next!.bytes.toString()], [false, 'op', true, '1']);
  const longest = `"${'a'.repeat(4 * 1024 * 1024 - 2)}"`;
  assert.ok((await rewritten([longest]))[0] === longest);
  await assert.rejects(rewritten([`${longest} `]), /ended with status 2/);
});

test('input that stops inside a question ends the program with status 2', { skip }, () => {
  const whole = Buffer.from([0x6a, 2, 0, 0, 0, 0x31, 0x32]);
  const statuses = Array.from({ length: whole.length + 1 }, (_, n) => spawnSync(CHECK_PROGRAM, { input: whole.subarray(0, n), timeout: 10_000 }).status);
  assert.deepEqual(statuses, [0, 2, 2, 2, 2, 2, 2, 0]);
});

test('a program that takes too long is stopped, and `ask` says so', { skip }, async () => {
  const long = { op: 'j', bytes: Buffer.from(`"${'a'.repeat(4 * 1024 * 1024 - 2)}"`) };
  await assert.rejects(ask(Array.from({ length: 20 }, () => long), [], 1), /base-check did not end within 1 ms/);
});
