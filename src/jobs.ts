import { createHash } from 'node:crypto';
import { FETCH_IMAGE, HERMES_IMAGE, HOME_IMAGE, HOME_IMAGES, JOB_IMAGES, PYTHON_IMAGE, RATTLE_IMAGE } from './images.js';
import { crateProblem, MAX_RATTLE_BYTES, MAX_RATTLE_FILES } from './rattle-crate.js';
import type { JobSpec } from './types.js';

export { MAX_RATTLE_BYTES, MAX_RATTLE_FILES };
export { FETCH_IMAGE, HERMES_IMAGE, HOME_IMAGE, HOME_IMAGES, JOB_IMAGES, PYTHON_IMAGE, RATTLE_IMAGE };

export const MAX_URLS = 5;
/** Largest script the python job takes. Keeps the open request small. */
export const MAX_SCRIPT_BYTES = 8 * 1024;

export const MAX_SSH_KEYS = 8;
/** Longest single key line. Fits a 4096-bit RSA key and keeps the open request small. */
export const MAX_SSH_KEY_BYTES = 1024;

// The key types a home takes; ssh-dss is long dead and security-key types are not supported.
const SSH_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) ([A-Za-z0-9+/]+={0,2})(?: [\x20-\x7e]*)?$/;

/**
 * Whether `b64` is a real SSH public key blob of `type`: canonical base64 that decodes to
 * length-prefixed wire-format fields which exactly consume the blob, the first naming the
 * declared type, and the fields that key type requires: an ed25519 key is exactly one 32-byte
 * field, an RSA key is exactly the two positive mpints (e, n) with an odd exponent of at least 3
 * and an odd modulus of at least 1024 bits (the floor sshd applies), and an ECDSA key is exactly
 * its curve name and one uncompressed point of that curve's length (65 bytes for nistp256, 97 for
 * nistp384, 133 for nistp521).
 * Without this, `ssh-ed25519 AAAA` or a payload whose embedded type differs from the declared
 * one would pass, get hashed into a homeId, and provision a paid home whose authorized_keys
 * sshd rejects — the renter pays for a box they cannot log into (#43, #1601).
 */
function sshMpintBits(mpint: Buffer): number {
  if (mpint.length === 0 || (mpint[0]! & 0x80) !== 0) return 0; // empty or negative
  let i = 0;
  while (i < mpint.length && mpint[i] === 0) i++;
  if (i === mpint.length) return 0;
  let bits = (mpint.length - i - 1) * 8;
  for (let v = mpint[i]!; v > 0; v >>= 1) bits++;
  return bits;
}

function sshMpintOdd(mpint: Buffer): boolean {
  return mpint.length > 0 && (mpint[mpint.length - 1]! & 1) === 1;
}

function isSshKeyBlob(type: string, b64: string): boolean {
  const raw = Buffer.from(b64, 'base64');
  if (raw.toString('base64') !== b64) return false; // non-canonical base64
  const fields: Buffer[] = [];
  let off = 0;
  while (off < raw.length) {
    if (off + 4 > raw.length) return false;
    const n = raw.readUInt32BE(off);
    off += 4;
    if (off + n > raw.length) return false;
    fields.push(raw.subarray(off, off + n));
    off += n;
  }
  if (fields.length < 2 || fields[0].toString('utf8') !== type) return false;
  if (type === 'ssh-ed25519') return fields.length === 2 && fields[1].length === 32;
  if (type === 'ssh-rsa') {
    const exp = fields[1]!;
    const mod = fields[2]!;
    // e = 1 is the identity, an even e is not a usable RSA exponent, and an even modulus is not a product of two primes.
    return fields.length === 3 && sshMpintBits(exp) >= 2 && sshMpintOdd(exp)
      && sshMpintBits(mod) >= 1024 && sshMpintOdd(mod);
  }
  // ecdsa-sha2-nistp{256,384,521}: the curve name, then one uncompressed point.
  const ECDSA: Record<string, { curve: string; point: number }> = {
    'ecdsa-sha2-nistp256': { curve: 'nistp256', point: 65 },
    'ecdsa-sha2-nistp384': { curve: 'nistp384', point: 97 },
    'ecdsa-sha2-nistp521': { curve: 'nistp521', point: 133 },
  };
  const ecdsa = ECDSA[type];
  if (!ecdsa) return false;
  return fields.length === 3 && fields[1].toString('utf8') === ecdsa.curve
    && fields[2].length === ecdsa.point && fields[2][0] === 0x04;
}

/**
 * The key set a home is for: `v` must be an array of 1 to MAX_SSH_KEYS authorized_keys lines. Each is cut to
 * `<type> <base64>` (the comment is dropped), then sorted and de-duplicated, so the same keys always give the
 * same set. Null when any line is not a key, or the count is out of range. The blob check is on by default;
 * `checkBlob: false` skips it (shape, count and byte length still apply) for keys that were already
 * accepted: the host re-validates a stored job on every create, including a restart, and a live home
 * opened with a junk key before the blob check must not close after the host upgrades.
 */
export function normalizeSshKeys(v: unknown, opts: { checkBlob?: boolean } = {}): string[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_SSH_KEYS) return null;
  const keys = new Set<string>();
  for (const line of v) {
    if (typeof line !== 'string') return null;
    const t = line.trim();
    if (Buffer.byteLength(t, 'utf8') > MAX_SSH_KEY_BYTES) return null;
    const m = SSH_KEY.exec(t);
    if (!m || (opts.checkBlob !== false && !isSshKeyBlob(m[1], m[2]))) return null;
    keys.add(`${m[1]} ${m[2]}`);
  }
  return [...keys].sort();
}

/** A home's identity: the first 16 hex of the SHA-256 of its normalized key set. */
export function homeIdOf(normalized: string[]): string {
  return createHash('sha256').update(normalized.join('\n')).digest('hex').slice(0, 16);
}

function isUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2000 || v.includes(',')) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** A script the python job will take: non-blank, no NUL, at most MAX_SCRIPT_BYTES of UTF-8. */
export function isScript(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && !v.includes('\0') && Buffer.byteLength(v, 'utf8') <= MAX_SCRIPT_BYTES;
}

export interface RattleRequest {
  files: Record<string, string>;
  prove: boolean;
}

/** A Rattle crate the job will take, or null. It has one root, src/main.rt or src/main.rs. `prove` is true unless it says false. */
export function rattleRequest(v: unknown): RattleRequest | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const { files, prove = true, ...rest } = v as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof prove !== 'boolean') return null;
  if (crateProblem(files) !== undefined) return null;
  const sorted = Object.fromEntries(Object.entries(files as Record<string, string>).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { files: sorted, prove };
}

export function rattleJob(r: RattleRequest): JobSpec {
  return { image: RATTLE_IMAGE, args: { FILES: JSON.stringify(r.files), PROVE: r.prove ? '1' : '0' } };
}

export function fetchJob(urls: string[]): JobSpec {
  return { image: FETCH_IMAGE, args: { URLS: urls.join(',') } };
}

export function pythonJob(script: string): JobSpec {
  return { image: PYTHON_IMAGE, args: { SCRIPT: script } };
}

export function isHomeImage(v: unknown): v is string {
  return typeof v === 'string' && HOME_IMAGES.includes(v);
}

export function homeJob(normalized: string[], image: string = HOME_IMAGE): JobSpec {
  return { image, args: { SSH_KEYS: normalized.join('\n') } };
}

/**
 * The job a renter's request body asks for: `{ urls: string[] }` for a fetch, `{ python: { script } }` for a
 * script, `{ rattle: { files, prove? } }` for a Rattle crate, `{ home: { sshKeys: string[], image? } }` for a home (image is one of the home images, default charter-home). Exactly one of the four. Null when none is well formed.
 */
export function jobFromBody(body: { urls?: unknown; python?: unknown; rattle?: unknown; home?: unknown }): JobSpec | null {
  const { urls, python, rattle, home } = body;
  if ([urls, python, rattle, home].filter((x) => x !== undefined).length > 1) return null;
  if (home !== undefined) {
    if (typeof home !== 'object' || home === null || Array.isArray(home)) return null;
    const { sshKeys, image = HOME_IMAGE } = home as { sshKeys?: unknown; image?: unknown };
    const keys = normalizeSshKeys(sshKeys);
    return keys && isHomeImage(image) ? homeJob(keys, image) : null;
  }
  if (rattle !== undefined) {
    const r = rattleRequest(rattle);
    return r && rattleJob(r);
  }
  if (urls !== undefined) {
    if (!Array.isArray(urls) || urls.length < 1 || urls.length > MAX_URLS || !urls.every(isUrl)) return null;
    return fetchJob(urls);
  }
  if (typeof python !== 'object' || python === null || Array.isArray(python)) return null;
  const { script } = python as { script?: unknown };
  return isScript(script) ? pythonJob(script) : null;
}
