// App storage (src/store.ts) over in-memory KVS: what the action and the admin page rely on.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKvs } from './support/kvs.mjs';

const { createStore, readAllowed } = await import('../src/store.ts');

const entry = {
  fieldId: 'customfield_10806',
  fieldName: 'Customer',
  contextId: '12511',
  contextName: 'Customers EU',
  global: false,
  cap: 100,
};

test('a lock is written only to a free key and never expires', async () => {
  const kv = memoryKvs();
  const store = createStore(kv);
  assert.equal(await store.locks.create('lock:x', { token: 'a', until: 9 }), true);
  assert.equal(await store.locks.create('lock:x', { token: 'b', until: 9 }), false);
  assert.deepEqual(await store.locks.get('lock:x'), { token: 'a', until: 9 });
  // Forge keeps an expired key for up to 48 hours, refusing this write: a lock has no expiry.
  assert.deepEqual(kv.options[0], { key: 'lock:x', keyPolicy: 'FAIL_IF_EXISTS' });
  await store.locks.delete('lock:x');
  assert.equal(await store.locks.get('lock:x'), undefined);
  kv.data.set('lock:y', 'nonsense');
  assert.equal(await store.locks.get('lock:y'), undefined);
});

test('a refused lock write is reported as not written, and a failed read throws', async () => {
  const kv = memoryKvs({ failing: true });
  const store = createStore(kv);
  assert.equal(await store.locks.create('lock:x', { token: 'a', until: 9 }), false);
  await assert.rejects(store.locks.get('lock:x'));
});

test('additions list newest first, at most 500, each kept for 90 days', async () => {
  const kv = memoryKvs();
  let t = 1_000;
  let n = 0;
  const store = createStore({ ...kv, now: () => t, random: () => String(n++) });
  for (let i = 0; i < 503; i++) {
    t += 1_000;
    await store.record({
      at: new Date(t).toISOString(),
      fieldId: entry.fieldId,
      contextId: entry.contextId,
      optionId: String(i),
      value: `V${i}`,
    });
  }
  const recent = await store.recent();
  assert.equal(recent.length, 500);
  assert.deepEqual(
    recent.slice(0, 2).map((r) => r.optionId),
    ['502', '501'],
  );
  assert.equal(recent.at(-1).optionId, '3');
  assert.deepEqual(kv.options[0].ttl, { unit: 'DAYS', value: 90 });
});

test('the allow list round-trips and ignores entries the app did not write', async () => {
  const kv = memoryKvs();
  const store = createStore(kv);
  await store.allow(entry);
  kv.data.set('allowed:customfield_1:1', { fieldId: 'customfield_1', contextId: '1', cap: 0 });
  kv.data.set('allowed:customfield_2:2', 'nonsense');
  // An entry stored under another key never allows the key it sits on.
  kv.data.set('allowed:customfield_3:3', { ...entry });
  assert.deepEqual(await store.allowList(), [entry, entry]);
  assert.deepEqual(await store.allowed(entry.fieldId, entry.contextId), entry);
  assert.equal(await store.allowed('customfield_3', '3'), undefined);
  assert.equal(await store.allowed('customfield_1', '1'), undefined);
  await store.remove(entry.fieldId, entry.contextId);
  assert.equal(await store.allowed(entry.fieldId, entry.contextId), undefined);
});

test('the allow list shows every stored entry, even past the limit', async () => {
  const kv = memoryKvs();
  const store = createStore(kv);
  for (let i = 1; i <= 201; i++)
    await store.allow({ ...entry, contextId: String(i), contextName: `C${i}` });
  assert.equal((await store.allowList()).length, 201);
});

test('an addition forgets its account ID and keeps the time it has left', async () => {
  const kv = memoryKvs();
  const day = 86_400_000;
  let t = Date.parse('2026-12-01T00:00:00.000Z');
  const store = createStore({ ...kv, now: () => t, random: () => 'r' });
  const addition = {
    at: new Date(t).toISOString(),
    fieldId: entry.fieldId,
    contextId: entry.contextId,
    optionId: '1',
    value: 'Acme',
    accountId: 'closed-1',
  };
  await store.record(addition);
  const listed = [];
  for await (const item of store.additions()) listed.push(item);
  assert.deepEqual(
    listed.map((a) => a.entry),
    [addition],
  );
  t += 30 * day;
  await store.forget(listed[0].key);
  const without = { ...addition };
  delete without.accountId;
  assert.deepEqual(await store.recent(), [without]);
  assert.deepEqual(kv.options.at(-1).ttl, { unit: 'SECONDS', value: 60 * 86_400 });
  // An addition past its 90 days, or without an account, is left alone.
  const writes = kv.options.length;
  await store.forget(listed[0].key);
  t += 61 * day;
  await store.record({ ...addition, optionId: '2', at: new Date(t - 91 * day).toISOString() });
  for await (const item of store.additions()) await store.forget(item.key);
  assert.equal(kv.options.length, writes + 1);
});

test('readAllowed accepts only whole caps from 1 to 10,000', () => {
  for (const cap of [1, 10_000]) assert.equal(readAllowed({ ...entry, cap })?.cap, cap);
  for (const cap of [0, 10_001, 1.5, '5', undefined])
    assert.equal(readAllowed({ ...entry, cap }), undefined, String(cap));
  assert.equal(readAllowed({ ...entry, global: 'yes' }).global, false);
});
