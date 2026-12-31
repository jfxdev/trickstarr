import { readonly, ref } from 'vue';
import { fetchStatus } from '../api/endpoints.js';
import { onSignedOut } from './session.js';

const gardarr = ref(false);

/** Whether this server can send magnet links to Gardarr. */
export const hasGardarr = readonly(gardarr);

/** Asks once for each session. A server that is configured anew has ended the session before. */
export async function loadFeatures(): Promise<void> {
  try {
    gardarr.value = (await fetchStatus()).gardarr;
  } catch {
    // The page goes on without it. The overview says what is wrong with the server.
  }
}

onSignedOut(() => {
  gardarr.value = false;
});
