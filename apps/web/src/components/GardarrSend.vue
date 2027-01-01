<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, useTemplateRef, watch } from 'vue';
import { ApiError } from '../api/client.js';
import type { Category } from '../api/endpoints.js';
import {
  checkTorrent,
  fetchOptions,
  fetchPresets,
  sendToGardarr,
  type SendOutcome,
} from '../api/gardarr.js';
import { formatDuration, UNKNOWN } from '../app/format.js';
import { CATEGORIES } from '../app/labels.js';
import { asApiError, useLoad } from '../app/load.js';
import {
  choicesOf,
  emptyChoices,
  groupFor,
  issuesOf,
  missingFrom,
  obviousOf,
  qualityConflict,
  readChoices,
  type Field,
} from '../gardarr/choices.js';
import { gardarrErrorTitle } from '../gardarr/errors.js';
import ErrorNotice from './ErrorNotice.vue';
import GardarrChoices from './GardarrChoices.vue';
import ModalDialog from './ModalDialog.vue';
import NoticeBox from './NoticeBox.vue';

export interface Sendable {
  readonly releaseId: string;
  /** That of v1. The server sends nothing else. */
  readonly infoHash: string;
  readonly name: string;
  readonly category: Category;
  readonly quality: unknown;
}

const { release } = defineProps<{ release: Sendable }>();
const emit = defineEmits<{ close: []; sent: [node: string] }>();
const id = useId();
const root = useTemplateRef('root');

const {
  data,
  error: loadError,
  reload,
} = useLoad(async (signal) => {
  const [options, { presets }] = await Promise.all([fetchOptions(signal), fetchPresets(signal)]);
  return { options, presets };
});
const groups = computed(() => groupFor(data.value?.presets ?? [], release.category));
const listed = computed(() =>
  [
    { text: CATEGORIES.find(({ value }) => value === release.category)?.text, of: 'fitting' },
    { text: 'Anything', of: 'general' },
    { text: 'Other kinds', of: 'others' },
  ].flatMap(({ text, of }) => {
    const presets = groups.value[of as keyof typeof groups.value];
    return presets.length === 0 ? [] : [{ text, presets }];
  }),
);

/** Empty for choices by hand. */
const presetId = ref('');
const choices = ref(emptyChoices());
const isOpen = ref(false);
const issues = shallowRef<Partial<Record<Field, string>>>({});
const preset = computed(() => data.value?.presets.find((item) => item.id === presetId.value));
watch(data, (now) => {
  presetId.value = obviousOf(groups.value)?.id ?? '';
  choices.value = emptyChoices(now?.options);
  isOpen.value = now?.presets.length === 0;
});
watch(preset, (now) => {
  issues.value = {};
  choices.value = now === undefined ? emptyChoices(data.value?.options) : choicesOf(now);
});
const sent = computed(() => readChoices(choices.value));
const node = computed(() =>
  data.value?.options.nodes.find((item) => item.id === sent.value.nodeId),
);
const category = computed(() =>
  data.value?.options.categories.find((item) => item.id === sent.value.categoryId),
);
const missing = computed(() =>
  preset.value && data.value ? missingFrom(preset.value, data.value.options) : [],
);
const conflict = computed(() =>
  preset.value === undefined ? undefined : qualityConflict(preset.value, release.quality),
);

const busy = ref<'send' | 'check'>();
const error = shallowRef<ApiError>();
const outcome = shallowRef<SendOutcome>();
/** Nobody knows, and it may still happen. A second attempt would be refused. */
const isPending = computed(
  () => outcome.value?.status === 'uncertain' && outcome.value.retryAfterMs > 0,
);
const isDone = computed(
  () => outcome.value !== undefined && ['sent', 'already-there'].includes(outcome.value.status),
);

/** The answer got lost, or the server remembers an attempt: both say nothing about the torrent. */
function uncertaintyOf({ status, code, retryAfterMs }: ApiError): SendOutcome | undefined {
  return status === 0 || code === 'UNEXPECTED_RESPONSE' || code === 'GARDARR_SEND_PENDING'
    ? { status: 'uncertain', retryAfterMs: retryAfterMs ?? 60_000 }
    : undefined;
}

async function run(what: 'send' | 'check', work: () => Promise<SendOutcome>): Promise<void> {
  if (busy.value !== undefined) return;
  busy.value = what;
  error.value = undefined;
  try {
    outcome.value = await work();
    if (outcome.value.status === 'sent') emit('sent', node.value?.name ?? 'Gardarr');
  } catch (reason) {
    const failure = asApiError(reason);
    const uncertain = what === 'send' ? uncertaintyOf(failure) : undefined;
    outcome.value = uncertain ?? (what === 'check' ? outcome.value : undefined);
    error.value = uncertain === undefined ? failure : undefined;
  }
  busy.value = undefined;
  await nextTick();
  root.value?.focus();
}

async function send(allowSecondCopy = false): Promise<void> {
  issues.value = issuesOf(choices.value);
  if (Object.keys(issues.value).length > 0) {
    isOpen.value = true;
    await nextTick();
    root.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    return;
  }
  const { releaseId, infoHash } = release;
  await run('send', () => sendToGardarr({ releaseId, infoHash, ...sent.value, allowSecondCopy }));
}
const check = () => run('check', () => checkTorrent(sent.value.nodeId, release.infoHash));

const toggle = (event: Event): void => {
  isOpen.value = (event.target as HTMLDetailsElement).open;
};
</script>

<template>
  <ModalDialog title="Send to Gardarr" :locked="busy === 'send'" @close="emit('close')">
    <div ref="root" class="send" tabindex="-1">
      <p class="wrap">
        <bdi>{{ release.name }}</bdi>
      </p>
      <ErrorNotice v-if="loadError" :error="loadError" :title="gardarrErrorTitle(loadError.code)">
        <button type="button" class="button" @click="reload">Try again</button>
      </ErrorNotice>
      <p v-else-if="!data" class="muted">Asking Gardarr…</p>
      <template v-else>
        <fieldset
          v-if="!outcome || outcome.status !== 'sent'"
          class="send"
          :disabled="busy !== undefined || outcome !== undefined"
        >
          <div v-if="data.presets.length > 0" class="field">
            <label :for="`${id}-preset`">Preset</label>
            <select :id="`${id}-preset`" v-model="presetId" class="input">
              <option value="">None, choose by hand</option>
              <optgroup v-for="group in listed" :key="group.text" :label="group.text">
                <option v-for="item in group.presets" :key="item.id" :value="item.id">
                  {{ item.name }}
                </option>
              </optgroup>
            </select>
          </div>
          <p v-else class="muted">
            There is no preset yet. <RouterLink to="/presets">Add one</RouterLink>, or choose by
            hand.
          </p>
          <NoticeBox v-if="missing.length > 0" tone="warn" title="The preset is out of date">
            Gardarr has no {{ missing.join(' and no ') }} any more. Choose another one.
          </NoticeBox>
          <NoticeBox v-if="conflict" tone="warn" title="Another quality">
            The preset says {{ conflict.preset }}, and the release says {{ conflict.release }}.
          </NoticeBox>
          <dl v-if="preset" class="facts">
            <dt>Node</dt>
            <dd class="wrap">
              {{ node?.name ?? UNKNOWN }}<span v-if="node?.active === false"> (away)</span>
            </dd>
            <dt>Category</dt>
            <dd class="wrap">{{ category?.name ?? UNKNOWN }}</dd>
            <dt>Tags</dt>
            <dd class="wrap">{{ sent.tags.join(', ') || UNKNOWN }}</dd>
            <dt>Directory</dt>
            <dd class="mono wrap">
              {{ sent.directory ?? category?.defaultDirectories[0] ?? 'chosen by Gardarr' }}
            </dd>
          </dl>
          <details :open="isOpen" @toggle="toggle">
            <summary>{{ preset ? 'Change for this torrent only' : 'Choices' }}</summary>
            <GardarrChoices
              v-model="choices"
              :options="data.options"
              :preset="preset"
              :issues="issues"
            />
          </details>
        </fieldset>
      </template>

      <template v-if="outcome">
        <template v-if="outcome.status === 'sent'">
          <NoticeBox tone="ok" :title="`${node?.name ?? 'Gardarr'} has the torrent`">
            {{ category?.name
            }}<template v-if="sent.tags.length > 0"> · {{ sent.tags.join(', ') }}</template>
          </NoticeBox>
          <NoticeBox
            v-if="outcome.missingTags.length > 0 || outcome.otherCategory"
            tone="warn"
            title="Not everything was applied"
          >
            <p v-if="outcome.missingTags.length > 0" class="wrap">
              Missing tags: {{ outcome.missingTags.join(', ') }}.
            </p>
            <p v-if="outcome.otherCategory">The torrent has another category.</p>
            Correct this in Gardarr. Sending it again would not change it.
          </NoticeBox>
        </template>
        <NoticeBox
          v-else-if="outcome.status === 'already-there'"
          :title="`${node?.name ?? 'Gardarr'} has this torrent already`"
        >
          Nothing was sent, and its category, tags and directory stay as they are.
        </NoticeBox>
        <NoticeBox
          v-else-if="outcome.status === 'needs-confirmation'"
          tone="warn"
          :title="
            outcome.foundOn.length > 0
              ? `Already on ${outcome.foundOn.join(' and ')}`
              : 'It may be on another node'
          "
        >
          <p v-if="outcome.unchecked.length > 0" class="wrap">
            Nobody can say whether {{ outcome.unchecked.join(' and ') }} has it or is about to get
            it.
          </p>
          Nothing was sent yet. A second copy on {{ node?.name }} downloads and takes space again.
        </NoticeBox>
        <NoticeBox v-else-if="isPending" tone="warn" title="Nobody knows yet whether it arrived">
          Gardarr did not confirm the torrent, which can still appear on {{ node?.name }}. Sending
          it again is possible in {{ formatDuration(outcome.retryAfterMs) }}.
        </NoticeBox>
        <NoticeBox v-else tone="warn" title="It has probably not arrived">
          {{ node?.name }} did not show the torrent. You can send it again; the server looks for it
          first.
        </NoticeBox>
      </template>
      <ErrorNotice v-if="error" :error="error" :title="gardarrErrorTitle(error.code)" />
    </div>
    <template #actions>
      <button type="button" class="button" :disabled="busy === 'send'" @click="emit('close')">
        {{ isDone || outcome?.status === 'uncertain' ? 'Close' : 'Cancel' }}
      </button>
      <button
        v-if="outcome && !isDone && outcome.status !== 'uncertain'"
        type="button"
        class="button strong"
        :disabled="busy !== undefined"
        @click="send(true)"
      >
        {{ busy ? 'Sending…' : 'Send a second copy' }}
      </button>
      <template v-else-if="outcome?.status === 'uncertain'">
        <button
          type="button"
          class="button"
          :class="{ strong: isPending }"
          :disabled="busy !== undefined"
          @click="check"
        >
          {{ busy === 'check' ? 'Asking Gardarr…' : 'Check again' }}
        </button>
        <button
          v-if="!isPending"
          type="button"
          class="button strong"
          :disabled="busy !== undefined"
          @click="send()"
        >
          Send again
        </button>
      </template>
      <button
        v-else-if="!isDone && data"
        type="button"
        class="button strong"
        :disabled="busy !== undefined"
        @click="send()"
      >
        {{ busy ? 'Sending…' : node ? `Send to ${node.name}` : 'Send' }}
      </button>
    </template>
  </ModalDialog>
</template>

<style scoped>
.send {
  display: grid;
  gap: var(--space-3);
}

.send:focus {
  outline: none;
}

.facts {
  font-size: var(--text-sm);
}

summary {
  margin-bottom: var(--space-2);
  color: var(--text-muted);
  font-size: var(--text-sm);
  cursor: pointer;
}
</style>
