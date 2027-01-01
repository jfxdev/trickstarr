<script setup lang="ts">
import { computed, shallowRef, useId } from 'vue';
import type { ApiError } from '../api/client.js';
import { fetchTags, type Options, type Preset } from '../api/gardarr.js';
import { asApiError } from '../app/load.js';
import { offer, tagsOf, textOf, type Choices, type Field } from '../gardarr/choices.js';
import { gardarrErrorTitle } from '../gardarr/errors.js';
import ErrorNotice from './ErrorNotice.vue';
import FormField from './FormField.vue';

const { options, preset, issues } = defineProps<{
  /** Absent if Gardarr cannot be asked. */
  options: Options | undefined;
  /** What it refers to stays on offer. */
  preset?: Preset | undefined;
  issues: Partial<Record<Field, string>>;
}>();
const choices = defineModel<Choices>({ required: true });
const id = useId();

const set = (more: Partial<Choices>): void => {
  choices.value = { ...choices.value, ...more };
};
/** Fills in what the category suggests, where nothing was chosen yet. */
function choose(field: 'nodeId' | 'categoryId', value: string): void {
  const chosen = field === 'categoryId' && options?.categories.find(({ id }) => id === value);
  const { nodeId, tags } = choices.value;
  const preferred = chosen ? chosen.preferredNodeId : null;
  const isKnown = options?.nodes.some(({ id }) => id === preferred) === true;
  set({
    ...(nodeId === '' && preferred !== null && isKnown ? { nodeId: preferred } : {}),
    ...(tags.trim() === '' && chosen ? { tags: textOf(chosen.defaultTags) } : {}),
    [field]: value,
  });
}
const selects = computed(
  () =>
    [
      { field: 'nodeId', label: 'Node', items: offer(options?.nodes, preset?.node) },
      {
        field: 'categoryId',
        label: 'Category',
        items: offer(options?.categories, preset?.category),
      },
    ] as const,
);
const category = computed(() =>
  options?.categories.find((item) => item.id === choices.value.categoryId),
);

const known = shallowRef<readonly string[]>();
const isAsking = shallowRef(false);
const error = shallowRef<ApiError>();
const unused = (tags: readonly string[] = []) => {
  const present = tagsOf(choices.value.tags);
  return tags.filter((tag) => !present.includes(tag));
};
const suggested = computed(() => unused(category.value?.defaultTags));
const others = computed(() => unused(known.value).filter((tag) => !suggested.value.includes(tag)));
const add = (tag: string): void => {
  set({ tags: textOf([...tagsOf(choices.value.tags), tag]) });
};

async function showTags(): Promise<void> {
  isAsking.value = true;
  error.value = undefined;
  try {
    known.value = await fetchTags();
  } catch (reason) {
    error.value = asApiError(reason);
  }
  isAsking.value = false;
}
</script>

<template>
  <div class="choices">
    <div v-for="{ field, label, items } in selects" :key="field" class="field">
      <label :for="`${id}-${field}`">{{ label }}</label>
      <select
        :id="`${id}-${field}`"
        class="input"
        :value="choices[field]"
        :aria-invalid="issues[field] !== undefined"
        :aria-describedby="issues[field] ? `${id}-${field}-issue` : undefined"
        @change="choose(field, ($event.target as HTMLSelectElement).value)"
      >
        <option value="" disabled>Choose one</option>
        <option v-for="item in items" :key="item.id" :value="item.id">
          {{ item.name }}{{ item.note ? ` (${item.note})` : '' }}
        </option>
      </select>
      <span v-if="issues[field]" :id="`${id}-${field}-issue`" class="issue">
        {{ issues[field] }}
      </span>
    </div>
    <div class="wide tags">
      <FormField
        :model-value="choices.tags"
        label="Tags, separated by commas"
        :maxlength="1400"
        :issue="issues.tags"
        @update:model-value="set({ tags: $event })"
      />
      <p v-if="suggested.length > 0" class="offer">
        <span class="muted">The category also suggests</span>
        <button v-for="tag in suggested" :key="tag" type="button" class="button" @click="add(tag)">
          + {{ tag }}
        </button>
      </p>
      <p v-if="known" class="offer" role="status">
        <span class="muted">{{
          others.length > 0 ? 'In Gardarr' : 'Gardarr has no other tags.'
        }}</span>
        <button v-for="tag in others" :key="tag" type="button" class="button" @click="add(tag)">
          + {{ tag }}
        </button>
      </p>
      <p v-else>
        <button type="button" class="button" :disabled="isAsking" @click="showTags">
          {{ isAsking ? 'Asking Gardarr…' : 'Show the tags of Gardarr' }}
        </button>
      </p>
      <ErrorNotice v-if="error" :error="error" :title="gardarrErrorTitle(error.code)" />
    </div>
    <div class="wide">
      <FormField
        :model-value="choices.directory"
        label="Directory, or empty for that of the category"
        :placeholder="category?.defaultDirectories[0] ?? ''"
        :maxlength="512"
        :issue="issues.directory"
        @update:model-value="set({ directory: $event })"
      />
    </div>
  </div>
</template>

<style scoped>
.choices {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
  gap: var(--space-3);
}

.wide {
  grid-column: 1 / -1;
}

.tags {
  display: grid;
  gap: var(--space-2);
  font-size: var(--text-sm);
}

.offer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1) var(--space-2);
  max-height: 9rem;
  overflow-y: auto;
}
</style>
