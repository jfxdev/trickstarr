import {
  disablePlugin,
  enablePlugin,
  removePlugin,
  removeVersion,
  rollBackPlugin,
  updatePlugin,
  type Plugin,
  type Plugins,
  type Version,
} from '../api/plugins.js';

/** Something that the operator has to confirm before the server is asked to do it. */
export interface Operation {
  readonly title: string;
  readonly action: string;
  /** What it means, one paragraph each. */
  readonly effects: readonly string[];
  /** Has to be approved by its digests first. */
  readonly approve?: Version;
  readonly done: string;
  readonly run: () => Promise<Plugins>;
}

const TRUSTED =
  'Its code then runs in a process of its own. That is no sandbox: it can read secrets, files and network traffic that Trickstarr can.';

export const enable = ({ id, desiredVersion }: Plugin): Operation => ({
  title: `Enable ${id}?`,
  action: 'Enable',
  effects: [`Version ${desiredVersion} goes into service now.`, TRUSTED],
  done: `${id} is enabled`,
  run: () => enablePlugin(id),
});

export const disable = ({ id }: Plugin): Operation => ({
  title: `Disable ${id}?`,
  action: 'Disable',
  effects: [
    'It takes no new calls and has a few seconds to finish those it has begun. The installed versions are kept.',
  ],
  done: `${id} is disabled`,
  run: () => disablePlugin(id),
});

export const rollBack = ({ id, desiredVersion }: Plugin, previousVersion: string): Operation => ({
  title: `Roll back ${id}?`,
  action: 'Roll back',
  effects: [
    `The chosen version changes from ${desiredVersion} to ${previousVersion}. ${desiredVersion} stays installed.`,
  ],
  done: `${id} was rolled back`,
  run: () => rollBackPlugin(id, previousVersion),
});

export const update = ({ id, desiredVersion }: Plugin, version: Version): Operation => ({
  title: `Change ${id} to ${version.version}?`,
  action: 'Use this version',
  effects: [
    `The chosen version changes from ${desiredVersion} to ${version.version}. What runs now stays in service until that is ready.`,
    TRUSTED,
  ],
  approve: version,
  done: `${version.version} is the chosen version of ${id}`,
  run: () => updatePlugin(id, version),
});

export const remove = ({ id, versions }: Plugin): Operation => ({
  title: `Remove ${id}?`,
  action: 'Remove',
  effects: [
    `This deletes ${versions.length === 1 ? 'its only version' : `all ${String(versions.length)} versions`} from the plugin store, so you cannot roll back.`,
    'It leaves service now.',
  ],
  done: `${id} was removed`,
  run: () => removePlugin(id),
});

export const removeOne = ({ id }: Plugin, { version }: Version): Operation => ({
  title: `Remove version ${version} of ${id}?`,
  action: 'Remove',
  effects: ['This deletes its files from the plugin store. Other versions are kept.'],
  done: `Version ${version} of ${id} was removed`,
  run: () => removeVersion(id, version),
});
