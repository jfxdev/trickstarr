import type { GardarrCategory, GardarrNode } from '../../domain/gardarr.js';

/**
 * Everything that Trickstarr can do with Gardarr. There is no way to change or remove what is there, and none to send a
 * request of one's own (ADR 041).
 */
export interface Gardarr {
  nodes(): Promise<readonly GardarrNode[]>;
  categories(): Promise<readonly GardarrCategory[]>;
  /** Expensive: Gardarr reads every torrent of every node for it. */
  tags(): Promise<readonly string[]>;
  /** Ends what is running. */
  close(): void;
}
