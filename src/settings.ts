// The Dynamic Select Options admin page: Jira admins choose which field contexts the action may add to,
// with a cap each, and see the recent additions. Every call reads as the invoking user and first
// checks Administer Jira; the page module alone is not trusted to restrict who calls.
import type { FetchAPI } from '@forge/api';
import { resolveSafely } from './shared/resolver.mjs';
import { UserError, jiraReader } from './shared/jira.mjs';
import { requireLicense, type AppLicense } from './license';
import { contextPattern, fieldPattern } from './option';
import { maxAllowed, maxCap, type Store } from './store';

type Route = typeof import('@forge/api').route;
type ResolverRequest = { context?: unknown; payload?: unknown } | null | undefined;

/** Field types whose options live in a field context (cascading selects are excluded). */
const selectTypes = new Set([
  'com.atlassian.jira.plugin.system.customfieldtypes:select',
  'com.atlassian.jira.plugin.system.customfieldtypes:multiselect',
  'com.atlassian.jira.plugin.system.customfieldtypes:radiobuttons',
  'com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes',
]);
const defaultCap = 1_000;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const str = (value: unknown) => (typeof value === 'string' ? value : '');

export function createSettings({
  api,
  route,
  store,
}: {
  api: Pick<FetchAPI, 'asUser'>;
  route: Route;
  store: Pick<Store, 'allowList' | 'allow' | 'remove' | 'recent'>;
}) {
  const read = jiraReader(api) as (path: ReturnType<Route>) => Promise<unknown>;
  async function requireAdmin() {
    const value = record(await read(route`/rest/api/3/mypermissions?permissions=ADMINISTER`));
    if (record(record(value.permissions).ADMINISTER).havePermission !== true)
      throw new UserError('This needs the Jira permission Administer Jira.');
  }
  const fieldId = (payload: Record<string, unknown>) => {
    const id = str(payload.fieldId);
    if (!fieldPattern.test(id)) throw new UserError('Choose a select field.');
    return id;
  };
  const contextId = (payload: Record<string, unknown>) => {
    const id = str(payload.contextId);
    if (!contextPattern.test(id)) throw new UserError('Choose a context.');
    return id;
  };
  // GET /field stops at a few hundred fields on large sites, so the page reads the paged custom
  // field search: 50 a page, up to 200 pages (10,000 custom fields).
  async function fields() {
    const found: { id: string; name: string }[] = [];
    for (let page = 0, startAt = 0; page < 200; page++) {
      const body = record(
        await read(route`/rest/api/3/field/search?type=custom&startAt=${startAt}&maxResults=50`),
      );
      if (!Array.isArray(body.values)) throw new UserError('Jira returned unreadable field data.');
      const values = body.values.map(record);
      for (const f of values)
        if (fieldPattern.test(str(f.id)) && selectTypes.has(str(record(f.schema).custom)))
          found.push({ id: str(f.id), name: str(f.name) || str(f.id) });
      startAt += values.length;
      if (body.isLast !== false || !values.length) break;
    }
    return found.sort((a, b) => a.name.localeCompare(b.name));
  }
  /** One custom field by ID, if it is a select field the app can add to. */
  async function selectField(id: string) {
    const body = record(await read(route`/rest/api/3/field/search?type=custom&id=${id}`));
    if (!Array.isArray(body.values)) throw new UserError('Jira returned unreadable field data.');
    const f = body.values.map(record).find((v) => str(v.id) === id);
    return f && selectTypes.has(str(record(f.schema).custom))
      ? { id, name: str(f.name) || id }
      : undefined;
  }
  async function contexts(id: string) {
    const list: { id: string; name: string; global: boolean }[] = [];
    // A field has few contexts; ten pages of 100 is far beyond any real field.
    for (let page = 0; page < 10; page++) {
      const body = record(
        await read(route`/rest/api/3/field/${id}/context?startAt=${list.length}&maxResults=100`),
      );
      if (!Array.isArray(body.values))
        throw new UserError('Jira returned unreadable context data.');
      const values = body.values.map(record);
      for (const c of values) {
        if (!contextPattern.test(str(c.id))) continue;
        // Whether a context applies to every space decides the confirmation: never guessed.
        if (typeof c.isGlobalContext !== 'boolean')
          throw new UserError('Jira returned unreadable context data.');
        list.push({ id: str(c.id), name: str(c.name) || str(c.id), global: c.isGlobalContext });
      }
      if (body.isLast !== false || !values.length) break;
    }
    return list;
  }
  async function state() {
    const [allowed, recent] = await Promise.all([store.allowList(), store.recent()]);
    return { allowed, recent, defaultCap, maxCap };
  }

  const operations: Record<string, (payload: Record<string, unknown>) => Promise<unknown>> = {
    // The stored settings and the field list load apart, so a field list that fails or is slow
    // still leaves the allowed contexts on the page, with their Remove buttons.
    load: state,
    fields: async () => ({ fields: await fields() }),
    contexts: async (payload) => ({ contexts: await contexts(fieldId(payload)) }),
    allow: async (payload) => {
      const field = fieldId(payload);
      const context = contextId(payload);
      const cap = payload.cap;
      if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > maxCap)
        throw new UserError(
          `The cap must be a whole number from 1 to ${maxCap.toLocaleString('en')}.`,
        );
      const chosen = await selectField(field);
      if (!chosen) throw new UserError('That field is not a select field this app can add to.');
      const found = (await contexts(field)).find((c) => c.id === context);
      if (!found) throw new UserError('That context no longer exists. Reload the page.');
      if (found.global && payload.global !== true)
        throw new UserError(
          'This context applies to every space. Confirm that the options the app adds may show in every space.',
        );
      const current = await store.allowList();
      if (
        current.length >= maxAllowed &&
        !current.some((a) => a.fieldId === field && a.contextId === context)
      )
        throw new UserError(`At most ${maxAllowed} contexts can be allowed. Remove one first.`);
      await store.allow({
        fieldId: field,
        fieldName: chosen.name,
        contextId: context,
        contextName: found.name,
        global: found.global,
        cap,
      });
      return state();
    },
    remove: async (payload) => {
      await store.remove(fieldId(payload), contextId(payload));
      return state();
    },
  };

  return (Resolver: typeof import('@forge/resolver').default, appContext: () => AppLicense) => {
    const resolver = new Resolver();
    for (const [key, operation] of Object.entries(operations))
      resolver.define(key, (request: ResolverRequest) =>
        resolveSafely(
          async () => {
            requireLicense(appContext());
            const accountId = str(record(request?.context).accountId);
            if (!accountId) throw new UserError('Sign in to Jira to change these settings.');
            await requireAdmin();
            return operation(record(request?.payload));
          },
          (error) => error instanceof UserError,
        ),
      );
    return resolver.getDefinitions();
  };
}
