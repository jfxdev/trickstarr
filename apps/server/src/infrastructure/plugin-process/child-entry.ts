import { fileURLToPath } from 'node:url';

/** What the process of a plugin runs. A file of its own, because the tests put a bundle of the sources in its place. */
export const CHILD_ENTRY = fileURLToPath(new URL('./child-main.js', import.meta.url));
