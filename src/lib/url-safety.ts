import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Error thrown when a URL is rejected by the SSRF pre-flight check.
 *
 * The message is intentionally generic: it never includes the resolved IP
 * address, DNS records, or any other infrastructure detail, so it is safe to
 * surface to users, AI tools, and logs.
 */
export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

// Blocked message shared by every rejected destination.
const BLOCKED_DESTINATION = "destination is not a public internet address";

// Local-only hostnames and well-known cloud metadata endpoints.
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
]);

// Internal-only suffixes that never resolve to a public host.
const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
];

/**
 * Validates that a URL points at a public internet destination before it is
 * handed to an external fetching service (Firecrawl).
 *
 * Firecrawl performs the actual request, so this guard enforces an allowlist on
 * our side: only http(s) URLs whose hostname is not a literal public-blocked IP
 * and (for DNS names) whose every resolved address is public are accepted.
 * Anything that cannot be positively validated fails closed.
 *
 * @throws {UnsafeUrlError} when the URL is malformed, uses an unsupported
 * scheme, or resolves to a non-public destination.
 */
export async function assertSafePublicUrl(rawUrl: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError("not a valid URL");
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new UnsafeUrlError("only http and https URLs are allowed");
  }

  const hostname = normalizeHostname(url.hostname);
  if (hostname.length === 0) {
    throw new UnsafeUrlError("URL must include a hostname");
  }

  // IP literals are validated directly; the WHATWG URL parser has already
  // canonicalized decimal/octal/hex IPv4 forms and IPv4-mapped IPv6 literals.
  const literal = stripBrackets(hostname);
  const literalVersion = isIP(literal);
  if (literalVersion === 4) {
    if (isBlockedIpv4(literal)) throw new UnsafeUrlError(BLOCKED_DESTINATION);
    return;
  }
  if (literalVersion === 6) {
    if (isBlockedIpv6(literal)) throw new UnsafeUrlError(BLOCKED_DESTINATION);
    return;
  }

  if (isBlockedHostname(hostname)) {
    throw new UnsafeUrlError(BLOCKED_DESTINATION);
  }

  // Every address the hostname resolves to must be public. A single private
  // answer rejects the URL (mixed public/private DNS -> fail closed).
  const addresses = await resolveHostAddresses(hostname);
  if (addresses.length === 0) {
    throw new UnsafeUrlError("could not resolve URL hostname");
  }
  for (const address of addresses) {
    if (isBlockedAddress(address)) throw new UnsafeUrlError(BLOCKED_DESTINATION);
  }
}

function normalizeHostname(hostname: string): string {
  let value = hostname.trim().toLowerCase();
  while (value.endsWith(".")) value = value.slice(0, -1);
  return value;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function isBlockedHostname(hostname: string): boolean {
  if (BLOCKED_HOSTNAMES.has(hostname)) return true;
  if (BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return true;
  }
  // A public host must be fully qualified. Single-label names resolve through
  // internal search domains and cannot be trusted.
  return !hostname.includes(".");
}

async function resolveHostAddresses(hostname: string): Promise<string[]> {
  try {
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.map((record) => record.address);
  } catch {
    throw new UnsafeUrlError("could not resolve URL hostname");
  }
}

function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isBlockedIpv4(address);
  if (version === 6) return isBlockedIpv6(address);
  // Unknown format -> fail closed.
  return true;
}

function ipv4Bytes(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

function isBlockedIpv4(text: string): boolean {
  const bytes = ipv4Bytes(text);
  if (!bytes) return true;
  const [a, b, c] = bytes;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast (224/4) + reserved/broadcast (240/4)
  return false;
}

function isBlockedIpv6(text: string): boolean {
  const bytes = ipv6Bytes(text);
  if (!bytes) return true;

  const isZeroRange = (start: number, end: number) =>
    bytes.slice(start, end).every((byte) => byte === 0);

  if (isZeroRange(0, 16)) return true; // :: unspecified
  if (isZeroRange(0, 15) && bytes[15] === 1) return true; // ::1 loopback
  // ::ffff:0:0/96 IPv4-mapped
  if (isZeroRange(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isBlockedIpv4(formatIpv4(bytes, 12));
  }
  // ::/96 IPv4-compatible (deprecated)
  if (isZeroRange(0, 12)) return isBlockedIpv4(formatIpv4(bytes, 12));
  // 64:ff9b::/96 NAT64
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    isZeroRange(4, 12)
  ) {
    return isBlockedIpv4(formatIpv4(bytes, 12));
  }
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && isZeroRange(2, 8)) return true; // 100::/64 discard
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return true; // 2001:db8::/32 documentation
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true; // 2002::/16 6to4
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) {
    return true; // 2001::/32 Teredo
  }
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast
  return false;
}

function formatIpv4(bytes: number[], offset: number): string {
  const [a, b, c, d] = bytes.slice(offset, offset + 4);
  return `${a}.${b}.${c}.${d}`;
}

/**
 * Expands an IPv6 literal (without brackets) into its 16 bytes, or null when it
 * cannot be parsed. Handles `::` compression, an optional zone id, and an
 * embedded dotted-quad IPv4 suffix.
 */
function ipv6Bytes(text: string): number[] | null {
  let address = text;
  const zoneIndex = address.indexOf("%");
  if (zoneIndex !== -1) address = address.slice(0, zoneIndex);
  if (address.length === 0) return null;

  if (address.includes(".")) {
    const lastColon = address.lastIndexOf(":");
    if (lastColon === -1) return null;
    const embedded = ipv4Bytes(address.slice(lastColon + 1));
    if (!embedded) return null;
    const high = ((embedded[0] << 8) | embedded[1]).toString(16);
    const low = ((embedded[2] << 8) | embedded[3]).toString(16);
    address = `${address.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = address.split("::");
  if (halves.length > 2) return null;

  const head = parseHextets(halves[0]);
  if (!head) return null;

  let groups: number[];
  if (halves.length === 2) {
    const tail = parseHextets(halves[1]);
    if (!tail) return null;
    const missing = 8 - (head.length + tail.length);
    if (missing < 1) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    groups = head;
  }

  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    bytes.push((group >> 8) & 0xff, group & 0xff);
  }
  return bytes;
}

function parseHextets(text: string): number[] | null {
  if (text === "") return [];
  const groups: number[] = [];
  for (const group of text.split(":")) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    groups.push(Number.parseInt(group, 16));
  }
  return groups;
}
