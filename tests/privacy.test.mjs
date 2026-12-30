// The weekly personal data report (src/privacy.ts) over the real store and in-memory KVS, with
// Atlassian's reporting API as a double that answers each reported account with a status.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryKvs } from './support/kvs.mjs';

const { createPrivacyReport } = await import('../src/privacy.ts');
const { createStore } = await import('../src/store.ts');

const day = 86_400_000;
const start = Date.parse('2026-12-01T00:00:00.000Z');

function privacyDouble(statuses = {}, { failFirst = false } = {}) {
  const reports = [];
  let fail = failFirst;
  return {
    reports,
    privacy: {
      async reportPersonalData(accounts) {
        reports.push(structuredClone(accounts));
        if (fail) {
          fail = false;
          throw Error('private reporting failure');
        }
        return accounts
          .filter((a) => statuses[a.accountId])
          .map((a) => ({ accountId: a.accountId, status: statuses[a.accountId] }));
      },
    },
  };
}

async function setup(additions, statuses, options) {
  const kv = memoryKvs();
  let t = start;
  let n = 0;
  const store = createStore({ ...kv, now: () => t, random: () => String(n++) });
  for (const [offset, accountId, optionId] of additions) {
    t = start + offset;
    await store.record({
      at: new Date(t).toISOString(),
      fieldId: 'customfield_10806',
      contextId: '12511',
      optionId,
      value: `V${optionId}`,
      ...(accountId ? { accountId } : {}),
    });
  }
  t = start + 10 * day;
  const reporting = privacyDouble(statuses, options);
  return {
    kv,
    store,
    reports: reporting.reports,
    report: createPrivacyReport({ privacy: reporting.privacy, store, now: () => t }),
  };
}

test('each stored account is reported once with its earliest addition, and closed ones erased', async () => {
  const { store, reports, report } = await setup(
    [
      [0, 'open-1', '1'],
      [day, 'closed-1', '2'],
      [2 * day, 'closed-1', '3'],
      [3 * day, undefined, '4'],
    ],
    { 'closed-1': 'closed', 'open-1': 'updated' },
  );
  await report();
  // Newest addition first, as storage lists them.
  assert.deepEqual(reports, [
    [
      { accountId: 'closed-1', updatedAt: new Date(start + day).toISOString() },
      { accountId: 'open-1', updatedAt: new Date(start).toISOString() },
    ],
  ]);
  const recent = await store.recent();
  assert.deepEqual(
    recent.map((r) => [r.optionId, r.accountId]),
    [
      ['4', undefined],
      ['3', undefined],
      ['2', undefined],
      ['1', 'open-1'],
    ],
  );
});

test('accounts are reported 90 a request, and a failed request fails the run after the rest', async () => {
  const additions = Array.from({ length: 181 }, (_, i) => [i, `account-${i}`, String(i)]);
  const { reports, report, store } = await setup(
    additions,
    { 'account-180': 'closed', 'account-0': 'closed' },
    { failFirst: true },
  );
  await assert.rejects(
    report(),
    /^Error: Personal data report: 1 of 3 requests failed; next week's report tries again\.$/,
  );
  assert.deepEqual(
    reports.map((r) => r.length),
    [90, 90, 1],
  );
  const accounts = new Set((await store.recent()).map((r) => r.accountId));
  // The account in the failed first request stays; the one in the last request is erased.
  const first = new Set(reports[0].map((a) => a.accountId));
  assert.equal(accounts.has('account-180'), first.has('account-180'));
  assert.equal(accounts.has('account-0'), first.has('account-0'));
});

test('with no stored accounts nothing is reported', async () => {
  const { reports, report } = await setup([[0, undefined, '1']], {});
  await report();
  assert.deepEqual(reports, []);
});

test('the manifest declares the scope and the weekly trigger', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = await readFile(new URL('../manifest.yml', import.meta.url), 'utf8');
  assert.match(manifest, /- report:personal-data/);
  assert.match(
    manifest,
    /- key: dynamic-select-options-privacy\n\s+function: privacy-report\n\s+interval: week/,
  );
});
