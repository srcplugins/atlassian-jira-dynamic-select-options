// The Dynamic Select Options admin page: which field contexts the action may add to, each with a
// cap, and the options the app added recently. Every answer comes through the resolver
// (src/settings.ts), which checks Administer Jira for each call.
import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Button,
  Checkbox,
  DynamicTable,
  ErrorMessage,
  Heading,
  HelperMessage,
  Label,
  LoadingButton,
  SectionMessage,
  Select,
  Stack,
  Text,
  Textfield,
  User,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { PublicResponseError, isRecord, unwrapResponse } from './shared/response.mjs';

interface Allowed {
  fieldId: string;
  fieldName: string;
  contextId: string;
  contextName: string;
  global: boolean;
  cap: number;
}
interface Addition {
  at: string;
  fieldId: string;
  contextId: string;
  optionId: string;
  value: string;
  accountId?: string;
}
interface Choice {
  label: string;
  value: string;
}
interface Context {
  id: string;
  name: string;
  global: boolean;
}
interface State {
  allowed: Allowed[];
  recent: Addition[];
  defaultCap: number;
  maxCap: number;
}

const list = <T,>(value: unknown, key: string) =>
  (isRecord(value) && Array.isArray(value[key]) ? value[key] : []) as T[];
const message = (error: unknown) =>
  error instanceof PublicResponseError ? error.message : 'Connection failed. Try again.';
async function call(name: string, payload?: Record<string, unknown>) {
  return unwrapResponse(await invoke<unknown>(name, payload));
}
type Where = 'table' | 'allow';
const capPattern = /^\d+$/;
const time = (at: string) => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toISOString().slice(0, 16).replace('T', ' ');
};

function Admin() {
  const [state, setState] = useState<State | null>(null);
  const [fields, setFields] = useState<Choice[] | null>(null);
  const [fieldsError, setFieldsError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [field, setField] = useState<Choice | null>(null);
  const [contexts, setContexts] = useState<Context[] | null>(null);
  const [contextsLoading, setContextsLoading] = useState(false);
  const [context, setContext] = useState<Context | null>(null);
  const [cap, setCap] = useState('');
  // The cap field on the page: a new one, by its key, for each cap the app itself puts there.
  const [capField, setCapField] = useState({ key: 0, autoFocus: false });
  const [global, setGlobal] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Allowed | null>(null);
  const [error, setError] = useState<{ where: Where; text: string } | null>(null);
  const [notice, setNotice] = useState<{ where: Where; text: string } | null>(null);
  // Only the latest field's contexts may fill the second list.
  const fieldRequest = useRef(0);
  // Counts the admin's changes to the form, so a late answer never clears a newer choice.
  const edits = useRef(0);
  // The context and cap an unanswered Allow sent, which the allowed list doesn't show yet.
  const sending = useRef<{ contextId: string; cap: number } | null>(null);
  // What the latest cap field shows, and the context chosen for it. A press can come before the last
  // key's render reaches the page, whose Allow button then still holds the render before it: Allow
  // reads the cap from here.
  const onPage = useRef({ key: 0, contextId: '', cap: '', focused: false });

  const take = (value: unknown) => {
    if (!isRecord(value)) return;
    setState({
      allowed: list<Allowed>(value, 'allowed'),
      recent: list<Addition>(value, 'recent'),
      defaultCap: typeof value.defaultCap === 'number' ? value.defaultCap : 1000,
      maxCap: typeof value.maxCap === 'number' ? value.maxCap : 10000,
    });
  };
  function loadFields() {
    setFields(null);
    setFieldsError(null);
    call('fields').then(
      (value) =>
        setFields(
          list<{ id: string; name: string }>(value, 'fields').map((f) => ({
            label: `${f.name} (${f.id})`,
            value: f.id,
          })),
        ),
      (e: unknown) => setFieldsError(message(e)),
    );
  }
  useEffect(() => {
    call('load').then(take, (e: unknown) => setLoadError(message(e)));
    loadFields();
  }, []);

  const allowedEntry = (fieldId?: string, contextId?: string) =>
    state?.allowed.find((a) => a.fieldId === fieldId && a.contextId === contextId);
  async function loadContexts(choice: Choice) {
    const request = ++fieldRequest.current;
    setContextsLoading(true);
    try {
      const value = await call('contexts', { fieldId: choice.value });
      if (request !== fieldRequest.current) return;
      const found = list<Context>(value, 'contexts');
      setContexts(found);
      // Whatever is chosen now, not when the request was sent, takes its scope from the new list.
      setContext((current) => found.find((c) => c.id === current?.id) ?? null);
    } catch (e) {
      if (request === fieldRequest.current) setError({ where: 'allow', text: message(e) });
    } finally {
      if (request === fieldRequest.current) setContextsLoading(false);
    }
  }
  async function chooseField(choice: Choice | null) {
    edits.current++;
    onPage.current.contextId = '';
    setField(choice);
    setContexts(null);
    setContext(null);
    setGlobal(false);
    setError(null);
    setNotice(null);
    if (choice) await loadContexts(choice);
  }
  /** Replaces the cap field with one that starts with this cap, and keeps the focus there. */
  function fillCap(next: string) {
    if (onPage.current.cap === next) return;
    onPage.current.cap = next;
    setCap(next);
    setCapField({ key: ++onPage.current.key, autoFocus: onPage.current.focused });
  }
  function chooseContext(next: Context | null) {
    edits.current++;
    onPage.current.contextId = next?.id ?? '';
    setContext(next);
    setGlobal(false);
    // Allowing a context again keeps its cap unless the admin changes it.
    const existing =
      sending.current?.contextId === next?.id
        ? sending.current
        : allowedEntry(field?.value, next?.id);
    fillCap(existing ? String(existing.cap) : '');
  }
  async function run(name: string, payload: Record<string, unknown>, done: string, where: Where) {
    if (busy) return false;
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      take(await call(name, payload));
      setNotice({ where, text: done });
      return true;
    } catch (e) {
      setError({ where, text: message(e) });
      return false;
    } finally {
      setBusy(null);
    }
  }
  const invalidCap = (text: string) => text !== '' && !capPattern.test(text);
  const capInvalid = invalidCap(cap.trim());
  async function allow() {
    if (busy) return;
    if (!field || !context)
      return setError({ where: 'allow', text: 'Choose a field and a context.' });
    // A button rendered before another context or cap was put there goes with its own render's.
    const latest = capField.key === onPage.current.key && context.id === onPage.current.contextId;
    const capText = (latest ? onPage.current.cap : cap).trim();
    if (invalidCap(capText))
      return setError({ where: 'allow', text: 'Enter the cap as a whole number.' });
    const limit = capText === '' ? (state?.defaultCap ?? 1000) : Number(capText);
    const again = allowedEntry(field.value, context.id);
    const sent = { edits: edits.current, fieldRequest: fieldRequest.current };
    sending.current = { contextId: context.id, cap: limit };
    const ok = await run(
      'allow',
      { fieldId: field.value, contextId: context.id, cap: limit, global },
      `Allowed ${field.label}, context ${context.name}. Cap ${limit.toLocaleString('en')}${
        again && again.cap !== limit ? `, was ${again.cap.toLocaleString('en')}` : ''
      }.`,
      'allow',
    );
    sending.current = null;
    if (ok) {
      if (edits.current !== sent.edits) return;
      setContext(null);
      fillCap('');
      setGlobal(false);
    } else if (fieldRequest.current === sent.fieldRequest) {
      // The context's scope may have changed since it was listed: list it again, so the
      // every-space confirmation shows when Jira now applies it to every space. A field chosen
      // meanwhile has its own list.
      await loadContexts(field);
    }
  }
  async function remove(a: Allowed) {
    const ok = await run(
      'remove',
      { fieldId: a.fieldId, contextId: a.contextId },
      `Removed ${a.fieldName}, context ${a.contextName}. Its cap was ${a.cap.toLocaleString('en')}; flows that use it fail until it is allowed again.`,
      'table',
    );
    if (ok) setConfirming(null);
  }
  const messages = (where: Where) => (
    <>
      {error?.where === where ? (
        <SectionMessage appearance="error">
          <Text>{error.text}</Text>
        </SectionMessage>
      ) : null}
      {notice?.where === where ? (
        <SectionMessage appearance="success">
          <Text>{notice.text}</Text>
        </SectionMessage>
      ) : null}
    </>
  );

  if (loadError)
    return (
      <SectionMessage appearance="error">
        <Text>{loadError}</Text>
      </SectionMessage>
    );
  if (!state) return <Text>Loading…</Text>;
  const names = new Map(state.allowed.map((a) => [`${a.fieldId}:${a.contextId}`, a]));
  return (
    <Stack space="space.300">
      <Text>
        The Automation action Add select option adds options only to the field contexts allowed
        here, up to each context's cap. It adds them as the app, so a flow owner needs no Jira
        administrator permission, and any flow, in any space, can add to an allowed context.
      </Text>
      <Stack space="space.100">
        <Heading as="h2">Allowed field contexts</Heading>
        {messages('table')}
        {confirming ? (
          <SectionMessage appearance="warning">
            <Stack space="space.100">
              <Text>
                {`Remove ${confirming.fieldName}, context ${confirming.contextName} (cap ${confirming.cap.toLocaleString('en')})? Flows that add to it fail until it is allowed again.`}
              </Text>
              <Stack space="space.100">
                <LoadingButton
                  appearance="danger"
                  isLoading={busy === 'remove'}
                  onClick={() => void remove(confirming)}
                >
                  Remove
                </LoadingButton>
                <Button appearance="subtle" onClick={() => setConfirming(null)}>
                  Cancel
                </Button>
              </Stack>
            </Stack>
          </SectionMessage>
        ) : null}
        <DynamicTable
          label="Allowed field contexts"
          head={{
            cells: [
              { key: 'field', content: 'Field' },
              { key: 'context', content: 'Context' },
              { key: 'scope', content: 'Spaces' },
              { key: 'cap', content: 'Cap' },
              { key: 'remove', content: 'Remove' },
            ],
          }}
          rows={state.allowed.map((a) => ({
            key: `${a.fieldId}:${a.contextId}`,
            cells: [
              { key: 'field', content: `${a.fieldName} (${a.fieldId})` },
              { key: 'context', content: `${a.contextName} (${a.contextId})` },
              { key: 'scope', content: a.global ? 'Every space' : 'Chosen spaces' },
              { key: 'cap', content: a.cap.toLocaleString('en') },
              {
                key: 'remove',
                content: (
                  <Button
                    appearance="subtle"
                    isDisabled={busy !== null}
                    onClick={() => {
                      setError(null);
                      setNotice(null);
                      setConfirming(a);
                    }}
                  >
                    {`Remove ${a.fieldName}, ${a.contextName}`}
                  </Button>
                ),
              },
            ],
          }))}
          emptyView={<Text>No field context is allowed yet: the action refuses every field.</Text>}
        />
      </Stack>
      <Stack space="space.150">
        <Heading as="h2">Allow a field context</Heading>
        {messages('allow')}
        <Stack space="space.050">
          <Label labelFor="field">Select field</Label>
          {fieldsError ? (
            <SectionMessage appearance="error">
              <Stack space="space.100">
                <Text>{`The select fields couldn't be listed: ${fieldsError}`}</Text>
                <Button onClick={loadFields}>Try again</Button>
              </Stack>
            </SectionMessage>
          ) : fields === null ? (
            <Text>Loading select fields…</Text>
          ) : fields.length === 0 ? (
            <Text>This site has no select fields the app can add to.</Text>
          ) : (
            <Select
              inputId="field"
              options={fields}
              value={field}
              onChange={(choice: Choice | null) => void chooseField(choice)}
            />
          )}
          <HelperMessage>
            Single and multiple selects, radio buttons and checkboxes. Cascading selects are not
            supported.
          </HelperMessage>
        </Stack>
        {field && contextsLoading && !contexts ? <Text>Loading contexts…</Text> : null}
        {field && contexts && contexts.length === 0 ? (
          <Text>This field has no contexts.</Text>
        ) : null}
        {field && contexts && contexts.length > 0 ? (
          <Stack space="space.050">
            <Label labelFor="context">Context</Label>
            <Select
              inputId="context"
              options={contexts.map((c) => ({
                label: `${c.name} (${c.id})${c.global ? ', every space' : ''}${
                  allowedEntry(field.value, c.id) ? ', allowed' : ''
                }`,
                value: c.id,
              }))}
              value={
                context
                  ? {
                      label: `${context.name} (${context.id})${context.global ? ', every space' : ''}`,
                      value: context.id,
                    }
                  : null
              }
              onChange={(choice: Choice | null) =>
                chooseContext(contexts.find((c) => c.id === choice?.value) ?? null)
              }
            />
          </Stack>
        ) : null}
        <Stack space="space.050">
          <Label labelFor="cap">Cap</Label>
          {/*
            No `value`: UI Kit puts a field that has one back to its last rendered text after each
            key, until the next render crosses the bridge, so a key pressed meanwhile would lose
            digits. `defaultValue` is only the text a field starts with.
          */}
          <Textfield
            key={capField.key}
            id="cap"
            name="cap"
            defaultValue={cap}
            autoFocus={capField.autoFocus}
            isInvalid={capInvalid}
            placeholder={String(state.defaultCap)}
            // What happens in a field the app has since replaced says nothing about the one shown.
            onFocus={() => {
              if (capField.key === onPage.current.key) onPage.current.focused = true;
            }}
            onBlur={() => {
              if (capField.key === onPage.current.key) onPage.current.focused = false;
            }}
            onChange={(e) => {
              if (capField.key !== onPage.current.key) return;
              edits.current++;
              onPage.current.cap = e.target.value;
              setCap(e.target.value);
            }}
          />
          {capInvalid ? (
            <ErrorMessage>Enter a whole number.</ErrorMessage>
          ) : (
            <HelperMessage>
              {`The most options the context may hold, counting those already there; the action adds none beyond it. Default ${state.defaultCap.toLocaleString('en')}, at most ${state.maxCap.toLocaleString('en')}. An allowed context keeps its cap unless you change it.`}
            </HelperMessage>
          )}
        </Stack>
        {context?.global ? (
          <SectionMessage appearance="warning">
            <Stack space="space.100">
              <Text>
                This context applies to every space. Options the app adds here show in this field in
                every space, to everyone who can edit it, so a value taken from a restricted work
                item becomes visible across the site.
              </Text>
              <Checkbox
                name="global"
                label="Allow options in every space"
                isChecked={global}
                onChange={(e: { target?: { checked?: boolean } }) => {
                  edits.current++;
                  setGlobal(Boolean(e?.target?.checked));
                }}
              />
            </Stack>
          </SectionMessage>
        ) : null}
        <LoadingButton
          appearance="primary"
          isLoading={busy === 'allow'}
          isDisabled={busy !== null && busy !== 'allow'}
          onClick={() => void allow()}
        >
          Allow
        </LoadingButton>
      </Stack>
      <Stack space="space.100">
        <Heading as="h2">Recent additions</Heading>
        <DynamicTable
          label="Options the app added in the last 90 days, newest first"
          rowsPerPage={20}
          head={{
            cells: [
              { key: 'at', content: 'Added (UTC)' },
              { key: 'value', content: 'Value' },
              { key: 'field', content: 'Field and context' },
              { key: 'option', content: 'Option ID' },
              { key: 'user', content: 'Connection user' },
            ],
          }}
          rows={state.recent.map((r) => ({
            key: `${r.at}:${r.optionId}`,
            cells: [
              { key: 'at', content: time(r.at) },
              { key: 'value', content: r.value },
              {
                key: 'field',
                content: (() => {
                  const a = names.get(`${r.fieldId}:${r.contextId}`);
                  return a
                    ? `${a.fieldName}, ${a.contextName}`
                    : `${r.fieldId}, context ${r.contextId}`;
                })(),
              },
              { key: 'option', content: r.optionId },
              {
                key: 'user',
                content: r.accountId ? <User accountId={r.accountId} /> : 'Unknown',
              },
            ],
          }))}
          emptyView={<Text>The app hasn't added any options in the last 90 days.</Text>}
        />
      </Stack>
    </Stack>
  );
}

ForgeReconciler.render(<Admin />);
