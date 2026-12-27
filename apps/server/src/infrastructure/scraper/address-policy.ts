import { BlockList, isIP } from 'node:net';

// Special-purpose IPv4 ranges (RFC 6890 and successors), including the cloud metadata services.
const BLOCKED_IPV4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
  // Azure's platform address is public on paper but answers only from inside a machine.
  ['168.63.129.16', 32],
];

// Parts of the global unicast block that do not lead to an ordinary public host.
const BLOCKED_IPV6: readonly (readonly [string, number])[] = [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
];

const blocked = new BlockList();
for (const [network, prefix] of BLOCKED_IPV4) blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of BLOCKED_IPV6) blocked.addSubnet(network, prefix, 'ipv6');

// Loopback, link-local, unique local, mapped and translated addresses all fall outside this.
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

// Where a private service can be. Loopback and link-local addresses are missing on purpose.
const PRIVATE_IPV4: readonly (readonly [string, number])[] = [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
];
// Cloud metadata services inside of these ranges: Alibaba, and AWS and Google with IPv6.
const METADATA_IPV4: readonly (readonly [string, number])[] = [['100.100.100.200', 32]];
const METADATA_IPV6: readonly (readonly [string, number])[] = [
  ['fd00:ec2::', 32],
  ['fd20:ce::', 32],
];
/** The widest networks that can be opened: what one site or one network of containers uses. */
const MIN_PREFIX = { ipv4: 24, ipv6: 64 } as const;

type Family = keyof typeof MIN_PREFIX;

// One list for each family, because a list with both also matches IPv4 addresses that are mapped to IPv6.
function listOf(family: Family, networks: readonly (readonly [string, number])[]): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of networks) list.addSubnet(network, prefix, family);
  return list;
}
const PRIVATE = {
  ipv4: listOf('ipv4', PRIVATE_IPV4),
  ipv6: listOf('ipv6', [['fc00::', 7]]),
};
const METADATA = {
  ipv4: listOf('ipv4', METADATA_IPV4),
  ipv6: listOf('ipv6', METADATA_IPV6),
};

function familyOf(address: string): Family | undefined {
  switch (isIP(address)) {
    case 4:
      return 'ipv4';
    case 6:
      return 'ipv6';
    default:
      return undefined;
  }
}

/** Whether somebody may be allowed to reach it. Never true for loopback, link-local and metadata. */
function isPrivateAddress(address: string): boolean {
  const family = familyOf(address);
  return (
    family !== undefined &&
    PRIVATE[family].check(address, family) &&
    !METADATA[family].check(address, family)
  );
}

interface PrivateNetwork {
  readonly family: Family;
  readonly network: string;
  readonly prefix: number;
}

function parsePrivateNetwork(text: string): PrivateNetwork | undefined {
  const [, network = '', digits] = /^([0-9a-f:.]+)(?:\/(\d{1,3}))?$/i.exec(text) ?? [];
  const family = familyOf(network);
  if (family === undefined || !isPrivateAddress(network)) return undefined;
  const longest = family === 'ipv4' ? 32 : 128;
  const prefix = digits === undefined ? longest : Number(digits);
  return prefix >= MIN_PREFIX[family] && prefix <= longest
    ? { family, network, prefix }
    : undefined;
}

/** Whether a text is one private address, or a private network that is not too wide to be opened. */
export const isPrivateNetwork = (text: string): boolean => parsePrivateNetwork(text) !== undefined;

/**
 * The policy for one destination of the operator: public addresses, and private ones in the given networks.
 * What is never allowed is checked again for every address, whatever the networks contain.
 */
export function allowingPrivate(networks: readonly string[]): (address: string) => boolean {
  const opened = { ipv4: new BlockList(), ipv6: new BlockList() };
  for (const text of networks) {
    const parsed = parsePrivateNetwork(text);
    if (parsed === undefined) throw new Error('not a private network');
    opened[parsed.family].addSubnet(parsed.network, parsed.prefix, parsed.family);
  }
  return (address) => {
    if (isPublicAddress(address)) return true;
    const family = familyOf(address);
    return (
      family !== undefined && isPrivateAddress(address) && opened[family].check(address, family)
    );
  };
}

/** True only for an address on the public internet. Anything unrecognized is refused. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blocked.check(address, 'ipv4');
    case 6:
      return globalUnicast.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
    default:
      return false;
  }
}
