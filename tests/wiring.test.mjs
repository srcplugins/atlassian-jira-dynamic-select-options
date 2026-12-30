// The deployed entry point, src/index.ts, with the real @forge/resolver dispatch, the real
// @forge/api and @forge/kvs over a fake Forge runtime. It pins what the other tests cannot,
// because they inject the SDK double: that each manifest handler exists, that the license checked
// is the one Forge reports for the invocation, that the admin page reads as the user and the action
// as the app, and that settings reach app storage. Add each new handler and resolver here.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { licenseStates } from './support/license-states.mjs';
import { runtime } from './support/forge-entry.mjs';

const manifest = parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
const licensed = { environmentType: 'PRODUCTION', license: { active: true } };
const refusal = /has no active subscription on this site/;
const signedIn = { principal: { accountId: 'synthetic-user' } };
const invocation = (functionKey, payload = {}) => ({
  call: { functionKey, payload },
  context: { accountId: 'synthetic-user', extension: { type: 'jira:adminPage' } },
});

runtime(licensed);
const entry = await import('../src/index.ts');

test('every manifest function names an export of src/index.ts', () => {
  for (const fn of manifest.modules.function) {
    const [file, name] = fn.handler.split('.');
    assert.equal(file, 'index', fn.key);
    assert.equal(typeof entry[name], 'function', `src/index.ts exports no ${name}`);
  }
});

test('the action input and output keys match the manifest', () => {
  const action = manifest.modules.action.find((a) => a.key === 'add-option');
  assert.deepEqual(Object.keys(action.inputs), ['fieldId', 'contextId', 'value']);
  assert.deepEqual(Object.keys(action.outputs), ['optionId', 'value', 'status', 'disabled']);
});

test('the admin page checks Administer Jira as the user, under the license Forge reports', async () => {
  for (const [state, app, allowed] of licenseStates) {
    const requests = runtime(app, (request) =>
      request.path.startsWith('/rest/api/3/mypermissions')
        ? { body: { permissions: { ADMINISTER: { havePermission: true } } } }
        : request.path.startsWith('/rest/api/3/field/search')
          ? { body: { values: [], isLast: true } }
          : { body: { data: [] } },
    );
    const result = await entry.adminHandler(invocation('load'), signedIn);
    assert.equal(result.ok, allowed, state);
    if (!allowed) {
      assert.match(result.error, refusal, state);
      assert.deepEqual(requests, [], state);
      continue;
    }
    assert.deepEqual(
      requests.filter((r) => r.remote === 'jira').map((r) => `${r.provider} ${r.path}`),
      ['user /rest/api/3/mypermissions?permissions=ADMINISTER'],
      state,
    );
  }
});

test('the action refuses a context nobody allowed with one storage read and no Jira request', async () => {
  for (const [state, app, allowed] of licenseStates) {
    const requests = runtime(app, () => ({ body: {} }));
    const result = await entry.addOption(
      { fieldId: 'customfield_10806', contextId: '12511', value: 'Acme' },
      signedIn,
    );
    assert.match(result.errors[0].message, allowed ? /isn't allowed/ : refusal, state);
    assert.deepEqual(
      requests.filter((r) => r.remote === 'jira'),
      [],
      state,
    );
    assert.equal(requests.length, allowed ? 1 : 0, state);
    if (allowed) assert.equal(requests[0].provider, 'app', state);
  }
});
