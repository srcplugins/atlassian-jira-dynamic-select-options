import Resolver from '@forge/resolver';
import api, { route, getAppContext, privacy } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';
import { createAddOption } from './option';
import { createPrivacyReport } from './privacy';
import { createSettings } from './settings';
import { createStore } from './store';

const appContext = () => {
  const c = getAppContext();
  return { environmentType: c.environmentType, license: c.license };
};
const store = createStore({ kvs, WhereConditions });
export const addOption = createAddOption({ api, route, appContext, store });
export const adminHandler = createSettings({ api, route, store })(Resolver, appContext);
export const privacyReport = createPrivacyReport({ privacy, store });
