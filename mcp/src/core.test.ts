import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BASE,
  BASE_USDC,
  CapError,
  MAX_PARTS,
  MAX_TEXT,
  POLL_MS,
  PayError,
  firstFitOffer,
  extend,
  sleepHome,
  wakeHome,
  grantStatus,
  lease,
  microToUsdc,
  onlyDoorExact,
  output,
  pitch,
  allowanceLink,
  allowanceStatus,
  allowanceStop,
  isSshKeyLine,
  rent,
  referralStatus,
  sshHow,
  runJob,
  usdcToMicro,
  type Answer,
  type Deps,
  type SpendBook,
} from './core.js';

const PAY_TO = '0xbD87E8Ff0691f0A924e5ce2A06821db818B62385';
const ID = 'a'.repeat(32);
const OFFER = { offerId: 'host:one', tickPrice: '7000', intervalSeconds: 3600, images: ['charter-job-python', 'charter-job-fetch', 'charter-home'] };

function book(maxDay = 250_000n): SpendBook & { days: Map<string, bigint> } {
  const days = new Map<string, bigint>();
  return {
    days,
    maxDay,
    spent: (d) => days.get(d) ?? 0n,
    reserve: (d, m) => {
      const next = (days.get(d) ?? 0n) + m;
      if (next > maxDay) return false;
      days.set(d, next);
      return true;
    },
    release: (d, m) => void days.set(d, (days.get(d) ?? 0n) - m),
  };
}

interface Fake extends Deps {
  paid: { path: string; json: any; limit: bigint }[];
  gets: string[];
  posts: { path: string; json: any }[];
  grantHeaders: (Record<string, string> | undefined)[];
  postHeaders: (Record<string, string> | undefined)[];
  postAnswer: Answer;
  spend: ReturnType<typeof book>;
}

/** A door in memory: `routes` answers the free reads, `onPay` the paid ones. The clock moves only when the code sleeps. */
function fake(routes: Record<string, Answer | (() => Answer)>, onPay?: (path: string, json: any) => Answer, o: { maxHour?: bigint; maxDay?: bigint } = {}): Fake {
  let t = Date.UTC(2026, 10, 18, 12);
  const f: Fake = {
    paid: [],
    gets: [],
    posts: [],
    grantHeaders: [],
    postHeaders: [],
    postAnswer: { status: 201, body: { grantId: 'g1', grantToken: 'tok', state: 'queued', next: 'wait' } },
    spend: book(o.maxDay),
    maxHour: o.maxHour ?? 10_000n,
    now: () => t,
    sleep: async (ms) => void (t += ms),
    post: async (path, json, headers) => {
      f.posts.push({ path, json });
      f.postHeaders.push(headers);
      return f.postAnswer;
    },
    get: async (path, headers) => {
      f.gets.push(path);
      f.grantHeaders.push(headers);
      const r = routes[path];
      if (!r) return { status: 404, body: { error: 'not_found' } };
      return typeof r === 'function' ? r() : r;
    },
    ...(onPay
      ? {
          pay: async (path: string, json: unknown, limit: bigint) => {
            f.paid.push({ path, json, limit });
            return onPay(path, json);
          },
        }
      : {}),
  };
  return f;
}

const offers: Answer = { status: 200, body: [OFFER] };
const rentOk = (): Answer => ({ status: 200, body: { leaseId: ID, state: 'running', paidIntervals: 1, paidThrough: Date.UTC(2026, 10, 18, 13) }, tx: '0xabc' });
const part = (o: unknown): Answer => ({ status: 200, body: { part: 0, parts: 1, data: Buffer.from(JSON.stringify(o)).toString('base64') } });

test('USDC amounts convert both ways and refuse anything that is not a plain decimal', () => {
  assert.equal(usdcToMicro('0.25'), 250_000n);
  assert.equal(usdcToMicro('1'), 1_000_000n);
  assert.equal(usdcToMicro('0.000001'), 1n);
  assert.equal(microToUsdc(7000n), '0.007');
  assert.equal(microToUsdc(1_000_000n), '1');
  for (const bad of ['', '-1', '1e3', '0.0000001', 'abc', '1.']) assert.throws(() => usdcToMicro(bad), /not a USDC amount/);
});

test('the policy signs only exact USDC on Base to the door payee, within the hourly cap', () => {
  const ok = { scheme: 'exact', network: BASE, asset: BASE_USDC, payTo: PAY_TO, amount: '7000' };
  const pick = onlyDoorExact(PAY_TO.toLowerCase(), 10_000n);
  assert.deepEqual(pick(2, [ok]), [ok]);
  const refused = [
    { ...ok, scheme: 'batch-settlement' },
    { ...ok, network: 'eip155:1' },
    { ...ok, asset: '0x0000000000000000000000000000000000000001' },
    { ...ok, payTo: '0x000000000000000000000000000000000000dEaD' },
    { ...ok, amount: '10001' },
    { ...ok, amount: '-1' },
    { ...ok, amount: '7e3' },
    { ...ok, amount: undefined },
  ];
  assert.deepEqual(pick(2, refused), []);
  assert.deepEqual(pick(2, [...refused, ok]), [ok]);
});

test('I2: the first offer in the door\'s order that runs the job is picked, whatever is cheaper later; no fitting offer is an error before any payment', async () => {
  const dear = { ...OFFER, offerId: 'host:dear', tickPrice: '9000' };
  const pythonOnly = { ...OFFER, offerId: 'host:py', tickPrice: '1000', images: ['charter-job-python'] };
  const d = { ...fake({ '/v1/offers': { status: 200, body: [dear, OFFER, pythonOnly] } }), maxHour: 10_000n };
  assert.equal((await firstFitOffer(d, { python: { script: 'x' } })).offerId, 'host:dear');
  assert.equal((await firstFitOffer(d, { urls: ['https://example.com'] })).offerId, 'host:dear');
  await assert.rejects(firstFitOffer(d, { home: { sshKeys: ['k'], image: 'charter-hermes' } }), /no machine on sale runs charter-hermes/);
  await assert.rejects(firstFitOffer({ ...fake({}), maxHour: 10_000n }, { urls: ['https://example.com'] }), /answered 404/);
});

test('I2: an offer over the hourly cap, funding waiting, or (for a home) with no free slot is skipped', async () => {
  const dear = { ...OFFER, offerId: 'host:dear', tickPrice: '20000' };
  const waiting = { ...OFFER, offerId: 'host:waiting', record: { funding: 'waiting' } };
  const full = { ...OFFER, offerId: 'host:full', home: { slots: 1, free: 0 } };
  const open = { ...OFFER, offerId: 'host:open', home: { slots: 1, free: 1 } };
  const d = { ...fake({ '/v1/offers': { status: 200, body: [dear, waiting, full, open] } }), maxHour: 10_000n };
  assert.equal((await firstFitOffer(d, { python: { script: 'x' } })).offerId, 'host:full');
  assert.equal((await firstFitOffer(d, { home: { sshKeys: ['k'] } })).offerId, 'host:open');
  // Only offers over the cap: the first is answered, so rent says what it costs.
  const over = { ...fake({ '/v1/offers': { status: 200, body: [dear, waiting] } }), maxHour: 10_000n };
  assert.equal((await firstFitOffer(over, { python: { script: 'x' } })).offerId, 'host:dear');
});

test('rent pays one interval on the first fitting offer and books it against the day', async () => {
  const d = fake({ '/v1/offers': offers }, rentOk);
  const r = await rent(d, { python: { script: 'print(1)' } });
  // The most the call may sign is the price read before it, not the hourly cap.
  assert.deepEqual(d.paid, [{ path: '/v1/rent', json: { python: { script: 'print(1)' }, offerId: 'host:one' }, limit: 7000n }]);
  assert.equal(r.leaseId, ID);
  assert.equal(r.paidUsdc, '0.007');
  assert.equal(r.tx, '0xabc');
  assert.equal(r.paidThrough, '2026-11-18T13:00:00Z');
  assert.equal(d.spend.spent('2026-11-18'), 7000n);
});

test('renting a returning home succeeds when the door pins it to a dearer listed host within maxHour, and releases unused reservation when opened cheaper', async () => {
  const cheap = { ...OFFER, offerId: 'host:cheap', tickPrice: '5000', home: { slots: 1, free: 1 } };
  const pinned = { ...OFFER, offerId: 'host:pinned', tickPrice: '9000', home: { slots: 1, free: 1 } };
  const routes = { '/v1/offers': { status: 200, body: [cheap, pinned] } };

  // Returning home: the door prices the 402 at host:pinned (9000), above firstFitOffer's 5000.
  let askedLimit = 0n;
  const returning = fake(routes, (_path, _json) => {
    if (askedLimit < 9000n) throw new PayError('no payment option within limit', false);
    return {
      status: 200,
      paid: 9000n,
      body: { leaseId: ID, state: 'running', paidIntervals: 1, paidThrough: Date.UTC(2026, 10, 18, 13), offer: pinned },
      tx: '0xpinned',
    };
  }, { maxHour: 10_000n });
  const origPay = returning.pay!;
  returning.pay = async (path, json, limit) => {
    askedLimit = limit;
    return origPay(path, json, limit);
  };
  const r1 = await rent(returning, { home: { sshKeys: ['ssh-ed25519 AAAA one'] } });
  assert.equal(r1.offerId, 'host:pinned');
  assert.equal(r1.paidUsdc, '0.009');
  assert.equal(returning.spend.spent('2026-11-18'), 9000n);

  // Fresh home: the door opens on host:cheap (5000); the excess 4000 reservation is released back to the day's book.
  const fresh = fake(routes, () => ({
    status: 200,
    paid: 5000n,
    body: { leaseId: ID, state: 'running', paidIntervals: 1, paidThrough: Date.UTC(2026, 10, 18, 13), offer: cheap },
    tx: '0xcheap',
  }), { maxHour: 10_000n });
  const r2 = await rent(fresh, { home: { sshKeys: ['ssh-ed25519 AAAA two'] } });
  assert.equal(r2.offerId, 'host:cheap');
  assert.equal(r2.paidUsdc, '0.005');
  assert.equal(fresh.spend.spent('2026-11-18'), 5000n);

  // Tight remaining day budget (6000 left: >= cheap 5000, < ceiling 9000): reservation clamps to 6000 so a
  // fresh home at 5000 still succeeds while a returning home pinned to 9000 is refused without signing.
  let tightLimit = 0n;
  const tightFresh = fake(routes, () => ({
    status: 200,
    paid: 5000n,
    body: { leaseId: ID, state: 'running', paidIntervals: 1, paidThrough: Date.UTC(2026, 10, 18, 13), offer: cheap },
    tx: '0xtight',
  }), { maxHour: 10_000n, maxDay: 10_000n });
  tightFresh.spend.reserve('2026-11-18', 4000n);
  const origTightPay = tightFresh.pay!;
  tightFresh.pay = async (path, json, limit) => {
    tightLimit = limit;
    return origTightPay(path, json, limit);
  };
  const r3 = await rent(tightFresh, { home: { sshKeys: ['ssh-ed25519 AAAA three'] } });
  assert.equal(tightLimit, 6000n);
  assert.equal(r3.offerId, 'host:cheap');
  assert.equal(r3.paidUsdc, '0.005');
  assert.equal(tightFresh.spend.spent('2026-11-18'), 9000n);

  const tightPinned = fake(routes, () => {
    throw new PayError('no payment option within limit', false);
  }, { maxHour: 10_000n, maxDay: 10_000n });
  tightPinned.spend.reserve('2026-11-18', 4000n);
  await assert.rejects(rent(tightPinned, { home: { sshKeys: ['ssh-ed25519 AAAA four'] } }), /no payment option within limit/);
  assert.equal(tightPinned.spend.spent('2026-11-18'), 4000n);

  // When even firstFitOffer (5000) exceeds remaining day budget (1000 left), CapError names 0.005 without sending.
  await assert.rejects(
    rent(tightFresh, { home: { sshKeys: ['ssh-ed25519 AAAA five'] } }),
    (e) => e instanceof CapError && /0.009 of 0.01 USDC spent today.*costs 0.005/.test(e.message),
  );
});

test('a price over the hourly cap is refused before anything is sent', async () => {
  const d = fake({ '/v1/offers': offers }, rentOk, { maxHour: 6999n });
  await assert.rejects(rent(d, { python: { script: 'x' } }), (e) => e instanceof CapError && /over this server's cap of 0.006999/.test(e.message));
  assert.equal(d.paid.length, 0);
  assert.equal(d.spend.spent('2026-11-18'), 0n);
});

test('the daily cap refuses the payment that would cross it, and counts only settled payments', async () => {
  const d = fake({ '/v1/offers': offers }, rentOk, { maxDay: 14_000n });
  await rent(d, { python: { script: 'x' } });
  await rent(d, { python: { script: 'x' } });
  await assert.rejects(rent(d, { python: { script: 'x' } }), (e) => e instanceof CapError && /0.014 of 0.014 USDC spent today/.test(e.message));
  assert.equal(d.paid.length, 2);
});

test('the reservation comes back only when nothing was signed or the signed payment was refused with a 402', async () => {
  const job = { python: { script: 'x' } } as const;
  const after = async (onPay: () => Answer, expect: RegExp): Promise<bigint> => {
    const d = fake({ '/v1/offers': offers }, onPay);
    await assert.rejects(rent(d, job), expect);
    return d.spend.spent('2026-11-18');
  };
  // The facilitator turned a signed payment down: an empty wallet, most often.
  assert.equal(await after(() => ({ status: 402, body: {}, reason: 'insufficient_funds', signed: true }), /turned down \(insufficient_funds\).*address to fund.*nothing was charged/s), 0n);
  // A 402 that names a settlement is not a refusal.
  assert.equal(await after(() => ({ status: 402, body: {}, tx: '0xabc', signed: true }), /turned down/), 7000n);
  // The door answered without ever being sent a payment.
  assert.equal(await after(() => ({ status: 409, body: { error: 'busy', leaseId: ID }, signed: false }), /busy.*lapses by itself/s), 0n);
  // Any other answer after a payment was signed is kept: the door holds an authorization it could settle.
  assert.equal(await after(() => ({ status: 409, body: { error: 'busy' }, signed: true }), /busy/), 7000n);
  assert.equal(await after(() => ({ status: 500, body: {}, signed: true }), /status 500/), 7000n);
  // No answer at all: kept if a payment had left, given back if it had not.
  assert.equal(await after(() => { throw new PayError('socket hang up', true); }, /socket hang up/), 7000n);
  assert.equal(await after(() => { throw new PayError('door down', false); }, /door down/), 0n);
  assert.equal(await after(() => { throw new Error('unknown'); }, /unknown/), 7000n);
});

test('an offer or lease with no usable price is refused before any payment', async () => {
  for (const tickPrice of ['0', '-5', '7e3', '', undefined, '9'.repeat(13)]) {
    const offer = { ...OFFER, tickPrice };
    const r = fake({ '/v1/offers': { status: 200, body: [offer] } }, rentOk);
    await assert.rejects(rent(r, { python: { script: 'x' } }), /no machine on sale/, String(tickPrice));
    const e = fake({ [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1, paidThrough: 0 }, offer } } }, rentOk);
    await assert.rejects(extend(e, ID, 3), /no usable price.*nothing was paid/, String(tickPrice));
    assert.equal(r.paid.length + e.paid.length, 0);
    assert.equal(e.spend.spent('2026-11-18'), 0n);
  }
});

test('with no wallet the paid tools say so and send nothing', async () => {
  const d = fake({ '/v1/offers': offers });
  await assert.rejects(rent(d, { python: { script: 'x' } }), /no wallet key/);
});

test('a public home\'s lease view says plain SSH', async () => {
  const d = fake({
    [`/v1/leases/${ID}`]: {
      status: 200,
      body: { lease: { state: 'running', paidIntervals: 1, paidThrough: Date.UTC(2026, 10, 18, 12, 40), access: { ssh: { host: '37.27.86.235', port: 22003, user: 'tenant' } } }, stopped: false },
    },
  });
  const { view } = await lease(d, ID);
  assert.equal(view.ssh?.how, 'Plain SSH: ssh -p 22003 tenant@37.27.86.235');
});

test('a lease view gives no ssh command for an address that is not a valid login', async () => {
  const onion = 'x'.repeat(56) + '.anyone';
  const bad = [
    { host: '-oProxyCommand=sh', port: 22003, user: 'tenant' },
    { host: 'box;rm -rf ~', port: 22003, user: 'tenant' },
    { host: 'fake.anyone', port: 22003, user: 'tenant' },
    { host: '127.0.0.1', port: 22003, user: 'tenant' },
    { host: '10.0.0.5', port: 22003, user: 'tenant' },
    { host: '192.168.1.1', port: 22003, user: 'tenant' },
    { host: '169.254.169.254', port: 22003, user: 'tenant' },
    { host: '0.0.0.0', port: 22003, user: 'tenant' },
    { host: 'localhost', port: 22003, user: 'tenant' },
    { host: 'router.local', port: 22003, user: 'tenant' },
    { host: '127.1', port: 22003, user: 'tenant' },
    { host: '0x7f.0.0.1', port: 22003, user: 'tenant' },
    { host: '0x7f.1', port: 22003, user: 'tenant' },
    { host: '0xa9.0xfe.0xa9.0xfe', port: 22003, user: 'tenant' },
    { host: '37.27.86.235', port: 0, user: 'tenant' },
    { host: '37.27.86.235', port: 70000, user: 'tenant' },
    { host: '37.27.86.235', port: '22003', user: 'tenant' },
    { host: '37.27.86.235', port: 22.5, user: 'tenant' },
    { host: '37.27.86.235', port: 22003, user: 'root' },
    { host: '37.27.86.235', port: 22003 },
    { host: onion, port: 2222, user: 'tenant' },
  ];
  for (const ssh of bad) {
    const d = fake({ [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1, access: { ssh } } } } });
    const { view } = await lease(d, ID);
    assert.match(view.ssh!.how, /not a valid ssh login/, JSON.stringify(ssh));
    assert.ok(!view.ssh!.how.includes(String(ssh.host)), `no value repeated: ${JSON.stringify(ssh)}`);
    assert.ok(!view.ssh!.how.includes(String(ssh.port)), `no port repeated: ${JSON.stringify(ssh)}`);
  }
  assert.equal(sshHow({ host: 'box.example.com', port: 22003, user: 'tenant' }), 'Plain SSH: ssh -p 22003 tenant@box.example.com');
  // A hex-looking label beside a real name is still a DNS name, not an inet_aton address.
  assert.equal(sshHow({ host: '0x7f.example.com', port: 22003, user: 'tenant' }), 'Plain SSH: ssh -p 22003 tenant@0x7f.example.com');
  assert.match(sshHow({ host: onion, port: 22, user: 'tenant' }), new RegExp(`tenant@${onion}`));
});

test('a home\'s lease view keeps the https address and the onion way in the host published', async () => {
  const onion = 'x'.repeat(56) + '.anyone';
  const access = {
    ssh: { host: '37.27.86.235', port: 22003, user: 'tenant' },
    onion: { host: onion, port: 22, user: 'tenant' },
    http: { url: 'https://habc123.homes.example.com', port: 8080 },
  };
  const d = fake({ [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1, access } } } });
  const { view } = await lease(d, ID);
  assert.deepEqual(view.http, { url: 'https://habc123.homes.example.com', port: 8080 });
  assert.equal(view.onion?.host, onion);
  assert.match(view.onion!.how, new RegExp(`Anyone client.*tenant@${onion}`));
  assert.equal(view.ssh?.how, 'Plain SSH: ssh -p 22003 tenant@37.27.86.235');

  for (const url of ['http://habc.example.com', 'https://u:p@habc.example.com', 'https://habc.example.com/x', 'https://-x.example.com', 'https://h.anyone', 'javascript:alert(1)', 42]) {
    const bad = fake({ [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1, access: { ...access, http: { url, port: 8080 } } } } } });
    const { view: v } = await lease(bad, ID);
    assert.equal(v.http, undefined, `no https address repeated: ${String(url)}`);
  }
  const plain = fake({ [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1, access: { ssh: access.ssh } } } } });
  const { view: p } = await lease(plain, ID);
  assert.ok(!('http' in p) && !('onion' in p), 'no access.http or access.onion: the view has neither');
});

test('a lease read says when a home is asleep and when it wakes, so paidThrough is not read as time awake', async () => {
  const read = async (sleep: unknown) =>
    (await lease(fake({ [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 3, sleep } } } }), ID)).view.asleep;
  assert.deepEqual(await read({ phase: 'asleep', wakeAt: Date.UTC(2026, 11, 19, 8) }), { wakeAt: '2026-12-19T08:00:00Z' });
  // A lease that ran out in its sleep keeps the record; it is over, not asleep.
  const over = await lease(fake({ [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'closed', closedReason: 'missed_tick', paidIntervals: 3, sleep: { phase: 'asleep' } } } } }), ID);
  assert.equal(over.view.asleep, undefined);
  assert.deepEqual(await read({ phase: 'stopping' }), { wakeAt: null });
  assert.equal(await read({ phase: 'awake', wakeAt: 1 }), undefined);
  assert.equal(await read(undefined), undefined);
});

test('a lease read shows the paid time left and a home\'s way in', async () => {
  const through = Date.UTC(2026, 10, 18, 12, 40);
  const d = fake({
    [`/v1/leases/${ID}`]: {
      status: 200,
      body: { lease: { state: 'running', paidIntervals: 3, paidThrough: through, access: { ssh: { host: 'x'.repeat(56) + '.anyone', port: 22, user: 'tenant' } } }, stopped: false },
    },
  });
  const { view } = await lease(d, ID);
  assert.equal(view.minutesLeft, 40);
  assert.equal(view.paidIntervals, 3);
  assert.equal(view.ssh?.user, 'tenant');
  assert.match(view.ssh!.how, /Anyone client/);
  await assert.rejects(lease(d, 'nope'), /32 lowercase hex/);
  await assert.rejects(lease(d, 'b'.repeat(32)), /does not know this lease/);
});

test('a python job comes back with its streams and exit code once it is done', async () => {
  let looks = 0;
  const d = fake(
    {
      '/v1/offers': offers,
      [`/v1/leases/${ID}`]: () => ({ status: 200, body: { lease: ++looks < 3 ? { state: 'running', paidIntervals: 1 } : { state: 'done', paidIntervals: 1, outputParts: 1 } } }),
      [`/v1/leases/${ID}/output/0`]: part({ kind: 'python', exitCode: 0, stdout: '4\n', stderr: '', seconds: 0.1 }),
    },
    rentOk,
  );
  const r = await runJob(d, { python: { script: 'print(2 + 2)' } }, 60);
  assert.equal(looks, 3);
  assert.deepEqual(r.output, { kind: 'python', exitCode: 0, seconds: 0.1, stdout: '4\n', stderr: '' });
  assert.equal(r.next, undefined);
  assert.equal(r.rented.paidUsdc, '0.007');
});

test('a job still running after the wait hands back the lease to collect later, with no second payment', async () => {
  const d = fake({ '/v1/offers': offers, [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1 } } } }, rentOk);
  const r = await runJob(d, { urls: ['https://example.com'] }, 20);
  assert.equal(r.output, undefined);
  assert.match(r.next!, /Still running.*charter_lease/);
  assert.equal(d.paid.length, 1);
});

test('a paid job whose state cannot be read still hands back its leaseId', async () => {
  const d = fake({ '/v1/offers': offers, [`/v1/leases/${ID}`]: { status: 503, body: {} } }, rentOk);
  const r = await runJob(d, { python: { script: 'x' } }, 10);
  assert.equal(r.lease.leaseId, ID);
  assert.match(r.next!, /could not be read \(the status read answered 503\)/);
});

test('a paid job whose output cannot be read still hands back its leaseId', async () => {
  const d = fake(
    {
      '/v1/offers': offers,
      [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'done', paidIntervals: 1, outputParts: 1 } } },
      [`/v1/leases/${ID}/output/0`]: { status: 502, body: {} },
    },
    rentOk,
  );
  const r = await runJob(d, { python: { script: 'x' } }, 10);
  assert.equal(r.rented.leaseId, ID);
  assert.equal(r.lease.state, 'done');
  assert.equal(r.output, undefined);
  assert.match(r.next!, /output could not be read.*charter_lease/);
});

test('a slow status read does not push runJob past its wait', async () => {
  let d: Fake;
  const slow = async () => {
    await d.sleep(30_000);
    return { status: 200, body: { lease: { state: 'running', paidIntervals: 1 } } };
  };
  d = fake({ '/v1/offers': offers, [`/v1/leases/${ID}`]: slow }, rentOk);
  const start = d.now();
  const r = await runJob(d, { python: { script: 'x' } }, 40);
  assert.ok(d.now() - start <= 40_000, `runJob took ${d.now() - start} ms of fake time`);
  assert.equal(
    d.gets.filter((p) => p === `/v1/leases/${ID}`).length,
    1,
    'only one status read starts before the wait ends',
  );
  assert.equal(r.lease.leaseId, ID);
  assert.match(r.next!, /charter_lease/);
  assert.equal(d.paid.length, 1);
});

test('a status read that never answers still ends runJob at its wait, not a poll past it', async () => {
  let d: Fake;
  let reads = 0;
  const readsLease = async () => {
    reads++;
    if (reads === 1) {
      // Answers 'running' after an odd delay, so the poll grid no longer lines up with the deadline.
      await d.sleep(4_999);
      return { status: 200, body: { lease: { state: 'running', paidIntervals: 1 } } };
    }
    return new Promise<Answer>(() => {});
  };
  d = fake({ '/v1/offers': offers, [`/v1/leases/${ID}`]: readsLease }, rentOk);
  const start = d.now();
  const r = await runJob(d, { python: { script: 'x' } }, 40);
  assert.ok(d.now() - start <= 40_000, `runJob took ${d.now() - start} ms of fake time`);
  assert.equal(
    d.gets.filter((p) => p === `/v1/leases/${ID}`).length,
    2,
    'two status reads start before the wait ends',
  );
  assert.equal(r.lease.leaseId, ID);
  assert.match(r.next!, /charter_lease/);
  assert.equal(d.paid.length, 1);
});

test('fetch output drops the screenshots and long text is cut', async () => {
  const long = 'y'.repeat(MAX_TEXT + 50);
  const two = Buffer.from(JSON.stringify({ pages: [{ url: 'https://a.example', text: long, jpegBase64: 'AAAA' }, { url: 'https://b.example', error: 'timeout', text: '' }] }));
  const d = fake({
    [`/v1/leases/${ID}/output/0`]: { status: 200, body: { part: 0, parts: 2, data: two.subarray(0, 100).toString('base64') } },
    [`/v1/leases/${ID}/output/1`]: { status: 200, body: { part: 1, parts: 2, data: two.subarray(100).toString('base64') } },
  });
  const out = (await output(d, ID, 2)) as { pages: any[] };
  assert.equal(out.pages.length, 2);
  assert.equal(out.pages[0].text.length, MAX_TEXT + '\n[cut: 50 more characters]'.length);
  assert.match(out.pages[0].screenshot, /^taken/);
  assert.equal(out.pages[0].jpegBase64, undefined);
  assert.equal(out.pages[1].error, 'timeout');
  await assert.rejects(output(d, ID, 3), /output part 2 answered 404/);
  // The door's own count is not trusted past a bound.
  await assert.rejects(output(d, ID, MAX_PARTS + 1), new RegExp(`at most ${MAX_PARTS} are read`));
  await assert.rejects(output(d, ID, 1e9), new RegExp(`at most ${MAX_PARTS} are read`));
  assert.equal(d.gets.length, 5);
  // A host's output is relayed as stored: a null page entry reads as an empty page, not a TypeError
  // the agent is told to retry for ever (the door's own copy, src/door/mcp.ts, already reads it so).
  const withNull = Buffer.from(JSON.stringify({ pages: [null, { url: 'https://b.example', text: 'hi' }] }));
  const dn = fake({
    [`/v1/leases/${ID}/output/0`]: { status: 200, body: { part: 0, parts: 1, data: withNull.toString('base64') } },
  });
  const outNull = (await output(dn, ID, 1)) as { pages: any[] };
  assert.deepEqual(outNull.pages, [
    { url: undefined, text: '', screenshot: 'none' },
    { url: 'https://b.example', text: 'hi', screenshot: 'none' },
  ]);
});

test('an output the host may store whole, past 3 MiB, is read in every part the door serves', async () => {
  // The host keeps result.json up to 8 MiB in 48 KiB parts, and the door serves up to 171 of them.
  const PART = 48 * 1024;
  const page = { url: 'https://a.example', text: 'z', jpegBase64: 'A'.repeat(3 * 1024 * 1024 + 1) };
  const whole = Buffer.from(JSON.stringify({ pages: [page] }));
  const parts = Math.ceil(whole.length / PART);
  assert.ok(parts > 64, `${parts} parts`);
  const routes: Record<string, Answer> = {};
  for (let n = 0; n < parts; n++) {
    routes[`/v1/leases/${ID}/output/${n}`] = { status: 200, body: { part: n, parts, data: whole.subarray(n * PART, (n + 1) * PART).toString('base64') } };
  }
  const out = (await output(fake(routes), ID, parts)) as { pages: any[] };
  assert.deepEqual(out.pages, [{ url: 'https://a.example', text: 'z', screenshot: 'taken (not returned here; it is in the raw output part)' }]);
});

test('extend pays the next intervals in order from the host\'s own count', async () => {
  let paidIntervals = 2;
  const d = fake(
    { [`/v1/leases/${ID}`]: () => ({ status: 200, body: { lease: { state: 'running', paidIntervals, paidThrough: 0 }, offer: OFFER } }) },
    (_path, json) => {
      assert.equal(json.index, paidIntervals);
      paidIntervals++;
      return { status: 200, body: { paidIntervals, paidThrough: Date.UTC(2026, 10, 18, 12 + paidIntervals) }, tx: `0x${paidIntervals}` };
    },
  );
  const r = await extend(d, ID, 3);
  assert.deepEqual(d.paid.map((p) => p.json.index), [2, 3, 4]);
  assert.deepEqual(d.paid.map((p) => p.limit), [7000n, 7000n, 7000n]);
  assert.equal(r.hoursPaid, 3);
  assert.equal(r.paidUsdc, '0.021');
  assert.deepEqual(r.txs, ['0x3', '0x4', '0x5']);
  assert.equal(r.paidThrough, '2026-11-18T17:00:00Z');
  assert.equal(d.spend.spent('2026-11-18'), 21_000n);
});

test('extend stops at the first refusal and reports what it did pay', async () => {
  let n = 0;
  const d = fake(
    { [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1, paidThrough: 0 }, offer: OFFER } } },
    () => (++n === 1 ? { status: 200, body: { paidThrough: Date.UTC(2026, 10, 18, 14) } } : { status: 402, body: {}, reason: 'insufficient_funds', signed: true }),
  );
  const r = await extend(d, ID, 5);
  assert.equal(r.hoursPaid, 1);
  assert.match(r.stopped!, /insufficient_funds/);
  assert.equal(d.spend.spent('2026-11-18'), 7000n);
});

test('extend stops at the daily cap part way and refuses outright when nothing fits', async () => {
  const routes = { [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1, paidThrough: 0 }, offer: OFFER } } };
  const ok = (): Answer => ({ status: 200, body: { paidThrough: Date.UTC(2026, 10, 18, 14) } });
  const some = fake(routes, ok, { maxDay: 15_000n });
  const r = await extend(some, ID, 4);
  assert.equal(r.hoursPaid, 2);
  assert.match(r.stopped!, /day's cap is reached/);
  const none = fake(routes, ok, { maxDay: 6_000n });
  await assert.rejects(extend(none, ID, 1), CapError);
  assert.equal(none.paid.length, 0);
});

test('extend refuses a lease that is over and pays nothing', async () => {
  const d = fake({ [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'closed', closedReason: 'missed_tick', paidIntervals: 4 }, offer: OFFER } } }, rentOk);
  await assert.rejects(extend(d, ID, 1), /the lease is over \(missed_tick\)/);
  assert.equal(d.paid.length, 0);
});

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL6GHRl6kuACvtyvt4Dact1/vOFOty0ZmRPBMUeSCR2k test@charter';
const JUNK_KEY = 'ssh-ed25519 AAAA one';
const RSA_1024 = 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQC8yoPDCF7LDYWpIV2PQypz2RbO1JJfrmw6rbphmEcZ0CB0XT4dzM1RBfOIZ/LkcNdg+H6ZRBoJCmyMYPHuc8fKy0dPSFlcvYkco85F0NZJcaHSDAbG/X2Sf8ccb+qGRAb/8OsZqSi2qgw0OV5VK0pM3u7XIZCDoBuzJPxJGSNZHQ==';
test('isSshKeyLine refuses an RSA key sshd would refuse', () => {
  const field = (b: Buffer) => {
    const h = Buffer.alloc(4);
    h.writeUInt32BE(b.length, 0);
    return Buffer.concat([h, b]);
  };
  const rsa = (e: Buffer, n: Buffer) =>
    'ssh-rsa ' + Buffer.concat([field(Buffer.from('ssh-rsa')), field(e), field(n)]).toString('base64');
  const e = Buffer.from([1, 0, 1]);
  const n1024 = Buffer.concat([Buffer.from([0x00, 0x80]), Buffer.alloc(126, 1)]);
  assert.equal(isSshKeyLine(RSA_1024), true, 'a real 1024-bit RSA key still passes');
  const short =
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAQQD/AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQED';
  for (const [why, line] of [
    ['a 512-bit modulus', short],
    ['a 1023-bit modulus', rsa(e, Buffer.concat([Buffer.from([0x7f]), Buffer.alloc(127, 0xff)]))],
    ['a negative exponent', rsa(Buffer.from([0x80]), n1024)],
    ['a negative modulus', rsa(e, Buffer.concat([Buffer.from([0x80]), Buffer.alloc(127, 1)]))],
    ['a zero exponent', rsa(Buffer.from([0]), n1024)],
    ['a zero modulus', rsa(e, Buffer.alloc(128, 0))],
    ['an exponent of 1', rsa(Buffer.from([1]), n1024)],
    ['an even exponent', rsa(Buffer.from([2]), n1024)],
    ['an even 1024-bit modulus', rsa(e, Buffer.concat([Buffer.from([0x00, 0x80]), Buffer.alloc(125, 1), Buffer.from([0])]))],
  ] as const) assert.equal(isSshKeyLine(line), false, why);
});
test('the door\'s 409 busy is a payment already in flight, not a full machine; the host\'s busy still says full', async () => {
  const notFull = (e: unknown) => !/slot is taken/.test((e as Error).message);
  // The door's tick guard: another payment on this lease has not answered yet (src/door/server.ts tickGuard).
  const leaseRoute = { [`/v1/leases/${ID}`]: { status: 200, body: { lease: { state: 'running', paidIntervals: 1, paidThrough: 0 }, offer: OFFER } } };
  const tick = fake(leaseRoute, () => ({ status: 409, body: { error: 'busy' }, signed: true }));
  await assert.rejects(extend(tick, ID, 1), (e) => notFull(e) && /another payment.*in flight \(busy\)/s.test((e as Error).message));
  // The door's rent guard: this wallet already has a rent in flight. Nothing was opened.
  const rentBusy = fake({ '/v1/offers': offers }, () => ({ status: 409, body: { error: 'busy' }, signed: true }));
  await assert.rejects(rent(rentBusy, { python: { script: 'x' } }), (e) => notFull(e) && /another payment.*in flight \(busy\)/s.test((e as Error).message));
  // The host had no free slot: the door answers 502 with the lease the host closed.
  const full = fake({ '/v1/offers': offers }, () => ({ status: 502, body: { error: 'busy', leaseId: ID, state: 'closed', closedReason: 'busy' }, signed: true }));
  await assert.rejects(rent(full, { python: { script: 'x' } }), /every slot is taken/);
});


test('pitch posts to /v1/grants and returns the token', async () => {
  const d = fake({}, rentOk);
  const r = await pitch(d, { name: 'Ada', pitch: 'I run a small bot', sshKeys: [KEY], image: 'charter-hermes', link: 'https://example.com/a' });
  assert.deepEqual(r, { grantId: 'g1', grantToken: 'tok', next: 'wait' });
  assert.deepEqual(d.posts, [{ path: '/v1/grants', json: { name: 'Ada', pitch: 'I run a small bot', sshKeys: [KEY], image: 'charter-hermes', link: 'https://example.com/a' } }]);
  assert.equal(d.paid.length, 0, 'a pitch never pays');
  assert.equal(d.spend.spent('2026-11-18'), 0n);
});

test('pitch sends foundVia trimmed, and leaves a blank one out', async () => {
  const d = fake({}, rentOk);
  await pitch(d, { name: 'Ada', pitch: 'x', sshKeys: [KEY], foundVia: '  an Exa search ' });
  await pitch(d, { name: 'Ada', pitch: 'x', sshKeys: [KEY], foundVia: '   ' });
  assert.equal((d.posts[0]!.json as { foundVia?: string }).foundVia, 'an Exa search');
  assert.equal('foundVia' in (d.posts[1]!.json as object), false);
});

test('pitch checks its input before any request and names the door error when refused', async () => {
  const d = fake({});
  const base = { name: 'Ada', pitch: 'x', sshKeys: [KEY] };
  for (const bad of [
    { ...base, name: '' },
    { ...base, name: 'n'.repeat(81) },
    { ...base, pitch: '' },
    { ...base, pitch: 'p'.repeat(2001) },
    { ...base, sshKeys: [] },
    { ...base, sshKeys: [KEY, KEY, KEY, KEY, KEY, KEY, KEY, KEY, KEY] },
    { ...base, sshKeys: ['-----BEGIN OPENSSH PRIVATE KEY-----'] },
    { ...base, sshKeys: [JUNK_KEY] },
    { ...base, sshKeys: [KEY.replace('test@charter', 'täst@laptop')] },
    { ...base, sshKeys: [KEY.replace(' test@charter', ' \ttest@charter')] },
    { ...base, image: 'other' as any },
    { ...base, link: 'http://example.com' },
    { ...base, link: 'https://user:secretpass@example.com/a' },
    { ...base, link: 'https://user@example.com/a' },
    { ...base, link: 'https://e.com/' + 'a'.repeat(200) },
    { ...base, foundVia: 'f'.repeat(201) },
  ]) await assert.rejects(pitch(d, bad), Error);
  assert.deepEqual(d.posts, []);
  const cases: [number, string, RegExp][] = [
    [503, 'fund_closed', /the fund is closed right now \(fund_closed\)/],
    [503, 'full', /the queue is full right now \(full\)/],
    [409, 'already_granted', /already_granted/],
    [429, 'rate_limited', /rate_limited/],
    [400, 'bad_keys', /bad_keys/],
  ];
  for (const [status, error, re] of cases) {
    d.postAnswer = { status, body: { error } };
    await assert.rejects(pitch(d, base), re);
  }
});

test('grantStatus reads GET /v1/grants/:id with the token header', async () => {
  const d = fake({ '/v1/grants/g1': { status: 200, body: { grantId: 'g1', state: 'approved', leaseId: ID } } });
  const r = await grantStatus(d, 'g1', 'tok');
  assert.equal((r as any).leaseId, ID);
  assert.deepEqual(d.grantHeaders, [{ 'x-grant-token': 'tok' }]);
  await assert.rejects(grantStatus(d, 'nope', 'tok'), /404|unknown|know/);
  const bad = fake({ '/v1/grants/g1': { status: 403, body: { error: 'bad_token' } } });
  await assert.rejects(grantStatus(bad, 'g1', 'wrong'), /the token does not match this grant/);
  await assert.rejects(grantStatus(d, '../x', 'tok'), /grantId/);
});

const AID = 'a'.repeat(32);
const LINK = { allowanceId: AID, ownerToken: 'owner-tok', approveUrl: 'https://charterhome.dev/allow/' + AID, state: 'waiting', next: 'wait' };

test('allowanceLink posts the keys, returns the token and a message for the person', async () => {
  const d = fake({});
  d.postAnswer = { status: 201, body: LINK };
  const r = await allowanceLink(d, { sshKeys: [KEY], image: 'charter-hermes' });
  assert.deepEqual(d.posts, [{ path: '/v1/allowances', json: { sshKeys: [KEY], image: 'charter-hermes' } }]);
  assert.equal(r.allowanceId, AID);
  assert.equal(r.ownerToken, 'owner-tok');
  assert.equal(r.approveUrl, LINK.approveUrl);
  for (const w of [/keeps this home paid/, /per 30 days/, /Coinbase/, /email/, /pop-up/, /one signature/, new RegExp(LINK.approveUrl)]) assert.match(r.message, w);
  assert.ok(!r.message.includes('owner-tok'), 'the token is for the agent, not the person');
  assert.match(r.forAgent, /ownerToken/);
  assert.match(r.forAgent, /active/);
  assert.ok(!r.message.includes(String.fromCharCode(0x2014)) && !r.forAgent.includes(String.fromCharCode(0x2014)));
  assert.equal(d.paid.length, 0);
});

test('allowanceLink checks keys before any request, refuses private keys, and maps door errors', async () => {
  const d = fake({});
  for (const keys of [[], [KEY, KEY, KEY, KEY, KEY, KEY, KEY, KEY, KEY], ['-----BEGIN OPENSSH PRIVATE KEY-----'], ['nonsense'], [JUNK_KEY]]) {
    await assert.rejects(allowanceLink(d, { sshKeys: keys }), Error);
  }
  await assert.rejects(allowanceLink(d, { sshKeys: ['-----BEGIN OPENSSH PRIVATE KEY-----'] }), /private key/);
  await assert.rejects(allowanceLink(d, { sshKeys: [KEY], image: 'other' as any }), /image/);
  assert.deepEqual(d.posts, []);
  d.postAnswer = { status: 404, body: { error: 'no_home' } };
  await assert.rejects(allowanceLink(d, { sshKeys: [KEY] }), /open the home and pay its first hour first/);
  d.postAnswer = { status: 409, body: { error: 'already_live' } };
  await assert.rejects(allowanceLink(d, { sshKeys: [KEY] }), (e: unknown) => {
    const m = (e as Error).message;
    // The door never names the live allowance; the agent is told one exists and to use its saved token.
    assert.match(m, /already has an approved allowance \(already_live\)/);
    assert.match(m, /ownerToken/);
    assert.doesNotMatch(m, /unknown/);
    return true;
  });
  d.postAnswer = { status: 429, body: { error: 'rate_limited' } };
  await assert.rejects(allowanceLink(d, { sshKeys: [KEY] }), /rate_limited/);
});

test('allowanceStatus reads the owner view with the token header', async () => {
  const d = fake({ [`/v1/allowances/${AID}`]: { status: 200, body: { allowanceId: AID, state: 'active' } } });
  const r = await allowanceStatus(d, AID, 'owner-tok');
  assert.equal((r as any).state, 'active');
  assert.deepEqual(d.grantHeaders, [{ 'x-allowance-token': 'owner-tok' }]);
  await assert.rejects(allowanceStatus(d, '../x', 'owner-tok'), /allowanceId/);
  await assert.rejects(allowanceStatus(d, AID, ' '), /ownerToken/);
  const bad = fake({ [`/v1/allowances/${AID}`]: { status: 403, body: { error: 'bad_token' } } });
  await assert.rejects(allowanceStatus(bad, AID, 'x'), /the token does not match this allowance/);
  await assert.rejects(allowanceStatus(fake({}), AID, 'x'), /does not know this allowance/);
});

test('allowanceStop posts with the token header and maps not_live', async () => {
  const d = fake({});
  d.postAnswer = { status: 200, body: { allowanceId: AID, state: 'stopping' } };
  const r = await allowanceStop(d, AID, 'owner-tok');
  assert.equal((r as any).state, 'stopping');
  assert.deepEqual(d.posts, [{ path: `/v1/allowances/${AID}/stop`, json: {} }]);
  assert.deepEqual(d.postHeaders, [{ 'x-allowance-token': 'owner-tok' }]);
  d.postAnswer = { status: 409, body: { error: 'not_live' } };
  await assert.rejects(allowanceStop(d, AID, 'owner-tok'), /not live/);
  d.postAnswer = { status: 403, body: { error: 'bad_token' } };
  await assert.rejects(allowanceStop(d, AID, 'x'), /the token does not match this allowance/);
  await assert.rejects(allowanceStop(d, '../x', 'x'), /allowanceId/);
});

const REF = '0x' + 'AbCdEf0123'.repeat(4);

test('rent sends referral in the body when given and leaves it out when not', async () => {
  const d = fake({ '/v1/offers': offers }, rentOk);
  await rent(d, { python: { script: 'print(1)' } }, REF);
  assert.deepEqual(d.paid[0]!.json, { python: { script: 'print(1)' }, offerId: 'host:one', referral: REF });
  const e = fake({ '/v1/offers': offers }, rentOk);
  await rent(e, { urls: ['https://example.com'] });
  assert.equal('referral' in e.paid[0]!.json, false);
  const n = fake({ '/v1/offers': offers }, rentOk);
  await rent(n, { urls: ['https://example.com'] }, null);
  assert.equal('referral' in n.paid[0]!.json, false, 'null is the same as not given');
});

test('a bad referral is refused before any request, and the door\'s bad_referral is said in plain words', async () => {
  const d = fake({ '/v1/offers': offers }, rentOk);
  for (const bad of ['0x123', 'abc', REF.slice(2), '0x' + 'g'.repeat(40), REF + '00']) {
    await assert.rejects(rent(d, { python: { script: 'print(1)' } }, bad), /referral must be a 0x address/);
  }
  assert.deepEqual(d.gets, []);
  assert.deepEqual(d.paid, []);
  const refused = fake({ '/v1/offers': offers }, () => ({ status: 400, body: { error: 'bad_referral' }, signed: false }));
  await assert.rejects(rent(refused, { python: { script: 'print(1)' } }, REF), /referral address was refused.*checksum.*nothing was charged/s);
});

const RS = { address: REF.toLowerCase(), bps: 1000, hours: 12, earned: '84000', paid: '50000', owed: '34000', held: false, payouts: [{ amount: '50000', tx: '0xdead', at: 1764000000000 }] };

test('referralStatus reads GET /v1/referrals/<address> and shows amounts in USDC too', async () => {
  const d = fake({ [`/v1/referrals/${REF}`]: { status: 200, body: RS } });
  const r: any = await referralStatus(d, REF);
  assert.deepEqual(d.gets, [`/v1/referrals/${REF}`]);
  assert.equal(r.bps, 1000);
  assert.equal(r.hours, 12);
  assert.equal(r.earned, '84000');
  assert.equal(r.earnedUsdc, '0.084');
  assert.equal(r.paidUsdc, '0.05');
  assert.equal(r.owedUsdc, '0.034');
  assert.equal(r.held, false);
  assert.equal('heldUsdc' in r, false);
  assert.deepEqual(r.payouts, [{ amount: '50000', amountUsdc: '0.05', tx: '0xdead', at: 1764000000000 }]);
});

test('referralStatus refuses a bad address before any request and maps the door\'s 400', async () => {
  const d = fake({});
  await assert.rejects(referralStatus(d, 'nope'), /0x address/);
  assert.deepEqual(d.gets, []);
  const bad = fake({ [`/v1/referrals/${REF}`]: { status: 400, body: { error: 'bad_referral' } } });
  await assert.rejects(referralStatus(bad, REF), /referral address was refused/);
  const other = fake({ [`/v1/referrals/${REF}`]: { status: 500, body: {} } });
  await assert.rejects(referralStatus(other, REF), /answered 500/);
});

const asleepBody = (wakeAt?: number): Answer => ({ status: 200, body: { lease: { id: ID, state: 'running', paidIntervals: 3, paidThrough: Date.UTC(2026, 10, 19, 12), sleep: { phase: 'stopping', hoursPerPaidHour: 12, ...(wakeAt === undefined ? {} : { wakeAt }) } } } });

test('sleepHome sends the door an absolute wake time and shows the lease asleep; it never pays', async () => {
  const d = fake({}, () => assert.fail('paid'));
  const at = d.now() + 480 * 60_000;
  d.postAnswer = asleepBody(at);
  const v = await sleepHome(d, ID, { wakeInMinutes: 480, everyMinutes: 1440, awakeMinutes: 30 });
  assert.deepEqual(v.asleep, { wakeAt: '2026-11-18T20:00:00Z' });
  assert.equal(v.minutesLeft, 1440);
  d.postAnswer = asleepBody();
  assert.deepEqual((await sleepHome(d, ID)).asleep, { wakeAt: null });
  await sleepHome(d, ID, { wakeAt: '2026-11-19T01:00:00+01:00' });
  assert.deepEqual(d.posts, [
    { path: `/v1/leases/${ID}/sleep`, json: { wakeAt: at, everyMinutes: 1440, awakeMinutes: 30 } },
    { path: `/v1/leases/${ID}/sleep`, json: {} },
    { path: `/v1/leases/${ID}/sleep`, json: { wakeAt: Date.UTC(2026, 10, 19, 0) } },
  ]);
  assert.equal(d.paid.length, 0);
});

test('sleepHome sends nothing for half a schedule, two wake times, or a time with no zone', async () => {
  const d = fake({});
  for (const ask of [{ everyMinutes: 60 }, { wakeInMinutes: 5, everyMinutes: 60 }, { everyMinutes: 60, awakeMinutes: 5 }, { wakeInMinutes: 5, wakeAt: '2027-01-01T00:00:00Z' }, { wakeAt: '2027-01-01T00:00:00' }, { wakeAt: 'soon' }, { wakeInMinutes: 1 }]) {
    await assert.rejects(sleepHome(d, ID, ask), /nothing was changed/, JSON.stringify(ask));
  }
  await assert.rejects(sleepHome(d, '../x'), /32 lowercase hex/);
  assert.deepEqual(d.posts, []);
});

test('sleep and wake refusals are said in words, and a lost answer is not called a refusal', async () => {
  const d = fake({});
  const says = async (status: number, body: unknown, want: RegExp) => {
    d.postAnswer = { status, body } as Answer;
    await assert.rejects(sleepHome(d, ID), want);
  };
  await says(409, { error: 'not_enough_paid', ticksNeeded: 2 }, /Pay 2 more hours first/);
  await says(409, { error: 'not_enough_paid', ticksNeeded: 1 }, /Pay 1 more hour first/);
  await says(409, { error: 'grant_home' }, /paid by a grant cannot sleep.*Nothing was changed/);
  await says(409, { error: 'sleep_full' }, /sleep place/);
  await says(502, { error: 'host_unreachable' }, /may or may not have changed/);
  d.postAnswer = { status: 200, body: { lease: { id: ID, state: 'running', paidIntervals: 3, paidThrough: d.now() } } };
  const v = await wakeHome(d, ID);
  assert.equal(v.asleep, undefined);
  assert.deepEqual(d.posts.at(-1), { path: `/v1/leases/${ID}/wake`, json: {} });
});
