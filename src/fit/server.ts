// The resident's public face on port 8080: its card, its free facts page, and the fit service. A buyer posts an
// sh script and pays; the service opens a fresh home, runs the script there, and reports what it measured.
// Order on a paid call: the body is checked, then room for a run, then the payment, and the payment is settled
// only once the job is taken, so nobody pays for a run that cannot start.
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SCRIPT_SECONDS } from './harness.js';
import { MAX_RUNS_DAY, MAX_SCRIPT_BYTES, parseRequest, publicJob, type FitJob, type FitStore } from './jobs.js';

export const CARD_PATH = '/.well-known/charter-card.json';
/** The most of a request body read: the script limit plus room for JSON escaping. */
export const MAX_BODY_BYTES = 6 * MAX_SCRIPT_BYTES + 1024;

export interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  isHtml?: boolean;
}

export type Settled = { ok: true; headers: Record<string, string>; payer?: string; tx?: string } | { ok: false; answer: Answer };

export interface Payments {
  /** A request with no valid payment gets `reject` (the 402). One with a payment that verifies gets `settle`. */
  check(req: IncomingMessage): Promise<{ kind: 'reject'; answer: Answer } | { kind: 'paid'; settle: (responseBody: Buffer) => Promise<Settled> }>;
}

export interface FitDeps {
  store: FitStore;
  payments: Payments;
  /** Starts the run and returns at once; the run writes its result to the store. */
  run: (job: FitJob) => void;
  /** True when a home can be opened without taking the last free one. */
  homeFree: () => Promise<boolean>;
  cardFile: string;
  aboutFile: string;
  /** The price as the card and the info read say it, in micro-USDC. */
  priceMicro: number;
  now: () => number;
  log: (m: string) => void;
}

function send(res: ServerResponse, a: Answer): void {
  const text = a.body === undefined ? '' : a.isHtml || typeof a.body === 'string' || a.body instanceof Uint8Array ? a.body : JSON.stringify(a.body);
  const type = a.isHtml ? 'text/html; charset=utf-8' : typeof a.body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8';
  // Lower-case names, so a header the payment side sets replaces ours instead of doubling it.
  const headers = Object.fromEntries(Object.entries(a.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  res.writeHead(a.status, { 'content-type': type, 'cache-control': 'no-store', ...headers });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) over = true;
      else chunks.push(c);
    });
    req.on('end', () => resolve(over ? undefined : Buffer.concat(chunks)));
    req.on('error', () => resolve(undefined));
  });
}

export function usdc(micro: number): string {
  const whole = Math.floor(micro / 1_000_000);
  const frac = String(micro % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

export function fitInfo(d: Pick<FitDeps, 'store' | 'priceMicro' | 'now'>): Record<string, unknown> {
  return {
    service: 'Does my install fit in a Charter home?',
    what: `POST an sh script. It runs in a fresh Charter home (1 CPU, 1 GiB, the same image a renter gets), for at most ${SCRIPT_SECONDS} seconds. The answer says whether it ended, its exit code and seconds, memory in use before, at its peak and after, disk before and after, the end of its output, and the seconds from asking for the home (the payment of its first hour included) to an SSH login.`,
    call: { method: 'POST', path: '/v1/fit', body: { script: `<sh script, at most ${MAX_SCRIPT_BYTES} bytes>`, as: 'tenant (default) or root (apt works)' } },
    price: { usdc: usdc(d.priceMicro), micro: d.priceMicro, how: 'x402, exact, USDC on Base. The 402 answer carries the terms.' },
    then: 'The answer to a paid POST is 202 with an id. Read GET /v1/fit/<id> (free) about once a minute until status is done.',
    limits: { atATime: 1, perDay: MAX_RUNS_DAY, ...d.store.left(d.now()) },
    terms: [
      'The script runs on a host whose operator can read the disk, and leaves through a shared hidden exit: put no secret in it.',
      'The home is thrown away: nothing in it is kept for you, and the report is kept for 7 days.',
      'No refund. If no home came up, the same job can be retried free: the status read says how.',
      'A run that ends badly (killed, timed out, a failed script) is still a measurement and is not retried free.',
    ],
  };
}

const ID = /^\/v1\/fit\/([0-9a-f]{32})(\/retry)?$/;

/** Seconds until the UTC day rolls over and the daily caps reset: the Retry-After of a daily_cap refusal. */
export function secondsToUtcMidnight(now: number): number {
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((midnight - now) / 1000));
}

export function fitHandler(d: FitDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const file = (res: ServerResponse, path: string, type: string): void => {
    try {
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*' }).end(readFileSync(path));
    } catch {
      send(res, { status: 503, body: 'unavailable\n' });
    }
  };

  return async (req, res) => {
    try {
      const path = (req.url ?? '').split('?')[0]!;
      const now = d.now();
      if (req.method === 'GET' && path === CARD_PATH) return file(res, d.cardFile, 'application/json; charset=utf-8');
      if (req.method === 'GET' && path === '/about') return file(res, d.aboutFile, 'text/plain; charset=utf-8');
      if (req.method === 'GET' && path === '/v1/fit') return send(res, { status: 200, body: fitInfo(d) });

      const m = ID.exec(path);
      if (m && req.method === 'GET' && !m[2]) {
        const job = d.store.get(m[1]!, now);
        return send(res, job ? { status: 200, body: publicJob(job) } : { status: 404, body: { error: 'not_found' } });
      }
      if (m && req.method === 'POST' && m[2]) {
        req.resume();
        const why = d.store.retryBlocked(m[1]!, now);
        if (why === 'not_found') return send(res, { status: 404, body: { error: why } });
        if (why === 'not_retryable') return send(res, { status: 409, body: { error: why } });
        if (why) return send(res, { status: 503, headers: { 'retry-after': why === 'busy' ? '600' : String(secondsToUtcMidnight(now)) }, body: { error: why } });
        if (!(await d.homeFree())) return send(res, { status: 503, headers: { 'retry-after': '1800' }, body: { error: 'no_free_home' } });
        let job: FitJob;
        try {
          job = d.store.retry(m[1]!, d.now());
        } catch (e) {
          return send(res, { status: 503, headers: { 'retry-after': '600' }, body: { error: e instanceof Error ? e.message : 'busy' } });
        }
        d.run(job);
        return send(res, { status: 202, body: publicJob(job) });
      }

      if (req.method === 'POST' && path === '/v1/fit') {
        const raw = await readBody(req);
        if (!raw) return send(res, { status: 413, body: { error: 'body_too_large' } });
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          return send(res, { status: 400, body: { error: 'bad_request', hint: 'the body must be JSON: { "script": "<sh script>" }' } });
        }
        const r = parseRequest(parsed);
        if (!r.ok) return send(res, { status: 400, body: { error: 'bad_request', hint: r.error } });
        const blocked = d.store.blocked(now);
        if (blocked) return send(res, { status: 503, headers: { 'retry-after': blocked === 'busy' ? '600' : String(secondsToUtcMidnight(now)) }, body: { error: blocked, hint: blocked === 'busy' ? 'one run at a time: try again in ten minutes' : 'today\'s runs are used up: try again after 00:00 UTC' } });
        if (!(await d.homeFree())) return send(res, { status: 503, headers: { 'retry-after': '1800' }, body: { error: 'no_free_home', hint: 'the host has too few free homes right now' } });

        const pay = await d.payments.check(req);
        if (pay.kind === 'reject') return send(res, pay.answer);
        let job: FitJob;
        try {
          job = d.store.start(r, d.now());
        } catch (e) {
          // Another paid call took the run between the check and here. Nothing was settled.
          return send(res, { status: 503, headers: { 'retry-after': '600' }, body: { error: e instanceof Error ? e.message : 'busy' } });
        }
        const body = Buffer.from(JSON.stringify({ ...publicJob(job), result: `/v1/fit/${job.id}`, next: 'Read the result path about once a minute. A run takes two to fifteen minutes.' }));
        let settled: Settled;
        try {
          settled = await pay.settle(body);
        } catch (e) {
          d.store.drop(job.id, d.now());
          throw e;
        }
        if (!settled.ok) {
          d.store.drop(job.id, d.now());
          return send(res, settled.answer);
        }
        d.store.paid(job.id, settled.payer, settled.tx, d.now());
        d.log(`paid run ${job.id}${settled.tx ? ` (${settled.tx})` : ''}`);
        d.run(job);
        res.writeHead(202, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', ...settled.headers });
        res.end(body);
        return;
      }
      send(res, { status: 404, body: 'not found\n' });
    } catch (e) {
      d.log(`request failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) send(res, { status: 500, body: { error: 'internal' } });
      else res.end();
    }
  };
}
