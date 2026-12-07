import dns from 'node:dns/promises';
import net from 'node:net';

export interface SsrfLookupEntry {
  address: string;
  family: number;
}

export type SsrfLookupFn = (hostname: string) => Promise<SsrfLookupEntry[]>;

const defaultLookup: SsrfLookupFn = async (hostname: string) => {
  const res = await dns.lookup(hostname, { all: true });
  return res.map((r) => ({ address: r.address, family: r.family }));
};

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    acc = (acc << 8) | n;
  }
  return acc >>> 0;
}

function isBlockedIpv4Int(n: number): boolean {
  const ranges: Array<[number, number]> = [
    [0x00000000, 0x00ffffff], // 0.0.0.0/8
    [0x0a000000, 0x0affffff], // 10.0.0.0/8
    [0x64400000, 0x647fffff], // 100.64.0.0/10 CGNAT
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8 loopback
    [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 link-local & cloud metadata 169.254.169.254
    [0xac100000, 0xac1fffff], // 172.16.0.0/12
    [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16
    [0xe0000000, 0xffffffff], // multicast/reserved
  ];
  return ranges.some(([lo, hi]) => n >= lo && n <= hi);
}

function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  return isBlockedIpv4Int(n);
}

function parseIpv6ToHextets(rawIp: string): number[] | null {
  if (rawIp.includes('%')) return null;
  const doubleColonParts = rawIp.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === '') return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes('.')) {
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const hextets = parseSide(doubleColonParts[0], true);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseSide(doubleColonParts[0], false);
  const right = parseSide(doubleColonParts[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIPv4(ip)) {
    return isBlockedIpv4(ip);
  }
  if (net.isIPv6(ip)) {
    const h = parseIpv6ToHextets(ip);
    if (!h) return true;

    // ::/96 (covers :: unspecified, ::1 loopback, and deprecated IPv4-compatible)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6, both dotted and hex canonicalized)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      const v4Int = ((h[6] << 16) | h[7]) >>> 0;
      return isBlockedIpv4Int(v4Int);
    }
    // ::ffff:0:0:0/96 (IPv4-translated)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return true;
    }
    // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true;
      if (h[2] === 0x0001) return true;
    }
    // 100::/64 (Discard-only)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    // 2002::/16 (6to4 — inspect embedded IPv4 in h[1], h[2])
    if (h[0] === 0x2002) {
      const v4Int = ((h[1] << 16) | h[2]) >>> 0;
      if (isBlockedIpv4Int(v4Int)) return true;
    }
    // fc00::/7 (Unique Local Address)
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-local)
    if ((h[0] & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (Deprecated site-local)
    if ((h[0] & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((h[0] & 0xff00) === 0xff00) return true;

    return false;
  }
  return true;
}

/**
 * Validates outbound URLs (CIMD metadata fetches, Salesforce My Domain URLs) against SSRF (FR-019).
 */
export async function validateOutboundHttpsUrl(
  rawUrl: string,
  options?: { lookupFn?: SsrfLookupFn; requireHttps?: boolean },
): Promise<URL> {
  const parsed = new URL(rawUrl);
  const requireHttps = options?.requireHttps !== false;
  if (requireHttps && parsed.protocol !== 'https:') {
    throw new Error(`Outbound URL must use https: '${rawUrl}'.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol '${parsed.protocol}'.`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new Error(`Blocked localhost/internal hostname '${host}'.`);
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error(`Blocked private/loopback/link-local IP '${host}'.`);
    }
    return parsed;
  }

  const lookup = options?.lookupFn ?? defaultLookup;
  const addrs = await lookup(host);
  if (!addrs || addrs.length === 0) {
    throw new Error(`DNS resolution failed for '${host}'.`);
  }
  for (const a of addrs) {
    if (isBlockedIp(a.address)) {
      throw new Error(`Blocked DNS resolution to private/link-local IP '${a.address}' for '${host}'.`);
    }
  }
  return parsed;
}
