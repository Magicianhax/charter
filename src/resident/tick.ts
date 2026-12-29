import { hourlyAlertDue, tell } from '../social/publish.js';
import type { LogRow } from '../social/state.js';
import { HEARTBEAT_MAX_AGE_MS } from '../social/telegram.js';
import { MoltbookError, type MbComment } from './moltbook.js';
import {
  commentGate,
  commentUrl,
  GEMINI_CAP_ALERT,
  GEMINI_CAP_TEXT,
  halt,
  handleComment,
  isHandled,
  MAX_AGE_MS,
  MAX_REPLIES_DAY,
  REMOVED_HALT,
  scrubber,
  secretsOf,
  VERIFY_HALT,
  type ResidentDeps,
} from './replies.js';
import { OWN_POSTS_MAX, type ResidentState } from './store.js';

export const TICK_MS = 5 * 60_000, MAX_PER_TICK = 2, SEND_GAP_MS = 60_000;

/** How often the posts of others that hold a comment of ours are read for replies to it, and for how long. */
export const OUTSIDE_READ_MS = 3_600_000, OUTSIDE_FOLLOW_MS = 7 * 24 * 3_600_000;

/** A reply younger than this is not yet checked for removal. */
const REMOVED_CHECK_AGE_MS = 4 * 60_000;
/** Unchecked replies looked at per tick; each check reads a whole comment list. */
const REMOVED_CHECKS_PER_TICK = 5;
/** Told when a tick finds a halt whose pause was never confirmed, and pauses it again. */
export const HALT_NOT_CONFIRMED = "the halt's pause was not confirmed; paused again, send /resume to continue";
/** The most Gemini calls one comment can take: classify, write, three checks, and up to six to solve the challenge. */
export const GEMINI_CALLS_PER_COMMENT = 11;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The five-minute loop body: halts and resumes, the removed-reply check, then the comments on our posts, oldest
 * first, each handed to `handleComment`. Live, at most MAX_PER_TICK send reservations a tick and SEND_GAP_MS between
 * sends (counted from the last send, even one from an earlier tick); a dry run drafts the whole backlog. A Moltbook
 * error on one post or one sent row skips it with a log row; one from home() or ownPosts() ends the tick with one log
 * row. Any other throw is rethrown.
 */
export async function residentTick(deps: ResidentDeps, sleep: (ms: number) => Promise<void> = realSleep): Promise<void> {
  const { cfg, kill, store, mb } = deps;
  const scrub = scrubber(secretsOf(cfg));
  const log = (kind: LogRow['kind'], text: string): void => {
    try {
      kill.update((s) => void s.log.push({ at: deps.now(), kind, text: scrub(text) }));
    } catch {
      // best effort
    }
  };

  // 1. A challenge left unsolved by a restart counts as failed.
  const pending = store.get().pendingVerify;
  if (pending) {
    let streak = 0;
    store.update((s) => {
      streak = s.verifyFailStreak += 1;
      delete s.pendingVerify;
    });
    log('error', `comment ${pending.commentId}: challenge lost in a restart (${streak} of ${VERIFY_HALT} in a row)`);
    await tell(deps.tg, scrub(`challenge lost in a restart for comment ${pending.commentId}: ${streak} of ${VERIFY_HALT} in a row.`));
    if (streak >= VERIFY_HALT) {
      await halt(deps, `${streak} failed challenges in a row`);
      return;
    }
  }

  // 1b. A halt nobody was told about (a state file set aside): pause and tell now.
  const before = store.get();
  if (before.haltedAt !== undefined && !before.haltAnnounced) {
    await halt(deps, before.haltReason ?? 'halted');
    return;
  }

  // 2. A halt counts as resumed only once its pause was confirmed (by halt() or a tick) and then cleared.
  if (before.haltedAt !== undefined) {
    if (kill.get().paused) {
      if (!before.haltPauseSeen) store.update((s) => void (s.haltPauseSeen = true));
    } else if (before.haltPauseSeen) {
      // The operator resumed: the halt and both streaks go.
      store.update((s) => {
        delete s.haltedAt;
        delete s.haltReason;
        s.haltAnnounced = false;
        s.haltPauseSeen = false;
        s.verifyFailStreak = 0;
        s.removedStreak = 0;
      });
    } else {
      // The halt's pause was never confirmed (its write failed, or a file from before haltPauseSeen): pause again.
      await halt(deps, before.haltReason ?? 'halted');
      await tell(deps.tg, HALT_NOT_CONFIRMED);
      return;
    }
  }

  // 3. Nothing is read while paused, halted, without a live kill switch, or before Moltbook allows it.
  if (stopped(deps) || deps.now() < (store.get().nextAllowedAt ?? 0)) return;

  // 4. Going live: what a dry run drafted is answered for real.
  if (!cfg.dryRun && store.get().dryHandled.length) store.update((s) => void (s.dryHandled = []));

  try {
    // 5. Replies Moltbook removed.
    if (!cfg.dryRun && (await removedCheck(deps, log))) return;
    // The day's replies are used up: reading posts would only refuse every comment.
    if (!cfg.dryRun && store.get().repliesToday >= MAX_REPLIES_DAY) return;

    // 6. The posts to read.
    const today = utcDay(deps.now());
    const fullRead = store.get().lastFullReadDay !== today;
    // The activity feed also lists other agents' posts that mention the account (seen live, 2026-12-13). Only a
    // post of our own is ever read: one the profile lists, or one named in RESIDENT_POST_IDS.
    const activity = (await mb.home()).activity.map((a) => a.postId);
    let ownIds = store.get().ownPostIds;
    if (fullRead || ownIds.length === 0) {
      ownIds = (await mb.ownPosts(cfg.agentName)).slice(0, OWN_POSTS_MAX);
      if (!cfg.dryRun) store.update((s) => void (s.ownPostIds = ownIds));
    }
    const own = new Set([...ownIds, ...cfg.postIds]);
    const postIds = activity.filter((id) => own.has(id));
    if (fullRead) postIds.push(...own);
    // Posts of others where we left a comment: only direct replies to our own words are ever answered there.
    const at = deps.now();
    const followed = new Set(store.get().outside.filter((r) => at - r.at <= OUTSIDE_FOLLOW_MS && !own.has(r.postId)).map((r) => r.postId));
    if (followed.size && !cfg.dryRun && at - (store.get().lastOutsideReadAt ?? 0) >= OUTSIDE_READ_MS) {
      store.update((s) => void (s.lastOutsideReadAt = at));
      postIds.push(...followed);
    }

    // 7. The comments on each post, oldest first.
    let sends = 0;
    // The full read is done when every post was read or answered with a 4xx that will not change by retrying.
    // A 408 or 429 is transient (the send path treats a 429 the same way), so it leaves the full read unfinished.
    let complete = true;
    for (const postId of [...new Set(postIds)]) {
      let all: MbComment[];
      try {
        all = await mb.comments(postId);
      } catch (e) {
        // One post failing never stops the posts after it.
        if (!(e instanceof MoltbookError)) throw e;
        if (!(e.status >= 400 && e.status < 500) || e.status === 408 || e.status === 429) complete = false;
        log('error', `post ${postId} skipped: Moltbook ${e.message}`);
        continue;
      }
      const self = cfg.agentName.trim().toLowerCase();
      const isOwn = (c: MbComment): boolean => c.authorName.trim().toLowerCase() === self;
      const ours = new Set([...store.get().sent.filter((r) => r.postId === postId).map((r) => r.replyId), ...all.filter(isOwn).map((c) => c.id)]);
      const read = all.filter((c) => (c.parentId ? ours.has(c.parentId) : !followed.has(postId))).sort((a, b) => a.createdAt - b.createdAt);
      /** Not yet decided, and never out for good. A comment the gate refuses for now (a cap, the blocklist) stays here. */
      const unhandled = (c: MbComment, s: ResidentState): boolean =>
        !isOwn(c) &&
        !c.isDeleted &&
        !c.isSpam &&
        deps.now() - c.createdAt <= MAX_AGE_MS &&
        !isHandled(s, c.id, cfg.dryRun);

      for (const c of read) {
        // The gate's refusals are silent here: handleComment would log the same refusal on every tick.
        if (!unhandled(c, store.get()) || !gatePasses(deps, c)) continue;
        if (!(await geminiRoom(deps, log))) return;
        if (!cfg.dryRun && !(await sendGap(deps, sleep, log))) return;
        if (stopped(deps)) return;
        const sendBefore = store.get().lastSendAt;
        const result = await handleComment(deps, c);
        // A send reservation counts toward the cap whatever came of it.
        if (store.get().lastSendAt !== sendBefore) sends++;
        if (result === 'retry' || result === 'halted') return;
        if (!cfg.dryRun && sends >= MAX_PER_TICK) return;
      }

      if (!cfg.dryRun) {
        const s = store.get();
        if (!read.some((c) => unhandled(c, s))) {
          try {
            await mb.markRead(postId);
          } catch (e) {
            // Unread only means the post comes up again; the posts after it are still read.
            if (!(e instanceof MoltbookError)) throw e;
            log('error', `post ${postId} not marked read: Moltbook ${e.message}`);
          }
        }
      }
    }

    // Every post was read to the end. A dry run writes nothing but dryHandled.
    if (fullRead && complete && !cfg.dryRun) store.update((s) => void (s.lastFullReadDay = today));
  } catch (e) {
    if (!(e instanceof MoltbookError)) throw e;
    log('error', `resident tick ended: Moltbook ${e.message}`);
  }
}

/** Paused, halted, or the kill switch's heartbeat is stale (or unreadable): nothing more this tick. */
export function stopped(deps: ResidentDeps): boolean {
  try {
    const k = deps.kill.get();
    if (k.paused || deps.store.get().haltedAt !== undefined) return true;
    const age = k.heartbeatAt === undefined ? Number.POSITIVE_INFINITY : deps.now() - k.heartbeatAt;
    // A heartbeat from more than the limit in the future is as untrustworthy as a stale one.
    return !(Math.abs(age) <= HEARTBEAT_MAX_AGE_MS);
  } catch {
    return true;
  }
}

/** commentGate against the state and config files as they are now. Files that do not load are left to handleComment. */
function gatePasses(deps: ResidentDeps, c: MbComment): boolean {
  let files: ReturnType<ResidentDeps['files']>;
  try {
    files = deps.files();
  } catch {
    return true;
  }
  const ctx = { selfName: deps.cfg.agentName, blocklist: files.blocklist, banned: files.rules.banned, now: deps.now(), dryRun: deps.cfg.dryRun };
  return commentGate(c, deps.store.get(), ctx).ok;
}

/**
 * Room in today's Gemini budget for one more comment, challenge included. Without it the tick ends, so a comment is
 * never half handled by a spent budget; the operator is told at most once an hour.
 */
async function geminiRoom(deps: ResidentDeps, log: (kind: LogRow['kind'], text: string) => void): Promise<boolean> {
  try {
    if (deps.kill.get().geminiCallsToday + GEMINI_CALLS_PER_COMMENT <= deps.cfg.geminiCallsCapDay) return true;
  } catch {
    // An unreadable kill switch: stopped() ends the tick anyway.
    return false;
  }
  let due = false;
  try {
    deps.kill.update((s) => void (due = hourlyAlertDue(s, GEMINI_CAP_ALERT, deps.now())));
  } catch {
    // best effort
  }
  if (due) {
    log('error', GEMINI_CAP_TEXT);
    await tell(deps.tg, GEMINI_CAP_TEXT);
  }
  return false;
}

const FUTURE_SEND_ALERT = 'resident_future_send';

/**
 * Waits until SEND_GAP_MS after the last send. A wait longer than that (a last send in the future) returns false, so
 * the tick ends; it is logged and told at most once an hour.
 */
async function sendGap(deps: ResidentDeps, sleep: (ms: number) => Promise<void>, log: (kind: LogRow['kind'], text: string) => void): Promise<boolean> {
  const last = deps.store.get().lastSendAt;
  if (last === undefined) return true;
  const wait = last + SEND_GAP_MS - deps.now();
  if (wait <= 0) return true;
  if (wait <= SEND_GAP_MS) {
    await sleep(wait);
    return true;
  }
  let due = false;
  try {
    deps.kill.update((s) => void (due = hourlyAlertDue(s, FUTURE_SEND_ALERT, deps.now())));
  } catch {
    // best effort
  }
  if (due) {
    const text = `resident sends nothing: the last send time is ${Math.round((last - deps.now()) / 60_000)} min in the future (clock or state file wrong).`;
    log('error', text);
    await tell(deps.tg, text);
  }
  return false;
}

/**
 * Checks up to REMOVED_CHECKS_PER_TICK unchecked replies older than REMOVED_CHECK_AGE_MS, oldest first. Returns true
 * when REMOVED_HALT removed in a row halted the resident.
 */
async function removedCheck(deps: ResidentDeps, log: (kind: LogRow['kind'], text: string) => void): Promise<boolean> {
  const { store } = deps;
  const due = store
    .get()
    .sent.filter((r) => !r.checked && deps.now() - r.at > REMOVED_CHECK_AGE_MS)
    .sort((a, b) => a.at - b.at)
    .slice(0, REMOVED_CHECKS_PER_TICK);
  for (const row of due) {
    let alive: boolean;
    try {
      alive = await deps.mb.commentAlive(row.postId, row.replyId);
    } catch (e) {
      if (!(e instanceof MoltbookError)) throw e;
      // Any other Moltbook error: this row waits for a later tick, and never stops the rows after it.
      if (e.status !== 404) {
        log('error', `reply ${row.replyId}: removed check skipped: Moltbook ${e.message}`);
        continue;
      }
      // The reply's post is gone, and the reply with it.
      alive = false;
    }
    let streak = 0;
    store.update((s) => {
      for (const r of s.sent) if (r.replyId === row.replyId) r.checked = true;
      s.removedStreak = alive ? 0 : s.removedStreak + 1;
      streak = s.removedStreak;
    });
    if (alive) continue;
    const url = commentUrl(row.postId, row.replyId);
    log('error', `reply ${row.replyId} removed by Moltbook (${streak} in a row)`);
    await tell(deps.tg, `reply removed by Moltbook: ${url}`);
    if (streak >= REMOVED_HALT) {
      await halt(deps, `${streak} removed replies in a row`);
      return true;
    }
  }
  return false;
}
