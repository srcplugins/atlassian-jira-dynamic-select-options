// The Automation action "Add select option": returns the option of one allowed field context whose
// value matches (trimmed, ignoring case), and otherwise adds the value as a new option.
//
// It reads and writes as the app (owner, 2026-12-12). Only Jira administrators may manage options,
// so as the flow's connection user every flow owned by a space administrator would fail. Instead
// the Jira administrators' allow list (src/store.ts, written on the admin page after an Administer
// Jira check as the user) is the authority, checked on every run before any Jira request, together
// with the context's current scope and its cap, and read again under the context's lock just
// before adding; tests/option.test.mjs proves each refusal makes no request. Inputs are
// flow-resolved strings and untrusted. Logs carry statuses, counts and IDs, never values.
import { randomUUID } from 'node:crypto';
import type { FetchAPI } from '@forge/api';
import { licensed } from './shared/license.mjs';
import { createLocks, StorageUnavailable, type LockStore } from './lock';
import { unlicensedMessage } from './messages';
import type { Allowed, Addition } from './store';

type Route = typeof import('@forge/api').route;
interface Option {
  id: string;
  value: string;
  disabled: boolean;
}
interface Outputs {
  optionId: string;
  value: string;
  status: 'created' | 'existing';
  disabled: 'true' | 'false';
}
type Result = Outputs | { errors: { message: string }[] };

export interface AddDeps {
  api: Pick<FetchAPI, 'asApp'>;
  route: Route;
  appContext(): { environmentType?: unknown; license?: unknown };
  store: {
    allowed(fieldId: string, contextId: string): Promise<Allowed | undefined>;
    locks: LockStore;
    record(addition: Addition): Promise<void>;
  };
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  token?: () => string;
}

export const fieldPattern = /^customfield_[1-9]\d{0,9}$/;
export const contextPattern = /^[1-9]\d{0,17}$/;
const maxValue = 255;
// Forge stops a function after 25 seconds. Each phase finishes, or fails with what it knows, by
// its own time from the start: the first look for a match, the wait for another run's add, the
// check under the lock before adding, and the recheck after an add Jira didn't confirm.
const findBy = 18_000;
const waitBy = 12_000;
const addBy = 17_000;
const confirmBy = 22_000;
const pollMs = 1_000;
// The longest wait a throttled read takes at Jira's word. A longer one would hold the context's
// lock past the time other runs wait for it, so the run fails as busy instead.
const throttleWaitMs = 5_000;
const fail = (message: string): Result => ({ errors: [{ message }] });
// Trimmed, in one Unicode form, ignoring case ("Straße" matches "STRASSE").
const normal = (value: string) => value.trim().normalize('NFC').toUpperCase().toLowerCase();
const log = (fields: Record<string, string | number>) =>
  // eslint-disable-next-line no-console -- outcomes, statuses, counts and IDs only
  console.log(JSON.stringify({ event: 'add-option', ...fields }));
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const option = (value: unknown): Option | undefined => {
  const o = record(value);
  return typeof o.id === 'string' && typeof o.value === 'string'
    ? { id: o.id, value: o.value, disabled: o.disabled === true }
    : undefined;
};
const outputs = (o: Option, status: Outputs['status']): Outputs => ({
  optionId: o.id,
  value: o.value,
  status,
  disabled: o.disabled ? 'true' : 'false',
});

/** A failure whose message is safe for the Audit log. */
class Stop extends Error {}
/** A phase ran out of time before its reads finished. */
class Late extends Stop {}
/** Jira throttled a read (HTTP 429): no refusal, and worth running again. */
class Busy extends Stop {}
/** The wait a throttled answer's Retry-After names (whole seconds, as Jira sends them), if any. */
const retryAfterMs = (response: { headers?: { get?: (name: string) => unknown } }) => {
  const value = response.headers?.get?.('Retry-After');
  return typeof value === 'string' && /^\d{1,6}$/.test(value.trim())
    ? Number(value) * 1000
    : undefined;
};

export function createAddOption({
  api,
  route,
  appContext,
  store,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  token = randomUUID,
}: AddDeps) {
  const locks = createLocks({ store: store.locks, now });
  return async (inputs: unknown, context?: unknown): Promise<Result> => {
    const started = now();
    const elapsed = () => now() - started;
    if (!licensed(appContext())) return fail(unlicensedMessage);
    const given = record(inputs);
    const fieldId = text(given.fieldId).trim();
    const contextId = text(given.contextId).trim();
    const value = text(given.value).trim();
    if (!fieldPattern.test(fieldId))
      return fail('Field must be a custom field ID, such as customfield_10050.');
    if (!contextPattern.test(contextId))
      return fail('Context must be a context ID, such as 10100.');
    if (!value) return fail('The value is empty.');
    if (value.length > maxValue)
      return fail(`The value has ${value.length} characters; Jira allows at most ${maxValue}.`);
    const where = `Field ${fieldId}, context ${contextId}`;
    const settingsUnreadable = "The app's settings couldn't be read. Try again later.";
    const notAllowed = `${where} isn't allowed. A Jira admin can allow it in Jira settings, Apps, Dynamic Select Options.`;

    let allowed: Allowed | undefined;
    try {
      allowed = await store.allowed(fieldId, contextId);
    } catch {
      return fail(settingsUnreadable);
    }
    if (!allowed) {
      log({ outcome: 'not-allowed', fieldId, contextId });
      return fail(notAllowed);
    }

    const request = async (
      path: ReturnType<Route>,
      init: { method?: string; body?: string } = {},
    ) => {
      try {
        // eslint-disable-next-line no-restricted-properties -- as the app only inside a context a Jira admin allowed (checked above); see the header
        return await api.asApp().requestJira(path, {
          ...init,
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        });
      } catch {
        return undefined;
      }
    };
    // Whether this run waited at Jira's request: running out of time after that is Jira being
    // busy, whatever the phase that noticed.
    let waited = false;
    /**
     * A read, tried twice more after a lost connection or a 5xx while there is time, and once more
     * after a 429 whose Retry-After names a wait of at most `throttleWaitMs` that ends in time.
     */
    const read = async (path: ReturnType<Route>, by: number) => {
      let throttled = false;
      for (let attempt = 1; ;) {
        const response = await request(path);
        const status = response?.status ?? 0;
        const transient = !response || status >= 500;
        if (transient && attempt < 3 && elapsed() + 500 * attempt < by) {
          await wait(500 * attempt++);
          continue;
        }
        if (!response) throw new Stop('Jira connection failed.');
        if (status === 429) {
          const asked = throttled ? undefined : retryAfterMs(response);
          if (asked === undefined || asked > throttleWaitMs || elapsed() + asked >= by)
            throw new Busy('Jira is busy (HTTP 429).');
          throttled = true;
          waited = true;
          await wait(asked);
          continue;
        }
        if (status === 404) throw new Stop(`${where} doesn't exist in Jira (HTTP 404).`);
        if (status >= 500) throw new Stop(`Jira didn't answer reading ${where} (HTTP ${status}).`);
        if (!response.ok) throw new Stop(`Jira refused to read ${where} (HTTP ${status}).`);
        try {
          return record(await response.json());
        } catch {
          throw new Stop('Jira returned unreadable data.');
        }
      }
    };
    const unreadable = () => new Stop('Jira returned unreadable data.');
    /**
     * The context's options, page by page until one matches the value (`match`) or the list ends
     * (`all`, which the cap counts). A page that isn't a list of options fails rather than ending
     * the list early. Throws Late when `by` comes first.
     */
    const scan = async (by: number) => {
      const all: Option[] = [];
      // Jira allows 10,000 options per context: at most 100 full pages.
      for (let page = 0; page < 101; page++) {
        if (elapsed() > by) throw new Late(`${where} has too many options to check in time.`);
        const body = await read(
          route`/rest/api/3/field/${fieldId}/context/${contextId}/option?startAt=${all.length}&maxResults=100`,
          by,
        );
        if (!Array.isArray(body.values) || typeof body.isLast !== 'boolean') throw unreadable();
        for (const entry of body.values) {
          const o = option(entry);
          if (!o) throw unreadable();
          all.push(o);
          if (normal(o.value) === normal(value)) return { match: o, all };
        }
        if (body.isLast) return { match: undefined, all };
        if (!body.values.length) throw unreadable();
      }
      throw unreadable();
    };
    const nothing = (message: string) => `${message} Nothing was added.`;

    const lockKey = `lock:${fieldId}:${contextId}`;
    const runToken = token();
    let held = false;
    let keep = false;
    try {
      // A context's scope can change after it was allowed: check it on every run.
      const contexts = await read(
        route`/rest/api/3/field/${fieldId}/context?contextId=${contextId}&maxResults=1`,
        findBy,
      );
      if (!Array.isArray(contexts.values)) throw unreadable();
      const current = record(contexts.values[0]);
      if (text(current.id) !== contextId) return fail(`${where} doesn't exist in Jira.`);
      if (typeof current.isGlobalContext !== 'boolean') throw unreadable();
      const isGlobal = current.isGlobalContext;
      const globalRefused = () => {
        log({ outcome: 'global-not-allowed', fieldId, contextId });
        return fail(
          `${where} now applies to every space. A Jira admin must allow it again and confirm that its options show in every space.`,
        );
      };
      if (isGlobal && !allowed.global) return globalRefused();

      const first = await scan(findBy);
      if (first.match) {
        log({ outcome: 'existing', fieldId, contextId, optionId: first.match.id });
        return outputs(first.match, 'existing');
      }
      const capReached = (count: number, cap: number) => {
        log({ outcome: 'cap', fieldId, contextId, options: count, cap });
        return fail(
          nothing(
            `${where} has ${count} options, its cap of ${cap}. A Jira admin can raise the cap.`,
          ),
        );
      };
      if (first.all.length >= allowed.cap) return capReached(first.all.length, allowed.cap);

      // One run at a time adds to a context, so the cap holds and "Acme" and "ACME" can't both be
      // added by runs that start together (Jira's own uniqueness is exact).
      for (;;) {
        held = await locks.take(lockKey, runToken);
        if (held || elapsed() + pollMs > waitBy) break;
        await wait(pollMs);
      }
      if (!held) {
        // The run holding the lock may have added this very value.
        const last = await scan(confirmBy).catch(() => undefined);
        if (last?.match) {
          log({ outcome: 'existing-after-wait', fieldId, contextId, optionId: last.match.id });
          return outputs(last.match, 'existing');
        }
        log({ outcome: 'lock-timeout', fieldId, contextId });
        return fail(nothing(`Another run was adding an option to ${where} and hadn't finished.`));
      }

      // Under the lock: the admin's settings and the list as they are now.
      let fresh: Allowed | undefined;
      try {
        fresh = await store.allowed(fieldId, contextId);
      } catch {
        return fail(settingsUnreadable);
      }
      if (!fresh) {
        log({ outcome: 'not-allowed', fieldId, contextId });
        return fail(notAllowed);
      }
      if (isGlobal && !fresh.global) return globalRefused();
      const before = await scan(addBy);
      if (before.match) {
        log({ outcome: 'existing-after-wait', fieldId, contextId, optionId: before.match.id });
        return outputs(before.match, 'existing');
      }
      if (before.all.length >= fresh.cap) return capReached(before.all.length, fresh.cap);

      const response = await request(
        route`/rest/api/3/field/${fieldId}/context/${contextId}/option`,
        { method: 'POST', body: JSON.stringify({ options: [{ value, disabled: false }] }) },
      );
      const status = response?.status ?? 0;
      let created: Option | undefined;
      if (response?.ok) {
        try {
          const body = record(await response.json());
          created = option(Array.isArray(body.options) ? body.options[0] : undefined);
        } catch {
          created = undefined;
        }
      }
      const added = (o: Option, outcome: string) => {
        log({ outcome, fieldId, contextId, status, optionId: o.id });
        const accountId = text(record(record(context).principal).accountId);
        return store
          .record({
            at: new Date(now()).toISOString(),
            fieldId,
            contextId,
            optionId: o.id,
            value: o.value,
            ...(accountId ? { accountId } : {}),
          })
          .catch(() => log({ outcome: 'not-recorded', fieldId, contextId, optionId: o.id }))
          .then(() => outputs(o, 'created'));
      };
      if (created) return await added(created, 'created');

      // Jira answered that it added nothing: no recheck.
      if (status === 401 || status === 403 || status === 429) {
        log({ outcome: 'create-refused', fieldId, contextId, status });
        if (status === 429) return fail(nothing(`Jira is busy (HTTP 429).`) + ' Try again later.');
        return fail(nothing(`Jira refused the app access to ${where} (HTTP ${status}).`));
      }
      // Refused (a 400 for an exact duplicate added meanwhile), failed or unreadable: the list
      // says whether the value is there. Never sent again.
      let after;
      try {
        after = await scan(confirmBy);
      } catch {
        // Unknown: the lock stays until it lapses, so no run adds a case variant meanwhile.
        keep = true;
        log({ outcome: 'create-unconfirmed', fieldId, contextId, status });
        return fail(
          `Jira didn't confirm the new option for ${where}, and its list couldn't be checked. Run the flow again in a minute: it returns the option if Jira added it.`,
        );
      }
      if (after.match) {
        // Not there before this run's add, which Jira accepted or didn't refuse: this run added it.
        if (status === 0 || (status >= 200 && status < 300) || status >= 500)
          if (!before.all.some((o) => o.id === after.match?.id))
            return await added(after.match, 'created-unconfirmed');
        log({
          outcome: 'existing-after-create',
          fieldId,
          contextId,
          status,
          optionId: after.match.id,
        });
        return outputs(after.match, 'existing');
      }
      log({ outcome: 'create-failed', fieldId, contextId, status });
      if (status === 404) return fail(nothing(`${where} doesn't exist in Jira (HTTP 404).`));
      if (status >= 400 && status < 500)
        return fail(nothing(`Jira refused the option for ${where} (HTTP ${status}).`));
      // Jira answered with an error and the list confirms nothing was added: the next run may
      // add the value at once.
      if (status >= 500)
        return fail(
          nothing(
            `Jira didn't confirm the new option for ${where} (HTTP ${status}), and it isn't in the list.`,
          ),
        );
      // No answer, or a success without the option: Jira may still be adding it.
      keep = true;
      return fail(
        `Jira didn't confirm the new option for ${where}${status ? ` (HTTP ${status})` : ''}, and it isn't in the list yet. Run the flow again in a minute: it returns the option if Jira added it.`,
      );
    } catch (error) {
      if (error instanceof StorageUnavailable)
        return fail(nothing("The app's storage couldn't be reached.") + ' Try again later.');
      if (error instanceof Busy || (error instanceof Late && waited)) {
        log({ outcome: 'read-busy', fieldId, contextId });
        return fail(nothing('Jira is busy (HTTP 429).') + ' Try again later.');
      }
      if (error instanceof Stop) {
        log({ outcome: error instanceof Late ? 'late' : 'stopped', fieldId, contextId });
        return fail(nothing(error.message));
      }
      log({ outcome: 'unexpected', fieldId, contextId });
      return fail('The option could not be checked. Nothing was added. Try again later.');
    } finally {
      if (held && !keep) await locks.release(lockKey, runToken);
    }
  };
}
