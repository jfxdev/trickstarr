import { X509Certificate } from 'node:crypto';
import { AppError } from '../domain/errors.js';
import type { RegistrySettings } from './config.js';
import { BearerToken, readSecret, readSecretFile } from './secrets.js';

/** Everything that is needed to reach a private registry. */
export interface RegistryAccess extends RegistrySettings {
  /** Absent if the registry is used without authentication. */
  readonly token?: BearerToken;
  /** PEM. Replaces the certificate authorities of the system. */
  readonly ca?: string;
}

const MAX_CA_BYTES = 256 * 1024;
const CERTIFICATE = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g;
/** What RFC 6750 allows. Nothing in it could end the header that it is sent in. */
const TOKEN = /^(?=.{8,2048}$)[\w.~+/-]+=*$/;

/** The registry `my-forge` has its token in `TRICKSTARR_REGISTRY_MY_FORGE_TOKEN`. */
const tokenName = (id: string) =>
  `TRICKSTARR_REGISTRY_${id.replaceAll('-', '_').toUpperCase()}_TOKEN` as const;

function readToken(
  env: NodeJS.ProcessEnv,
  { id, authentication }: RegistrySettings,
  issues: string[],
): BearerToken | undefined {
  const name = tokenName(id);
  const value = readSecret(env, name, issues);
  if (value === undefined) return undefined;
  if (authentication === 'none') {
    if (value !== '') issues.push(`${name} is set, but the registry has authentication: none`);
    return undefined;
  }
  if (TOKEN.test(value)) return new BearerToken(value);
  issues.push(`${name} ${value === '' ? 'is required' : 'is not a bearer token'}`);
  return undefined;
}

function readAuthorities({ id, caFile }: RegistrySettings, issues: string[]): string | undefined {
  if (caFile === undefined) return undefined;
  const issue = (text: string) => {
    issues.push(`plugins.registries: caFile of ${id} ${text}`);
  };
  const read = readSecretFile(caFile, MAX_CA_BYTES);
  if ('issue' in read) {
    issue(read.issue);
    return undefined;
  }
  const certificates = read.value.match(CERTIFICATE) ?? [];
  try {
    for (const certificate of certificates) new X509Certificate(certificate);
  } catch {
    issue('has a certificate that cannot be read');
    return undefined;
  }
  // Without one, nobody could be verified, and the file may well be a private key.
  if (certificates.length > 0) return certificates.join('\n');
  issue('has no certificate in PEM format');
  return undefined;
}

/** Reads tokens and certificates at startup, and contacts nobody. Messages contain neither. */
export function loadRegistryAccess(
  env: NodeJS.ProcessEnv,
  registries: readonly RegistrySettings[],
): readonly RegistryAccess[] {
  const issues: string[] = [];
  const access = registries.map((registry): RegistryAccess => {
    const token = readToken(env, registry, issues);
    const ca = readAuthorities(registry, issues);
    return Object.freeze({
      ...registry,
      ...(token === undefined ? {} : { token }),
      ...(ca === undefined ? {} : { ca }),
    });
  });
  if (issues.length > 0) throw new AppError('SECRETS_INVALID', 'Invalid secrets', issues);
  return access;
}
