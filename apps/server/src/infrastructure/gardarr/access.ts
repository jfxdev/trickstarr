import { AppError } from '../../domain/errors.js';
import type { GardarrSettings } from '../config.js';
import { BearerToken, readSecret } from '../secrets.js';

/** Where Gardarr is, and what it takes to be let in. Only its client may get this. */
export interface GardarrAccess extends GardarrSettings {
  readonly token: BearerToken;
}

const NAME = 'TRICKSTARR_GARDARR_TOKEN';
/** What RFC 6750 allows. Nothing in it could end the header that it is sent in. */
const TOKEN = /^(?=.{8,512}$)[\w.~+/-]+=*$/;

/** Reads the token at startup, and contacts nobody. Without the section in the configuration there is nothing to read. */
export function loadGardarrAccess(
  env: NodeJS.ProcessEnv,
  settings: GardarrSettings | undefined,
): GardarrAccess | undefined {
  if (settings === undefined) return undefined;
  const issues: string[] = [];
  const value = readSecret(env, NAME, issues);
  if (value !== undefined && TOKEN.test(value)) {
    return Object.freeze({ ...settings, token: new BearerToken(value) });
  }
  if (value !== undefined) {
    issues.push(`${NAME} ${value === '' ? 'is required' : 'is not a bearer token'}`);
  }
  throw new AppError('SECRETS_INVALID', 'Invalid secrets', issues);
}

/** Whether somebody has set the token. Its value is not read. */
export const hasGardarrToken = (env: NodeJS.ProcessEnv): boolean =>
  [env[NAME], env[`${NAME}_FILE`]].some(Boolean);
