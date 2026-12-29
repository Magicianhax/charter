import { createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, renameSync, statSync } from 'node:fs';
import type { NextFunction, Request, Response } from 'express';

/**
 * One line per request, so the operator can see whether an index or an agent ever reaches the door.
 * Deliberately not here: the client IP, the query string, the body, and every header but the user agent
 * and the referrer's host. In the IP's place, `v`: a short code made from the IP with a secret held only in
 * memory and replaced every UTC day, so one visitor's requests read as one within a day, and no code can
 * be turned back into an address or matched across days. Lease, grant and allowance ids are bearer tokens (whoever holds one reads
 * the lease), so a 32+ hex path segment is logged as `:id`, never raw.
 */
export interface RequestEntry {
  /** ISO time the response finished. */
  t: string;
  m: string;
  /** Path only, cut to MAX_PATH. */
  p: string;
  s: number;
  ms: number;
  /** The User-Agent, cut to MAX_UA. Absent when the client sent none. */
  ua?: string;
  /** The Referer's host, never its path. Absent when there is none or it does not parse. */
  ref?: string;
  /** The visitor code (see above). Absent when the request has no client IP. */
  v?: string;
  /** The request carried an x402 payment header (valid or not). */
  paid: boolean;
}

export type RequestSink = (e: RequestEntry) => void;

export const MAX_PATH = 200;
export const MAX_UA = 200;
/** Where the file rolls to `<file>.1`, so the log holds at most twice this. */
export const REQUEST_LOG_MAX_BYTES = 5 * 1024 * 1024;

function refererHost(h: string | undefined): string | undefined {
  if (!h) return undefined;
  try {
    return new URL(h).host || undefined;
  } catch {
    return undefined;
  }
}

/** A path segment that looks like a bearer id: 32+ lowercase hex chars (lease, grant, allowance ids). */
const ID_SEGMENT = /^[0-9a-f]{32,}$/;

/** Rounds of decoding a segment gets. Each costs the whole segment, so an unlimited loop lets one long URL hold the door up. */
const MAX_DECODES = 25;

/** The id a segment spells once decoded until it stops changing; undefined when it is nested past MAX_DECODES. */
function fullyDecoded(seg: string): string | undefined {
  let decoded = seg;
  for (let round = 0; round < MAX_DECODES; round++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      // An invalid escape (a trailing `%zz`) must not shield the id in
      // front of it: decode the escapes that are valid and judge what
      // remains, invalid tail and all, in redactPath.
      const salvaged = decoded.replace(/%[0-9a-f]{2}/gi, (escape) => String.fromCharCode(parseInt(escape.slice(1), 16)));
      if (salvaged === decoded) return decoded;
      decoded = salvaged;
      continue;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  return undefined;
}

/** Replace bearer-looking path segments with `:id`, keeping the route shape for the operator. */
export function redactPath(p: string): string {
  return p
    .split('/')
    .map((seg) => {
      // Express decodes percent-encoding before a route reads its id, so `%61bc…` reaches the lease
      // as the raw id while `req.path` still spells it encoded; judge the decoded segment too.
      // An id respelled in uppercase or encoded twice decodes straight back to the same bearer
      // id, so judge the fully-decoded, lowercased segment — the log must never keep a
      // spelling any log reader can turn back into the id.
      // One nested too deep to judge is hidden as an id too.
      const spelled = fullyDecoded(seg);
      if (spelled === undefined) return ':id';
      const lower = spelled.toLowerCase();
      // A leftover `%` is an escape that never decoded; if a bearer-length
      // hex run survives beside it, fail closed rather than log the id raw.
      return ID_SEGMENT.test(lower) || (lower.includes('%') && /[0-9a-f]{32,}/.test(lower)) ? ':id' : seg;
    })
    .join('/');
}

/** Hex characters kept of a visitor code: enough to tell a day's visitors apart, too few to be a fingerprint. */
export const VISITOR_HEX = 10;
const DAY_MS = 86_400_000;

/**
 * Codes for client IPs: HMAC-SHA256 under a random secret that lives only in this closure and is drawn
 * afresh when the UTC day changes. Yesterday's secret is gone, so yesterday's codes cannot be recomputed.
 */
export function visitorCodes(now: () => number = Date.now, secret: () => Buffer = () => randomBytes(32)): (ip: string | undefined) => string | undefined {
  let day = -1;
  let key: Buffer = Buffer.alloc(0);
  return (ip) => {
    if (!ip) return undefined;
    const d = Math.floor(now() / DAY_MS);
    if (d !== day) {
      day = d;
      key = secret();
    }
    return createHmac('sha256', key).update(ip).digest('hex').slice(0, VISITOR_HEX);
  };
}

/** Express middleware: hands `sink` one entry when each response finishes. A failing sink never touches the request. */
export function logRequests(sink: RequestSink, now: () => number = Date.now, visitor: (ip: string | undefined) => string | undefined = visitorCodes(now)) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = now();
    // `req.path` is rewritten inside a mounted router, so it is read here, before any route runs.
    const p = redactPath(req.path).slice(0, MAX_PATH);
    res.once('finish', () => {
      const end = now();
      const ua = req.get('user-agent')?.slice(0, MAX_UA);
      const ref = refererHost(req.get('referer'));
      const paid = req.headers['payment-signature'] !== undefined || req.headers['x-payment'] !== undefined;
      try {
        const v = visitor(req.ip);
        sink({ t: new Date(end).toISOString(), m: req.method, p, s: res.statusCode, ms: end - start, ...(ua ? { ua } : {}), ...(ref ? { ref } : {}), ...(v ? { v } : {}), paid });
      } catch {
        // The log is for the operator's curiosity; a request never pays for it.
      }
    });
    next();
  };
}

/** A sink appending JSON lines to `file`, rolling it to `<file>.1` past `maxBytes`. */
export function fileRequestSink(file: string, maxBytes: number = REQUEST_LOG_MAX_BYTES): RequestSink {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    // No log yet.
  }
  return (e) => {
    const line = `${JSON.stringify(e)}\n`;
    const bytes = Buffer.byteLength(line);
    if (size > 0 && size + bytes > maxBytes) {
      renameSync(file, `${file}.1`);
      size = 0;
    }
    appendFileSync(file, line, { mode: 0o600 });
    size += bytes;
  };
}
