// Hosted acceptance for Dynamic Select Options for Jira (`npx forge-test suite <name> [--only a,b]`): delivery to the
// Forge development environment, then the journeys in tests/hosted. A failed delivery step stops
// it. Add a runner step (with its cleanup) for anything a browser journey can't reach, such as a
// Rovo action, and put it in `full` and `release`.

/** The guarded Forge CLI wrapper (only development without the owner's opt-in). */
export const forge = ['node', 'config/forge.mjs'];

/**
 * What the hosted runs change, so other apps' runs can share the site: this app's installation
 * and its own marked fixtures. Name each shared fixture the journeys write (another app's space,
 * the administrator's personal space) so those runs take turns.
 */
export const leaseUses = [
  'app:dynamic-select-options',
  'jira:dynamic-select-options-fixture',
  // DSO-09 and DSO-10 write disposable work items in Fixed Timezone Field's marked spaces.
  'jira:fixed-timezone-field-spaces',
];

const step = (name, command, env = {}, more = {}) => ({ name, command, env, ...more });
const prerequisite = (name, command) => step(name, command, {}, { prerequisite: true });
const forgeTest = (...args) => ['npx', 'forge-test', ...args];

const doctor = prerequisite('Jira credentials', forgeTest('doctor'));
const deploy = prerequisite('Deploy to development', [
  ...forge,
  'deploy',
  '-e',
  'development',
  '--non-interactive',
]);
const install = prerequisite('Install or upgrade on the primary site', forgeTest('install'));
// The marked field, its contexts and screens (Fixed Timezone Field's marked spaces must exist):
// created once on a site, verified on every run.
const fixtures = step(
  'Prepared fixtures',
  ['node', 'tests/hosted/prepare-fixtures.mjs'],
  { DSO_PREPARE: '1' },
  { prerequisite: true },
);
const journeys = step('Feature journeys', forgeTest('lane', 'features'));

export const suites = {
  features: [doctor, deploy, install, fixtures, journeys],
  full: [doctor, deploy, install, fixtures, journeys],
  // Publish deploys its tagged build to development itself, then runs this.
  release: [doctor, install, fixtures, journeys],
};
