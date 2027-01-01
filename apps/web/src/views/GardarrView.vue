<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import type { ApiError } from '../api/client.js';
import {
  fetchOptions,
  fetchPresets,
  importPresets,
  recoverPresets,
  type Preset,
  type Presets,
} from '../api/gardarr.js';
import { CATEGORIES } from '../app/labels.js';
import { asApiError, useLoad } from '../app/load.js';
import EmptyState from '../components/EmptyState.vue';
import ErrorNotice from '../components/ErrorNotice.vue';
import GardarrPreset from '../components/GardarrPreset.vue';
import ModalDialog from '../components/ModalDialog.vue';
import NoticeBox from '../components/NoticeBox.vue';
import StatusTag from '../components/StatusTag.vue';
import { missingFrom } from '../gardarr/choices.js';
import { gardarrErrorTitle } from '../gardarr/errors.js';
import { exportOf, readExport, type Imported } from '../gardarr/transfer.js';

const { data, error, isLoading, reload, adopt } = useLoad(fetchPresets);
// Apart, so that presets are listed while Gardarr is away.
const { data: options, error: optionsError, reload: reloadOptions } = useLoad(fetchOptions);

const READ_ONLY: Readonly<Record<NonNullable<Presets['readOnly']>, string>> = {
  busy: 'Another server uses the same data directory.',
  unsupported:
    'The data directory cannot be locked here. This needs Linux and a local file system.',
  unavailable: 'The server has no data directory that it can write to.',
};

/** `null` for a new one. */
const edited = shallowRef<Preset | null>();
/** With the state of the presets that the operator is asked about. */
const imported = shallowRef<Imported & Pick<Presets, 'revision'> & { readonly count: number }>();
const isBusy = ref(false);
const failure = shallowRef<ApiError>();
const wrongFile = ref(false);
const done = ref<string>();
const canChange = computed(() => data.value?.condition === 'ready' && data.value.readOnly === null);

const typeOf = ({ mediaType }: Preset) =>
  CATEGORIES.find(({ value }) => value === mediaType)?.text ?? 'Anything';
const missing = (preset: Preset) => (options.value ? missingFrom(preset, options.value) : []);

function refresh(): void {
  void reload();
  void reloadOptions();
}
function edit(preset: Preset | null): void {
  done.value = undefined;
  edited.value = preset;
}
function finish(presets: Presets, text: string): void {
  adopt(presets);
  done.value = text;
  edited.value = undefined;
  imported.value = undefined;
}
// Refused because somebody else was faster, for example. Shows what is there now.
function dismiss(): void {
  edited.value = undefined;
  imported.value = undefined;
  failure.value = undefined;
  void reload();
}
async function run(work: () => Promise<Presets>, text: string): Promise<void> {
  isBusy.value = true;
  failure.value = undefined;
  try {
    finish(await work(), text);
  } catch (reason) {
    failure.value = asApiError(reason);
  }
  isBusy.value = false;
}

function save(): void {
  const url = URL.createObjectURL(exportOf(data.value?.presets ?? []));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'trickstarr-gardarr-presets.json';
  link.click();
  URL.revokeObjectURL(url);
}
async function choose(event: Event): Promise<void> {
  const field = event.target as HTMLInputElement;
  const [file] = field.files ?? [];
  if (file === undefined) return;
  done.value = undefined;
  const found = await readExport(file);
  wrongFile.value = found === undefined;
  if (found !== undefined && data.value !== undefined) {
    const { revision, presets } = data.value;
    imported.value = { ...found, revision, count: presets.length };
  }
  // So that the same file can be chosen again.
  field.value = '';
}
</script>

<template>
  <div class="page-head">
    <h1>Presets</h1>
    <div class="actions">
      <button type="button" class="button" :disabled="isLoading" @click="refresh">Refresh</button>
      <button
        type="button"
        class="button strong"
        :disabled="!canChange || !options"
        @click="edit(null)"
      >
        New preset
      </button>
    </div>
  </div>
  <div class="notices">
    <NoticeBox v-if="done" tone="ok" :title="done" />
    <ErrorNotice v-if="error" :error="error" :title="gardarrErrorTitle(error.code)" />
    <ErrorNotice
      v-if="optionsError && !error"
      :error="optionsError"
      :title="gardarrErrorTitle(optionsError.code)"
    />
    <NoticeBox v-if="wrongFile" tone="danger" title="This file has no presets">
      Choose one that was exported here.
    </NoticeBox>
    <NoticeBox v-if="data?.readOnly" tone="warn" title="The presets cannot be changed">
      {{ READ_ONLY[data.readOnly] }}
    </NoticeBox>
    <NoticeBox v-if="data?.condition === 'unsupported'" tone="warn" title="From a newer version">
      The file with the presets is from a newer version of Trickstarr and stays as it is.
    </NoticeBox>
    <NoticeBox
      v-else-if="data && data.condition !== 'ready'"
      tone="warn"
      :title="
        data.condition === 'missing'
          ? 'The file with the presets is gone'
          : 'The file with the presets is damaged'
      "
    >
      Nothing is changed until you decide.
      <template v-if="data.condition === 'damaged'">
        The damaged file is kept as gardarr-presets.damaged.json.
      </template>
      <template v-if="data.readOnly === null" #actions>
        <button
          v-if="data.earlier !== null"
          type="button"
          class="button strong"
          :disabled="isBusy"
          @click="
            run(() => recoverPresets('earlier', data?.revision ?? ''), 'The earlier copy is back.')
          "
        >
          Go back to the earlier copy ({{ data.earlier }})
        </button>
        <button
          type="button"
          class="button"
          :disabled="isBusy"
          @click="
            run(() => recoverPresets('nothing', data?.revision ?? ''), 'There are no presets now.')
          "
        >
          Start with none
        </button>
      </template>
    </NoticeBox>
    <ErrorNotice
      v-if="failure && !imported"
      :error="failure"
      :title="gardarrErrorTitle(failure.code)"
    />
  </div>
  <template v-if="data">
    <EmptyState
      v-if="data.condition === 'ready' && data.presets.length === 0"
      title="No tricks prepared."
    >
      A preset holds the node, category, tags and directory for torrents that you send to Gardarr.
    </EmptyState>
    <ul v-if="data.presets.length > 0" class="list" aria-label="Presets">
      <li v-for="preset in data.presets" :key="preset.id">
        <button type="button" class="row" @click="edit(preset)">
          <span class="name wrap">{{ preset.name }}</span>
          <span class="wrap">{{ preset.node.name }} · {{ preset.category.name }}</span>
          <span class="muted wrap">{{ preset.tags.join(', ') }}</span>
          <span class="state">
            <StatusTag
              v-if="missing(preset).length > 0"
              :label="{ text: 'Out of date', tone: 'warn' }"
            />
            <span v-else class="muted">{{ typeOf(preset) }}</span>
          </span>
        </button>
      </li>
    </ul>
    <section class="section">
      <h2>Copy of the presets</h2>
      <p class="muted text">
        They are kept on the server and are not part of a backup of the plugins. The file holds no
        secret.
      </p>
      <div class="actions">
        <button type="button" class="button" :disabled="data.presets.length === 0" @click="save">
          Export
        </button>
        <label class="button" :class="{ off: !canChange }">
          Import…
          <input
            type="file"
            class="sr-only"
            accept="application/json,.json"
            :disabled="!canChange"
            @change="choose"
          />
        </label>
      </div>
    </section>
  </template>
  <p v-else-if="!error" class="muted">Asking the server…</p>

  <GardarrPreset
    v-if="edited !== undefined && data"
    :preset="edited ?? undefined"
    :options="options"
    :revision="data.revision"
    :is-read-only="!canChange"
    @close="dismiss"
    @saved="finish"
  />
  <ModalDialog v-if="imported" title="Import presets" :locked="isBusy" @close="dismiss">
    <p>
      This replaces all {{ imported.count }} presets with the {{ imported.names.length }} of the
      file.
    </p>
    <ul>
      <li v-for="(name, index) in imported.names" :key="index" class="wrap">{{ name }}</li>
    </ul>
    <ErrorNotice v-if="failure" :error="failure" :title="gardarrErrorTitle(failure.code)" />
    <template #actions>
      <button type="button" class="button" :disabled="isBusy" @click="dismiss">Cancel</button>
      <button
        type="button"
        class="button strong"
        :disabled="isBusy"
        @click="
          run(
            () => importPresets(imported?.presets ?? [], imported?.revision ?? ''),
            'The presets were imported.',
          )
        "
      >
        Replace
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.actions {
  display: flex;
  gap: var(--space-2);
}

.notices {
  display: grid;
  gap: var(--space-2);
  margin-bottom: var(--space-4);
}

.notices:empty {
  display: none;
}

.list {
  margin-bottom: var(--space-4);
}

.list > li {
  border-top: 1px solid var(--border);
}

.row {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) minmax(0, 1fr) 7rem;
  align-items: baseline;
  gap: 0 var(--space-3);
  width: 100%;
  min-height: 2.75rem;
  padding: var(--space-2);
  border: 0;
  background: none;
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
}

.row:hover {
  background: var(--surface-hover);
}

.row:focus-visible {
  outline-offset: -2px;
}

.name {
  font-size: var(--text-md);
  font-weight: 600;
}

.section .actions {
  margin-top: var(--space-2);
}

.button:focus-within {
  outline: 2px solid var(--strong);
  outline-offset: 2px;
}

.off {
  opacity: 0.5;
}

@media (width < 44rem) {
  .row {
    grid-template-columns: minmax(0, 1fr) auto;
    padding-inline: 0;
  }

  .state {
    grid-area: 1 / 2;
  }

  .state,
  .row > .muted {
    text-align: right;
  }
}
</style>
