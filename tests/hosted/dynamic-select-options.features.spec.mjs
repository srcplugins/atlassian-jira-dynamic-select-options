// Hosted journeys for Dynamic Select Options for Jira. The action runs the way customers use it:
// the marked acceptance flow (an Automation incoming webhook scoped to the app's fixture space,
// owned by the token's administrator) receives {fieldId, contextId, value} and runs Add select
// option; a second step adds an option built from the first step's outputs, so the outputs are
// read back from Jira too. Two more marked flows: one run by the member identity, who administers
// nothing, and one handed a work item that sets the field with Jira's Edit work item step from
// the new option. Each flow is found by name through Automation's REST API, or created once with
// a marked description; its webhook token is set on each run and kept in memory, never stored.
//
// Fixtures: the marked single-select field "srcplugins acceptance dynamic-select-options: select"
// with a context scoped to the fixture space (the one the settings page allows), a marked context
// scoped to Fixed Timezone Field's company-managed Business and Service spaces, and its default
// global context (never allowed); the field is on the three spaces' Task screens.
// prepare-fixtures.mjs makes the spaces context and the screen placements. Every option a journey adds is deleted
// afterwards; work items are disposable and journaled by the fixture run.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  test,
  expect,
  site,
  installation,
  tokenRequest,
  registerProfile,
} from '@srcplugins/atlassian-forge-test-framework/jira';
import {
  activeTarget,
  fixtureProject,
  markers,
  siteFor,
} from '@srcplugins/atlassian-forge-test-framework/core';
import { spacesContext } from './prepare-fixtures.mjs';

test.use({ fixtureApp: 'dynamic-select-options' });

// Business and Service run in Fixed Timezone Field's marked spaces of those types (its
// prepare-spaces.mjs keeps them; forge-test.mjs names them in leaseUses so the two apps' runs take
// turns). Only disposable, property-marked work items are written there.
const spaces = {
  'fixed-timezone-business': { id: 'DSO-09', label: 'company-managed Business', type: 'business' },
  'fixed-timezone-service': {
    id: 'DSO-10',
    label: 'company-managed Service',
    type: 'service_desk',
  },
};
for (const [profile, space] of Object.entries(spaces))
  registerProfile(profile, {
    project: () => fixtureProject(profile),
    marker: () => markers.browserProject(profile),
    allow: ({ app: name, host }) => {
      if (name !== 'dynamic-select-options' || host !== siteFor('primary'))
        throw Error(
          `Dynamic Select Options uses the ${space.label} space only on the primary site`,
        );
    },
    missing: `Marked ${space.label} space required: Fixed Timezone Field's tests/hosted/prepare-spaces.mjs prepares it.`,
    style: 'classic',
    type: space.type,
  });
// DSO-01 leaves the fixture context allowed for the flow journeys that follow it.
test.describe.configure({ mode: 'serial' });

const app = 'dynamic-select-options';
const fieldName = markers.acceptance(app, 'select');
const flowName = 'srcplugins acceptance dynamic-select-options: add option';
const flowMarker = markers.acceptance(app, 'add-option flow. Synthetic data only.');
// The flow's second step adds an option that spells out the first step's outputs, so journeys
// read them back from Jira. Automation names the outputs' smart value from the action's verb
// (past tense), output domain and entity name: createdJiraOption (measured 2026-12-12).
const outputs = 'createdJiraOption';
const template = `out {{webhookData.run}} {{${outputs}.status}} {{${outputs}.optionId}} {{${outputs}.disabled}} {{${outputs}.value}}`;
const cap = 100;

let api;
let automation;
test.beforeAll(async () => {
  api = await tokenRequest();
  const tenant = await (await api.get(`${site()}/_edge/tenant_info`)).json();
  automation = `https://api.atlassian.com/automation/public/jira/${tenant.cloudId}/rest/v1`;
  await sweep();
});
test.afterAll(async () => {
  try {
    if (api) await sweep();
  } finally {
    await api?.dispose();
  }
});

// Every value a journey sends carries its run tag, r and 13 digits. The field is the app's marked
// acceptance field, so a tagged option in it can only be a journey's: the suite deletes those
// before and after it runs, which also clears what an interrupted run left.
const runTag = / r\d{13}[a-z0-9]?\b/i;
async function sweep() {
  const f = await fixture();
  for (const contextId of [f.scoped, f.spaces, f.global]) {
    const left = (await options(f.fieldId, contextId)).filter((o) => runTag.test(` ${o.value}`));
    await removeOptions(
      f.fieldId,
      contextId,
      left.map((o) => o.id),
    );
  }
}

async function jira(path, method = 'GET', data) {
  const response = await api.fetch(`${site()}/rest/api/3${path}`, {
    method,
    ...(data ? { data } : {}),
    maxRedirects: 0,
  });
  const text = await response.text();
  if (!response.ok()) throw Error(`${method} ${path}: HTTP ${response.status()}`);
  return text ? JSON.parse(text) : null;
}

/** The marked field and its contexts: the fixture space's, the Business and Service spaces' and the global one. */
let fixtureFound;
async function fixture() {
  if (fixtureFound) return fixtureFound;
  const found = await jira(`/field/search?type=custom&query=${encodeURIComponent(fieldName)}`);
  const field = found.values.find((f) => f.name === fieldName);
  if (!field) throw Error(`Marked field required: ${fieldName}`);
  const read = async () => (await jira(`/field/${field.id}/context?maxResults=50`)).values;
  const contexts = await read();
  const scoped = contexts.find((c) => !c.isGlobalContext && c.name !== spacesContext);
  const other = contexts.find((c) => c.name === spacesContext);
  const global = contexts.find((c) => c.isGlobalContext);
  if (!scoped || !other || !global)
    throw Error(
      `${fieldName} needs a space context, the spaces context (tests/hosted/prepare-fixtures.mjs) and its global one`,
    );
  fixtureFound = {
    fieldId: field.id,
    scoped: scoped.id,
    spaces: other.id,
    global: global.id,
    contextName: scoped.name,
  };
  return fixtureFound;
}

async function options(fieldId, contextId) {
  const all = [];
  for (let startAt = 0; ;) {
    const page = await jira(
      `/field/${fieldId}/context/${contextId}/option?startAt=${startAt}&maxResults=100`,
    );
    all.push(...page.values);
    if (page.isLast !== false || !page.values.length) return all;
    startAt += page.values.length;
  }
}

async function removeOptions(fieldId, contextId, ids) {
  for (const id of ids)
    await jira(`/field/${fieldId}/context/${contextId}/option/${id}`, 'DELETE').catch(() => {});
}

// For a while after some deploys or installs, Automation validates the action against an earlier
// version's inputs and refuses a rule "missing the required input". That refusal writes nothing,
// so a rule write waits it out (seen lasting 10 to 25 minutes).
const staleInputs = /missing the required input/;
const staleWait = 25 * 60_000;

async function auto(path, method = 'GET', data) {
  const started = Date.now();
  let response;
  for (;;) {
    response = await api.fetch(`${automation}${path}`, {
      method,
      ...(data ? { data } : {}),
      maxRedirects: 0,
    });
    if (method === 'GET' || response.status() !== 400 || Date.now() - started > staleWait) break;
    const text = await response.text();
    if (!staleInputs.test(text)) break;
    console.log(`Automation refused ${method} ${path} with an earlier version's inputs; waiting.`);
    test.info().setTimeout(test.info().timeout + 30_000);
    await new Promise((resolve) => setTimeout(resolve, 30_000));
  }
  if (!response.ok()) {
    // Automation's error names the invalid part; long hex (a webhook token) never prints.
    const detail = (await response.text()).replace(/[0-9a-f]{32,}/gi, '<redacted>').slice(0, 300);
    throw Error(`Automation ${method} ${path}: HTTP ${response.status()} ${detail}`);
  }
  return response.json();
}

/**
 * The marked flows, by kind: `add` (the acceptance flow), `member` (the same steps, run and owned
 * by the member identity) and `set` (handed a work item; adds the option, then Jira's Edit work
 * item step sets the field to {{createdJiraOption.value}}).
 */
const flowKinds = {
  add: { name: flowName, issues: false, spaces: [app] },
  member: { name: `${flowName} as a member`, issues: false, spaces: [app], member: true },
  set: {
    name: 'srcplugins acceptance dynamic-select-options: set field',
    issues: true,
    spaces: [app, ...Object.keys(spaces)],
  },
};

/** The member identity's account, from its saved session; it must administer nothing. */
let memberFound;
async function member(playwright) {
  if (memberFound) return memberFound;
  const session = await playwright.request.newContext({
    storageState: `${activeTarget().authDirectory}/member.json`,
  });
  try {
    const read = async (path) => {
      const response = await session.get(`${site()}/rest/api/3${path}`, { maxRedirects: 0 });
      if (!response.ok()) throw Error(`Member session: ${path} HTTP ${response.status()}`);
      return response.json();
    };
    const me = await read('/myself');
    const admin = await read('/mypermissions?permissions=ADMINISTER,ADMINISTER_PROJECTS');
    memberFound = {
      accountId: me.accountId,
      jiraAdmin: admin.permissions.ADMINISTER.havePermission,
      spaceAdmin: admin.permissions.ADMINISTER_PROJECTS.havePermission,
    };
    return memberFound;
  } finally {
    await session.dispose();
  }
}

const flows = {};
/** A marked flow's webhook URL and token, creating the flow on first use. */
async function flow(kind = 'add', playwright) {
  if (flows[kind]) return flows[kind];
  const spec = flowKinds[kind];
  const f = await fixture();
  const named = [];
  let cursor;
  for (let page = 0; page < 50; page++) {
    const found = await auto('/rule/summary', 'POST', {
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    named.push(...found.data.filter((r) => r.name === spec.name));
    const next = found.links?.next;
    if (!next) break;
    cursor = new URL(next, automation).searchParams.get('cursor');
  }
  if (named.length > 1) throw Error(`More than one flow named ${spec.name}`);
  const t = installation(app);
  const ari = `ari:cloud:ecosystem::extension/${t.appId}/${t.environmentId}/static/add-option`;
  const tenant = automation.split('/jira/')[1].split('/')[0];
  // Automation ties a step's connection to the account that creates the flow (another account's
  // is refused: connection.byline.no.owner), so the member flow's owner and actor are the member
  // and its connection is the creating administrator's (measured 2026-12-13).
  const admin = (await jira('/myself')).accountId;
  const owner = spec.member ? (await member(playwright)).accountId : admin;
  const scopes = [];
  for (const profile of spec.spaces)
    scopes.push(
      `ari:cloud:jira:${tenant}:project/${(await jira(`/project/${fixtureProject(profile)}`)).id}`,
    );
  const add = (connection, value) => ({
    component: 'ACTION',
    schemaVersion: 1,
    type: `integration:${ari}`,
    value: {
      id: ari,
      extensionId: { value: `integration:${ari}` },
      actionType: ari,
      params: {
        fieldId: '{{webhookData.fieldId}}',
        contextId: '{{webhookData.contextId}}',
        value,
      },
    },
    connectionId: connection,
    conditions: [],
    children: [],
  });
  const edit = {
    component: 'ACTION',
    schemaVersion: 12,
    type: 'jira.issue.edit',
    value: {
      operations: [],
      advancedFields: JSON.stringify({
        fields: { [f.fieldId]: { value: `{{${outputs}.value}}` } },
      }),
      sendNotifications: false,
    },
    conditions: [],
    children: [],
  };
  const steps = (connection) =>
    kind === 'set'
      ? [add(connection, '{{webhookData.value}}'), edit]
      : [add(connection, '{{webhookData.value}}'), add(connection, template)];
  let uuid = named[0]?.uuid;
  if (!uuid) {
    const connection = randomUUID();
    const created = await auto('/rule', 'POST', {
      rule: {
        name: spec.name,
        description: flowMarker,
        actor: { type: 'ACCOUNT_ID', actor: owner },
        authorAccountId: owner,
        state: 'ENABLED',
        canOtherRuleTrigger: false,
        notifyOnError: 'NEVER',
        trigger: {
          component: 'TRIGGER',
          schemaVersion: 1,
          type: 'jira.incoming.webhook',
          value: {
            webhookToken: randomBytes(24).toString('hex'),
            // "issues": the work items listed in the request body's `issues` (measured
            // 2026-12-13); "none" runs without one.
            searchOrProvide: spec.issues ? 'issues' : 'none',
            jql: null,
          },
          conditions: [],
        },
        components: steps(connection),
        ruleScopeARIs: scopes,
        labels: [],
        writeAccessType: 'OWNER_ONLY',
        collaborators: [],
      },
      connections: [
        {
          id: connection,
          accountId: admin,
          connectionTargetKey: `integration::app::${t.appId}`,
          targetConfigJson: '',
          authType: 'ASAP',
        },
      ],
    });
    uuid = created.ruleUuid ?? created.uuid ?? created.rule?.uuid;
  }
  const rule = (await auto(`/rule/${uuid}`)).rule;
  if (rule.description !== flowMarker || rule.state !== 'ENABLED')
    throw Error(`${spec.name} must be marked and enabled`);
  if (rule.actor?.actor !== owner || rule.authorAccountId !== owner)
    throw Error(`${spec.name} must be owned and run by its owner`);
  const connection = rule.components?.[0]?.connectionId;
  if (!connection) throw Error(`${spec.name} must start with Add select option`);
  // Automation never returns a webhook's secret (a read gives a stand-in), so each run sets a
  // fresh one and keeps it in memory; the same write keeps the steps and spaces current.
  const token = randomBytes(24).toString('hex');
  rule.trigger.value.webhookToken = token;
  rule.components = steps(connection);
  rule.ruleScopeARIs = scopes;
  await auto(`/rule/${uuid}`, 'PUT', { rule });
  flows[kind] = { url: `${await webhookBase()}/${uuid}`, token, actor: rule.actor.actor };
  return flows[kind];
}

/** Incoming webhooks are addressed by the site's Jira activation ID. */
async function webhookBase() {
  const cloudId = automation.split('/jira/')[1].split('/')[0];
  const response = await api.post(`${site()}/gateway/api/graphql`, {
    // The gateway checks the origin of requests that carry one.
    headers: { Origin: site() },
    data: {
      operationName: 'activation',
      query: `query activation { tenantContexts(cloudIds: ["${cloudId}"]) { activationIdByProduct(product: "jira") { active } } }`,
    },
  });
  const text = await response.text();
  const active = JSON.parse(text).data?.tenantContexts?.[0]?.activationIdByProduct?.active;
  if (!/^[0-9a-f-]{36}$/.test(active ?? ''))
    throw Error(`No Jira activation ID: HTTP ${response.status()} ${text.slice(0, 200)}`);
  return `https://api-private.atlassian.com/automation/webhooks/jira/a/${active}`;
}

/** Fires the flow; Automation answers before the steps run. */
async function fire(hook, body) {
  const response = await api.post(hook.url, {
    headers: { 'X-Automation-Webhook-Token': hook.token, 'Content-Type': 'application/json' },
    data: body,
    timeout: 60_000,
  });
  expect(response.status()).toBe(200);
}

/** Waits until an option whose value satisfies `test` is in the context, and returns it. */
async function appears(fieldId, contextId, matches, timeout = 90_000) {
  /** @type {{ id: string; value: string; disabled: boolean } | undefined} */
  let found;
  await expect
    .poll(
      async () => {
        found = (await options(fieldId, contextId)).find((o) => matches(o.value));
        return Boolean(found);
      },
      { timeout, intervals: [3000] },
    )
    .toBe(true);
  if (!found) throw Error('The option disappeared');
  return found;
}

/** Allows a context on the settings page with the cap, and waits for the confirmation. */
async function allowContext(page, f, contextId, contextName) {
  await page.goto(settingsPage());
  await expect(page.getByRole('heading', { name: 'Allowed field contexts' })).toBeVisible({
    timeout: 60_000,
  });
  const choose = async (label, search, option) => {
    const input = page.getByLabel(label, { exact: true });
    await input.click();
    await input.fill(search);
    await page.getByRole('option', { name: option }).click();
  };
  await choose('Select field', f.fieldId, `${fieldName} (${f.fieldId})`);
  // An earlier run allowed it: the context says so.
  await choose('Context', contextId, new RegExp(`\\(${contextId}\\)(, allowed)?$`));
  await page.getByLabel('Cap', { exact: true }).fill(String(cap));
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(
    page.getByText(`Allowed ${fieldName} (${f.fieldId}), context ${contextName}.`),
  ).toBeVisible({ timeout: 30_000 });
}

const settingsPage = () => {
  const t = installation(app);
  return `${site()}/jira/settings/apps/configure/${t.appId}/${t.environmentId}`;
};

/**
 * Replaces a field's text with the keyboard, as a person does, and checks that it holds every key
 * and the focus. Typed once, with a 40 ms key delay on a page slowed 30 times: when the cap field
 * had a `value`, it lost digits there in 12 of 12 tries.
 */
async function typeFast(page, input, text) {
  await input.click();
  await input.press('ControlOrMeta+a');
  await input.press('Backspace');
  await expect(input).toHaveValue('');
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('Emulation.setCPUThrottlingRate', { rate: 30 });
  try {
    // On a slowed page a slower machine needs longer than one action's usual limit for every key.
    await input.pressSequentially(text, { delay: 40, timeout: 90_000 });
  } finally {
    await devtools.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await devtools.detach();
  }
  // Read once the last key's round trip has settled: right after typing, a late write isn't in yet.
  await page.waitForTimeout(500);
  expect(await input.inputValue(), 'the field holds every key typed').toBe(text);
  await expect(input).toBeFocused();
}

test('DSO-01: a Jira admin allows the space context with a cap; a global context needs the tick', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const f = await fixture();
  await page.goto(settingsPage());
  await expect(page.getByRole('heading', { name: 'Allowed field contexts' })).toBeVisible({
    timeout: 60_000,
  });
  const choose = async (label, search, option) => {
    const input = page.getByLabel(label, { exact: true });
    await input.click();
    await input.fill(search);
    await page.getByRole('option', { name: option }).click();
  };
  // The global context: the warning shows, and Allow without the tick is refused.
  await choose('Select field', f.fieldId, `${fieldName} (${f.fieldId})`);
  await choose('Context', f.global, new RegExp(`\\(${f.global}\\), every space$`));
  await expect(
    page.getByText('This context applies to every space.', { exact: false }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(
    page.getByText('Confirm that the options the app adds may show in every space.', {
      exact: false,
    }),
  ).toBeVisible({ timeout: 30_000 });
  // The space context, with a cap typed fast. Allowed by an earlier run, the context says so.
  const scoped = new RegExp(`\\(${f.scoped}\\)(, allowed)?$`);
  const allowed = page.getByText(`Allowed ${fieldName} (${f.fieldId}), context ${f.contextName}.`);
  const input = page.getByLabel('Cap', { exact: true });
  await choose('Context', f.scoped, scoped);
  await typeFast(page, input, '8765');
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(allowed).toBeVisible({ timeout: 30_000 });
  await expect(input).toHaveValue('');
  // What the app stored: the page loaded again lists it, and choosing the context fills it in.
  await page.reload();
  const row = page.getByRole('row', { name: new RegExp(`\\(${f.scoped}\\)`) });
  await expect(row.getByRole('cell', { name: '8,765', exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await choose('Select field', f.fieldId, `${fieldName} (${f.fieldId})`);
  await choose('Context', f.scoped, scoped);
  await expect(input).toHaveValue('8765');
  // The cap the other journeys run under.
  await input.fill(String(cap));
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(allowed).toBeVisible({ timeout: 30_000 });
  await expect(row).toContainText('Chosen spaces');
  await expect(row.getByRole('cell', { name: String(cap), exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(`\\(${f.global}\\)`) })).toHaveCount(0);
});

test('DSO-02 and DSO-03: a new value is added once; another case returns it with its outputs', async () => {
  test.setTimeout(300_000);
  const f = await fixture();
  const hook = await flow();
  const run = `r${Date.now()}`;
  const value = `Acme ${run}`;
  const added = [];
  try {
    await fire(hook, {
      fieldId: f.fieldId,
      contextId: f.scoped,
      value: `  ${value}  `,
      run: `${run}a`,
    });
    const created = await appears(f.fieldId, f.scoped, (v) => v === value);
    added.push(created.id);
    const first = await appears(f.fieldId, f.scoped, (v) => v.startsWith(`out ${run}a `));
    added.push(first.id);
    expect(first.value).toBe(`out ${run}a created ${created.id} false ${value}`);

    await fire(hook, {
      fieldId: f.fieldId,
      contextId: f.scoped,
      value: value.toUpperCase(),
      run: `${run}b`,
    });
    const second = await appears(f.fieldId, f.scoped, (v) => v.startsWith(`out ${run}b `));
    added.push(second.id);
    expect(second.value).toBe(`out ${run}b existing ${created.id} false ${value}`);
    const matching = (await options(f.fieldId, f.scoped)).filter(
      (o) => o.value.toLowerCase() === value.toLowerCase(),
    );
    expect(matching.map((o) => o.id)).toEqual([created.id]);
  } finally {
    await removeOptions(f.fieldId, f.scoped, added);
  }
});

test('DSO-04: four runs at once with case variants add exactly one option', async () => {
  test.setTimeout(300_000);
  const f = await fixture();
  const hook = await flow();
  const run = `r${Date.now()}`;
  const value = `Foxtrot ${run}`;
  const variants = [value, value.toLowerCase(), value.toUpperCase(), ` ${value} `];
  try {
    await Promise.all(
      variants.map((v, i) =>
        fire(hook, { fieldId: f.fieldId, contextId: f.scoped, value: v, run: `${run}${i}` }),
      ),
    );
    // All four runs finish: each adds its outputs option.
    await expect
      .poll(
        async () =>
          (await options(f.fieldId, f.scoped)).filter((o) => o.value.startsWith(`out ${run}`))
            .length,
        { timeout: 120_000, intervals: [3000] },
      )
      .toBe(4);
    const all = await options(f.fieldId, f.scoped);
    const matching = all.filter((o) => o.value.trim().toLowerCase() === value.toLowerCase());
    expect(matching).toHaveLength(1);
    const outs = all.filter((o) => o.value.startsWith(`out ${run}`));
    for (const o of outs) expect(o.value).toContain(` ${matching[0].id} false `);
    expect(outs.filter((o) => / created /.test(o.value))).toHaveLength(1);
  } finally {
    const all = await options(f.fieldId, f.scoped);
    await removeOptions(
      f.fieldId,
      f.scoped,
      all.filter((o) => o.value.toLowerCase().includes(run)).map((o) => o.id),
    );
  }
});

test('DSO-05: a context nobody allowed gets no option', async () => {
  test.setTimeout(300_000);
  const f = await fixture();
  const hook = await flow();
  const run = `r${Date.now()}`;
  const before = (await options(f.fieldId, f.global)).length;
  try {
    await fire(hook, {
      fieldId: f.fieldId,
      contextId: f.global,
      value: `Refused ${run}`,
      run: `${run}x`,
    });
    // A later run on the allowed context finishes; by then the refused one has too.
    await fire(hook, {
      fieldId: f.fieldId,
      contextId: f.scoped,
      value: `Marker ${run}`,
      run: `${run}m`,
    });
    await appears(f.fieldId, f.scoped, (v) => v.startsWith(`out ${run}m `));
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    expect((await options(f.fieldId, f.global)).length).toBe(before);
    expect((await options(f.fieldId, f.scoped)).some((o) => o.value.includes(`${run}x`))).toBe(
      false,
    );
  } finally {
    for (const contextId of [f.scoped, f.global]) {
      const all = await options(f.fieldId, contextId);
      await removeOptions(
        f.fieldId,
        contextId,
        all.filter((o) => o.value.toLowerCase().includes(run)).map((o) => o.id),
      );
    }
  }
});

test('DSO-06: the settings page lists the option the app just added', async ({ page }) => {
  test.setTimeout(300_000);
  const f = await fixture();
  const hook = await flow();
  const run = `r${Date.now()}`;
  const value = `Recent ${run}`;
  try {
    await fire(hook, { fieldId: f.fieldId, contextId: f.scoped, value, run: `${run}r` });
    const created = await appears(f.fieldId, f.scoped, (v) => v === value);
    await page.goto(settingsPage());
    const row = page
      .getByRole('row')
      .filter({ has: page.getByRole('cell', { name: value, exact: true }) });
    await expect(row).toBeVisible({ timeout: 60_000 });
    await expect(row).toContainText(created.id);
    await expect(row).toContainText(`${fieldName}, ${f.contextName}`);
  } finally {
    const all = await options(f.fieldId, f.scoped);
    await removeOptions(
      f.fieldId,
      f.scoped,
      all.filter((o) => o.value.toLowerCase().includes(run)).map((o) => o.id),
    );
  }
});

test('DSO-08: a flow owned and run by a member, who administers nothing, adds the option', async ({
  playwright,
}) => {
  test.setTimeout(300_000);
  const f = await fixture();
  const who = await member(playwright);
  expect(who).toMatchObject({ jiraAdmin: false, spaceAdmin: false });
  const hook = await flow('member', playwright);
  expect(hook.actor).toBe(who.accountId);
  const run = `r${Date.now()}`;
  const value = `Member ${run}`;
  const added = [];
  try {
    await fire(hook, { fieldId: f.fieldId, contextId: f.scoped, value, run: `${run}m` });
    const created = await appears(f.fieldId, f.scoped, (v) => v === value);
    added.push(created.id);
    const out = await appears(f.fieldId, f.scoped, (v) => v.startsWith(`out ${run}m `));
    added.push(out.id);
    expect(out.value).toBe(`out ${run}m created ${created.id} false ${value}`);
  } finally {
    await removeOptions(f.fieldId, f.scoped, added);
  }
});

/** Runs the set-field flow on a new work item and checks the field holds the new option. */
async function setsField(owned, f, contextId, label) {
  const type =
    owned.project.issueTypes.find((t) => t.name === 'Task' && !t.subtask) ??
    owned.project.issueTypes.find((t) => !t.subtask && t.hierarchyLevel === 0);
  const { id } = await owned.propertyIssue(`Dynamic Select Options ${label}`, 'DSO', type.id);
  const { key } = await owned.api(`/issue/${id}?fields=summary`);
  const hook = await flow('set');
  const run = `r${Date.now()}`;
  const value = `Harbor ${run}`;
  try {
    await fire(hook, { fieldId: f.fieldId, contextId, value, issues: [key] });
    const created = await appears(f.fieldId, contextId, (v) => v === value);
    /** @type {{ id: string; value: string } | null | undefined} */
    let field;
    await expect
      .poll(
        async () => {
          // Jira leaves `fields` out while the requested field has no value.
          const item = await owned.api(`/issue/${key}?fields=${f.fieldId}`);
          field = item?.fields?.[f.fieldId];
          return field?.id ?? null;
        },
        { timeout: 90_000, intervals: [3000] },
      )
      .toBe(created.id);
    expect(field?.value).toBe(value);
  } finally {
    const all = await options(f.fieldId, contextId);
    await removeOptions(
      f.fieldId,
      contextId,
      all.filter((o) => o.value.toLowerCase().includes(run)).map((o) => o.id),
    );
  }
}

test('DSO-07: in a company-managed Software space, Edit work item sets the field from the new option', async ({
  owned,
}) => {
  test.setTimeout(300_000);
  await setsField(owned, await fixture(), (await fixture()).scoped, 'DSO-07');
});

for (const [profile, space] of Object.entries(spaces))
  test.describe(space.label, () => {
    test.use({ fixtureProfile: profile });
    test(`${space.id}: in a ${space.label} space the option is added to its allowed context and Edit work item sets the field`, async ({
      owned,
      page,
    }) => {
      test.setTimeout(360_000);
      const f = await fixture();
      await allowContext(page, f, f.spaces, spacesContext);
      await setsField(owned, f, f.spaces, space.id);
    });
  });
