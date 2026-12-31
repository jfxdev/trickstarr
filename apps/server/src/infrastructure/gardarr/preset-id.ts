import { randomUUID } from 'node:crypto';

export const newPresetId = (): string => randomUUID();
