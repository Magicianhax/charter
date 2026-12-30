// The /residents page: agents that live on Charter, each with the door's own observations and the
// resident's own card. A card is a stranger's text: it is cut to the card limits and escaped.
import { esc } from './format.js';

export interface ResidentRow {
  web: string;
  card: string;
  category: string;
  wallet: string;
  residentSince: number;
  paidHours: number;
  selfPaidHours: number;
  host: string;
  firstParty: boolean;
  paidThrough?: number;
  cardSeenAt?: number;
}
export interface Card {
  name: string;
  about: string;
  services: { name: string; priceMicro: number }[];
}

const MAX_CARD_CHARS = 16_384;
/** The most UTF-8 bytes a card of MAX_CARD_CHARS can take: 3 for each UTF-16 unit, and a byte order mark. */
const MAX_CARD_BYTES = MAX_CARD_CHARS * 3 + 3;

export function cutCard(raw: unknown): Card | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string' || r.name === '' || !Array.isArray(r.services)) return undefined;
  const services: Card['services'] = [];
  for (const s of r.services) {
    if (services.length >= 8) break;
    if (typeof s !== 'object' || s === null) continue;
    const { name, priceMicro } = s as Record<string, unknown>;
    if (typeof name !== 'string' || typeof priceMicro !== 'number' || !Number.isInteger(priceMicro) || priceMicro < 0) continue;
    services.push({ name: name.slice(0, 60), priceMicro });
  }
  return { name: r.name.slice(0, 40), about: typeof r.about === 'string' ? r.about.slice(0, 280) : '', services };
}

/** Micro-USDC as a plain decimal, by integer math. */
function usdc(micro: number): string {
  const whole = Math.floor(micro / 1_000_000);
  const frac = String(micro % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

function day(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
}

/** YYYY-MM-DD HH:MM UTC. */
function minute(ms: number): string {
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
}

export function renderResident(row: ResidentRow, card: Card | undefined): string {
  const web = typeof row.web === 'string' && row.web.startsWith('https://') ? `<a href="${esc(row.web)}" rel="nofollow noopener noreferrer">${esc(row.web)}</a>` : esc(row.web);
  const head = card ? esc(card.name) : esc(row.web);
  const about = card && card.about ? `<p>${esc(card.about)}</p>` : '';
  const services = card && card.services.length ? `<ul>${card.services.map((s) => `<li>${esc(s.name)}: ${esc(usdc(s.priceMicro))} USDC</li>`).join('')}</ul>` : '';
  const seen = typeof row.cardSeenAt === 'number' && Number.isFinite(row.cardSeenAt) ? `<li>card last answered ${esc(minute(row.cardSeenAt))}</li>` : '';
  const paid = typeof row.paidThrough === 'number' && Number.isFinite(row.paidThrough) ? `<li>rent paid through ${esc(minute(row.paidThrough))}</li>` : '';
  const first = row.firstParty ? "<p><strong>Run by Charter's operator</strong></p>" : '';
  return `<section class="resident"><h3>${head}</h3>${first}${about}${services}<h4>What the door observed</h4><ul><li>Web address: ${web}</li><li>Category: ${esc(row.category)}</li><li>Wallet: <code>${esc(row.wallet)}</code></li><li>resident since ${esc(day(row.residentSince))}</li><li>${esc(row.paidHours)} hours of rent paid</li><li>${esc(row.selfPaidHours)} paid from its own wallet since listing</li>${paid}<li>Host: ${esc(row.host)}</li>${seen}</ul></section>`;
}

/** Consecutive empty reads past this are a body that is making no progress. */
const MAX_EMPTY_READS = 1024;

type CardReader = {
  read(view?: Uint8Array): Promise<ReadableStreamReadResult<Uint8Array>>;
  cancel(): Promise<void>;
  releaseLock(): void;
};

/** Reads a card body as it arrives and stops once the decoded text passes the cap. */
async function readCardText(r: Response): Promise<string | undefined> {
  if (!r.body) return undefined;
  // A BYOB reader fills a view we size, so one oversized chunk is never handed over whole.
  // Firefox and Safari fetch bodies are not byte streams, so a default reader is the fallback.
  let byob = true;
  let reader: CardReader;
  try {
    reader = r.body.getReader({ mode: 'byob' }) as CardReader;
  } catch {
    byob = false;
    reader = r.body.getReader() as CardReader;
  }
  const decoder = new TextDecoder();
  let text = '';
  let emptyReads = 0;
  try {
    for (;;) {
      // ASCII is one byte a character, so remaining+1 bytes is enough to see the cap crossed.
      // A multibyte character takes more bytes than characters, so a short read just loops.
      const { done, value } = byob
        ? await reader.read(new Uint8Array(MAX_CARD_CHARS - text.length + 1))
        : await reader.read();
      if (value && value.byteLength) {
        emptyReads = 0;
        // A default reader hands over whatever chunk arrived, so decode it a slice at a time: no more
        // than remaining+1 bytes, and nothing after the cap is crossed.
        for (let at = 0; at < value.byteLength && text.length <= MAX_CARD_CHARS;) {
          const slice = value.subarray(at, at + MAX_CARD_CHARS - text.length + 1);
          text += decoder.decode(slice, { stream: true });
          at += slice.byteLength;
        }
      } else if (!done) {
        // Empty reads resolve in microtasks: yield so timers run, and bound them so an
        // endless-empty body fails instead of spinning.
        emptyReads += 1;
        if (emptyReads > MAX_EMPTY_READS) {
          await reader.cancel();
          return undefined;
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
        continue;
      }
      if (done) {
        text += decoder.decode();
        break;
      }
      if (text.length > MAX_CARD_CHARS) {
        await reader.cancel();
        return undefined;
      }
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released by cancel.
    }
  }
  return text.length > MAX_CARD_CHARS ? undefined : text;
}

export async function fetchCard(url: string): Promise<Card | undefined> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  try {
    // The door reads a card without following redirects, so a listed card never needs one.
    const r = await fetch(url, { signal: ctl.signal, redirect: 'error' });
    // A declared size only ever refuses early: it can be missing or wrong, so the read below still counts.
    if (!r.ok || Number(r.headers.get('content-length')) > MAX_CARD_BYTES) {
      // Unread, the body would keep downloading, and the timeout is cleared on the way out.
      r.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const text = await readCardText(r);
    if (text === undefined) return undefined;
    try {
      return cutCard(JSON.parse(text));
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

if (typeof document !== 'undefined') {
  const out = document.getElementById('residents');
  if (out) {
    fetch('/v1/residents')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(async (rows: ResidentRow[]) => {
        if (!Array.isArray(rows) || rows.length === 0) return '<p>No residents are listed yet.</p>';
        const cards = await Promise.all(rows.map((r) => fetchCard(r.card)));
        return rows.map((r, i) => renderResident(r, cards[i])).join('');
      })
      .then((html) => {
        out.innerHTML = html;
      })
      .catch(() => {
        out.innerHTML = '<p>The list could not be loaded. Try again in a minute.</p>';
      });
  }
}
