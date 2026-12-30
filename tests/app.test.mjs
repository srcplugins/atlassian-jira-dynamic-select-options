// The real UI Kit resources (src/config.tsx, src/admin.tsx) through the real @forge/react
// reconciler against a fake host bridge: what each screen shows and sends.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { deferred, mount, ok, refused, tick } from './support/ui-render.mjs';

const configContext = (inputs, errors, environmentType = 'DEVELOPMENT') => ({
  locale: 'en_GB',
  timezone: 'UTC',
  environmentType,
  extension: {
    type: 'action',
    ...(inputs ? { data: { inputs } } : {}),
    ...(errors ? { errors: { invalidInputs: errors } } : {}),
  },
});
const submits = (ui) => ui.hostCalls.filter((c) => c.cmd === 'submit').map((c) => c.data);
const errorText = (ui) => ui.all('ErrorMessage').map((m) => ui.textOf(m));

test('the action form sends all three inputs on every change', async () => {
  const ui = await mount('config.tsx', { productContext: configContext() });
  assert.deepEqual(submits(ui), []);
  await ui.type('fieldId', 'customfield_10806');
  await ui.type('contextId', '12511');
  await ui.type('value', '{{webhookData.value}}');
  assert.deepEqual(submits(ui).at(-1), {
    fieldId: 'customfield_10806',
    contextId: '12511',
    value: '{{webhookData.value}}',
  });
});

test('a saved action shows its inputs, and Automation’s messages until edited', async () => {
  const saved = { fieldId: 'customfield_10806', contextId: '12511', value: 'Acme' };
  const ui = await mount('config.tsx', {
    productContext: configContext(saved, { value: { message: 'Value is required' } }),
  });
  await tick();
  const values = Object.fromEntries(
    ui.all('Textfield').map((f) => [f.props.name, f.props.defaultValue]),
  );
  assert.deepEqual(values, saved);
  assert.deepEqual(errorText(ui), ['Value is required']);
  await ui.type('value', 'Acme 2');
  assert.deepEqual(errorText(ui), []);
  await ui.type('fieldId', ' ');
  assert.deepEqual(errorText(ui), ['Enter the field ID.']);
});

test('the action form warns without a license, and when a save fails', async () => {
  const ui = await mount('config.tsx', {
    productContext: configContext({}, undefined, 'PRODUCTION'),
    host: (cmd) => (cmd === 'submit' ? Promise.reject(Error('no')) : undefined),
  });
  assert.match(ui.text(), /has no active subscription on this site/);
  await ui.type('value', 'A');
  await tick();
  assert.match(ui.text(), /Your last change wasn't saved/);
});

const state = (extra = {}) => ({
  allowed: [],
  recent: [],
  defaultCap: 1000,
  maxCap: 10000,
  ...extra,
});
const fields = ok({ fields: [{ id: 'customfield_10806', name: 'Customer' }] });
const allowedEntry = {
  fieldId: 'customfield_10806',
  fieldName: 'Customer',
  contextId: '12511',
  contextName: 'Customers EU',
  global: false,
  cap: 1000,
};
// Each table's empty view, which UI Kit carries as a prop rather than a child.
const empty = (ui) =>
  ui.all('DynamicTable').map((t) => String(t.props.emptyView?.props?.children ?? ''));
const choose = async (ui, inputId, value) => {
  const select = ui
    .all('Select')
    .find((s) => s.props.inputId === inputId || s.props.inputId.endsWith(`-${inputId}`));
  assert.ok(select, `no select ${inputId}`);
  select.props.onChange(select.props.options.find((o) => o.value === value) ?? null);
  await tick();
};

test('the admin page lists nothing allowed, then allows a scoped context with the default cap', async () => {
  const ui = await mount('admin.tsx', {
    answer: (name) => {
      if (name === 'load') return ok(state());
      if (name === 'fields') return fields;
      if (name === 'contexts')
        return ok({ contexts: [{ id: '12511', name: 'Customers EU', global: false }] });
      if (name === 'allow') return ok({ ...state(), allowed: [allowedEntry] });
      throw Error(name);
    },
  });
  assert.match(empty(ui)[0], /No field context is allowed yet/);
  assert.match(empty(ui)[1], /The app hasn't added any options/);
  await choose(ui, 'field', 'customfield_10806');
  assert.deepEqual(ui.invokes.at(-1), {
    name: 'contexts',
    payload: { fieldId: 'customfield_10806' },
  });
  await choose(ui, 'context', '12511');
  assert.equal(ui.all('Checkbox').length, 0);
  await ui.press('Allow');
  assert.deepEqual(ui.invokes.at(-1), {
    name: 'allow',
    payload: { fieldId: 'customfield_10806', contextId: '12511', cap: 1000, global: false },
  });
  assert.match(ui.text(), /Allowed Customer \(customfield_10806\), context Customers EU\./);
  assert.match(ui.text(), /Customer \(customfield_10806\)Customers EU \(12511\)Chosen spaces1,000/);
});

test('a global context shows the warning and sends the tick only when checked', async () => {
  const ui = await mount('admin.tsx', {
    answer: (name) => {
      if (name === 'load') return ok(state());
      if (name === 'fields') return fields;
      if (name === 'contexts')
        return ok({ contexts: [{ id: '12510', name: 'Default', global: true }] });
      if (name === 'allow')
        return refused(
          'This context applies to every space. Confirm that the options the app adds may show in every space.',
        );
      throw Error(name);
    },
  });
  await choose(ui, 'field', 'customfield_10806');
  await choose(ui, 'context', '12510');
  assert.match(
    ui.text(),
    /a value taken from a restricted work item becomes visible across the site/,
  );
  await ui.type('cap', '50');
  await ui.press('Allow');
  const allows = () => ui.invokes.filter((i) => i.name === 'allow');
  assert.equal(allows().at(-1).payload.global, false);
  assert.match(ui.text(), /Confirm that the options the app adds may show in every space\./);
  ui.all('Checkbox')[0].props.onChange({ target: { checked: true } });
  await tick();
  await ui.press('Allow');
  assert.deepEqual(allows().at(-1).payload, {
    fieldId: 'customfield_10806',
    contextId: '12510',
    cap: 50,
    global: true,
  });
});

test('Allow pressed twice sends one request', async () => {
  const answer = deferred();
  const ui = await mount('admin.tsx', {
    answer: (name) => {
      if (name === 'load') return ok(state());
      if (name === 'fields') return fields;
      if (name === 'contexts')
        return ok({ contexts: [{ id: '12511', name: 'Customers EU', global: false }] });
      return answer.promise;
    },
  });
  await choose(ui, 'field', 'customfield_10806');
  await choose(ui, 'context', '12511');
  await ui.pressTwice('Allow');
  assert.equal(ui.count('allow'), 1);
  assert.equal(ui.count('contexts'), 1);
  assert.equal(ui.button('Allow').loading, true);
  answer.resolve(ok(state({ allowed: [allowedEntry] })));
  await tick();
  assert.equal(ui.button('Allow').loading, false);
});

test('the admin page lists recent additions and removes an allowed context', async () => {
  const ui = await mount('admin.tsx', {
    answer: (name) => {
      if (name === 'load')
        return ok(
          state({
            allowed: [allowedEntry],
            recent: [
              {
                at: '2026-12-12T09:30:00.000Z',
                fieldId: 'customfield_10806',
                contextId: '12511',
                optionId: '10510',
                value: 'Acme',
                accountId: 'user-1',
              },
            ],
          }),
        );
      if (name === 'remove') return ok(state());
      if (name === 'fields') return fields;
      throw Error(name);
    },
  });
  assert.match(ui.text(), /2026-12-12 09:30AcmeCustomer, Customers EU10510/);
  assert.equal(ui.all('User')[0].props.accountId, 'user-1');
  await ui.press('Remove Customer, Customers EU');
  assert.equal(ui.count('remove'), 0);
  assert.match(ui.text(), /Remove Customer, context Customers EU \(cap 1,000\)\?/);
  await ui.press('Remove');
  assert.deepEqual(ui.invokes.at(-1), {
    name: 'remove',
    payload: { fieldId: 'customfield_10806', contextId: '12511' },
  });
  assert.match(ui.text(), /Removed Customer, context Customers EU\. Its cap was 1,000/);
  assert.doesNotMatch(ui.text(), /Chosen spaces/);
});

test("a refused load shows the resolver's message; a failed one a fixed message", async () => {
  const denied = await mount('admin.tsx', {
    answer: () => refused('This needs the Jira permission Administer Jira.'),
  });
  assert.match(denied.text(), /This needs the Jira permission Administer Jira\./);
  const failed = await mount('admin.tsx', {
    answer: () => {
      throw Error('socket hang up');
    },
  });
  assert.match(failed.text(), /Connection failed\. Try again\./);
  assert.doesNotMatch(failed.text(), /socket/);
});

/**
 * The cap field as Jira's page shows it, as measured there: a field given a `value` is put back to
 * the last one the page received after each key, until the render that key caused arrives. Here that
 * render always arrives one key late, as on a slow machine. A field without a `value` keeps what was
 * typed, unless the app replaces it with a new field (another key), which starts with its
 * `defaultValue` and has the focus only with `autoFocus`. A real browser proves the same in DSO-01.
 */
function hostCap(ui) {
  const bridge = ui.bridge;
  const field = () => ui.all('Textfield').find((f) => f.props.name === 'cap');
  const rendered = () => ({ key: field().key, props: { ...field().props } });
  const initial = ({ props }) => props.value ?? props.defaultValue ?? '';
  const onItsWay = [];
  let received = rendered();
  let shown = initial(received);
  let focused = false;
  ui.bridge = (cmd, data) => {
    const answered = bridge(cmd, data);
    if (cmd === 'reconcile') onItsWay.push(rendered());
    return answered;
  };
  const show = () => {
    if ('value' in received.props) shown = received.props.value;
  };
  const arrive = (count) => {
    for (const next of onItsWay.splice(0, count)) {
      const replaced = next.key !== received.key;
      received = next;
      if (replaced) {
        shown = initial(next);
        focused = Boolean(next.props.autoFocus);
        if (focused) next.props.onFocus?.();
      }
      show();
    }
  };
  const enter = async (text) => {
    const before = onItsWay.length;
    shown = text;
    received.props.onChange({ target: { value: shown } });
    show();
    await new Promise((r) => setImmediate(r));
    arrive(before);
  };
  const settle = () => arrive(onItsWay.length);
  return {
    /** What the page shows once every render has arrived. */
    shown() {
      settle();
      return shown;
    },
    focused() {
      settle();
      return focused;
    },
    focus() {
      settle();
      focused = true;
      received.props.onFocus?.();
    },
    blur() {
      settle();
      focused = false;
      received.props.onBlur?.();
    },
    press: (key) => enter(shown + key),
    /** Replaces the text in one event, as a paste does. */
    async type(text) {
      settle();
      await enter(text);
      await tick();
      settle();
    },
  };
}

test('allowing an allowed context again keeps its cap unless the admin changes it', async () => {
  const capped = { ...allowedEntry, cap: 50 };
  const ui = await mount('admin.tsx', {
    answer: (name) => {
      if (name === 'load') return ok(state({ allowed: [capped] }));
      if (name === 'fields') return fields;
      if (name === 'contexts')
        return ok({ contexts: [{ id: '12511', name: 'Customers EU', global: false }] });
      if (name === 'allow') return ok(state({ allowed: [capped] }));
      throw Error(name);
    },
  });
  const field = hostCap(ui);
  await choose(ui, 'field', 'customfield_10806');
  await choose(ui, 'context', '12511');
  assert.equal(field.shown(), '50');
  await ui.press('Allow');
  assert.equal(ui.invokes.at(-1).payload.cap, 50);
  assert.match(ui.text(), /Cap 50\./);
});

test('a field list that fails leaves the allowed contexts and their Remove buttons', async () => {
  let fail = true;
  const ui = await mount('admin.tsx', {
    answer: (name) => {
      if (name === 'load') return ok(state({ allowed: [allowedEntry] }));
      if (name === 'fields')
        return fail ? ((fail = false), refused('Jira returned HTTP 500.')) : fields;
      throw Error(name);
    },
  });
  assert.match(ui.text(), /Customers EU \(12511\)/);
  assert.ok(ui.button('Remove Customer, Customers EU'));
  assert.match(ui.text(), /The select fields couldn't be listed: Jira returned HTTP 500\./);
  await ui.press('Try again');
  assert.equal(ui.count('fields'), 2);
  assert.ok(ui.all('Select').some((s) => s.props.inputId.endsWith('field')));
});

test('a refused Allow lists the contexts again, so a scope Jira changed shows', async () => {
  let global = false;
  const ui = await mount('admin.tsx', {
    answer: (name) => {
      if (name === 'load') return ok(state());
      if (name === 'fields') return fields;
      if (name === 'contexts')
        return ok({ contexts: [{ id: '12511', name: 'Customers EU', global }] });
      if (name === 'allow') {
        global = true;
        return refused(
          'This context applies to every space. Confirm that the options the app adds may show in every space.',
        );
      }
      throw Error(name);
    },
  });
  await choose(ui, 'field', 'customfield_10806');
  await choose(ui, 'context', '12511');
  assert.equal(ui.all('Checkbox').length, 0);
  await ui.press('Allow');
  await tick();
  assert.equal(ui.count('contexts'), 2);
  assert.equal(ui.all('Checkbox').length, 1);
});

test('a cap that is not a whole number is marked and not sent', async () => {
  const ui = await mount('admin.tsx', {
    answer: (name) => {
      if (name === 'load') return ok(state());
      if (name === 'fields') return fields;
      if (name === 'contexts')
        return ok({ contexts: [{ id: '12511', name: 'Customers EU', global: false }] });
      throw Error(name);
    },
  });
  await choose(ui, 'field', 'customfield_10806');
  await choose(ui, 'context', '12511');
  await ui.type('cap', '5x');
  assert.equal(ui.all('Textfield').find((f) => f.props.name === 'cap').props.isInvalid, true);
  await ui.press('Allow');
  assert.equal(ui.count('allow'), 0);
  assert.match(ui.text(), /Enter the cap as a whole number\./);
});

// The admin page with two fields and a held answer, for what the admin does while a request runs.
const everySpace =
  'This context applies to every space. Confirm that the options the app adds may show in every space.';
const shownValue = (ui, inputId) => {
  const select = ui.all('Select').find((s) => s.props.inputId.endsWith(inputId));
  return select?.props.value?.value ?? null;
};
const contextIds = (ui) =>
  ui
    .all('Select')
    .find((s) => s.props.inputId.endsWith('context'))
    .props.options.map((o) => o.value);
const listed = {
  customfield_10806: [
    { id: '12510', name: 'Default', global: true },
    { id: '12511', name: 'Customers EU', global: false },
  ],
  customfield_10900: [{ id: '13000', name: 'Regions', global: false }],
};
async function mountHeld({ allow, relist }) {
  let contexts = 0;
  let allows = 0;
  const ui = await mount('admin.tsx', {
    answer: (name, payload) => {
      if (name === 'load') return ok(state());
      if (name === 'fields')
        return ok({
          fields: [
            { id: 'customfield_10806', name: 'Customer' },
            { id: 'customfield_10900', name: 'Region' },
          ],
        });
      if (name === 'contexts')
        return ++contexts === 2 && relist
          ? relist.promise
          : ok({ contexts: listed[payload.fieldId] });
      if (name === 'allow') return allow(++allows);
      throw Error(name);
    },
  });
  ui.cap = hostCap(ui);
  await choose(ui, 'field', 'customfield_10806');
  await choose(ui, 'context', '12510');
  return ui;
}

test('a context chosen while a refused Allow lists the contexts again stays chosen', async () => {
  const relist = deferred();
  const ui = await mountHeld({ allow: () => refused(everySpace), relist });
  await ui.press('Allow');
  assert.equal(ui.count('contexts'), 2);
  await choose(ui, 'context', '12511');
  await ui.cap.type('100');
  // The new list also says what Jira now applies the chosen context to.
  relist.resolve(
    ok({
      contexts: [listed.customfield_10806[0], { id: '12511', name: 'Customers EU', global: true }],
    }),
  );
  await tick();
  assert.equal(shownValue(ui, 'context'), '12511');
  assert.equal(ui.cap.shown(), '100');
  assert.equal(ui.all('Checkbox').length, 1);
  assert.equal(ui.all('Checkbox')[0].props.isChecked, false);
  assert.match(ui.text(), /Confirm that the options the app adds may show in every space\./);
});

test('a context chosen before Allow is refused stays chosen', async () => {
  const answer = deferred();
  const relist = deferred();
  const ui = await mountHeld({ allow: () => answer.promise, relist });
  await ui.press('Allow');
  await choose(ui, 'context', '12511');
  assert.equal(ui.all('Checkbox').length, 0);
  answer.resolve(refused(everySpace));
  await tick();
  assert.equal(ui.count('contexts'), 2);
  relist.resolve(ok({ contexts: [{ id: '12511', name: 'Customers EU', global: true }] }));
  await tick();
  assert.equal(shownValue(ui, 'context'), '12511');
  assert.equal(ui.all('Checkbox').length, 1);
});

test("a field chosen before Allow is refused keeps its own contexts, not the refused field's", async () => {
  const answer = deferred();
  const ui = await mountHeld({ allow: () => answer.promise });
  await ui.press('Allow');
  await choose(ui, 'field', 'customfield_10900');
  await choose(ui, 'context', '13000');
  answer.resolve(refused(everySpace));
  await tick();
  assert.equal(shownValue(ui, 'field'), 'customfield_10900');
  assert.deepEqual(contextIds(ui), ['13000']);
  assert.equal(shownValue(ui, 'context'), '13000');
});

test('a context allowed again before the list arrives is not chosen again by it', async () => {
  const relist = deferred();
  const ui = await mountHeld({
    allow: (n) => (n === 1 ? refused(everySpace) : ok(state())),
    relist,
  });
  await ui.press('Allow');
  ui.all('Checkbox')[0].props.onChange({ target: { checked: true } });
  await tick();
  await ui.press('Allow');
  assert.equal(ui.count('allow'), 2);
  assert.equal(shownValue(ui, 'context'), null);
  relist.resolve(ok({ contexts: listed.customfield_10806 }));
  await tick();
  assert.equal(shownValue(ui, 'context'), null);
});

const tickGlobal = async (ui) => {
  ui.all('Checkbox')[0].props.onChange({ target: { checked: true } });
  await tick();
};
for (const [what, change, context, cap, ticked] of [
  ['another context chosen', (ui) => choose(ui, 'context', '12511'), '12511', '', undefined],
  ['a cap typed', (ui) => ui.cap.type('80'), '12510', '80', false],
  ['a tick set', tickGlobal, '12510', '50', true],
  // Not in the allowed list yet when chosen, so its cap is the one the unanswered Allow sent.
  ['the same context chosen again', (ui) => choose(ui, 'context', '12510'), '12510', '50', false],
])
  test(`${what} before Allow succeeds is not cleared by its answer`, async () => {
    const answer = deferred();
    const ui = await mountHeld({ allow: () => answer.promise });
    await ui.cap.type('50');
    await ui.press('Allow');
    await change(ui);
    answer.resolve(ok(state()));
    await tick();
    assert.match(ui.text(), /Allowed Customer \(customfield_10806\), context Default\. Cap 50\./);
    assert.equal(shownValue(ui, 'context'), context);
    assert.equal(ui.cap.shown(), cap);
    assert.equal(ui.all('Checkbox')[0]?.props.isChecked, ticked);
  });

test("a refused Allow's cap is not filled in when its context is chosen again later", async () => {
  const ui = await mountHeld({ allow: () => refused(everySpace) });
  await ui.cap.type('50');
  await ui.press('Allow');
  await choose(ui, 'context', '12511');
  await choose(ui, 'context', '12510');
  assert.equal(ui.cap.shown(), '');
});

test('an Allow that succeeds with nothing changed meanwhile clears the form', async () => {
  const ui = await mountHeld({ allow: () => ok(state()) });
  await ui.cap.type('50');
  await ui.press('Allow');
  assert.equal(shownValue(ui, 'context'), null);
  assert.equal(ui.cap.shown(), '');
});

const sentCaps = (ui) =>
  ui.invokes
    .filter((i) => i.name === 'allow')
    .map(({ payload }) => [payload.contextId, payload.cap]);
const capped = (contextId, cap) => ({ ...allowedEntry, contextId, cap });

test('a cap typed faster than the page renders is shown and sent whole', async () => {
  const ui = await mountHeld({ allow: () => ok(state()) });
  for (const key of '8765') await ui.cap.press(key);
  assert.equal(ui.cap.shown(), '8765');
  await ui.press('Allow');
  assert.deepEqual(sentCaps(ui), [['12510', 8765]]);
});

test('a cap typed fast while Allow runs is kept whole and sent by the next Allow', async () => {
  const answer = deferred();
  const ui = await mountHeld({ allow: (n) => (n === 1 ? answer.promise : ok(state())) });
  await ui.cap.type('50');
  await ui.press('Allow');
  for (const key of '43') await ui.cap.press(key);
  answer.resolve(ok(state()));
  await tick();
  assert.equal(ui.cap.shown(), '5043');
  await ui.press('Allow');
  assert.deepEqual(sentCaps(ui), [
    ['12510', 50],
    ['12510', 5043],
  ]);
});

test('the cap field shows each cap the app puts there, also over an edited one', async () => {
  const ui = await mountHeld({
    allow: () => ok(state({ allowed: [capped('12510', 50), capped('12511', 700)] })),
  });
  await ui.cap.type('50');
  await ui.press('Allow');
  assert.equal(ui.cap.shown(), '');
  await choose(ui, 'context', '12511');
  assert.equal(ui.cap.shown(), '700');
  await ui.cap.press('1');
  assert.equal(ui.cap.shown(), '7001');
  // Chosen again, it goes back to its stored cap.
  await choose(ui, 'context', '12511');
  assert.equal(ui.cap.shown(), '700');
  await choose(ui, 'context', '12510');
  assert.equal(ui.cap.shown(), '50');
  await ui.press('Allow');
  assert.deepEqual(sentCaps(ui), [
    ['12510', 50],
    ['12510', 50],
  ]);
  // Another field alone leaves the cap as typed.
  await ui.cap.type('60');
  await choose(ui, 'field', 'customfield_10900');
  assert.equal(ui.cap.shown(), '60');
});

test('Allow pressed before the last key is rendered sends the cap the field shows', async () => {
  const ui = await mountHeld({ allow: () => ok(state()) });
  await ui.cap.type('87');
  // The button the page still holds: the one rendered before the last keys.
  const allow = () => ui.button('Allow').node.props.onClick;
  const early = allow();
  await ui.cap.press('6');
  await ui.cap.press('x');
  early();
  await tick();
  assert.deepEqual(sentCaps(ui), []);
  assert.match(ui.text(), /Enter the cap as a whole number\./);
  await ui.cap.type('876');
  const late = allow();
  await ui.cap.press('5');
  late();
  await tick();
  assert.deepEqual(sentCaps(ui), [['12510', 8765]]);
});

test('Allow pressed before a newly chosen context is rendered sends the context and cap shown', async () => {
  const ui = await mountHeld({ allow: () => ok(state()) });
  await ui.cap.type('50');
  const early = ui.button('Allow').node.props.onClick;
  await choose(ui, 'context', '12511');
  early();
  await tick();
  assert.deepEqual(sentCaps(ui), [['12510', 50]]);
});

for (const [what, choice] of [
  ['context', ['context', '12511']],
  ['field', ['field', 'customfield_10900']],
])
  test(`Allow pressed before another ${what} is rendered never takes the cap typed for it`, async () => {
    const ui = await mountHeld({ allow: () => ok(state()) });
    const early = ui.button('Allow').node.props.onClick;
    // Neither context has a stored cap, so the empty field stays as it is.
    await choose(ui, ...choice);
    await ui.cap.type('500');
    early();
    await tick();
    assert.deepEqual(sentCaps(ui), [['12510', 1000]]);
  });

test('Allow pressed before its context, chosen again, is rendered sends the edited cap still shown', async () => {
  const ui = await mountHeld({
    allow: () => ok(state({ allowed: [capped('12510', 700)] })),
  });
  await ui.press('Allow');
  await choose(ui, 'context', '12510');
  await ui.cap.type('60');
  const early = ui.button('Allow').node.props.onClick;
  await choose(ui, 'context', '12510');
  early();
  await tick();
  assert.deepEqual(sentCaps(ui).at(-1), ['12510', 60]);
});

test('a key pressed in the cap field as the app replaces it is not taken for the cap', async () => {
  const ui = await mountHeld({ allow: () => ok(state()) });
  await ui.cap.type('50');
  const replaced = ui.all('Textfield').find((f) => f.props.name === 'cap').props.onChange;
  await choose(ui, 'context', '12511');
  replaced({ target: { value: '501' } });
  await tick();
  assert.equal(ui.cap.shown(), '');
  await ui.press('Allow');
  assert.deepEqual(sentCaps(ui), [['12511', 1000]]);
});

test('the focus a replaced cap field had is not given to a later one', async () => {
  const ui = await mountHeld({ allow: () => ok(state()) });
  await ui.cap.type('50');
  const replaced = ui.all('Textfield').find((f) => f.props.name === 'cap').props.onFocus;
  await choose(ui, 'context', '12511');
  replaced?.();
  await ui.cap.type('70');
  // The focus stays in the Context select.
  await choose(ui, 'context', '12510');
  assert.equal(ui.cap.shown(), '');
  assert.equal(ui.cap.focused(), false);
});

test('clearing the cap after Allow leaves the focus where the admin put it', async () => {
  const answers = [deferred(), deferred()];
  const ui = await mountHeld({ allow: (n) => answers[n - 1].promise });
  await ui.cap.type('50');
  await ui.press('Allow');
  ui.cap.focus();
  answers[0].resolve(ok(state()));
  await tick();
  assert.equal(ui.cap.shown(), '');
  assert.equal(ui.cap.focused(), true);
  await ui.cap.type('60');
  ui.cap.blur();
  await choose(ui, 'context', '12511');
  assert.equal(ui.cap.focused(), false);
  await ui.cap.type('70');
  await ui.press('Allow');
  answers[1].resolve(ok(state()));
  await tick();
  assert.equal(ui.cap.shown(), '');
  assert.equal(ui.cap.focused(), false);
});
