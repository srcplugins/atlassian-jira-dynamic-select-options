// Every entry point checks the license Forge reports before it reads anything: the action
// (tests/option.test.mjs) and the admin page (tests/settings.test.mjs) each test every state;
// this pins the shared refusal text the screens show.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { licenseStates } from './support/license-states.mjs';

const { requireLicense } = await import('../src/license.ts');
const { unlicensedMessage } = await import('../src/messages.ts');

test('requireLicense refuses exactly the unlicensed states, with the app’s message', () => {
  assert.match(
    unlicensedMessage,
    /^Dynamic Select Options for Jira has no active subscription on this site\. A site administrator can subscribe/,
  );
  for (const [state, app, allowed] of licenseStates) {
    if (allowed) assert.doesNotThrow(() => requireLicense(structuredClone(app)), state);
    else assert.throws(() => requireLicense(structuredClone(app)), { message: unlicensedMessage });
  }
});
