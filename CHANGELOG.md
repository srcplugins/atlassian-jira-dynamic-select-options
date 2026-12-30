# Changelog

User-facing changes in each released version of Dynamic Select Options for Jira.

## 1.0.0 (unreleased)

- The Automation action **Add select option** returns the option that matches a value in a select field context, or adds the value as a new option. Values are trimmed and matched ignoring case, and runs at the same moment add one option.
- Later steps read the option's ID, value, status (`created` or `existing`) and whether it is disabled.
- The app adds options only to field contexts a Jira admin allows on its settings page, each with a cap.
- The settings page lists the newest options the app added in the last 90 days, up to 500.
