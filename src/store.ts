// App storage: the field contexts Jira admins allowed, the per-context locks that keep two runs
// from adding at once (src/lock.ts), and the recent additions shown on the admin page.
import type { kvs as forgeKvs, WhereConditions as ForgeWhereConditions } from '@forge/kvs';
import type { Lock } from './lock';

export interface Allowed {
  fieldId: string;
  fieldName: string;
  contextId: string;
  contextName: string;
  /** The context applies to every space, and the admin confirmed its options may show there. */
  global: boolean;
  cap: number;
}
export interface Addition {
  at: string;
  fieldId: string;
  contextId: string;
  optionId: string;
  value: string;
  accountId?: string;
}
export interface StoreDeps {
  kvs: Pick<typeof forgeKvs, 'get' | 'set' | 'delete' | 'query'>;
  WhereConditions: Pick<typeof ForgeWhereConditions, 'beginsWith'>;
  now?: () => number;
  random?: () => string;
}

export const maxCap = 10_000;
export const maxAllowed = 200;
const recentLimit = 500;
const recentDays = 90;
const day = 86_400_000;
const allowedKey = (fieldId: string, contextId: string) => `allowed:${fieldId}:${contextId}`;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const str = (value: unknown) => (typeof value === 'string' ? value : '');

/** A stored entry, or undefined when it isn't one the app wrote. */
export function readAllowed(value: unknown): Allowed | undefined {
  const v = record(value);
  const cap = v.cap;
  if (
    !str(v.fieldId) ||
    !str(v.contextId) ||
    typeof cap !== 'number' ||
    !Number.isInteger(cap) ||
    cap < 1 ||
    cap > maxCap
  )
    return undefined;
  return {
    fieldId: str(v.fieldId),
    fieldName: str(v.fieldName),
    contextId: str(v.contextId),
    contextName: str(v.contextName),
    global: v.global === true,
    cap,
  };
}
function readAddition(value: unknown): Addition | undefined {
  const v = record(value);
  if (!str(v.at) || !str(v.fieldId) || !str(v.contextId) || !str(v.optionId)) return undefined;
  return {
    at: str(v.at),
    fieldId: str(v.fieldId),
    contextId: str(v.contextId),
    optionId: str(v.optionId),
    value: str(v.value),
    ...(str(v.accountId) ? { accountId: str(v.accountId) } : {}),
  };
}

export function createStore({
  kvs,
  WhereConditions,
  now = Date.now,
  random = () => Math.random().toString(36).slice(2, 10),
}: StoreDeps) {
  async function* items(prefix: string, limit: number) {
    let cursor: string | undefined;
    let seen = 0;
    do {
      let query = kvs
        .query()
        .where('key', WhereConditions.beginsWith(prefix))
        .limit(Math.min(100, limit - seen));
      if (cursor) query = query.cursor(cursor);
      const page = await query.getMany<unknown>();
      for (const item of page.results ?? []) {
        seen++;
        yield item;
      }
      cursor = page.nextCursor;
    } while (cursor && seen < limit);
  }
  async function* entries(prefix: string, limit: number) {
    for await (const item of items(prefix, limit)) yield item.value;
  }
  return {
    async allowed(fieldId: string, contextId: string) {
      const entry = readAllowed(await kvs.get(allowedKey(fieldId, contextId)));
      return entry && entry.fieldId === fieldId && entry.contextId === contextId
        ? entry
        : undefined;
    },
    async allowList() {
      const list: Allowed[] = [];
      // Every entry, even past the limit two admins allowing at once can cross, so each shows.
      for await (const value of entries('allowed:', Infinity)) {
        const entry = readAllowed(value);
        if (entry) list.push(entry);
      }
      return list;
    },
    allow: (entry: Allowed) => kvs.set(allowedKey(entry.fieldId, entry.contextId), entry),
    remove: (fieldId: string, contextId: string) => kvs.delete(allowedKey(fieldId, contextId)),
    /** Lock storage (src/lock.ts): no expiry, so a key never outlives its value. */
    locks: {
      async create(key: string, value: Lock) {
        try {
          await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
          return true;
        } catch {
          return false;
        }
      },
      async get(key: string) {
        const v = record(await kvs.get(key));
        return typeof v.token === 'string' && typeof v.until === 'number'
          ? { token: v.token, until: v.until }
          : undefined;
      },
      delete: (key: string) => kvs.delete(key),
    },
    async record(addition: Addition) {
      // Newest first in key order; expired entries disappear on their own.
      const order = String(9_999_999_999_999 - now()).padStart(13, '0');
      await kvs.set(`added:${order}:${random()}`, addition, {
        ttl: { unit: 'DAYS', value: recentDays },
      });
    },
    /** Every stored addition with its key, for the personal data report. */
    async *additions() {
      for await (const item of items('added:', Infinity)) {
        const entry = readAddition(item.value);
        if (entry) yield { key: item.key, entry };
      }
    },
    /**
     * Rewrites one addition without its account ID, keeping when it expires; one that has expired
     * or gone meanwhile is left alone.
     */
    async forget(key: string) {
      const entry = readAddition(await kvs.get(key));
      if (!entry?.accountId) return;
      const left = Date.parse(entry.at) + recentDays * day - now();
      if (!(left > 0)) return;
      const rest: Addition = { ...entry };
      delete rest.accountId;
      await kvs.set(key, rest, {
        ttl: { unit: 'SECONDS', value: Math.max(1, Math.ceil(left / 1000)) },
      });
    },
    async recent() {
      const list: Addition[] = [];
      for await (const value of entries('added:', recentLimit)) {
        const entry = readAddition(value);
        if (entry) list.push(entry);
      }
      return list;
    },
  };
}
export type Store = ReturnType<typeof createStore>;
