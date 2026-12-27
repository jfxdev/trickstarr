import type { Registry, Selection, Source } from '../api/plugins.js';

export type SourceType = Selection['type'];

export const SOURCE_TYPES: readonly { readonly value: SourceType; readonly text: string }[] = [
  { value: 'npm', text: 'npm' },
  { value: 'github', text: 'GitHub release' },
  { value: 'local', text: 'File' },
];

export interface SelectionForm {
  type: SourceType;
  /** ID of a private registry, or empty for the public one. Missing if it is not clear which one is meant. */
  registry: string | undefined;
  package: string;
  version: string;
  repository: string;
  tag: string;
  asset: string;
  digest: string;
  file: File | undefined;
}

const PUBLIC_REGISTRY = 'registry.npmjs.org';

/**
 * Empty, or prepared for another version of what is installed. The version itself is never guessed. Neither is the
 * registry: somebody else could own the name of a private package in the public one.
 */
export function createForm(source?: Source, registries: readonly Registry[] = []): SelectionForm {
  const form: SelectionForm = {
    type: source?.type ?? 'npm',
    registry: '',
    package: '',
    version: '',
    repository: '',
    tag: '',
    asset: '',
    digest: '',
    file: undefined,
  };
  if (source?.type === 'npm') {
    form.package = source.package;
    if (source.registry !== PUBLIC_REGISTRY) {
      const [found, ...others] = registries.filter(({ host }) => host === source.registry);
      form.registry = others.length === 0 ? found?.id : undefined;
    }
  }
  if (source?.type === 'github') form.repository = source.repository;
  return form;
}

type Field = 'registry' | 'package' | 'version' | 'repository' | 'tag' | 'asset' | 'file';
const FIELDS: Readonly<Record<SourceType, readonly Field[]>> = {
  npm: ['registry', 'package', 'version'],
  github: ['repository', 'tag', 'asset'],
  local: ['file'],
};

/** Only whether something is missing. What is valid is up to the server, which says so. */
export const missingIn = (form: SelectionForm): readonly Field[] =>
  FIELDS[form.type].filter((field) => {
    const value = form[field];
    if (field === 'registry') return value === undefined;
    return typeof value === 'string' ? value.trim() === '' : value === undefined;
  });

export function selectionOf(form: SelectionForm): Selection | undefined {
  if (missingIn(form).length > 0) return undefined;
  switch (form.type) {
    case 'npm':
      return {
        type: 'npm',
        ...(form.registry ? { registry: form.registry } : {}),
        package: form.package.trim(),
        version: form.version.trim(),
      };
    case 'github':
      return {
        type: 'github',
        repository: form.repository.trim(),
        tag: form.tag.trim(),
        asset: form.asset.trim(),
      };
    case 'local':
      return form.file && { type: 'local', file: form.file };
  }
}
