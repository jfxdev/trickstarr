import { lookup } from 'node:dns/promises';
import { connect, type Socket } from 'node:net';
import { isExactHostname } from '@trickstarr/sdk';
import { isPublicAddress } from './address-policy.js';
import { PolicyViolation } from './violation.js';

export const HTTPS_PORT = 443;

/** The operating system's resolver and sockets. Tests substitute both. */
export interface NetworkIo {
  lookup(host: string): Promise<readonly string[]>;
  connect(address: string, port: number): Socket;
}

export const systemNetworkIo: NetworkIo = Object.freeze({
  lookup: async (host: string) =>
    (await lookup(host, { all: true, order: 'verbatim' })).map((entry) => entry.address),
  connect: (address: string, port: number) => connect({ host: address, port }),
});

export interface Dialer {
  /** Where every connection goes. */
  readonly port: number;
  /** Opens a connection to that port of a declared host. */
  dial(host: string, allowedHosts: readonly string[], signal: AbortSignal): Promise<Socket>;
}

/** What a dialer may connect to, besides that the host has to be a declared one. */
export interface DestinationPolicy {
  readonly port: number;
  readonly acceptsHost: (host: string) => boolean;
  readonly acceptsAddress: (address: string) => boolean;
}

/**
 * For everything but a plugin registry that the operator has configured. The scraper has no other, so no
 * provider and no page can use what is opened for a registry.
 */
export const PUBLIC_DESTINATIONS: DestinationPolicy = Object.freeze({
  port: HTTPS_PORT,
  acceptsHost: isExactHostname,
  acceptsAddress: isPublicAddress,
});

/** Rejects as soon as the signal aborts, for work that cannot itself be cancelled. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

function opened(socket: Socket, signal: AbortSignal): Promise<Socket> {
  const connected = new Promise<Socket>((resolve, reject) => {
    socket.once('connect', () => {
      resolve(socket);
    });
    // Stays attached: a later error must never be left unhandled.
    socket.on('error', reject);
  });
  return abortable(connected, signal).catch((error: unknown) => {
    socket.destroy();
    throw error;
  });
}

/**
 * The only way out of the process. The name is resolved once, every answer is checked, and the
 * connection goes to a checked address, so a second lookup cannot redirect it (DNS rebinding).
 */
export function createDialer(
  io: NetworkIo,
  { port, acceptsHost, acceptsAddress }: DestinationPolicy = PUBLIC_DESTINATIONS,
): Dialer {
  return {
    port,
    dial: async (host, allowedHosts, signal) => {
      if (!allowedHosts.includes(host) || !acceptsHost(host)) {
        throw new PolicyViolation(`"${host}" is not an allowed host`);
      }
      const addresses = await abortable(io.lookup(host), signal);
      if (!addresses.every(acceptsAddress)) {
        throw new PolicyViolation(`"${host}" resolves to an address that is not allowed`);
      }
      let failure: unknown = new Error(`"${host}" has no address`);
      for (const address of addresses) {
        try {
          return await opened(io.connect(address, port), signal);
        } catch (error) {
          if (signal.aborted) throw error;
          failure = error;
        }
      }
      throw failure;
    },
  };
}
