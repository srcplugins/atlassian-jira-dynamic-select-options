# Dynamic Select Options for Jira

[![Check](https://github.com/srcplugins/atlassian-jira-dynamic-select-options/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/srcplugins/atlassian-jira-dynamic-select-options/actions/workflows/check.yml?query=branch%3Amain)

**Add missing select options from Automation flows.**

Add the Add select option step to a flow. Give it a select field context and a value: it returns the option that already matches, or adds the value as a new option. A later Edit work item step can then set the field.

## Features

- **Options from any flow.** Take the value from an incoming webhook, a form, another field or any smart value. Every field takes smart values.
- **No duplicates.** Values are trimmed and matched ignoring case, so `Acme`, `ACME` and ` acme ` give one option, even when several runs add it at once.
- **Admin-controlled.** The step adds options only to field contexts a Jira admin allows in the app's settings, each up to its own cap, which holds even when runs add at once. Flow owners need no Jira administrator permission, and a flow in any space can use any allowed context.
- **Outputs for later steps.** The option's ID, value, status (`created` or `existing`) and whether it is disabled.
- **Recent additions.** The settings page lists the newest options the app added in the last 90 days, up to 500.

## Usage

1. A Jira admin opens **Jira settings → Apps → Dynamic Select Options** and, under **Allow a field context**, chooses a select field and one of its contexts, sets a cap (default 1,000, at most 10,000) and selects **Allow**. A context that applies to every space also needs **Allow options in every space** ticked.
2. In a flow, add the action **Add select option**, and select **Connect** if Automation asks.
3. Fill in its fields:
   - **Field ID**: the select field's ID, such as `customfield_10050`.
   - **Context ID**: the allowed context's ID, such as `10100`. The settings page shows both IDs.
   - **Value**: usually a smart value. It is trimmed, and must be 1 to 255 characters.
4. In later steps, use `{{createdJiraOption.optionId}}`, `{{createdJiraOption.value}}`, `{{createdJiraOption.status}}` and `{{createdJiraOption.disabled}}`. To set the field, add Jira's **Edit work item** step with the field set to `{{createdJiraOption.value}}`; the field must be on the work type's screens in that space, or the step leaves it empty.

Fields of the types select list (single choice), select list (multiple choices), radio buttons and checkboxes can be allowed.

When an option matches, the step returns it with status `existing`, even if it is disabled in Jira (`disabled` is then `true`; the app never enables it, and Jira may not let a later step set a disabled option). Otherwise it adds the value and returns status `created`. Anything else stops the flow, and the reason appears in its Audit log:

- the field or context isn't allowed ("A Jira admin can allow it in Jira settings, Apps, Dynamic Select Options."), doesn't exist, or now applies to every space without the admin having confirmed it;
- the context has reached its cap ("A Jira admin can raise the cap. Nothing was added.");
- the field ID, context ID or value isn't valid;
- another run was adding an option to the same context and hadn't finished within about 12 seconds ("Another run was adding an option to … and hadn't finished. Nothing was added.");
- the context had too many options to check within about 18 seconds;
- the app's settings or storage couldn't be read, or Jira couldn't be reached or didn't answer;
- Jira was busy ("Jira is busy (HTTP 429). Nothing was added. Try again later."). If Jira was busy while the app read the context or its options and asked for a wait of 5 seconds or less, the app first waits and reads once more, when the run has the time for it;
- Jira refused the new option;
- Jira didn't confirm the new option. The app checks the option list again before reporting this, and never retries an add. When the list shows the option wasn't added, the message says "Nothing was added". When Jira didn't answer the add, or the list couldn't be checked, the message says to run the flow again in a minute: that run returns the option if Jira added it. Until then, runs adding to that context wait.

### Limits

- **Contexts.** Up to 200 allowed field contexts, each with a cap of up to 10,000 options, counting those already there, disabled ones included.
- **Field types.** Cascading selects, labels, components, versions and app-defined fields aren't supported.
- **Spaces.** Company-managed Software, Business and Service spaces are supported. Team-managed spaces aren't supported: their fields have no field contexts. Jira Product Discovery isn't supported.

## Changes to Jira

- **Install.** Automation lists the **Add select option** action, and Jira settings gets the app's **Dynamic Select Options** page. Nothing changes in your spaces.
- **Settings.** Allowing a field context lets any flow on the site, in any space, add options to it as the app; removing it stops them. Allowing changes nothing in Jira itself.
- **Flow runs.** A run that doesn't find a matching option adds one option to the allowed context, as the app.
- **Each week.** The app reports the account IDs it stores to Atlassian, as Forge requires, and erases those of closed accounts.
- **Uninstall.** Flows that use the action stop working. Options already added stay in their fields. Forge keeps the app's settings and recent additions for 28 days after uninstall, and reinstalling doesn't restore them.

## Permissions

| Scope                       | Purpose                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| `read:jira-work`            | Check that the person on the settings page is a Jira admin, and list the select fields.       |
| `manage:jira-configuration` | Read field contexts and their options, and add an option to an allowed context.               |
| `report:personal-data`      | Report the stored account IDs to Atlassian each week and learn which accounts were closed.    |
| `storage:app`               | Keep the allowed contexts, the recent additions and a short-lived lock while a run adds.      |

The settings page acts as the signed-in user and requires **Administer Jira**. The step adds options as the app, only in the contexts allowed there.

## Data

The app stores the allowed contexts (field and context IDs and names, cap, whether options may show in every space) and, for 90 days, each option it added: its value, field, context, option ID, time and the account ID of the flow's connection user. Each week it reports those account IDs to Atlassian and erases the ones of closed accounts. While a run adds to a context it holds a lock on it, kept at most a minute. The app sends nothing outside Atlassian and logs only outcomes and IDs, never values.

## Support

For questions, bug reports, or feature requests, email **support@srcplugins.com** or open an issue on [**GitHub**](https://github.com/srcplugins/atlassian-jira-dynamic-select-options/issues).

## License

[Apache License 2.0](LICENSE.md). Third-party production dependencies are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
