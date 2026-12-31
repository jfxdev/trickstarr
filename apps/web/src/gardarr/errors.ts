/** Headings for what only the pages about Gardarr can meet. The others are in `app/labels.ts`. */
const ERRORS: Readonly<Record<string, string>> = {
  GARDARR_UNAVAILABLE: 'Gardarr cannot be reached',
  GARDARR_TOKEN_REFUSED: 'Gardarr refuses the token',
  GARDARR_RATE_LIMITED: 'Gardarr wants to be left alone',
  GARDARR_ANSWER_INVALID: 'Gardarr gave an answer that makes no sense',
  GARDARR_REJECTED: 'Gardarr has refused the torrent',
  GARDARR_BUSY: 'Too much is going on',
  GARDARR_NODE_UNKNOWN: 'The node is gone',
  GARDARR_NODE_INACTIVE: 'The node is away',
  GARDARR_CATEGORY_UNKNOWN: 'The category is gone',
  CHOICES_INVALID: 'Not everything is valid',
  ARTIFACT_NOT_MAGNET: 'The source gave no magnet link',
  MAGNET_UNSUPPORTED: 'This magnet link cannot be sent',
  ARTIFACT_CHANGED: 'The source leads to another torrent now',
  PRESET_INVALID: 'The preset is not valid',
  PRESET_UNKNOWN: 'The preset is gone',
  PRESET_NAME_TAKEN: 'The name is taken',
  PRESET_LIMIT_REACHED: 'There is no room for more presets',
  PRESETS_CHANGED: 'Somebody else has changed the presets',
  PRESETS_UNREADABLE: 'The presets cannot be read',
  PRESETS_READ_ONLY: 'The presets cannot be changed',
};
export const gardarrErrorTitle = (code: string): string | undefined => ERRORS[code];
