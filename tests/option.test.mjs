// The action at its SDK boundary: src/option.ts with a fake select-field context behind
// asApp().requestJira (it pages, enforces Jira's exact uniqueness and answers 404 for anything
// else) and the real store over in-memory KVS. Expected results come from the fake's own option
// list, not from the handler's code.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKvs } from './support/kvs.mjs';
import { licenseStates } from './support/license-states.mjs';

const { createAddOption } = await import('../src/option.ts');
const { createStore } = await import('../src/store.ts');

const F = 'customfield_10806';
const C = '12511';
const development = { environmentType: 'DEVELOPMENT' };
const route = (strings, ...values) =>
  strings.reduce(
    (out, part, i) => out + part + (i < values.length ? encodeURIComponent(String(values[i])) : ''),
    '',
  );

/** A Jira site with one select field context. `hooks.create` may answer a POST itself. */
function fakeJira({ options = [], global = false, hooks = {}, context } = {}) {
  const state = {
    options: options.map((o, i) => ({ id: String(10000 + i), disabled: false, ...o })),
    next: 20000,
  };
  const calls = [];
  const json = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => structuredClone(body),
  });
  const optionsPath = `/rest/api/3/field/${F}/context/${C}/option`;
  const add = (value) => {
    if (state.options.some((o) => o.value === value))
      return json(400, { errorMessages: ['An option value must be unique in its field.'] });
    const created = { id: String(state.next++), value, disabled: false };
    state.options.push(created);
    return json(200, { options: [created] });
  };
  const api = {
    asUser: () => {
      throw Error('The action must not request as the user');
    },
    asApp: () => ({
      requestJira: async (path, init = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ method, path, body: init.body });
        const [base, query = ''] = path.split('?');
        const params = new URLSearchParams(query);
        if (method === 'GET' && base === `/rest/api/3/field/${F}/context`)
          return params.get('contextId') === C
            ? json(200, {
                values: [context ?? { id: C, name: 'Fixture', isGlobalContext: global }],
              })
            : json(200, { values: [] });
        if (method === 'GET' && base === optionsPath) {
          if (hooks.list) {
            const answer = hooks.list(params);
            if (answer) return answer;
          }
          const start = Number(params.get('startAt'));
          const max = Number(params.get('maxResults'));
          const values = state.options.slice(start, start + max);
          return json(200, { values, isLast: start + max >= state.options.length });
        }
        if (method === 'POST' && base === optionsPath) {
          const value = JSON.parse(init.body).options[0].value;
          return hooks.create ? hooks.create(value, add) : add(value);
        }
        return json(404, { errorMessages: ['Not found'] });
      },
    }),
  };
  return { api, state, calls, posts: () => calls.filter((c) => c.method === 'POST') };
}

async function setup({
  jira = fakeJira(),
  allowed = { cap: 1000, global: false },
  app = development,
  kv = memoryKvs(),
  clock,
} = {}) {
  let t = clock ?? 1_765_000_000_000;
  const now = () => t;
  const store = createStore({ ...kv, now, random: () => 'r' });
  if (allowed)
    await store.allow({
      fieldId: F,
      fieldName: 'Customer',
      contextId: C,
      contextName: 'Fixture',
      ...allowed,
    });
  kv.calls.length = 0;
  const waits = [];
  const run = createAddOption({
    api: jira.api,
    route,
    appContext: () => structuredClone(app),
    store,
    now,
    // Other runs' pending steps go first, as they do while a real run waits.
    wait: async (ms) => {
      waits.push(ms);
      await new Promise((resolve) => setImmediate(resolve));
      t += ms;
    },
  });
  return { run, jira, kv, store, waits, advance: (ms) => (t += ms) };
}
const principal = { principal: { accountId: 'connection-user' } };
const inputs = (value, extra = {}) => ({ fieldId: F, contextId: C, value, ...extra });
const failure = (result) => result.errors?.[0]?.message;
const answer = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => structuredClone(body),
});
const lockKey = `lock:${F}:${C}`;
/** A 429 as Jira sends it, naming a wait in whole seconds when `retryAfter` is given. */
const throttled = (retryAfter) => ({
  ...answer(429),
  headers: new Headers(retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter) }),
});
const optionReads = (jira) =>
  jira.calls.filter((c) => c.method === 'GET' && c.path.includes('/option?')).length;

test('a new value is added trimmed, returned as created and recorded with the connection user', async () => {
  const { run, jira, store } = await setup({ jira: fakeJira({ options: [{ value: 'Alpha' }] }) });
  const result = await run(inputs('  Acme Ltd  '), principal);
  assert.deepEqual(result, {
    optionId: '20000',
    value: 'Acme Ltd',
    status: 'created',
    disabled: 'false',
  });
  assert.deepEqual(
    jira.state.options.map((o) => o.value),
    ['Alpha', 'Acme Ltd'],
  );
  assert.deepEqual(
    jira.posts().map((c) => JSON.parse(c.body)),
    [{ options: [{ value: 'Acme Ltd', disabled: false }] }],
  );
  const recent = await store.recent();
  assert.deepEqual(recent, [
    {
      at: '2025-12-06T05:46:40.000Z',
      fieldId: F,
      contextId: C,
      optionId: '20000',
      value: 'Acme Ltd',
      accountId: 'connection-user',
    },
  ]);
});

test('an option matching in another case or spacing is returned, and nothing is added or claimed', async () => {
  for (const value of ['acme', ' ACME ', 'Acme']) {
    const jira = fakeJira({ options: [{ value: 'Beta' }, { value: 'Acme' }] });
    const { run, kv } = await setup({ jira });
    assert.deepEqual(await run(inputs(value)), {
      optionId: '10001',
      value: 'Acme',
      status: 'existing',
      disabled: 'false',
    });
    assert.equal(jira.posts().length, 0, value);
    assert.equal(jira.state.options.length, 2, value);
    assert.ok(!kv.calls.includes('set'), value);
  }
});

test('a matching disabled option is returned as existing and disabled, not enabled or duplicated', async () => {
  const jira = fakeJira({ options: [{ value: 'Old Co', disabled: true }] });
  const { run } = await setup({ jira });
  assert.deepEqual(await run(inputs('old co')), {
    optionId: '10000',
    value: 'Old Co',
    status: 'existing',
    disabled: 'true',
  });
  assert.equal(jira.posts().length, 0);
  assert.equal(jira.state.options[0].disabled, true);
});

test('a field context nobody allowed is refused before any Jira request', async () => {
  const jira = fakeJira();
  const { run } = await setup({ jira, allowed: null });
  assert.match(
    failure(await run(inputs('Acme'))),
    /customfield_10806, context 12511 isn't allowed\. A Jira admin can allow it/,
  );
  assert.deepEqual(jira.calls, []);
});

test('an allowed entry for another context or field does not allow this one', async () => {
  const jira = fakeJira();
  const { run } = await setup({ jira });
  for (const other of [
    { fieldId: F, contextId: '12512' },
    { fieldId: 'customfield_10807', contextId: C },
  ]) {
    assert.match(failure(await run({ ...other, value: 'Acme' })), /isn't allowed/);
  }
  assert.deepEqual(jira.calls, []);
});

test('a context that became global is refused unless the admin confirmed every space', async () => {
  const refused = await setup({ jira: fakeJira({ global: true }) });
  assert.match(failure(await refused.run(inputs('Acme'))), /now applies to every space/);
  assert.deepEqual(
    refused.jira.calls.map((c) => c.method),
    ['GET'],
  );
  assert.equal(refused.jira.state.options.length, 0);

  const confirmed = await setup({
    jira: fakeJira({ global: true }),
    allowed: { cap: 1000, global: true },
  });
  assert.equal((await confirmed.run(inputs('Acme'))).status, 'created');
});

test('at the cap the run fails with the cap and adds nothing; an existing value still matches', async () => {
  const jira = fakeJira({ options: [{ value: 'A' }, { value: 'B' }] });
  const { run } = await setup({ jira, allowed: { cap: 2, global: false } });
  assert.match(
    failure(await run(inputs('C'))),
    /has 2 options, its cap of 2\. .*Nothing was added/,
  );
  assert.equal(jira.posts().length, 0);
  assert.equal((await run(inputs('b'))).status, 'existing');
});

test('malformed inputs fail before storage or Jira is touched', async () => {
  const cases = [
    [{ fieldId: 'summary', contextId: C, value: 'A' }, /custom field ID/],
    [{ fieldId: 'customfield_0', contextId: C, value: 'A' }, /custom field ID/],
    [{ fieldId: `${F}/../x`, contextId: C, value: 'A' }, /custom field ID/],
    [{ fieldId: F, contextId: '12511?x=1', value: 'A' }, /context ID/],
    [{ fieldId: F, contextId: '', value: 'A' }, /context ID/],
    [{ fieldId: F, contextId: C, value: '   ' }, /The value is empty/],
    [{ fieldId: F, contextId: C, value: 7 }, /The value is empty/],
    [
      { fieldId: F, contextId: C, value: 'x'.repeat(256) },
      /256 characters; Jira allows at most 255/,
    ],
  ];
  for (const [given, expected] of cases) {
    const jira = fakeJira();
    const { run, kv } = await setup({ jira });
    assert.match(failure(await run(given)), expected, JSON.stringify(given));
    assert.deepEqual(jira.calls, []);
    assert.deepEqual(kv.calls, []);
  }
  const { run } = await setup();
  assert.match(failure(await run(null)), /custom field ID/);
  assert.equal((await run(inputs('x'.repeat(255)))).status, 'created');
});

test('the action runs only for a licensed installation', async () => {
  for (const [state, app, allowed] of licenseStates) {
    const jira = fakeJira();
    const { run, kv } = await setup({ jira, app });
    const result = await run(inputs('Acme'));
    if (allowed) assert.equal(result.status, 'created', state);
    else {
      assert.match(failure(result), /has no active subscription on this site/, state);
      assert.deepEqual(jira.calls, [], state);
      assert.deepEqual(kv.calls, [], state);
    }
  }
});

test('options are matched across every page of a large context, stopping at the match', async () => {
  const options = Array.from({ length: 250 }, (_, i) => ({ value: `Value ${i}` }));
  const jira = fakeJira({ options });
  const { run } = await setup({ jira });
  assert.deepEqual(await run(inputs('value 249')), {
    optionId: '10249',
    value: 'Value 249',
    status: 'existing',
    disabled: 'false',
  });
  const pages = () =>
    jira.calls.filter((c) => c.path.includes('/option?')).map((c) => c.path.split('?')[1]);
  assert.deepEqual(pages(), [
    'startAt=0&maxResults=100',
    'startAt=100&maxResults=100',
    'startAt=200&maxResults=100',
  ]);
  jira.calls.length = 0;
  assert.equal((await run(inputs('VALUE 5'))).optionId, '10005');
  assert.deepEqual(pages(), ['startAt=0&maxResults=100']);
});

test('runs that start together with case variants add exactly one option', async () => {
  const jira = fakeJira();
  const { run } = await setup({ jira });
  const results = await Promise.all(
    ['Foxtrot', 'foxtrot', 'FOXTROT', ' Foxtrot '].map((v) => run(inputs(v))),
  );
  assert.deepEqual(
    jira.state.options.map((o) => o.value),
    ['Foxtrot'],
  );
  assert.equal(jira.posts().length, 1);
  assert.deepEqual(
    results.map((r) => r.optionId),
    ['20000', '20000', '20000', '20000'],
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [
    'created',
    'existing',
    'existing',
    'existing',
  ]);
});

test('a run that never gets the lock fails without adding, naming the other run', async () => {
  const jira = fakeJira();
  const { run, store } = await setup({ jira });
  // Another run holds the context's lock and doesn't finish within this run's wait.
  assert.equal(await store.locks.create(lockKey, { token: 'other', until: Infinity }), true);
  assert.match(
    failure(await run(inputs('ACME'))),
    /^Another run was adding an option to Field customfield_10806, context 12511 and hadn't finished\. Nothing was added\.$/,
  );
  assert.equal(jira.posts().length, 0);
});

test('a run waiting for the lock returns the value the holder added', async () => {
  const jira = fakeJira();
  const { run, store } = await setup({ jira });
  assert.equal(await store.locks.create(lockKey, { token: 'other', until: Infinity }), true);
  const waiting = run(inputs('acme'));
  await new Promise((resolve) => setImmediate(resolve));
  jira.state.options.push({ id: '30000', value: 'Acme', disabled: false });
  assert.deepEqual(await waiting, {
    optionId: '30000',
    value: 'Acme',
    status: 'existing',
    disabled: 'false',
  });
  assert.equal(jira.posts().length, 0);
});

test('runs that start together with different values never pass the cap', async () => {
  const jira = fakeJira({ options: [{ value: 'A' }] });
  const { run } = await setup({ jira, allowed: { cap: 2, global: false } });
  const results = await Promise.all(['B', 'C', 'D', 'E'].map((v) => run(inputs(v))));
  assert.equal(jira.state.options.length, 2);
  assert.equal(results.filter((r) => r.status === 'created').length, 1);
  for (const refusal of results.filter((r) => r.errors))
    assert.match(failure(refusal), /has 2 options, its cap of 2/);
});

test('a context removed while a run waited for the lock is refused under it', async () => {
  const jira = fakeJira();
  const { run, store } = await setup({ jira });
  assert.equal(await store.locks.create(lockKey, { token: 'other', until: Infinity }), true);
  const waiting = run(inputs('Acme'));
  await new Promise((resolve) => setImmediate(resolve));
  await store.remove(F, C);
  await store.locks.delete(lockKey);
  assert.match(failure(await waiting), /isn't allowed/);
  assert.equal(jira.posts().length, 0);
});

test('a lower cap set while a run waited applies to its add', async () => {
  const jira = fakeJira({ options: [{ value: 'A' }] });
  const { run, store } = await setup({ jira });
  assert.equal(await store.locks.create(lockKey, { token: 'other', until: Infinity }), true);
  const waiting = run(inputs('B'));
  await new Promise((resolve) => setImmediate(resolve));
  await store.allow({ ...(await store.allowed(F, C)), cap: 1 });
  await store.locks.delete(lockKey);
  assert.match(failure(await waiting), /has 1 options, its cap of 1/);
  assert.equal(jira.posts().length, 0);
});

test('an exact duplicate added meanwhile (Jira 400) is returned as existing', async () => {
  const jira = fakeJira({
    hooks: {
      create: (value, add) => {
        add(value); // another writer, outside the app, lands first
        return add(value);
      },
    },
  });
  const { run } = await setup({ jira });
  assert.deepEqual(await run(inputs('Acme')), {
    optionId: '20000',
    value: 'Acme',
    status: 'existing',
    disabled: 'false',
  });
  assert.equal(jira.posts().length, 1);
});

test('an unconfirmed create is reconciled by reading, never retried', async () => {
  // Jira applied it but answered 500: this run added it, so it is created and recorded.
  const landed = fakeJira({
    hooks: {
      create: (value, add) => (add(value), { ok: false, status: 500, json: async () => ({}) }),
    },
  });
  const one = await setup({ jira: landed });
  assert.deepEqual(await one.run(inputs('Acme'), principal), {
    optionId: '20000',
    value: 'Acme',
    status: 'created',
    disabled: 'false',
  });
  assert.equal(landed.posts().length, 1);
  assert.deepEqual(
    (await one.store.recent()).map((r) => r.optionId),
    ['20000'],
  );

  // Jira applied it and answered 200 with a body that isn't an option: created as well.
  const garbled = fakeJira({
    hooks: { create: (value, add) => (add(value), answer(200, { nothing: true })) },
  });
  const four = await setup({ jira: garbled });
  assert.equal((await four.run(inputs('Acme'))).status, 'created');

  // Jira answered 500 and didn't apply it.
  const lost = fakeJira({
    hooks: { create: () => ({ ok: false, status: 503, json: async () => ({}) }) },
  });
  const two = await setup({ jira: lost });
  assert.match(
    failure(await two.run(inputs('Acme'))),
    /didn't confirm the new option .*\(HTTP 503\), and it isn't in the list\. Nothing was added/,
  );
  assert.equal(lost.posts().length, 1);
  assert.equal(lost.state.options.length, 0);

  // The connection failed outright.
  const dropped = fakeJira({
    hooks: {
      create: () => {
        throw Error('socket hang up');
      },
    },
  });
  const three = await setup({ jira: dropped });
  const message = failure(await three.run(inputs('Acme')));
  assert.match(message, /didn't confirm .*isn't in the list yet\. Run the flow again in a minute/);
  assert.doesNotMatch(message, /socket|Nothing was added/);
  assert.equal(dropped.posts().length, 1);
});

test('Jira busy (HTTP 429) on the add is a definite refusal: no recheck, and the next run adds', async () => {
  let busy = true;
  const jira = fakeJira({
    hooks: { create: (value, add) => (busy ? ((busy = false), answer(429)) : add(value)) },
  });
  const { run } = await setup({ jira });
  assert.equal(
    failure(await run(inputs('Acme'))),
    'Jira is busy (HTTP 429). Nothing was added. Try again later.',
  );
  assert.equal(jira.calls.filter((c) => c.path.includes('/option?')).length, 2);
  assert.equal((await run(inputs('Acme'))).status, 'created');
});

test('a read Jira answers with a 5xx or not at all is tried again', async () => {
  let fails = 2;
  const jira = fakeJira({
    hooks: {
      list: () => {
        if (fails-- === 2) return answer(503);
        if (fails === 0) throw Error('socket hang up');
        return undefined;
      },
    },
  });
  const { run } = await setup({ jira });
  assert.equal((await run(inputs('Acme'))).status, 'created');

  const down = fakeJira({ hooks: { list: () => answer(502) } });
  const two = await setup({ jira: down });
  assert.equal(
    failure(await two.run(inputs('Acme'))),
    "Jira didn't answer reading Field customfield_10806, context 12511 (HTTP 502). Nothing was added.",
  );
  assert.equal(down.calls.filter((c) => c.path.includes('/option?')).length, 3);
  assert.equal(down.posts().length, 0);
});

test('a throttled read (HTTP 429) is read once more after the wait Jira names', async () => {
  for (const seconds of [2, 5]) {
    let busy = true;
    const jira = fakeJira({
      hooks: { list: () => (busy ? ((busy = false), throttled(seconds)) : undefined) },
    });
    const { run, waits } = await setup({ jira });
    const result = await run(inputs('Acme'));
    assert.equal(result.status, 'created', JSON.stringify(result));
    assert.deepEqual(waits, [seconds * 1000]);
    // The throttled read and its one retry, then the read under the lock.
    assert.equal(optionReads(jira), 3);
    assert.deepEqual(
      jira.state.options.map((o) => o.value),
      ['Acme'],
    );
    assert.equal(jira.posts().length, 1);
  }
});

test('a throttled read that names no wait, or one past the time left, fails as busy at once', async () => {
  // The app waits 5 seconds at most, and the first look at the options has 18 seconds from the
  // run's start.
  for (const [name, retryAfter, spent] of [
    ['no Retry-After', undefined, 0],
    ['a wait longer than the app waits', 6, 0],
    ['a wait past what is left of the 18 seconds', 4, 15_000],
    ['a date, which Jira does not send', 'Mon, 21 Dec 2026 07:28:00 GMT', 0],
    ['a fraction of a second', '1.5', 0],
  ]) {
    let advance;
    const jira = fakeJira({
      hooks: {
        list: () => {
          advance(spent);
          return throttled(retryAfter);
        },
      },
    });
    const made = await setup({ jira });
    advance = made.advance;
    const message = failure(await made.run(inputs('Acme')));
    assert.equal(message, 'Jira is busy (HTTP 429). Nothing was added. Try again later.', name);
    assert.doesNotMatch(message, /refused/i, name);
    assert.deepEqual(made.waits, [], name);
    assert.equal(optionReads(jira), 1, name);
    assert.equal(jira.posts().length, 0, name);
    assert.equal(jira.state.options.length, 0, name);
  }
});

test('a read throttled again after its wait fails as busy, with one retry only', async () => {
  const jira = fakeJira({ hooks: { list: () => throttled(1) } });
  const { run, waits } = await setup({ jira });
  const message = failure(await run(inputs('Acme')));
  assert.equal(message, 'Jira is busy (HTTP 429). Nothing was added. Try again later.');
  assert.doesNotMatch(message, /refused/i);
  assert.deepEqual(waits, [1000]);
  assert.equal(optionReads(jira), 2);
  assert.equal(jira.posts().length, 0);
  assert.equal(jira.state.options.length, 0);
});

test('a run left without time by a throttled read fails as busy, not as too many options', async () => {
  // 13 seconds gone when Jira asks for 4 more: the wait ends inside the first look's 18 seconds
  // but past the 17 the check under the lock has. The context is empty, so its size is no reason.
  let first = true;
  let advance;
  const jira = fakeJira({
    hooks: {
      list: () => {
        advance(first ? 13_000 : 100);
        return first ? ((first = false), throttled(4)) : undefined;
      },
    },
  });
  const made = await setup({ jira });
  advance = made.advance;
  const message = failure(await made.run(inputs('Acme')));
  assert.equal(message, 'Jira is busy (HTTP 429). Nothing was added. Try again later.');
  assert.deepEqual(made.waits, [4000]);
  assert.equal(jira.posts().length, 0);
  // The lock is free again: the next run adds at once.
  assert.equal((await made.run(inputs('Acme'))).status, 'created');
});

test('a throttled recheck after an add Jira did not confirm never reports that nothing was added', async () => {
  // The add landed and Jira answered 500; only the recheck's reads are throttled.
  const landed = (retryAfter) => {
    let posted = false;
    let busy = true;
    return fakeJira({
      hooks: {
        create: (value, add) => (add(value), (posted = true), answer(500)),
        list: () => (posted && busy ? ((busy = false), throttled(retryAfter)) : undefined),
      },
    });
  };
  // No wait named: the outcome is unknown, so the lock stays and the message says to run again.
  const unknown = landed(undefined);
  const one = await setup({ jira: unknown });
  const message = failure(await one.run(inputs('Acme')));
  assert.match(message, /didn't confirm the new option .*couldn't be checked\. Run the flow again/);
  assert.doesNotMatch(message, /Nothing was added|busy/);
  assert.equal(unknown.posts().length, 1);
  assert.equal(await one.store.locks.create(lockKey, { token: 'other', until: Infinity }), false);

  // A wait named: the recheck reads once more and finds the option this run added.
  const waited = landed(3);
  const two = await setup({ jira: waited });
  const result = await two.run(inputs('Acme'));
  assert.equal(result.status, 'created', JSON.stringify(result));
  assert.deepEqual(two.waits, [3000]);
  assert.equal(waited.posts().length, 1);
  assert.equal(await two.store.locks.create(lockKey, { token: 'other', until: Infinity }), true);
});

test('an option page that is not a list of options fails, never ends the list early', async () => {
  for (const body of [
    { isLast: true },
    { values: [], isLast: 'yes' },
    { values: [{ id: 1, value: 'A' }], isLast: true },
    { values: [], isLast: false },
  ]) {
    const jira = fakeJira({ hooks: { list: () => answer(200, body) } });
    const { run } = await setup({ jira });
    assert.equal(
      failure(await run(inputs('Acme'))),
      'Jira returned unreadable data. Nothing was added.',
      JSON.stringify(body),
    );
    assert.equal(jira.posts().length, 0);
  }
});

test('a context whose scope Jira does not state is refused, never taken as chosen spaces', async () => {
  const jira = fakeJira({ context: { id: C, name: 'Fixture' } });
  const { run } = await setup({ jira });
  assert.match(failure(await run(inputs('Acme'))), /unreadable data/);
  assert.equal(jira.posts().length, 0);
});

test('values that differ only in Unicode form or in German sharp s match', async () => {
  const jira = fakeJira({ options: [{ value: 'Straße' }, { value: 'Cafe\u0301' }] });
  const { run } = await setup({ jira });
  assert.equal((await run(inputs('STRASSE'))).optionId, '10000');
  assert.equal((await run(inputs('caf\u00e9'))).optionId, '10001');
  assert.equal(jira.posts().length, 0);
});

test('a context Jira no longer has fails and adds nothing', async () => {
  // Allowed in the app, but the fake site has no context 12512.
  const jira = fakeJira();
  const { run } = await setup({ jira, allowed: { cap: 1000, global: false, contextId: '12512' } });
  assert.match(
    failure(await run({ fieldId: F, contextId: '12512', value: 'A' })),
    /Field customfield_10806, context 12512 doesn't exist in Jira\./,
  );
  assert.equal(jira.calls.length, 1);
  assert.equal(jira.posts().length, 0);
});

test('storage that cannot be read fails the run before any Jira request', async () => {
  const jira = fakeJira();
  const kv = memoryKvs();
  const { run } = await setup({ jira, kv });
  kv.failNext('get', 'allowed:');
  assert.match(failure(await run(inputs('Acme'))), /settings couldn't be read/);
  assert.deepEqual(jira.calls, []);
});

test('an addition that cannot be recorded still returns the created option', async () => {
  const jira = fakeJira();
  const kv = memoryKvs();
  const { run, store } = await setup({ jira, kv });
  kv.failNext('set', 'added:');
  assert.equal((await run(inputs('Acme'))).status, 'created');
  assert.deepEqual(await store.recent(), []);
});

test('a run whose add failed frees the value, so the next run adds it at once', async () => {
  // Jira refuses the first add outright, then accepts.
  let refuse = true;
  const refused = fakeJira({
    hooks: {
      create: (value, add) =>
        refuse
          ? ((refuse = false), { ok: false, status: 400, json: async () => ({}) })
          : add(value),
    },
  });
  const one = await setup({ jira: refused });
  assert.match(failure(await one.run(inputs('Acme'))), /Jira refused the option .*\(HTTP 400\)/);
  assert.equal((await one.run(inputs('Acme'))).status, 'created');
  assert.equal(refused.posts().length, 2);

  // Jira answers 503 without adding, and the list confirms it: the next run adds it.
  let fail = true;
  const lost = fakeJira({
    hooks: {
      create: (value, add) =>
        fail ? ((fail = false), { ok: false, status: 503, json: async () => ({}) }) : add(value),
    },
  });
  const two = await setup({ jira: lost });
  assert.match(failure(await two.run(inputs('Acme'))), /didn't confirm/);
  assert.equal((await two.run(inputs('Acme'))).status, 'created');
  assert.deepEqual(
    lost.state.options.map((o) => o.value),
    ['Acme'],
  );
});

test('a run that cannot tell whether its add landed keeps the context locked for a minute only', async () => {
  // The add is unanswered and the list can't be read afterwards, so the outcome is unknown:
  // a run right after waits for the lock instead of adding, even once the list reads again, and
  // a run after the lock's minute adds the value.
  let down = false;
  let first = true;
  const jira = fakeJira({
    hooks: {
      create: (value, add) => {
        if (!first) return add(value);
        first = false;
        down = true;
        throw Error('socket hang up');
      },
    },
  });
  const app = jira.api.asApp();
  const api = {
    ...jira.api,
    asApp: () => ({
      requestJira: async (path, init) => {
        if (down && (init?.method ?? 'GET') === 'GET') throw Error('socket hang up');
        return app.requestJira(path, init);
      },
    }),
  };
  const { run, advance } = await setup({ jira: { ...jira, api } });
  const unknown = failure(await run(inputs('Acme')));
  assert.match(unknown, /didn't confirm the new option .*couldn't be checked\. Run the flow again/);
  assert.doesNotMatch(unknown, /Nothing was added/);
  down = false;
  assert.match(failure(await run(inputs('ACME'))), /Another run was adding an option/);
  assert.equal(jira.posts().length, 1);
  advance(61_000);
  const later = await run(inputs('ACME'));
  assert.equal(later.status, 'created', JSON.stringify(later));
});

test('a run that read the list before another run added the value never adds a case variant', async () => {
  const jira = fakeJira();
  const app = jira.api.asApp();
  let hold;
  let reached;
  const api = {
    ...jira.api,
    asApp: () => ({
      requestJira: async (path, init) => {
        const response = await app.requestJira(path, init);
        // Hold the first option-list answer (empty) until the other run has finished.
        if (hold && (init?.method ?? 'GET') === 'GET' && path.includes('/option')) {
          const gate = hold;
          hold = undefined;
          reached();
          await gate;
        }
        return response;
      },
    }),
  };
  const { run } = await setup({ jira: { ...jira, api } });
  let resume;
  hold = new Promise((resolve) => (resume = resolve));
  const atList = new Promise((resolve) => (reached = resolve));
  const late = run(inputs('ACME'));
  await atList;
  assert.equal((await run(inputs('Acme'))).status, 'created');
  resume();
  assert.equal((await late).status, 'existing');
  assert.deepEqual(
    jira.state.options.map((o) => o.value),
    ['Acme'],
  );
});
