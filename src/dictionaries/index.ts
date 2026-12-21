import type { DecoyDomain } from '../config';
import { accountingDictionary, type DecoyDictionary } from './accounting';
import { authDictionary } from './auth';
import { domLayoutDictionary } from './dom-layout';
import { telemetryDictionary } from './telemetry';

export { accountingDictionary, type DecoyDictionary } from './accounting';
export { authDictionary } from './auth';
export { domLayoutDictionary } from './dom-layout';
export { telemetryDictionary } from './telemetry';

export const DECOY_DICTIONARIES: Record<DecoyDomain, DecoyDictionary> = {
  accounting: accountingDictionary,
  auth: authDictionary,
  'dom-layout': domLayoutDictionary,
  telemetry: telemetryDictionary,
};

export function getDictionary(domain: DecoyDomain): DecoyDictionary {
  const dict = DECOY_DICTIONARIES[domain];
  if (!dict) {
    throw new Error(`Unknown decoy domain "${domain}". Allowed: ${Object.keys(DECOY_DICTIONARIES).join(', ')}`);
  }
  return dict;
}
