// The admin page's resolver (src/settings.ts) through the shared SDK double: every call checks
// Administer Jira as the invoking user before it reads fields or touches the allow list, and the
// allow list only takes select fields, existing contexts, bounded caps and confirmed global
// contexts. Storage is the real store over in-memory KVS.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { forgeContract } from './support/forge-contract.mjs';
import { licenseStates } from './support/license-states.mjs';
import { memoryKvs } from './support/kvs.mjs';

const { createSettings } = await import('../src/settings.ts');
const { createStore } = await import('../src/store.ts');

const development = { environmentType: 'DEVELOPMENT' };
const admin = { body: { permissions: { ADMINISTER: { havePermission: true } } } };
const notAdmin = { body: { permissions: { ADMINISTER: { havePermission: false } } } };
const select = 'com.atlassian.jira.plugin.system.customfieldtypes:select';
const fields = {
  body: {
    isLast: true,
    values: [
      { id: 'summary', name: 'Summary', schema: { system: 'summary' } },
      { id: 'customfield_10806', name: 'Customer', schema: { custom: select } },
      {
        id: 'customfield_10900',
        name: 'Region',
        schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:cascadingselect' },
      },
      {
        id: 'customfield_10901',
        name: 'Approvals',
        schema: { custom: 'com.atlassian.jira.plugin.system.customfieldtypes:multicheckboxes' },
      },
      { id: 'customfield_10902', name: 'Notes', schema: { custom: 'textarea' } },
    ],
  },
};
const contexts = (...values) => ({ body: { values, isLast: true } });
const scoped = { id: '12511', name: 'Customers EU', isGlobalContext: false };
const everySpace = { id: '12510', name: 'Default', isGlobalContext: true };

function setup(app = development, ...responses) {
  const sdk = forgeContract(...responses);
  const kv = memoryKvs();
  const store = createStore({ ...kv, now: () => 0 });
  const handlers = createSettings({
    api: sdk.api,
    route: sdk.route,
    store,
  })(sdk.Resolver, () => structuredClone(app));
  const call = (key, payload = {}, accountId = 'admin-1') =>
    handlers[key]({ payload, context: accountId ? { accountId } : {} });
  return { sdk, kv, store, call };
}

test('the resolver defines exactly the page operations', () => {
  const sdk = forgeContract();
  const handlers = createSettings({ api: sdk.api, route: sdk.route, store: {} })(
    sdk.Resolver,
    () => development,
  );
  assert.deepEqual(Object.keys(handlers).sort(), ['allow', 'contexts', 'fields', 'load', 'remove']);
});

test('load checks Administer Jira as the user, then returns the settings without reading fields', async () => {
  const { sdk, call } = setup(development, admin);
  assert.deepEqual(await call('load'), {
    ok: true,
    value: { allowed: [], recent: [], defaultCap: 1000, maxCap: 10000 },
  });
  assert.deepEqual(
    sdk.calls.map((c) => `${c.actor} ${c.path}`),
    ['asUser /rest/api/3/mypermissions?permissions=ADMINISTER'],
  );
  sdk.assertDrained();
});

test('fields checks Administer Jira as the user, then lists the select fields', async () => {
  const { sdk, call } = setup(development, admin, fields);
  assert.deepEqual(await call('fields'), {
    ok: true,
    value: {
      fields: [
        { id: 'customfield_10901', name: 'Approvals' },
        { id: 'customfield_10806', name: 'Customer' },
      ],
    },
  });
  assert.deepEqual(
    sdk.calls.map((c) => `${c.actor} ${c.path}`),
    [
      'asUser /rest/api/3/mypermissions?permissions=ADMINISTER',
      'asUser /rest/api/3/field/search?type=custom&startAt=0&maxResults=50',
    ],
  );
  sdk.assertDrained();
});

test('a field list that fails leaves the stored settings loadable', async () => {
  const { call, store } = setup(development, admin, { status: 403 }, admin);
  await store.allow({
    fieldId: 'customfield_10806',
    fieldName: 'Customer',
    contextId: '12511',
    contextName: 'Customers EU',
    global: false,
    cap: 5,
  });
  assert.match((await call('fields')).error, /HTTP 403/);
  assert.equal((await call('load')).value.allowed.length, 1);
});

test('fields pages through every custom field, past the first page', async () => {
  const page = (from, count, isLast) => ({
    body: {
      isLast,
      values: Array.from({ length: count }, (_, i) => ({
        id: `customfield_${11000 + from + i}`,
        name: `Field ${String(from + i).padStart(3, '0')}`,
        schema: { custom: select },
      })),
    },
  });
  const { sdk, call } = setup(
    development,
    admin,
    page(0, 50, false),
    page(50, 50, false),
    page(100, 7, true),
  );
  const result = await call('fields');
  assert.equal(result.value.fields.length, 107);
  assert.deepEqual(result.value.fields.at(-1), { id: 'customfield_11106', name: 'Field 106' });
  assert.deepEqual(
    sdk.calls.filter((r) => r.path.includes('/field/search')).map((r) => r.path),
    [0, 50, 100].map((n) => `/rest/api/3/field/search?type=custom&startAt=${n}&maxResults=50`),
  );
});

test('a user without Administer Jira is refused by every operation, and nothing is stored', async () => {
  const payloads = {
    load: {},
    fields: {},
    contexts: { fieldId: 'customfield_10806' },
    allow: { fieldId: 'customfield_10806', contextId: '12511', cap: 10 },
    remove: { fieldId: 'customfield_10806', contextId: '12511' },
  };
  for (const [key, payload] of Object.entries(payloads)) {
    const { sdk, kv, call } = setup(development, notAdmin);
    assert.deepEqual(await call(key, payload), {
      ok: false,
      error: 'This needs the Jira permission Administer Jira.',
    });
    assert.equal(sdk.calls.length, 1, key);
    assert.deepEqual(kv.calls, [], key);
  }
});

test('a call without a signed-in user is refused before any request', async () => {
  const { sdk, call } = setup(development, admin);
  assert.deepEqual(await call('load', {}, null), {
    ok: false,
    error: 'Sign in to Jira to change these settings.',
  });
  assert.equal(sdk.calls.length, 0);
});

test('every operation runs only for a licensed installation', async () => {
  for (const [state, app, allowed] of licenseStates) {
    const { sdk, call } = setup(app, admin, fields);
    const result = await call('load');
    assert.equal(result.ok, allowed, state);
    if (!allowed) {
      assert.match(result.error, /has no active subscription on this site/, state);
      assert.equal(sdk.calls.length, 0, state);
    }
  }
});

test("contexts refuses a context whose scope Jira doesn't state", async () => {
  const { call } = setup(development, admin, contexts({ id: '12511', name: 'Customers EU' }));
  assert.equal(
    (await call('contexts', { fieldId: 'customfield_10806' })).error,
    'Jira returned unreadable context data.',
  );
});

test("contexts lists a field's contexts with their scope", async () => {
  const { sdk, call } = setup(development, admin, contexts(everySpace, scoped));
  assert.deepEqual(await call('contexts', { fieldId: 'customfield_10806' }), {
    ok: true,
    value: {
      contexts: [
        { id: '12510', name: 'Default', global: true },
        { id: '12511', name: 'Customers EU', global: false },
      ],
    },
  });
  assert.equal(
    sdk.calls[1].path,
    '/rest/api/3/field/customfield_10806/context?startAt=0&maxResults=100',
  );
});

test('allow stores a space-scoped context with its cap, and no account ID', async () => {
  const { sdk, call, store } = setup(development, admin, fields, contexts(everySpace, scoped));
  const result = await call('allow', {
    fieldId: 'customfield_10806',
    contextId: '12511',
    cap: 50,
  });
  assert.equal(result.ok, true);
  const entry = {
    fieldId: 'customfield_10806',
    fieldName: 'Customer',
    contextId: '12511',
    contextName: 'Customers EU',
    global: false,
    cap: 50,
  };
  assert.deepEqual(result.value.allowed, [entry]);
  assert.deepEqual(await store.allowed('customfield_10806', '12511'), entry);
  assert.doesNotMatch(JSON.stringify([...sdk.calls]), /admin-1/);
  // Only the chosen field is looked up, not every custom field.
  assert.equal(sdk.calls[1].path, '/rest/api/3/field/search?type=custom&id=customfield_10806');
});

test('a global context is allowed only with the explicit every-space confirmation', async () => {
  const refused = setup(development, admin, fields, contexts(everySpace));
  assert.deepEqual(
    await refused.call('allow', { fieldId: 'customfield_10806', contextId: '12510', cap: 50 }),
    {
      ok: false,
      error:
        'This context applies to every space. Confirm that the options the app adds may show in every space.',
    },
  );
  assert.deepEqual(await refused.store.allowList(), []);

  const confirmed = setup(development, admin, fields, contexts(everySpace));
  const result = await confirmed.call('allow', {
    fieldId: 'customfield_10806',
    contextId: '12510',
    cap: 50,
    global: true,
  });
  assert.equal(result.value.allowed[0].global, true);
});

test('allow refuses bad caps, other field types and unknown contexts', async () => {
  for (const cap of [0, -1, 10001, 2.5, '100', null]) {
    const { call, store } = setup(development, admin);
    const result = await call('allow', { fieldId: 'customfield_10806', contextId: '12511', cap });
    assert.match(result.error, /The cap must be a whole number from 1 to 10,000\./, String(cap));
    assert.deepEqual(await store.allowList(), []);
  }
  for (const fieldId of ['customfield_10900', 'customfield_10902', 'customfield_99999']) {
    const { call, store } = setup(development, admin, fields);
    const result = await call('allow', { fieldId, contextId: '12511', cap: 5 });
    assert.equal(result.error, 'That field is not a select field this app can add to.', fieldId);
    assert.deepEqual(await store.allowList(), []);
  }
  const gone = setup(development, admin, fields, contexts(everySpace));
  assert.equal(
    (await gone.call('allow', { fieldId: 'customfield_10806', contextId: '12511', cap: 5 })).error,
    'That context no longer exists. Reload the page.',
  );
  for (const payload of [
    { fieldId: 'summary', contextId: '12511', cap: 5 },
    { fieldId: 'customfield_10806', contextId: '1/2', cap: 5 },
  ]) {
    const { call, sdk } = setup(development, admin);
    assert.equal((await call('allow', payload)).ok, false);
    assert.equal(sdk.calls.length, 1);
  }
});

test('remove deletes the entry, after which the action no longer finds it', async () => {
  const { call, store } = setup(development, admin, fields, contexts(scoped), admin);
  await call('allow', { fieldId: 'customfield_10806', contextId: '12511', cap: 5 });
  const result = await call('remove', { fieldId: 'customfield_10806', contextId: '12511' });
  assert.deepEqual(result.value.allowed, []);
  assert.equal(await store.allowed('customfield_10806', '12511'), undefined);
});

test('a Jira failure shows its status; anything unexpected a fixed message', async () => {
  const { call } = setup(development, admin, { status: 403 });
  assert.match((await call('fields')).error, /HTTP 403/);
  const kvFail = setup(development, admin, fields, contexts(scoped));
  kvFail.kv.failNext('set', 'allowed:');
  assert.deepEqual(
    await kvFail.call('allow', { fieldId: 'customfield_10806', contextId: '12511', cap: 5 }),
    { ok: false, error: 'Request could not be completed. Refresh and check your Jira access.' },
  );
});
