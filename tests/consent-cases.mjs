// Inputs for the shared needs-consent contract (tests/consent.test.mjs): what reaches each request
// the plugin makes as the user. Give every new resolver and exported function its inputs here, or
// an exemption with the reason.
const admin = { body: { permissions: { ADMINISTER: { havePermission: true } } } };
const select = 'com.atlassian.jira.plugin.system.customfieldtypes:select';
const fields = {
  body: {
    isLast: true,
    values: [{ id: 'customfield_10806', name: 'Customer', schema: { custom: select } }],
  },
};
export const context = { accountId: 'consent-user', extension: { type: 'jira:adminPage' } };
export const resolvers = {
  load: { answers: [admin] },
  fields: { answers: [admin] },
  contexts: { payload: { fieldId: 'customfield_10806' }, answers: [admin] },
  allow: {
    payload: { fieldId: 'customfield_10806', contextId: '12511', cap: 10 },
    answers: [admin, fields],
  },
  remove: { payload: { fieldId: 'customfield_10806', contextId: '12511' } },
};
export const exempt = {
  privacyReport:
    "The weekly personal data report makes no Jira request; it calls Atlassian's reporting API as the app (src/privacy.ts; tests/privacy.test.mjs)",
  addOption:
    'The Automation action requests only as the app, inside contexts a Jira admin allowed (src/option.ts; tests/option.test.mjs)',
};
