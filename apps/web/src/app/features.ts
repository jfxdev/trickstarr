import { readonly, ref } from 'vue';
import { fetchStatus } from '../api/endpoints.js';
import { onSignedOut } from './session.js';

/** `undefined` until the server has said so. */
const gardarr = ref<boolean>();
let asking: Promise<void> | undefined;

/** Whether this server can send magnet links to Gardarr. */
export const hasGardarr = readonly(gardarr);

async function ask(): Promise<void> {
  try {
    gardarr.value = (await fetchStatus()).gardarr;
  } catch {
    // The page goes on without it, and the next one asks again. The overview says what is wrong with the server.
  }
  asking = undefined;
}

/** Asks until there is an answer, once for each session. A server that is configured anew has ended the session before. */
export async function loadFeatures(): Promise<void> {
  if (gardarr.value !== undefined) return;
  asking ??= ask();
  await asking;
}

export function forgetFeatures(): void {
  gardarr.value = undefined;
}
onSignedOut(forgetFeatures);
