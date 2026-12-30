// Atlassian's personal data reporting: each recent addition keeps the account ID of the flow's
// connection user, so each week the app reports those IDs and erases the ones Atlassian says are
// closed. Additions expire after 90 days; an erased one keeps its expiry.
import type { privacy as forgePrivacy } from '@forge/api';
import type { Addition } from './store';

// The reporting API takes at most 90 accounts per request.
const reportBatch = 90;
// Erasure stops after this long, inside its function's 900-second limit (manifest); next week's
// report finds the same accounts closed and erases the rest.
const eraseBudget = 840_000;

export interface PrivacyDeps {
  privacy: Pick<typeof forgePrivacy, 'reportPersonalData'>;
  store: {
    additions(): AsyncIterable<{ key: string; entry: Addition }>;
    forget(key: string): Promise<void>;
  };
  now?: () => number;
}

export function createPrivacyReport({ privacy, store, now = Date.now }: PrivacyDeps) {
  return async () => {
    const deadline = now() + eraseBudget;
    // Each account with the time of its earliest stored addition, and the keys that hold it.
    const accounts = new Map<string, { since: string; keys: string[] }>();
    for await (const { key, entry } of store.additions()) {
      if (!entry.accountId) continue;
      const known = accounts.get(entry.accountId);
      if (!known) accounts.set(entry.accountId, { since: entry.at, keys: [key] });
      else {
        known.keys.push(key);
        if (entry.at < known.since) known.since = entry.at;
      }
    }
    if (!accounts.size) return;
    const ids = [...accounts.keys()];
    const closed: string[] = [];
    let failed = 0;
    // One request per 90 accounts, in turn: a refused request leaves its accounts for next week
    // and the others still count.
    for (let start = 0; start < ids.length; start += reportBatch) {
      try {
        const updates = await privacy.reportPersonalData(
          ids.slice(start, start + reportBatch).map((accountId) => ({
            accountId,
            updatedAt: accounts.get(accountId)?.since ?? new Date(now()).toISOString(),
          })),
        );
        // `updated` asks for a fresh copy of personal data the app doesn't keep: only the ID.
        for (const update of updates ?? [])
          if (update.status === 'closed' && accounts.has(update.accountId))
            closed.push(update.accountId);
      } catch {
        failed++;
      }
    }
    let unerased = 0;
    let stopped = false;
    for (const accountId of closed)
      for (const key of accounts.get(accountId)?.keys ?? []) {
        if (stopped || now() > deadline) {
          stopped = true;
          unerased++;
          continue;
        }
        try {
          await store.forget(key);
        } catch {
          unerased++;
        }
      }
    // The run fails, so the logs show it, after erasing what it could. Counts only: never an ID.
    const problems = [
      ...(failed ? [`${failed} of ${Math.ceil(ids.length / reportBatch)} requests failed`] : []),
      ...(unerased
        ? [`${unerased} ${unerased === 1 ? 'addition' : 'additions'} couldn't be erased`]
        : []),
    ];
    if (problems.length)
      throw new Error(
        `Personal data report: ${problems.join(' and ')}; next week's report tries again.`,
      );
  };
}
