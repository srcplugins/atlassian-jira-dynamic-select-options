// Creates once, or verifies, what the journeys need: the marked single select field (on a new
// site; Jira gives it a global context, which the journeys never allow) with a context limited to
// the app's fixture space, a context on the field limited to Fixed Timezone Field's marked company-managed
// Business and Service spaces, and the field on the Task screens of those spaces and the app's
// fixture space, so Jira's Edit work item step can set it. Every screen must be the space's own
// (named after its key and used by no other space). Each step first checks Jira and runs only
// when something is missing; intent is journaled before every write, and a write whose outcome
// wasn't recorded stops the next run for a read-only inspection instead of being sent again.
//   DSO_PREPARE=1 node tests/hosted/prepare-fixtures.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { client, siteLease, tokenRequest } from '@srcplugins/atlassian-forge-test-framework/jira';
import {
  activeTarget,
  fixtureProject,
  isMarker,
  markers,
  siteFor,
} from '@srcplugins/atlassian-forge-test-framework/core';
import { leaseUses } from '../../forge-test.mjs';

const app = 'dynamic-select-options';
const fieldName = markers.acceptance(app, 'select');
/** The context the Business and Service journeys allow; the spec file names it the same way. */
export const spacesContext = markers.acceptance(app, 'business and service spaces');
const otherSpaces = ['fixed-timezone-business', 'fixed-timezone-service'];

if (process.argv[1] === new URL(import.meta.url).pathname) {
  assert.equal(process.env.DSO_PREPARE, '1', 'Explicit fixture preparation required');
  await prepare();
}

async function prepare() {
  const target = activeTarget();
  assert.equal(target.host, siteFor('primary'), 'The fixtures live on the primary site');
  const request = await tokenRequest();
  const api = client(request);
  const lease = siteLease(api, { holder: `${app} prepare fixtures`, uses: leaseUses });
  // Inside a suite (FORGE_TEST_LEASE set) the runner works under the suite's lease and only
  // checks that no other run holds the site; on its own it takes the lease.
  const suite = process.env.FORGE_TEST_LEASE;
  if (suite) {
    const status = await lease.status(suite);
    if (status && !status.own) throw Error(`The site is in use by ${status.holder}`);
  } else await lease.acquire();
  try {
    const { step } = journal(target, `${app}-fixtures`);
    const projects = {};
    for (const fixture of [app, ...otherSpaces]) {
      const project = await api(`/project/${fixtureProject(fixture)}`);
      assert.ok(project, `Marked space required: ${fixtureProject(fixture)}`);
      assert.ok(isMarker(project.description, markers.browserProject(fixture)), 'Unmarked space');
      projects[fixture] = project;
    }

    const marked = async () =>
      (await api(`/field/search?type=custom&query=${encodeURIComponent(fieldName)}`)).values.filter(
        (f) => f.name === fieldName,
      );
    if (!(await marked()).length) {
      await step('create field', () =>
        api('/field', 'POST', {
          name: fieldName,
          description: markers.acceptance(app, 'single select field for the hosted journeys'),
          type: 'com.atlassian.jira.plugin.system.customfieldtypes:select',
          searcherKey: 'com.atlassian.jira.plugin.system.customfieldtypes:multiselectsearcher',
        }),
      );
      console.log('Marked field created');
    }
    const fields = await marked();
    assert.equal(fields.length, 1, `Exactly one marked field required: ${fieldName}`);
    const fieldId = fields[0].id;

    const contexts = async () => (await api(`/field/${fieldId}/context?maxResults=50`)).values;
    // The fixture space's context: the field's one context that is neither global nor the spaces one.
    if (!(await contexts()).some((c) => !c.isGlobalContext && c.name !== spacesContext)) {
      await step('create fixture space context', () =>
        api(`/field/${fieldId}/context`, 'POST', {
          name: markers.acceptance(app, 'fixture space'),
          description: markers.acceptance(app, 'context for the fixture space'),
          projectIds: [projects[app].id],
          issueTypeIds: [],
        }),
      );
      console.log('Fixture space context created');
    }
    if (!(await contexts()).some((c) => c.name === spacesContext)) {
      await step('create spaces context', () =>
        api(`/field/${fieldId}/context`, 'POST', {
          name: spacesContext,
          description: markers.acceptance(
            app,
            'context for the marked Business and Service spaces',
          ),
          projectIds: otherSpaces.map((fixture) => projects[fixture].id),
          issueTypeIds: [],
        }),
      );
      assert.ok(
        (await contexts()).some((c) => c.name === spacesContext),
        'Context not found',
      );
      console.log('Spaces context created');
    }

    for (const project of Object.values(projects))
      await placeOnScreens(api, project, fieldId, step);
    console.log('Fixtures ready');
  } finally {
    if (!suite) await lease.release();
    await request.dispose();
  }
}

/** Puts the field on every screen of the space's Task, each of which must be the space's own. */
async function placeOnScreens(api, project, fieldId, step) {
  const type = project.issueTypes.find((t) => t.name === 'Task' && !t.subtask);
  assert.ok(type, `${project.key} has no Task work type`);
  const schemes = await api(`/issuetypescreenscheme/project?projectId=${project.id}`);
  const schemeId = schemes?.values?.[0]?.issueTypeScreenScheme?.id;
  assert.ok(schemeId && schemes.values.length === 1, 'Expected one work type screen scheme');
  const users = await api(`/issuetypescreenscheme/${schemeId}/project?maxResults=50`);
  assert.deepEqual(
    users.values.map((p) => String(p.id)),
    [String(project.id)],
    `${project.key}'s work type screen scheme is shared`,
  );
  const mappings = (await api(`/issuetypescreenscheme/mapping?issueTypeScreenSchemeId=${schemeId}`))
    .values;
  const mapping =
    mappings.find((m) => m.issueTypeId === type.id) ??
    mappings.find((m) => m.issueTypeId === 'default');
  const screenScheme = (await api(`/screenscheme?id=${mapping.screenSchemeId}`)).values[0];
  assert.ok(screenScheme.name.startsWith(`${project.key}:`), 'Screen scheme not the space own');
  for (const screenId of new Set(Object.values(screenScheme.screens))) {
    const screen = (await api(`/screens?id=${screenId}`)).values[0];
    assert.ok(
      screen?.name?.startsWith(`${project.key}:`),
      `Screen ${screenId} isn't the space's own`,
    );
    const tabs = await api(`/screens/${screenId}/tabs`);
    let placed = false;
    for (const tab of tabs)
      if ((await api(`/screens/${screenId}/tabs/${tab.id}/fields`)).some((f) => f.id === fieldId))
        placed = true;
    if (!placed) {
      await step(`add field to screen ${screenId}`, () =>
        api(`/screens/${screenId}/tabs/${tabs[0].id}/fields`, 'POST', { fieldId }),
      );
      console.log(`Field placed on ${project.key}'s screen ${screenId}`);
    }
  }
}

/** Intent before every write; an unresolved write from an earlier run stops this one. */
function journal(target, name) {
  const path = `${target.directory}/${name}.json`;
  mkdirSync(target.directory, { recursive: true });
  const state = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8'))
    : { app, site: target.host, steps: [] };
  const save = () => writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  const pending = state.steps.find((entry) => entry.status === 'sending');
  if (pending)
    throw Error(`Unresolved "${pending.name}" in ${path}; inspect Jira, then mark the step`);
  /** @param {string} stepName @param {() => Promise<unknown>} write */
  async function step(stepName, write) {
    const entry = { name: stepName, status: 'sending', at: new Date().toISOString() };
    state.steps.push(entry);
    save();
    const result = await write();
    entry.status = 'done';
    save();
    return result;
  }
  return { step };
}
