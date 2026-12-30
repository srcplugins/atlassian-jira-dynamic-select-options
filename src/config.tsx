// The action's form in the flow builder. Automation keeps what `view.submit` last sent as the
// action's inputs, so every change sends all of them, keyed by the manifest's input names. When
// Automation found inputs invalid it says so in the context (`errors.invalidInputs`): each such
// field shows the message until it is edited.
import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  ErrorMessage,
  HelperMessage,
  Label,
  RequiredAsterisk,
  SectionMessage,
  Stack,
  Text,
  Textfield,
  useProductContext,
} from '@forge/react';
import { view } from '@forge/bridge';
import { licensed } from './shared/license.mjs';
import { unlicensedMessage } from './messages';

type Values = Record<string, string>;
const fields: [name: string, label: string, help: string][] = [
  [
    'fieldId',
    'Field ID',
    'Such as customfield_10050. Jira settings, Apps, Dynamic Select Options lists the allowed fields and contexts.',
  ],
  ['contextId', 'Context ID', 'Such as 10100: a context allowed for that field on the same page.'],
  [
    'value',
    'Value',
    'Usually a smart value, such as {{webhookData.customer}}. Trimmed; up to 255 characters. An option that matches ignoring case is returned instead of adding one.',
  ],
];
const required: Record<string, string> = {
  fieldId: 'Enter the field ID.',
  contextId: 'Enter the context ID.',
  value: 'Enter the value.',
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The saved inputs and Automation's messages for invalid ones, keeping only strings. */
function fromExtension(extension: unknown) {
  const ext = record(extension);
  const inputs: Values = {};
  for (const [name, value] of Object.entries(record(record(ext.data).inputs)))
    if (typeof value === 'string') inputs[name] = value;
  const invalid: Values = {};
  for (const [name, entry] of Object.entries(record(record(ext.errors).invalidInputs))) {
    const message = record(entry).message;
    if (typeof message === 'string' && message) invalid[name] = message;
  }
  return { inputs, invalid };
}

function Config() {
  const context = useProductContext();
  const values = useRef<Values | null>(null);
  const [errors, setErrors] = useState<Values>({});
  const [saveFailed, setSaveFailed] = useState(false);
  // Only the latest submit's answer decides the banner; earlier ones may settle after it.
  const submits = useRef(0);
  const saved = context ? fromExtension(context.extension) : null;
  if (saved && !values.current) values.current = { ...saved.inputs };
  // Automation's messages, shown once the context arrives.
  const invalid = saved ? JSON.stringify(saved.invalid) : null;
  useEffect(() => {
    if (invalid) setErrors(JSON.parse(invalid) as Values);
  }, [invalid]);

  function send(change: Values) {
    values.current = { ...values.current, ...change };
    setErrors((now) => {
      const next = { ...now };
      for (const [name, value] of Object.entries(change)) {
        delete next[name];
        if (required[name] && !value.trim()) next[name] = required[name];
      }
      return next;
    });
    const submit = ++submits.current;
    view.submit(values.current).then(
      () => submit === submits.current && setSaveFailed(false),
      () => submit === submits.current && setSaveFailed(true),
    );
  }
  if (!context || !values.current) return <Text>Loading…</Text>;
  const unlicensed = !licensed({
    environmentType: context.environmentType,
    license: context.license,
  });
  return (
    <Stack space="space.150">
      {unlicensed ? (
        <SectionMessage appearance="warning">
          <Text>{unlicensedMessage}</Text>
        </SectionMessage>
      ) : null}
      {saveFailed ? (
        <SectionMessage appearance="error">
          <Text>Your last change wasn't saved. Edit the field again, or reload the flow.</Text>
        </SectionMessage>
      ) : null}
      {fields.map(([name, label, help]) => (
        <Stack key={name} space="space.050">
          <Label labelFor={name}>
            {label}
            <RequiredAsterisk />
          </Label>
          <Textfield
            id={name}
            name={name}
            isRequired
            isInvalid={Boolean(errors[name])}
            defaultValue={values.current?.[name] ?? ''}
            onChange={(e) => send({ [name]: e.target.value })}
          />
          {errors[name] ? (
            <ErrorMessage>{errors[name]}</ErrorMessage>
          ) : (
            <HelperMessage>{help}</HelperMessage>
          )}
        </Stack>
      ))}
      <Text>
        Later steps can use {'{{createdJiraOption.optionId}}'} and {'{{createdJiraOption.value}}'},{' '}
        {'{{createdJiraOption.status}}'} (created or existing) and{' '}
        {'{{createdJiraOption.disabled}}'} (true when the matching option is disabled in Jira).
      </Text>
    </Stack>
  );
}

ForgeReconciler.render(<Config />);
