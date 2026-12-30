// The per-context lock (src/lock.ts) over the real store and in-memory KVS: one holder at a
// time, a lapsed lock taken over by one run only, and a lost answer to its own write.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKvs } from './support/kvs.mjs';

const { createLocks, lockLife, StorageUnavailable } = await import('../src/lock.ts');
const { createStore } = await import('../src/store.ts');

function setup(kv = memoryKvs()) {
  let t = 1_000_000;
  const store = createStore(kv);
  return {
    kv,
    locks: createLocks({ store: store.locks, now: () => t }),
    advance: (ms) => (t += ms),
  };
}

test('one run holds a lock until it releases it; the others wait', async () => {
  const { locks, kv } = setup();
  assert.equal(await locks.take('lock:a', 'one'), true);
  assert.equal(await locks.take('lock:a', 'two'), false);
  assert.equal(await locks.take('lock:b', 'two'), true);
  // Releasing someone else's lock does nothing.
  await locks.release('lock:a', 'two');
  assert.equal(kv.data.get('lock:a').token, 'one');
  await locks.release('lock:a', 'one');
  assert.equal(await locks.take('lock:a', 'two'), true);
});

test('a lock kept past its time is taken over by exactly one of the runs that find it', async () => {
  const { locks, kv, advance } = setup();
  assert.equal(await locks.take('lock:a', 'stopped'), true);
  advance(lockLife - 1);
  assert.equal(await locks.take('lock:a', 'early'), false);
  advance(2);
  const won = await Promise.all(['x', 'y', 'z'].map((token) => locks.take('lock:a', token)));
  assert.equal(won.filter(Boolean).length, 1);
  const holder = ['x', 'y', 'z'][won.indexOf(true)];
  assert.equal(kv.data.get('lock:a').token, holder);
  // The spent claims are removed.
  assert.deepEqual(
    [...kv.data.keys()].filter((key) => key.startsWith('takeover:')),
    [],
  );
});

test('a write that landed but whose answer was lost still counts as taken', async () => {
  const kv = memoryKvs();
  const store = createStore(kv);
  const lost = {
    ...store.locks,
    async create(key, value) {
      await store.locks.create(key, value);
      return false;
    },
  };
  const locks = createLocks({ store: lost, now: () => 5 });
  assert.equal(await locks.take('lock:a', 'mine'), true);
});

test('storage that fails is an error, never a lock taken or lost', async () => {
  const { locks, kv } = setup(memoryKvs({ failing: true }));
  await assert.rejects(locks.take('lock:a', 'one'), StorageUnavailable);
  // Release never throws: a kept lock is taken over once it lapses.
  await locks.release('lock:a', 'one');
  assert.ok(kv.calls.length > 0);
});
