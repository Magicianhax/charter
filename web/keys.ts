// The browser's copy of the door's SSH key rules (src/jobs.ts normalizeSshKeys): the bundle does not import
// src/, which uses Node APIs. The same blob check lives here so the browser does not pass a line the door
// then refuses; the door checks again, this only names the bad line before anything is paid.

const MAX_SSH_KEYS = 8;
const MAX_SSH_KEY_BYTES = 1024;
const SSH_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) ([A-Za-z0-9+/]+={0,2})(?: [\x20-\x7e]*)?$/;

/**
 * Whether `b64` is a real SSH public key blob of `type` — the same rules as src/jobs.ts isSshKeyBlob,
 * written without Node APIs: canonical base64 that decodes to length-prefixed wire-format fields which
 * exactly consume the blob, the first naming the declared type, and the fields that key type requires:
 * ed25519 is exactly one 32-byte field, RSA is exactly the two positive mpints (e, n) with an odd
 * exponent of at least 3 and an odd modulus of at least 1024 bits, and ECDSA is exactly its curve
 * name and one uncompressed point of that curve's length (65/97/133 bytes).
 */
function sshMpintBits(mpint: Uint8Array): number {
  if (mpint.length === 0 || (mpint[0]! & 0x80) !== 0) return 0; // empty or negative
  let i = 0;
  while (i < mpint.length && mpint[i] === 0) i++;
  if (i === mpint.length) return 0;
  let bits = (mpint.length - i - 1) * 8;
  for (let v = mpint[i]!; v > 0; v >>= 1) bits++;
  return bits;
}

function sshMpintOdd(mpint: Uint8Array): boolean {
  return mpint.length > 0 && (mpint[mpint.length - 1]! & 1) === 1;
}

function isSshKeyBlob(type: string, b64: string): boolean {
  let raw: Uint8Array;
  try {
    const bin = atob(b64);
    raw = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  if (btoa(String.fromCharCode(...raw)) !== b64) return false; // non-canonical base64
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const text = new TextDecoder();
  const fields: Uint8Array[] = [];
  let off = 0;
  while (off < raw.length) {
    if (off + 4 > raw.length) return false;
    const n = view.getUint32(off);
    off += 4;
    if (off + n > raw.length) return false;
    fields.push(raw.subarray(off, off + n));
    off += n;
  }
  if (fields.length < 2 || text.decode(fields[0]) !== type) return false;
  if (type === 'ssh-ed25519') return fields.length === 2 && fields[1].length === 32;
  if (type === 'ssh-rsa') {
    const exp = fields[1]!;
    const mod = fields[2]!;
    // e = 1 is the identity, an even e is not a usable RSA exponent, and an even modulus is not a product of two primes.
    return fields.length === 3 && sshMpintBits(exp) >= 2 && sshMpintOdd(exp)
      && sshMpintBits(mod) >= 1024 && sshMpintOdd(mod);
  }
  const ECDSA: Record<string, { curve: string; point: number }> = {
    'ecdsa-sha2-nistp256': { curve: 'nistp256', point: 65 },
    'ecdsa-sha2-nistp384': { curve: 'nistp384', point: 97 },
    'ecdsa-sha2-nistp521': { curve: 'nistp521', point: 133 },
  };
  const ecdsa = ECDSA[type];
  if (!ecdsa) return false;
  return fields.length === 3 && text.decode(fields[1]) === ecdsa.curve
    && fields[2].length === ecdsa.point && fields[2][0] === 0x04;
}

/** One key per line, blank lines skipped: the trimmed lines, or a message naming what is wrong. */
export function parseSshKeys(text: string): string[] | string {
  const lines = text.split('\n').map((l, i) => ({ n: i + 1, t: l.trim() })).filter((l) => l.t !== '');
  if (lines.length < 1) return 'Paste at least one SSH public key.';
  if (lines.length > MAX_SSH_KEYS) return `At most ${MAX_SSH_KEYS} keys.`;
  for (const { n, t } of lines) {
    const m = SSH_KEY.exec(t);
    if (new TextEncoder().encode(t).length > MAX_SSH_KEY_BYTES || !m || !isSshKeyBlob(m[1], m[2])) return `Line ${n} is not an SSH public key.`;
  }
  return lines.map((l) => l.t);
}

const ONION = /^[a-z2-7]{56}\.anyone$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/**
 * Whether a shape-checked dotted quad is a public IPv4 address: the ranges that are never a rented home on
 * the public internet — this network, private, CGNAT, loopback, link-local, documentation, benchmarking,
 * multicast and reserved. The same list as the other sshLine copies (src/cli.ts, mcp/src/core.ts) and the
 * host config's publicIPv4 (src/host/config.ts), which enforces it at publish.
 */
function isPublicIPv4(host: string): boolean {
  const o = host.split('.').map(Number);
  const a = o[0]!;
  const b = o[1]!;
  const c = o[2]!;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && b >= 18 && b <= 19) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

/**
 * Whether a shape-checked hostname can be a public DNS name: dotted, not localhost/.localhost/.local, and
 * not all-numeric-or-hex (an abbreviated IP such as 127.1, or a hex form such as 0x7f.0.0.1, which
 * inet_aton reads as 127.0.0.1). A hex label beside a real name (0x7f.example.com) is still a DNS name. A
 * public name can still resolve to a private address; only the literal cases are visible here.
 */
function isPublicHostname(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) return false;
  const labels = lower.split('.');
  if (labels.length < 2) return false;
  if (labels.every((l) => /^\d+$/.test(l) || /^0x[0-9a-f]+$/.test(l))) return false;
  return true;
}

/**
 * The command a renter pastes into a shell to reach a running home. Built from what the host sent, so it is
 * given only for the shapes the host publishes: user tenant and either an onion name (the host's own check in
 * src/host/anon.ts) on port 22, reached over the Anyone client, or a public IPv4 address or hostname on an
 * integer port 1-65535, reached by plain ssh. Anything else is undefined and the page says pending.
 */
export function sshLine(access: unknown): string | undefined {
  const ssh = (access as { ssh?: unknown } | null | undefined)?.ssh as { host?: unknown; port?: unknown; user?: unknown } | null | undefined;
  if (!ssh || typeof ssh.host !== 'string' || ssh.user !== 'tenant') return undefined;
  if (!ONION.test(ssh.host)) {
    const port = ssh.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    const plain = IPV4.test(ssh.host)
      ? isPublicIPv4(ssh.host)
      : HOSTNAME.test(ssh.host) && !ssh.host.startsWith('-') && isPublicHostname(ssh.host);
    if (ssh.host.toLowerCase().endsWith('.anyone') || !plain) return undefined;
    return `ssh -p ${port} tenant@${ssh.host}`;
  }
  if (ssh.port !== 22) return undefined;
  // The SOCKS port is the renter's own Anyone client's; the page says to put it in, as the CLI and docs do.
  return `ssh -o ProxyCommand="nc -x 127.0.0.1:<your Anyone SOCKS port> %h %p" tenant@${ssh.host}`;
}

/**
 * A link that opens the home in Claude Code desktop over SSH (claude://code/new with ssh_host, ssh_port and
 * ssh_folder; https://code.claude.com/docs/en/desktop#open-an-ssh-session-from-a-link). Given only when sshLine
 * gives a plain public login, so it carries nothing the host sent that sshLine would refuse. An onion home gets
 * none: Claude Code cannot reach the Anyone network. The link carries no key: the app asks before it connects and
 * uses the renter's own SSH agent or ~/.ssh/config.
 */
export function claudeCodeLink(access: unknown): string | undefined {
  const line = sshLine(access);
  if (!line || line.includes('ProxyCommand')) return undefined;
  const ssh = (access as { ssh: { host: string; port: number } }).ssh;
  const q = new URLSearchParams({ ssh_host: `tenant@${ssh.host}`, ssh_port: String(ssh.port), ssh_folder: '~' });
  return `claude://code/new?${q.toString().replace(/\+/g, '%20')}`;
}
