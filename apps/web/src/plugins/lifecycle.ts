import type { Limitation, Plugin, Source, Version } from '../api/plugins.js';
import type { Label } from '../app/labels.js';

/** The server knows what runs. This only puts its answer into words. See ADR 035. */
const STATES: Readonly<Record<Plugin['state'], Label & { readonly meaning: string }>> = {
  active: { text: 'Running', tone: 'ok', meaning: 'The chosen version is in service.' },
  disabled: { text: 'Disabled', tone: 'neutral', meaning: 'It does not run.' },
  draining: {
    text: 'Draining',
    tone: 'warn',
    meaning: 'It takes no new calls and finishes those it has begun.',
  },
  'activation-pending': {
    text: 'Starting',
    tone: 'warn',
    meaning: 'It is enabled, but not in service yet.',
  },
  'version-pending': {
    text: 'Other version running',
    tone: 'warn',
    meaning: 'The chosen version is not in service.',
  },
  failed: { text: 'Failed', tone: 'danger', meaning: 'It is enabled, but out of service.' },
};

export const stateOf = ({ state }: Pick<Plugin, 'state'>) => STATES[state];

/** The codes are words already, so a list of texts would only take space. */
export const failureOf = (code: string): string => code.toLowerCase().replaceAll('_', ' ');

export function rolesOf(plugin: Plugin, { version }: Version): string {
  return [
    ...(plugin.activeVersion === version ? ['running'] : []),
    ...(plugin.desiredVersion === version ? ['chosen'] : []),
    ...(plugin.previousVersion === version ? ['previous'] : []),
  ].join(', ');
}

/** Whether the server would keep a version because something still needs it. */
export const isUsed = (plugin: Plugin, version: Version): boolean =>
  rolesOf(plugin, version) !== '';

/** What nobody has checked. Exhaustive, since leaving one out would look like a check that has passed. */
const LIMITATIONS: Readonly<Record<Limitation, string>> = {
  NPM_SIGNATURE_NOT_CHECKED: 'The registry signature was not checked.',
  NPM_PROVENANCE_NOT_CHECKED: 'An attestation of the build, if there is one, was not checked.',
  GITHUB_ATTESTATION_NOT_CHECKED: 'An attestation of the build, if there is one, was not checked.',
  NO_PUBLISHED_DIGEST: 'The source publishes no digest for this file.',
  PUBLISHED_DIGEST_NOT_RECORDED: 'Whether the source had published a digest was not recorded.',
  UPLOADED: 'It was uploaded, so there is no source to compare it with.',
};
export const limitationsText = (codes: readonly Limitation[]): string =>
  codes.map((code) => LIMITATIONS[code]).join(' ');

export function originOf(source: Source): string {
  switch (source.type) {
    case 'npm':
      return `${source.package}@${source.version} from ${source.registry}`;
    case 'github':
      return `${source.asset} of ${source.repository} ${source.tag}`;
    case 'local':
      return 'Uploaded file';
  }
}
