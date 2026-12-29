import type { Arrival, ExactPaymentId } from '../x402/seller.js';
import { errorReason } from './redact.js';

/** An `exact` payment whose settlement failed, or whose answer never came, for a reason that is not the payer's: did it go through? */
export interface LateQuestion {
  payment: ExactPaymentId;
}

export type Went = 'paid' | 'not_paid' | 'unknown';

export interface LateAnswer {
  went: Went;
  /** The transaction on Base of a payment that arrived. */
  tx?: string;
  /** Of an `unknown`: the last read that failed. */
  why?: string;
}

/** How long between two reads of Base for one question. */
const ASK_EVERY_MS = 5_000;
/** A payment not there this long after its `validBefore` will not come: the last block it could be in has been read. */
const AFTER_WINDOW_MS = 30_000;
/** Every question ends this long after it began. USDC_LOOKBACK_BLOCKS (seller.ts) covers it. */
const QUESTION_MS = 600_000;

/**
 * Finds out whether an `exact` payment went through. It is looked for on Base at once and then every 5 seconds: paid
 * when the USDC has reached the door's address, not paid when its nonce went any other way or its window is over, and
 * unknown when neither is seen in 10 minutes.
 */
export function lateSettle(d: {
  arrived: (from: string, nonce: string, value: bigint) => Promise<Arrival>;
  /** Epoch ms. */
  now: () => number;
  wait: (ms: number) => Promise<void>;
}): (q: LateQuestion) => Promise<LateAnswer> {
  return async ({ payment: p }) => {
    let why: string | undefined;
    const unknown = (): LateAnswer => ({ went: 'unknown', ...(why === undefined ? {} : { why }) });
    const look = async (): Promise<LateAnswer> => {
      const ends = d.now() + QUESTION_MS;
      while (d.now() < ends) {
        // Judged by when the read began: a slow one may have looked before the window was over.
        const at = d.now();
        try {
          const a = await d.arrived(p.from, p.nonce, p.value);
          if (a.state === 'arrived') return { went: 'paid', tx: a.tx };
          if (a.state === 'gone' || at >= p.validBefore * 1000 + AFTER_WINDOW_MS) return { went: 'not_paid' };
        } catch (e) {
          // A read that fails says nothing of the payment: asked again.
          why = errorReason(e);
        }
        await d.wait(ASK_EVERY_MS);
      }
      return unknown();
    };
    // A read that never comes back must not hold the question open.
    return Promise.race([look(), d.wait(QUESTION_MS).then(unknown)]);
  };
}
