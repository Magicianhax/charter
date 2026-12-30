import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutCard, fetchCard, renderResident, type ResidentRow } from './residents.js';

const ROW: ResidentRow = {
  web: 'https://abc.sslip.io',
  card: 'https://abc.sslip.io/.well-known/charter-card.json',
  category: 'inference',
  wallet: '0x1111111111111111111111111111111111111111',
  residentSince: Date.UTC(2026, 10, 3),
  paidHours: 40,
  selfPaidHours: 12,
  host: 'hel1',
  firstParty: false,
};

test('card text is escaped', () => {
  const html = renderResident(ROW, { name: '<script>x</script>', about: '<img src=x onerror=1>', services: [{ name: '<b>s</b>', priceMicro: 5 }] });
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('<b>'), false);
});

test('cutCard cuts an about of 5,000 characters to 280 and a name of 41 to 40', () => {
  const c = cutCard({ name: 'n'.repeat(41), about: 'a'.repeat(5000), services: [] });
  assert.ok(c);
  assert.equal(c.name.length, 40);
  assert.equal(c.about.length, 280);
});

test('cutCard keeps 8 services, valid ones only, with names cut to 60', () => {
  const services = [
    ...Array.from({ length: 10 }, (_, i) => ({ name: 's'.repeat(70), priceMicro: i, method: 'GET', path: '/x' })),
  ];
  const c = cutCard({ name: 'n', services });
  assert.ok(c);
  assert.equal(c.services.length, 8);
  assert.equal(c.services[0].name.length, 60);
  assert.deepEqual(Object.keys(c.services[0]).sort(), ['name', 'priceMicro']);
  const d = cutCard({ name: 'n', services: [{ name: 'a', priceMicro: -1 }, { name: 'b', priceMicro: 1.5 }, { name: 3, priceMicro: 1 }, { name: 'ok', priceMicro: 0 }] });
  assert.deepEqual(d?.services, [{ name: 'ok', priceMicro: 0 }]);
  assert.equal(d?.about, '');
});

test('cutCard gives nothing for a non-object, a missing name or services that is not an array', () => {
  for (const bad of [undefined, null, 'x', 3, [], { services: [] }, { name: '', services: [] }, { name: 5, services: [] }, { name: 'n' }, { name: 'n', services: {} }]) {
    assert.equal(cutCard(bad), undefined);
  }
});

test("a row with no card shows the door's facts and the web address", () => {
  const html = renderResident(ROW, undefined);
  assert.ok(html.includes('What the door observed'));
  assert.ok(html.includes('https://abc.sslip.io'));
  assert.ok(html.includes('href="https://abc.sslip.io"'));
  assert.ok(html.includes('rel="nofollow noopener noreferrer"'));
  assert.ok(html.includes('inference'));
  assert.ok(html.includes(ROW.wallet));
  assert.ok(html.includes('resident since 2026-11-03'));
  assert.ok(html.includes('40 hours of rent paid'));
  assert.ok(html.includes('12 paid from its own wallet since listing'));
  assert.ok(html.includes('hel1'));
});

test('a non-https web address is not linked', () => {
  assert.equal(renderResident({ ...ROW, web: 'http://x.example' }, undefined).includes('<a '), false);
});

test('services show the price in USDC as a plain decimal', () => {
  const html = renderResident(ROW, { name: 'N', about: 'A', services: [{ name: 'chat', priceMicro: 2500 }, { name: 'free', priceMicro: 0 }, { name: 'big', priceMicro: 3_000_000 }] });
  assert.ok(html.includes('chat: 0.0025'));
  assert.ok(html.includes('free: 0'));
  assert.ok(html.includes('big: 3'));
  assert.equal(/e-\d/.test(html), false);
});

test('a first-party row says so, and a plain row does not', () => {
  assert.ok(renderResident({ ...ROW, firstParty: true }, undefined).includes("Run by Charter's operator"));
  assert.equal(renderResident(ROW, undefined).includes("Run by Charter's operator"), false);
});

test('a row with cardSeenAt says when the card last answered, and a row without it does not', () => {
  const html = renderResident({ ...ROW, cardSeenAt: Date.UTC(2026, 11, 10, 7, 5, 59) }, undefined);
  assert.ok(html.includes('<li>card last answered 2026-12-10 07:05 UTC</li>'));
  assert.equal(renderResident(ROW, undefined).includes('card last answered'), false);
});

test('a row with paidThrough says when the rent is paid through; one without says nothing of it', () => {
  const html = renderResident({ ...ROW, paidThrough: Date.UTC(2026, 11, 14, 9, 55) }, undefined);
  assert.ok(html.includes('rent paid through 2026-12-14 09:55 UTC'));
  assert.equal(renderResident(ROW, undefined).includes('rent paid through'), false);
});

const CARD_URL = 'https://home.example/.well-known/charter-card.json';
const CARD = { name: 'N', about: 'A', services: [{ name: 'chat', priceMicro: 2500 }] };

test('fetchCard stops reading a card as soon as the decoded text passes 16,384 characters', async () => {
  let pulls = 0;
  let cancelled = false;
  const chunk = new TextEncoder().encode('x'.repeat(8192));
  const body = new ReadableStream<Uint8Array>({
    type: 'bytes',
    pull(controller) {
      pulls += 1;
      if (pulls > 8) {
        controller.close();
        controller.byobRequest?.respond(0);
        return;
      }
      const view = controller.byobRequest?.view;
      if (view) {
        const n = Math.min(view.byteLength, chunk.byteLength);
        new Uint8Array(view.buffer, view.byteOffset, n).set(chunk.subarray(0, n));
        controller.byobRequest!.respond(n);
      } else {
        controller.enqueue(chunk);
      }
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.ok(pulls <= 3, `read ${pulls} chunks before giving up`);
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard reads a card of 16,384 characters, including a multibyte character split across chunks', async () => {
  const card = { name: 'N€', about: 'A', services: [{ name: 'chat', priceMicro: 2500 }] };
  const json = JSON.stringify(card);
  const pad = 16_384 - json.length;
  const text = `${json.slice(0, -1)},"p":"${'a'.repeat(pad - 7)}"}`;
  assert.equal(text.length, 16_384);
  const bytes = new TextEncoder().encode(text);
  const euroAt = bytes.indexOf(0xe2);
  assert.ok(euroAt > 0);
  const body = new ReadableStream<Uint8Array>({
    type: 'bytes',
    start(controller) {
      controller.enqueue(bytes.slice(0, euroAt + 1));
      controller.enqueue(bytes.slice(euroAt + 1));
      controller.close();
    },
  });
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  try {
    const got = await fetchCard(CARD_URL);
    assert.ok(got);
    assert.equal(got.name, 'N€');
    assert.equal(got.about, 'A');
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard bounds a card served as one oversized chunk and cancels the reader', async () => {
  const huge = new TextEncoder().encode('x'.repeat(1_000_000));
  let filled = 0;
  let maxView = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    type: 'bytes',
    pull(controller) {
      const view = controller.byobRequest?.view;
      if (view) {
        maxView = Math.max(maxView, view.byteLength);
        const n = Math.min(view.byteLength, huge.byteLength - filled);
        new Uint8Array(view.buffer, view.byteOffset, n).set(huge.subarray(filled, filled + n));
        filled += n;
        controller.byobRequest!.respond(n);
        return;
      }
      controller.enqueue(huge);
      filled = huge.byteLength;
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.equal(cancelled, true);
    assert.ok(maxView <= 16_385, `BYOB view was ${maxView} bytes`);
    assert.ok(filled <= 16_385, `filled ${filled} bytes of a ${huge.byteLength}-byte chunk`);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard still reads a card inside the limit', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(CARD), { status: 200 })) as typeof fetch;
  try {
    assert.deepEqual(await fetchCard(CARD_URL), CARD);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard falls back to a default reader when the body is not a byte stream', async () => {
  const original = globalThis.fetch;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(CARD)));
      controller.close();
    },
  });
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  try {
    assert.deepEqual(await fetchCard(CARD_URL), CARD);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard cancels a non-BYOB oversized card once the decoded text passes the cap', async () => {
  let pulls = 0;
  let cancelled = false;
  const chunk = new TextEncoder().encode('x'.repeat(8192));
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls > 8) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.ok(pulls <= 3, `read ${pulls} chunks before giving up`);
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard stops a body that only returns empty reads instead of spinning', async () => {
  let reads = 0;
  let cancelled = false;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: async () => {
          reads += 1;
          return { done: false, value: new Uint8Array(0) };
        },
        cancel: async () => {
          cancelled = true;
        },
        releaseLock: () => undefined,
      }),
      cancel: async () => undefined,
    },
  })) as unknown as typeof fetch;
  try {
    const started = Date.now();
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.equal(cancelled, true);
    assert.ok(reads <= 1025, `read ${reads} empty chunks`);
    assert.ok(Date.now() - started < 2000, 'empty reads did not finish promptly');
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard gives nothing when the card body breaks mid-read', async () => {
  const body = new ReadableStream<Uint8Array>({
    type: 'bytes',
    pull(controller) {
      controller.error(new Error('mid-body'));
    },
  });
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
  } finally {
    globalThis.fetch = original;
  }
});

/** A body that is not a byte stream, as in Firefox and Safari, and what became of it. */
function defaultBody(chunks: Uint8Array[]): { body: ReadableStream<Uint8Array>; seen: { pulls: number; cancelled: boolean } } {
  const seen = { pulls: 0, cancelled: false };
  const left = [...chunks];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      seen.pulls += 1;
      const next = left.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
    cancel() {
      seen.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { body, seen };
}

test('fetchCard decodes no more than the cap from one oversized chunk of a default reader', async () => {
  const { body, seen } = defaultBody([new TextEncoder().encode('x'.repeat(1_000_000))]);
  const original = globalThis.fetch;
  const decode = TextDecoder.prototype.decode;
  let decoded = 0;
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
  TextDecoder.prototype.decode = function (this: TextDecoder, input, options) {
    decoded += input?.byteLength ?? 0;
    return decode.call(this, input, options);
  };
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.equal(seen.cancelled, true);
    assert.ok(decoded <= 16_385, `decoded ${decoded} bytes of a 1,000,000-byte chunk`);
  } finally {
    TextDecoder.prototype.decode = decode;
    globalThis.fetch = original;
  }
});

test('fetchCard reads a multibyte card at the cap from one chunk of a default reader', async () => {
  const head = '{"name":"N","about":"A","services":[],"p":"';
  const text = `${head}${'€'.repeat(16_384 - head.length - 2)}"}`;
  assert.equal(text.length, 16_384);
  const bytes = new TextEncoder().encode(text);
  const { body } = defaultBody([bytes]);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { 'content-length': String(bytes.byteLength) } })) as typeof fetch;
  try {
    assert.deepEqual(await fetchCard(CARD_URL), { name: 'N', about: 'A', services: [] });
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard refuses a card whose declared size cannot fit the cap, without reading it', async () => {
  const { body, seen } = defaultBody([new TextEncoder().encode(JSON.stringify(CARD))]);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { 'content-length': '1000000' } })) as typeof fetch;
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.deepEqual(seen, { pulls: 0, cancelled: true });
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard still stops at the cap when the declared size is too small', async () => {
  const chunk = new TextEncoder().encode('x'.repeat(8192));
  const { body, seen } = defaultBody(Array.from({ length: 8 }, () => chunk));
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { 'content-length': '10' } })) as typeof fetch;
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.deepEqual(seen, { pulls: 3, cancelled: true });
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard does not follow a redirect', async () => {
  const original = globalThis.fetch;
  let redirect: RequestRedirect | undefined;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    redirect = init?.redirect;
    throw new TypeError('redirect mode is set to error');
  }) as typeof fetch;
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.equal(redirect, 'error');
  } finally {
    globalThis.fetch = original;
  }
});

test('fetchCard cancels the body of an error response instead of leaving it to download', async () => {
  const { body, seen } = defaultBody([new TextEncoder().encode('x'.repeat(8192))]);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 500 })) as typeof fetch;
  try {
    assert.equal(await fetchCard(CARD_URL), undefined);
    assert.deepEqual(seen, { pulls: 0, cancelled: true });
  } finally {
    globalThis.fetch = original;
  }
});
