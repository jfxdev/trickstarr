<script setup lang="ts">
import { nextTick, reactive, ref, shallowRef, useId, useTemplateRef } from 'vue';
import type { ApiError } from '../api/client.js';
import type { Category } from '../api/endpoints.js';
import {
  createPreset,
  removePreset,
  updatePreset,
  type Options,
  type Preset,
  type Presets,
} from '../api/gardarr.js';
import { CATEGORIES } from '../app/labels.js';
import { asApiError } from '../app/load.js';
import {
  choicesOf,
  emptyChoices,
  issuesOf,
  readChoices,
  type Choices,
  type Field,
} from '../gardarr/choices.js';
import { gardarrErrorTitle } from '../gardarr/errors.js';
import ErrorNotice from './ErrorNotice.vue';
import FormField from './FormField.vue';
import GardarrChoices from './GardarrChoices.vue';
import ModalDialog from './ModalDialog.vue';

const { preset, options, revision } = defineProps<{
  /** Absent for a new one. */
  preset?: Preset | undefined;
  options: Options | undefined;
  revision: string;
  isReadOnly: boolean;
}>();
const emit = defineEmits<{ close: []; saved: [Presets, string] }>();
/** The state that the form was filled from. A later one could hide what somebody else has changed. */
const seen = revision;

const id = useId();
const form = useTemplateRef('form');
/** A copy becomes a preset of its own when it is saved. */
const isCopy = ref(false);
const isLeaving = ref(false);
const isBusy = ref(false);
const error = shallowRef<ApiError>();
const issues = shallowRef<Partial<Record<Field, string>>>({});
const state = reactive<{ name: string; mediaType: Category | ''; choices: Choices }>({
  name: preset?.name ?? '',
  mediaType: preset?.mediaType ?? '',
  choices: preset === undefined ? emptyChoices(options) : choicesOf(preset),
});

async function run(work: () => Promise<Presets>, done: string): Promise<void> {
  isBusy.value = true;
  error.value = undefined;
  try {
    emit('saved', await work(), done);
  } catch (reason) {
    error.value = asApiError(reason);
  }
  isBusy.value = false;
}

async function save(): Promise<void> {
  if (isBusy.value) return;
  const name = state.name.trim();
  issues.value = { ...(name === '' ? { name: 'Required' } : {}), ...issuesOf(state.choices) };
  if (Object.keys(issues.value).length > 0) {
    await nextTick();
    form.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    return;
  }
  const draft = {
    name,
    mediaType: state.mediaType === '' ? null : state.mediaType,
    ...readChoices(state.choices),
  };
  await run(
    () =>
      preset === undefined || isCopy.value
        ? createPreset(draft, seen)
        : updatePreset(preset.id, draft, seen),
    `${name} was saved.`,
  );
}

function copy(): void {
  isCopy.value = true;
  state.name = `${state.name.trim().slice(0, 50)} copy`;
}
</script>

<template>
  <ModalDialog
    :title="preset && !isCopy ? 'Edit preset' : 'New preset'"
    :locked="isBusy"
    @close="emit('close')"
  >
    <form :id="`${id}-form`" ref="form" novalidate @submit.prevent="save">
      <fieldset class="fields" :disabled="isReadOnly || isBusy">
        <FormField v-model="state.name" label="Name" :maxlength="60" :issue="issues.name" />
        <div class="field">
          <label :for="`${id}-type`">Offered first for</label>
          <select :id="`${id}-type`" v-model="state.mediaType" class="input">
            <option value="">Anything</option>
            <option v-for="{ value, text } in CATEGORIES" :key="value" :value="value">
              {{ text }}
            </option>
          </select>
        </div>
        <GardarrChoices
          v-model="state.choices"
          class="wide"
          :options="options"
          :preset="preset"
          :issues="issues"
        />
      </fieldset>
    </form>
    <p v-if="isLeaving && preset" role="alert">
      <strong class="wrap">Delete {{ preset.name }}?</strong> Torrents that were sent with it stay
      as they are.
    </p>
    <ErrorNotice v-if="error" :error="error" :title="gardarrErrorTitle(error.code)" />
    <template #actions>
      <template v-if="isLeaving && preset">
        <button type="button" class="button" :disabled="isBusy" @click="isLeaving = false">
          Keep it
        </button>
        <button
          type="button"
          class="button strong"
          :disabled="isBusy"
          @click="run(() => removePreset(preset.id, seen), `${preset.name} was deleted.`)"
        >
          Delete
        </button>
      </template>
      <template v-else>
        <template v-if="preset && !isCopy && !isReadOnly">
          <button type="button" class="button" :disabled="isBusy" @click="isLeaving = true">
            Delete…
          </button>
          <button type="button" class="button" :disabled="isBusy" @click="copy">Duplicate</button>
        </template>
        <button type="button" class="button" :disabled="isBusy" @click="emit('close')">
          {{ isReadOnly ? 'Close' : 'Cancel' }}
        </button>
        <button
          v-if="!isReadOnly"
          type="submit"
          class="button strong"
          :form="`${id}-form`"
          :disabled="isBusy"
        >
          {{ isBusy ? 'Saving…' : 'Save' }}
        </button>
      </template>
    </template>
  </ModalDialog>
</template>

<style scoped>
.fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
  gap: var(--space-3);
}

.wide {
  grid-column: 1 / -1;
}
</style>
