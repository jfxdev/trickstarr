<script setup lang="ts">
import { computed } from 'vue';
import type { Manifest } from '../api/plugins.js';
import { CATEGORIES } from '../app/labels.js';
import StatusTag from './StatusTag.vue';

const { manifest } = defineProps<{ manifest: Manifest }>();
const categories = CATEGORIES.filter(({ value }) => manifest.categories.includes(value))
  .map(({ text }) => text)
  .join(', ');
const deprecationText = computed(() => {
  const d = manifest.deprecation;
  if (!d) return undefined;
  return `Since ${d.since}. ${d.message}${d.removalDate ? ` Support ends on ${d.removalDate}.` : ''}${d.replacementId ? ` Replaced by ${d.replacementId}.` : ''}`;
});
const extras = computed(() => {
  const rows: { label: string; text: string }[] = [];
  if (manifest.redirectHops?.length) {
    rows.push({
      label: 'Redirect hops',
      text: manifest.redirectHops
        .map(
          ({ source, via, destination, pathPrefix }) =>
            `${source} → ${via}${pathPrefix ?? ''} → ${destination}`,
        )
        .join(', '),
    });
  }
  if (manifest.browserScripts?.length) {
    rows.push({
      label: 'External scripts',
      text: manifest.browserScripts
        .map(({ pageHost, host, path }) => `${pageHost} → ${host}${path}`)
        .join(', '),
    });
  }
  if (manifest.adHosts?.length) {
    rows.push({
      label: 'Ad hosts',
      text: manifest.adHosts
        .map(
          ({ pageHost, suffix, host }) =>
            `${pageHost} → ${suffix ? `${suffix}, *.${suffix}` : (host ?? '')}`,
        )
        .join(', '),
    });
  }
  return rows;
});
</script>

<template>
  <dl class="facts">
    <dt>Plugin</dt>
    <dd class="mono wrap">{{ manifest.id }} {{ manifest.version }}</dd>
    <dt>Needs SDK</dt>
    <dd>
      <span class="mono">{{ manifest.sdk }}</span>
      <!-- The server shows no plugin that does not fit. It answers with an error instead. -->
      <StatusTag class="fit" :label="{ text: 'Fits this server', tone: 'ok' }" />
    </dd>
    <dt>Finds</dt>
    <dd>{{ categories }}</dd>
    <dt>Declares hosts</dt>
    <dd class="mono wrap">{{ manifest.allowedHosts.join(', ') }}</dd>
    <template v-for="{ label, text } in extras" :key="label">
      <dt>{{ label }}</dt>
      <dd class="mono wrap">{{ text }}</dd>
    </template>
    <dt>Uses</dt>
    <dd>{{ manifest.transports.join(', ') }}</dd>
    <dt>Maintainers</dt>
    <dd class="wrap">
      <bdi v-for="{ name, contact } in manifest.maintainers" :key="name" class="maintainer">
        {{ contact ? `${name} (${contact})` : name }}
      </bdi>
      <span class="muted">As stated by the plugin</span>
    </dd>
    <template v-if="deprecationText">
      <dt>Deprecated</dt>
      <dd class="wrap">{{ deprecationText }}</dd>
    </template>
    <slot />
  </dl>
</template>

<style scoped>
.facts {
  font-size: var(--text-sm);
}

.fit {
  margin-left: var(--space-2);
}

.maintainer {
  display: block;
}
</style>
