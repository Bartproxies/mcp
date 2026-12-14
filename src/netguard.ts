// SSRF protection for proxy_fetch / check_proxy: only public unicast addresses may be
// reached (both the proxy itself and the target), checked AFTER DNS resolution, and the
// connection is pinned to the checked address so DNS can't be swapped in between.
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

const blocked = new BlockList();
// IPv4
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4');
// IPv6 (IPv4-mapped ::ffff:0:0/96 is handled in isPublicAddress: BlockList would match plain
// IPv4 addresses against it)
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return !blocked.check(ip, 'ipv4');
  if (fam === 6) {
    const lower = ip.toLowerCase();
    // IPv4-mapped (::ffff:a.b.c.d) is judged by its IPv4 part (and is blocked as a range anyway).
    if (/^::ffff:/.test(lower) || /^0{0,4}:0{0,4}:0{0,4}:0{0,4}:0{0,4}:ffff:/.test(lower)) return false;
    return !blocked.check(lower, 'ipv6');
  }
  return false;
}

export type Lookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export const systemLookup: Lookup = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

export interface AddressPolicy {
  /** Return true if the address may be connected to. */
  allow(ip: string): boolean;
}

export const publicOnly: AddressPolicy = { allow: isPublicAddress };

export class BlockedAddressError extends Error {
  code = 'blocked_address';
}

/**
 * Resolve a hostname and return one address to connect to. Refuses if ANY resolved
 * address is not allowed (a name that points at both public and private space is suspect).
 */
export async function resolveSafe(hostname: string, policy: AddressPolicy = publicOnly, lookup: Lookup = systemLookup): Promise<{ address: string; family: 4 | 6 }> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal')) {
    throw new BlockedAddressError(`Blocked: ${host} is a local/internal name`);
  }
  let addrs: Array<{ address: string; family: number }>;
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    try {
      addrs = await lookup(host);
    } catch (e) {
      throw new Error(`DNS lookup failed for ${host}: ${(e as Error).message}`);
    }
  }
  if (!addrs.length) throw new Error(`No addresses for ${host}`);
  for (const a of addrs) {
    if (!policy.allow(a.address)) throw new BlockedAddressError(`Blocked: ${host} resolves to a private, loopback, link-local or reserved address (${a.address})`);
  }
  const pick = addrs.find((a) => a.family === 4) || addrs[0];
  return { address: pick.address, family: pick.family === 6 ? 6 : 4 };
}

/** Ports a fetch may target: web ports and unprivileged ports, never mail/DB/admin ports. */
export function isAllowedPort(port: number): boolean {
  if (port === 80 || port === 443) return true;
  if (port < 1024) return false;
  return ![2375, 2376, 3306, 5432, 6379, 9200, 11211, 27017].includes(port);
}
