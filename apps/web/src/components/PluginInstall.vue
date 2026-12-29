<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  shallowReactive,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
} from 'vue';
import type { ApiError } from '../api/client.js';
import {
  findVersions,
  installPlugin,
  previewPlugin,
  type Plugins,
  type Preview,
  type Registry,
  type Selection,
  type Source,
  type VersionList,
} from '../api/plugins.js';
import { formatBytes } from '../app/format.js';
import { asApiError } from '../app/load.js';
import { pluginErrorTitle } from '../plugins/errors.js';
import { originOf, RESTART_TEXT, stateOf } from '../plugins/lifecycle.js';
import { createForm, missingIn, selectionOf, SOURCE_TYPES } from '../plugins/selection.js';
import ErrorNotice from './ErrorNotice.vue';
import FormField from './FormField.vue';
import ManifestFacts from './ManifestFacts.vue';
import ModalDialog from './ModalDialog.vue';
import NoticeBox from './NoticeBox.vue';
import PluginTrust from './PluginTrust.vue';
import StatusTag from './StatusTag.vue';

const { source, registries } = defineProps<{
  /** Where an installed plugin came from, if this is about another version of it. */
  source?: Source | undefined;
  /** Private ones, besides the public one. */
  registries: readonly Registry[];
}>();
const emit = defineEmits<{ close: []; installed: [Plugins]; open: [string] }>();

const id = useId();
const root = useTemplateRef('root');
const offered = useTemplateRef('offered');
const form = shallowReactive(createForm(source, registries));
// The registry of an installed plugin that is not, or not clearly, one of those that are configured.
const isUnclear = form.registry === undefined;
const isChecked = ref(false);
const busy = ref<'versions' | 'preview' | 'install'>();
const error = shallowRef<ApiError>();
const preview = shallowRef<Preview>();
const found = shallowRef<VersionList>();
const approved = ref(false);
const result = shallowRef<Plugins>();
// What was previewed, whatever happens to the form. Holds the file, and only as long as it is needed.
let selection: Selection | undefined;
let current: AbortController | undefined;

const forget = (): void => {
  current?.abort();
  selection = undefined;
  form.file = undefined;
};
onBeforeUnmount(forget);

const step = computed(() => (result.value ? 3 : preview.value ? 2 : 1));
const TITLES = ['Choose a source', 'Review and approve', 'Installed'];
const missing = computed(() => (isChecked.value ? missingIn(form) : []));
const issue = (field: ReturnType<typeof missingIn>[number]) =>
  missing.value.includes(field) ? 'Required' : undefined;
const installed = computed(() =>
  result.value?.plugins.find((plugin) => plugin.id === preview.value?.plugin.id),
);
const canInstall = computed(() => preview.value?.installation !== 'conflict');

/** Runs one request at a time, and drops its answer if the dialog is gone. */
async function run<T>(
  what: NonNullable<typeof busy.value>,
  ask: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const controller = new AbortController();
  current = controller;
  busy.value = what;
  error.value = undefined;
  try {
    const answer = await ask(controller.signal);
    return controller.signal.aborted ? undefined : answer;
  } catch (reason) {
    if (!controller.signal.aborted) error.value = asApiError(reason);
    return undefined;
  } finally {
    if (current === controller) busy.value = undefined;
  }
}

const toTop = async (): Promise<void> => {
  await nextTick();
  root.value?.focus();
};

async function find({ target }: Event): Promise<void> {
  const { registry, package: name } = form;
  if (!registry || busy.value) return;
  found.value = undefined;
  await run('versions', async (signal) => {
    // In here, because one that was cancelled can end after the next one and must not take its answer away.
    found.value = await findVersions({ type: 'npm', registry, package: name.trim() }, signal);
  });
  await nextTick();
  // On to the list, unless somebody is typing elsewhere by now.
  if (document.activeElement === target) offered.value?.focus();
}
// What was found, or is being looked for, is about another package now.
watch(
  () => [form.type, form.registry, form.package],
  () => {
    found.value = undefined;
    if (busy.value === 'versions') stop();
  },
);

async function review(): Promise<void> {
  if (busy.value !== undefined) return;
  isChecked.value = true;
  const chosen = selectionOf(form);
  if (chosen === undefined) {
    await nextTick();
    root.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    return;
  }
  const digest = form.digest.trim();
  const answer = await run('preview', (signal) =>
    previewPlugin(chosen, digest === '' ? undefined : digest, signal),
  );
  if (answer === undefined) return;
  selection = chosen;
  approved.value = false;
  preview.value = answer;
  await toTop();
}

async function install(): Promise<void> {
  const chosen = selection;
  const digest = preview.value?.approval.archiveDigest;
  if (chosen === undefined || digest === undefined || !approved.value) return;
  const answer = await run('install', (signal) => installPlugin(chosen, digest, signal));
  if (answer === undefined) return;
  forget();
  result.value = answer.state;
  emit('installed', answer.state);
  await toTop();
}

async function back(): Promise<void> {
  preview.value = undefined;
  selection = undefined;
  error.value = undefined;
  approved.value = false;
  await toTop();
}

function stop(): void {
  current?.abort();
  busy.value = undefined;
}

const choose = (event: Event): void => {
  form.file = (event.target as HTMLInputElement).files?.[0];
};
</script>

<template>
  <ModalDialog
    :title="source ? 'Get another version' : 'Install a plugin'"
    :locked="busy === 'install'"
    @close="emit('close')"
  >
    <div ref="root" class="steps" tabindex="-1">
      <p class="muted" role="status">Step {{ step }} of 3. {{ TITLES[step - 1] }}</p>

      <form v-if="step === 1" :id="`${id}-form`" novalidate @submit.prevent="review">
        <fieldset class="tabs">
          <legend class="sr-only">Source</legend>
          <label v-for="type in SOURCE_TYPES" :key="type.value">
            <input v-model="form.type" type="radio" name="source-type" :value="type.value" />
            <span>{{ type.text }}</span>
          </label>
        </fieldset>

        <div v-if="form.type === 'npm'" class="fields">
          <div v-if="registries.length > 0 || isUnclear" class="field">
            <label :for="`${id}-registry`">Registry</label>
            <select
              :id="`${id}-registry`"
              v-model="form.registry"
              class="input"
              :aria-invalid="issue('registry') !== undefined"
              :aria-describedby="issue('registry') ? `${id}-registry-issue` : undefined"
            >
              <option value="">npm</option>
              <option v-for="one in registries" :key="one.id" :value="one.id">{{ one.id }}</option>
            </select>
            <span v-if="issue('registry')" :id="`${id}-registry-issue`" class="issue"
              >Required</span
            >
          </div>
          <FormField
            v-model="form.package"
            label="Package"
            placeholder="@scope/name"
            :issue="issue('package')"
          />
          <FormField
            v-model="form.version"
            label="Exact version"
            placeholder="1.2.3"
            :issue="issue('version')"
          />
          <!-- Stays where it is while it works, so that the focus does. -->
          <button
            v-if="form.registry"
            type="button"
            class="button find"
            :disabled="!form.package.trim()"
            :aria-disabled="!!busy"
            @click="find"
          >
            {{ busy === 'versions' ? 'Finding…' : 'Find versions' }}
          </button>
          <div v-if="found" class="field">
            <label :for="`${id}-found`">
              Versions found: {{ found.versions.length }}{{ found.truncated ? ', the newest' : '' }}
            </label>
            <select :id="`${id}-found`" ref="offered" v-model="form.version" class="input">
              <option
                v-for="one in found.versions"
                :key="one.version"
                :value="one.version"
                :disabled="!one.installable"
              >
                {{ one.version }}{{ one.installed ? ', installed' : ''
                }}{{ one.installable ? '' : ', no SHA-512 digest' }}
              </option>
            </select>
          </div>
        </div>
        <div v-else-if="form.type === 'github'" class="fields">
          <FormField
            v-model="form.repository"
            label="Repository"
            placeholder="owner/name"
            :issue="issue('repository')"
          />
          <FormField
            v-model="form.tag"
            label="Release tag"
            placeholder="v1.2.3"
            :issue="issue('tag')"
          />
          <FormField
            v-model="form.asset"
            label="File of the release"
            placeholder="plugin-1.2.3.tgz"
            :issue="issue('asset')"
          />
        </div>
        <div v-else class="field">
          <label :for="`${id}-file`">Plugin archive (.tgz)</label>
          <input
            :id="`${id}-file`"
            type="file"
            class="file"
            accept=".tgz,.tar.gz,application/gzip"
            :aria-invalid="issue('file') !== undefined"
            :aria-describedby="issue('file') ? `${id}-file-issue` : undefined"
            @change="choose"
          />
          <span v-if="issue('file')" :id="`${id}-file-issue`" class="issue">Required</span>
        </div>
        <FormField
          v-model="form.digest"
          label="Digest from the author, if you have it"
          placeholder="sha256:… or sha512-…"
        />
        <p class="muted">
          <template v-if="form.type === 'local'">
            The file is sent to your Trickstarr server, and to nobody else.
          </template>
          <template v-else>
            Trickstarr downloads exactly this from the source. Private ones have to be configured,
            or uploaded.
          </template>
          Nothing is installed or run at this step.
        </p>
      </form>

      <template v-else-if="step === 2 && preview">
        <NoticeBox
          v-if="preview.installation === 'conflict'"
          tone="danger"
          title="This version is installed with other content"
        >
          Versions never change once they are installed. Ask the author why there are two different
          archives with the same version.
        </NoticeBox>
        <NoticeBox v-else-if="preview.installation === 'installed'" title="Already installed">
          Installing exactly the same again only repairs damaged files.
        </NoticeBox>
        <NoticeBox v-else-if="preview.installation === 'new-version'" title="Another version">
          It is stored beside the installed ones. Which one runs does not change.
        </NoticeBox>
        <ManifestFacts :manifest="preview.plugin">
          <dt>Origin</dt>
          <dd class="wrap">{{ originOf(preview.source) }}</dd>
          <dt>Archive</dt>
          <dd>
            {{ formatBytes(preview.archive.bytes) }},
            {{ formatBytes(preview.archive.unpackedBytes) }} unpacked
          </dd>
        </ManifestFacts>
        <details class="digests">
          <summary>All digests</summary>
          <dl class="facts">
            <dt>Archive SHA-256</dt>
            <dd class="mono wrap">{{ preview.integrity.sha256 }}</dd>
            <dt>Archive SHA-512</dt>
            <dd class="mono wrap">{{ preview.integrity.sha512 }}</dd>
            <dt>Code SHA-256</dt>
            <dd class="mono wrap">{{ preview.plugin.artifactSha256 }}</dd>
            <dt>Manifest SHA-256</dt>
            <dd class="mono wrap">{{ preview.plugin.manifestSha256 }}</dd>
          </dl>
        </details>
        <PluginTrust v-if="canInstall" v-model:approved="approved" :preview="preview" />
      </template>

      <template v-else-if="preview">
        <NoticeBox tone="ok" :title="`${preview.plugin.id} ${preview.plugin.version} is installed`">
          <template v-if="installed">
            <p>State of the plugin: <StatusTag :label="stateOf(installed)" /></p>
            <p v-if="installed.desiredVersion !== preview.plugin.version">
              The chosen version is still {{ installed.desiredVersion }}. Open the plugin to change
              to the new one.
            </p>
            <p v-else-if="!installed.enabled">It does not run. Open the plugin to enable it.</p>
          </template>
        </NoticeBox>
        <NoticeBox v-if="installed?.pendingActivation" tone="warn" title="Restart required">
          {{ RESTART_TEXT }}
        </NoticeBox>
      </template>

      <ErrorNotice v-if="error" :error="error" :title="pluginErrorTitle(error.code)" />
    </div>

    <template #actions>
      <template v-if="step === 1">
        <button v-if="busy" type="button" class="button" @click="stop">Stop</button>
        <button v-else type="button" class="button" @click="emit('close')">Cancel</button>
        <button
          type="submit"
          class="button strong"
          :form="`${id}-form`"
          :disabled="busy !== undefined"
        >
          {{ busy === 'preview' ? 'Getting and checking…' : 'Preview' }}
        </button>
      </template>
      <template v-else-if="step === 2">
        <button type="button" class="button" :disabled="busy !== undefined" @click="back">
          Back
        </button>
        <button
          v-if="canInstall"
          type="button"
          class="button strong"
          :disabled="!approved || busy !== undefined"
          @click="install"
        >
          {{ busy ? 'Checking again and installing…' : 'Install' }}
        </button>
      </template>
      <template v-else>
        <button type="button" class="button" @click="emit('close')">Done</button>
        <button
          v-if="installed"
          type="button"
          class="button strong"
          @click="emit('open', installed.id)"
        >
          Open the plugin
        </button>
      </template>
    </template>
  </ModalDialog>
</template>

<style scoped>
.steps,
form {
  display: grid;
  gap: var(--space-3);
  font-size: var(--text-sm);
}

.steps:focus {
  outline: none;
}

.fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
  gap: var(--space-3);
}

/* Beside the version, and level with it also if something is missing there. */
.fields:has(.find) {
  grid-template-columns: 1fr 1fr;
}

.find {
  align-self: start;
  margin-top: calc(1lh + var(--space-1));
}

.file {
  min-height: var(--control);
  max-width: 100%;
}

summary {
  width: fit-content;
  cursor: pointer;
}

.digests dl {
  margin-top: var(--space-2);
}
</style>
