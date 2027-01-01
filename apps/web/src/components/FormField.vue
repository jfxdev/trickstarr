<script setup lang="ts">
import { useId } from 'vue';

const value = defineModel<string>({ required: true });
const { maxlength = 200 } = defineProps<{
  label: string;
  issue?: string | undefined;
  placeholder?: string;
  inputmode?: 'numeric';
  maxlength?: number;
}>();
const id = useId();
</script>

<template>
  <div class="field">
    <label :for="id">{{ label }}</label>
    <input
      :id="id"
      v-model="value"
      class="input"
      type="text"
      :maxlength="maxlength"
      autocomplete="off"
      :inputmode="inputmode"
      :placeholder="placeholder"
      :aria-invalid="issue !== undefined"
      :aria-describedby="issue ? `${id}-issue` : undefined"
    />
    <span v-if="issue" :id="`${id}-issue`" class="issue">{{ issue }}</span>
  </div>
</template>
