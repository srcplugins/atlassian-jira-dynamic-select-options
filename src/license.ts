import { licensed } from './shared/license.mjs';
import { UserError } from './shared/jira.mjs';
import { unlicensedMessage } from './messages';

/** The invocation's app context as Forge reports it on the server; never anything a client sent. */
export interface AppLicense {
  environmentType?: unknown;
  license?: unknown;
}

export function requireLicense(app: AppLicense) {
  if (!licensed(app)) throw new UserError(unlicensedMessage);
}
