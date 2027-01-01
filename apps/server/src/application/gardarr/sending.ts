import type { Clock, Logger } from '@trickstarr/sdk';
import {
  GardarrError,
  isInfoHash,
  problemsOfChoices,
  type GardarrNode,
  type GardarrTorrent,
} from '../../domain/gardarr.js';
import type { ProviderIdentity } from '../execution/provider-executor.js';
import { sleep } from '../network/failure.js';
import type { ArtifactResolutionService } from '../resolution/resolution-service.js';
import type { ResolutionFailure } from '../resolution/result.js';
import { namesOf, requireMagnet, type SendableMagnet } from './magnet.js';
import type { Gardarr } from './ports.js';

/** What the operator has seen and chosen. There is no place for a magnet link. */
export interface SendRequest {
  readonly releaseId: string;
  /** Info hash of v1 that was shown. */
  readonly infoHash: string;
  readonly nodeId: string;
  readonly categoryId: string;
  readonly tags: readonly string[];
  readonly directory: string | null;
  /** The operator knows that another node has it, or could not be asked. */
  readonly allowSecondCopy: boolean;
}

export type SendOutcome =
  | {
      readonly status: 'sent';
      /** What Gardarr did not apply. Sending again would not change that. */
      readonly missingTags: readonly string[];
      readonly otherCategory: boolean;
    }
  /** It was there before. Nothing of it was changed. */
  | { readonly status: 'already-there' }
  | {
      readonly status: 'needs-confirmation';
      /** Names of nodes. */
      readonly foundOn: readonly string[];
      readonly unchecked: readonly string[];
    }
  /** It may be there, or may appear later. */
  | { readonly status: 'uncertain'; readonly retryAfterMs: number };

export type SendResult =
  | { readonly ok: true; readonly outcome: SendOutcome }
  /** The source did not deliver the release again. */
  | {
      readonly ok: false;
      readonly failure: ResolutionFailure;
      readonly provider?: ProviderIdentity;
    };

export interface GardarrSending {
  /** Resolves the release again and sends its magnet link once. Goes on if the caller leaves. */
  send(request: SendRequest): Promise<SendResult>;
  /** Asks once more about a torrent whose fate is not known. */
  check(nodeId: string, infoHash: string): Promise<SendOutcome>;
  /** Refuses what is new, and gives what is running some time. */
  close(graceMs: number): Promise<void>;
}

export interface GardarrSendingOptions {
  readonly gardarr: Gardarr;
  readonly resolution: Pick<ArtifactResolutionService, 'resolve'>;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Waits before each time that Gardarr is asked about a torrent it did not confirm. */
  readonly confirmAfterMs?: readonly number[];
}

const RESOLVE_TIMEOUT_MS = 60_000;
/** Gardarr ends an answer after that time, and may still add the torrent. */
export const SETTLE_MS = 60_000;
/** How long an attempt is remembered. */
const REMEMBER_MS = 60 * 60_000;
const MAX_REMEMBERED = 100;
const MAX_WAITING = 4;
const CONFIRM_AFTER_MS = [0, 2000, 4000] as const;

interface Attempt {
  readonly startedAt: number;
  readonly category: string;
  readonly tags: readonly string[];
  readonly names: readonly string[];
}

const keyOf = (nodeId: string, infoHash: string): string => `${nodeId}:${infoHash}`;

export function createGardarrSending(options: GardarrSendingOptions): GardarrSending {
  const { gardarr, resolution, clock, logger, confirmAfterMs = CONFIRM_AFTER_MS } = options;
  /** Attempts that nobody could confirm. */
  const uncertain = new Map<string, Attempt>();
  /** All names of torrents by their v1 hash, for a check after a lost answer and for a later link with fewer hashes. */
  const aliases = new Map<string, readonly string[]>();
  const flights = new Map<string, Promise<SendResult>>();
  const closing = new AbortController();
  let waiting = 0;
  let last: Promise<unknown> = Promise.resolve();

  function assertOpen(): void {
    if (closing.signal.aborted) throw new GardarrError('GARDARR_BUSY', 'The server is stopping');
  }

  /** One at a time, for all nodes, so that two requests cannot miss each other's torrent. */
  async function inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (waiting >= MAX_WAITING) {
      throw new GardarrError('GARDARR_BUSY', 'Too many torrents are waiting', {
        retryAfterMs: 5000,
      });
    }
    waiting += 1;
    const run = last.then(() => {
      assertOpen();
      return work();
    });
    last = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      waiting -= 1;
    }
  }

  function remember(key: string, attempt: Attempt): void {
    uncertain.delete(key);
    for (const [known, { startedAt }] of uncertain) {
      if (uncertain.size < MAX_REMEMBERED && clock.now() - startedAt < REMEMBER_MS) break;
      uncertain.delete(known);
    }
    uncertain.set(key, attempt);
  }

  /** With those of an earlier link, because another source may leave out the v2 hash. */
  function knownNames(infoHash: string, current: readonly string[]): readonly string[] {
    const names = [...new Set([...current, ...(aliases.get(infoHash) ?? [])])];
    aliases.delete(infoHash);
    const [oldest] = aliases.keys();
    if (oldest !== undefined && aliases.size >= MAX_REMEMBERED) aliases.delete(oldest);
    aliases.set(infoHash, names);
    return names;
  }

  const settlesIn = (attempt: Attempt | undefined): number =>
    attempt === undefined ? 0 : Math.max(0, attempt.startedAt + SETTLE_MS - clock.now());

  async function locate(
    nodeId: string,
    names: readonly string[],
  ): Promise<GardarrTorrent | undefined> {
    for (const name of names) {
      const found = await gardarr.find(nodeId, name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  const asSent = (
    { category, tags }: Pick<Attempt, 'category' | 'tags'>,
    torrent: GardarrTorrent,
  ): SendOutcome => ({
    status: 'sent',
    missingTags: tags.filter((tag) => !torrent.tags.includes(tag)),
    otherCategory: torrent.category !== category,
  });

  /** Looks a few times for what Gardarr did not confirm. A failure proves nothing. */
  async function confirm(key: string, nodeId: string, attempt: Attempt): Promise<SendOutcome> {
    for (const wait of confirmAfterMs) {
      try {
        if (wait > 0) await sleep(wait, closing.signal);
        const found = await locate(nodeId, attempt.names);
        if (found === undefined) continue;
        uncertain.delete(key);
        return asSent(attempt, found);
      } catch {
        if (closing.signal.aborted) break;
      }
    }
    return { status: 'uncertain', retryAfterMs: settlesIn(attempt) };
  }

  async function nodeOf(nodeId: string): Promise<readonly [GardarrNode, readonly GardarrNode[]]> {
    const nodes = await gardarr.nodes();
    const node = nodes.find(({ id }) => id === nodeId);
    if (node === undefined) {
      throw new GardarrError('GARDARR_NODE_UNKNOWN', 'Gardarr does not have this node any more');
    }
    if (!node.active) {
      throw new GardarrError('GARDARR_NODE_INACTIVE', 'Gardarr cannot reach this node now');
    }
    return [node, nodes.filter((other) => other !== node)];
  }

  /** Where else it is, and where nobody can say so: the node does not answer, or an attempt may still take effect. */
  async function elsewhere(
    others: readonly GardarrNode[],
    infoHash: string,
    names: readonly string[],
  ) {
    const answers = await Promise.all(
      others.map(async ({ id, name, active }) => {
        if (!active) return { name, found: undefined };
        try {
          if ((await locate(id, names)) !== undefined) return { name, found: true };
          const isPending = settlesIn(uncertain.get(keyOf(id, infoHash))) > 0;
          return { name, found: isPending ? undefined : false };
        } catch {
          return { name, found: undefined };
        }
      }),
    );
    const namesWhere = (wanted: boolean | undefined) =>
      answers.filter(({ found }) => found === wanted).map(({ name }) => name);
    return { foundOn: namesWhere(true), unchecked: namesWhere(undefined) };
  }

  async function deliver(request: SendRequest, magnet: SendableMagnet): Promise<SendOutcome> {
    const { nodeId, categoryId, tags, directory, allowSecondCopy } = request;
    const { uri, infoHash, infoHashes } = magnet;
    const key = keyOf(nodeId, infoHash);
    const earlier = uncertain.get(key);
    const retryAfterMs = settlesIn(earlier);
    if (retryAfterMs > 0) {
      throw new GardarrError(
        'GARDARR_SEND_PENDING',
        'An earlier attempt may still take effect. Check it first',
        { retryAfterMs },
      );
    }

    const [, others] = await nodeOf(nodeId);
    const category = (await gardarr.categories()).find(({ id }) => id === categoryId);
    if (category === undefined) {
      // Gardarr does not check it, and qBittorrent would make a new one.
      throw new GardarrError(
        'GARDARR_CATEGORY_UNKNOWN',
        'Gardarr does not have this category any more',
      );
    }
    const names = knownNames(infoHash, namesOf(infoHashes));
    const present = await locate(nodeId, names);
    if (present !== undefined) {
      uncertain.delete(key);
      return earlier === undefined ? { status: 'already-there' } : asSent(earlier, present);
    }
    if (!allowSecondCopy) {
      const { foundOn, unchecked } = await elsewhere(others, infoHash, names);
      if (foundOn.length + unchecked.length > 0) {
        return { status: 'needs-confirmation', foundOn, unchecked };
      }
    }

    const attempt = { startedAt: clock.now(), category: category.name, tags, names };
    // Before it is sent, so that nothing can get lost in between.
    remember(key, attempt);
    let addition: Awaited<ReturnType<Gardarr['add']>>;
    try {
      addition = await gardarr.add(nodeId, {
        ...{ magnet: uri, infoHash, category: category.name, tags, directory },
      });
    } catch (error) {
      // An error is a refusal, so nothing was added.
      uncertain.delete(key);
      throw error;
    }
    if (addition.status === 'unknown') return confirm(key, nodeId, attempt);
    uncertain.delete(key);
    return addition.status === 'known'
      ? { status: 'already-there' }
      : asSent(attempt, addition.torrent);
  }

  async function run(request: SendRequest): Promise<SendResult> {
    const resolved = await resolution.resolve(request.releaseId, {
      signal: AbortSignal.any([closing.signal, AbortSignal.timeout(RESOLVE_TIMEOUT_MS)]),
    });
    if (!resolved.ok) {
      const { error: failure, provider } = resolved;
      return { ok: false, failure, ...(provider === undefined ? {} : { provider }) };
    }
    const { artifact } = resolved.value;
    const magnet = requireMagnet(
      artifact.type === 'magnet' ? artifact.uri : undefined,
      request.infoHash,
    );
    const outcome = await inTurn(() => deliver(request, magnet));
    logger.info('a torrent was handed to Gardarr', { outcome: outcome.status });
    return { ok: true, outcome };
  }

  return Object.freeze<GardarrSending>({
    async send(request) {
      assertOpen();
      const fields = [
        ...problemsOfChoices(request),
        ...(isInfoHash(request.infoHash) ? [] : ['infoHash']),
      ];
      if (fields.length > 0) {
        throw new GardarrError('CHOICES_INVALID', 'Not all choices are valid', { fields });
      }
      // A second click gets the result of the first.
      const key = JSON.stringify([
        ...[request.releaseId, request.infoHash, request.nodeId, request.categoryId],
        ...[request.tags, request.directory, request.allowSecondCopy],
      ]);
      const running =
        flights.get(key) ??
        run(request).finally(() => {
          flights.delete(key);
        });
      flights.set(key, running);
      return running;
    },

    async check(nodeId, infoHash) {
      if (!isInfoHash(infoHash)) {
        throw new GardarrError('CHOICES_INVALID', 'Not all choices are valid', {
          fields: ['infoHash'],
        });
      }
      return inTurn(async () => {
        const key = keyOf(nodeId, infoHash);
        const attempt = uncertain.get(key);
        await nodeOf(nodeId);
        const found = await locate(nodeId, attempt?.names ?? aliases.get(infoHash) ?? [infoHash]);
        if (found === undefined) return { status: 'uncertain', retryAfterMs: settlesIn(attempt) };
        uncertain.delete(key);
        return attempt === undefined ? { status: 'already-there' } : asSent(attempt, found);
      });
    },

    async close(graceMs) {
      const grace = new AbortController();
      const running = Promise.allSettled([last, ...flights.values()]);
      closing.abort(new DOMException('The server is stopping', 'AbortError'));
      await Promise.race([running, sleep(graceMs, grace.signal).catch(() => undefined)]);
      grace.abort();
      gardarr.close();
      await running;
    },
  });
}
