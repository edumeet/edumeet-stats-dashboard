/**
 * What a room owner may not see: full network addresses and device names.
 *
 * Applied by `guarded()` to every answer a room owner gets, JSON and JSON
 * lines alike, so no route can forget it. Display names stay: the owner saw
 * them in the room.
 *
 * - Address fields, wherever they are, keep their first half: `192.168.x.x`,
 *   `2001:db8:1:2::x`. Enough to tell a local network from a public one, or
 *   one provider from another, not to point at a household.
 * - Device identifiers are removed, and every label (`label`, `deviceLabel`,
 *   any name ending in `label`), which names cameras and microphones, except
 *   the labels the app sets itself: data channels, and the router's data
 *   producers and consumers, which the dashboard joins on. A label somewhere
 *   new is removed, not kept.
 * - Any other string holding an IP address has it masked the same way: the
 *   samples are open-ended (events, extension stats), and a field this list
 *   does not know must not carry an address through. A string that is JSON
 *   itself (older samples keep `payload` so) is redacted as JSON.
 */

const MASKED_KEYS = new Set(['address', 'relatedAddress', 'ip', 'localIp', 'remoteIp', 'localAddress', 'remoteAddress']);
/** Device identifiers, under any name ending so: `deviceId`, `audioInputDeviceId`, `groupId`. */
const REMOVED_KEY = /(deviceid|groupid)$/i;
/** Names given by the browser or the user, under any name ending so: `label`, `deviceLabel`, `trackLabel`. */
const LABEL_KEY = /label$/i;
/** The only places a `label` is kept: names the app gives its data channels. */
const APP_LABEL_PARENTS = new Set(['dataChannels', 'dataProducers', 'dataConsumers']);
/**
 * Fields that hold versions, which look like addresses (Chrome is 131.0.0.0):
 * these exact names only. A version anywhere else is masked like an address;
 * that costs a version number, never an address.
 */
const VERSION_KEYS = new Set(['version', 'userAgent', 'tlsVersion', 'browserVersion', 'osVersion', 'engineVersion']);
/** Deeper than this, nothing is passed on: no sample nests so far. */
const MAX_DEPTH = 64;

/** An IPv4 address alone, as an address field holds it. */
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/;
/**
 * Four dotted numbers or more, wherever they stand: after a letter, a `_`, a
 * `:` or a dot, and with more after them (`81.166.12.34.5000`). All of them
 * are cut to the first two; a version number in free text loses its end.
 */
const DOTTED = /(\d+)\.(\d+)(?:\.\d+){2,}/g;
const IPV6 = /^[0-9a-f]{0,4}(:[0-9a-f]{0,4}){2,7}$/i;
/** IPv6 ending in dotted IPv4: `::ffff:81.166.12.34`, `64:ff9b::1.2.3.4`. */
const IPV6_MIXED = /(?<![0-9a-f:])((?:[0-9a-f]{0,4}:){2,7})(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}(?!\.?\d)/gi;
/** The IPv4 forms of IPv6, whose first groups say nothing: `::ffff:`, `::`. */
const IPV4_IN_IPV6 = /^(?:0{0,4}:){1,6}(?:ffff:)?$/i;
/** Hex groups joined by colons, as long as they go: `remote:2001:db8:…` is one run. */
const HEX_RUN = /[0-9a-f]*(?::[0-9a-f]*){2,}/gi;

function maskIpv6(value: string): string {
  const [head, tail] = value.split('::');
  const left = head ? head.split(':') : [];
  const right = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).join(':')}::x`;
}

/** One address, masked: `a.b.x.x`, the first four IPv6 groups, `x.local` for an mDNS name. */
export function maskAddress(value: string): string {
  const v = value.trim();
  if (IPV4.test(v)) return v.replace(IPV4, '$1.$2.x.x');
  if (IPV6.test(v)) return maskIpv6(v);
  if (/^\[[0-9a-f:]+\](:\d+)?$/i.test(v)) return `[${maskIpv6(v.slice(1, v.indexOf(']')))}]${v.slice(v.indexOf(']') + 1)}`;
  if (/\.local$/i.test(v)) return 'x.local';
  // Something else in an address field: its addresses masked, or nothing of it.
  const masked = maskInText(v);
  return masked !== v ? masked : 'x';
}

/**
 * A run of hex groups that may be, or hold, an IPv6 address: one with `::`,
 * or six groups or more, so a clock time (12:34:56) is not one. An address is
 * cut to its first four groups; a longer run (a word before it, a key
 * fingerprint) to its own first four. Masking too much costs a word, too
 * little an address.
 */
function maskHexRun(run: string, offset: number, text: string): string {
  if (!run.includes('::') && run.split(':').length < 6) return run;
  // The IPv6 half of a mixed address: masked whole, with its IPv4 half, next.
  // Only when an address follows: three more numbers, and nothing dotted after.
  if (/:\d{1,3}$/.test(run) && /^(\.\d{1,3}){3}(?!\.?\d)/.test(text.slice(offset + run.length))) return run;
  const groups = run.split(':');
  const oneAddress = groups.length <= 8 && run.split('::').length <= 2 && groups.every((g) => g.length <= 4);
  return oneAddress ? maskIpv6(run) : `${groups.slice(0, 4).join(':')}::x`;
}

/** Addresses inside a longer string (a candidate line, a URL, an event text). */
function maskInText(value: string): string {
  // Runs first, leaving mixed addresses whole; then those; then plain IPv4.
  return value
    .replace(HEX_RUN, maskHexRun)
    .replace(IPV6_MIXED, (_m, prefix: string, a: string, b: string) =>
      IPV4_IN_IPV6.test(prefix) ? `${prefix}${a}.${b}.x.x` : maskIpv6(`${prefix}0:0`),
    )
    .replace(DOTTED, '$1.$2.x.x');
}

/** Would a room owner see this text changed? Then it cannot name a room for them. */
export const isMaskedText = (value: string): boolean => maskInText(value) !== value;

/**
 * A string that is JSON itself, as older samples keep `payload`: read,
 * redacted, and written back. Anything else is text.
 */
function walkString(value: string, parentKey: string | undefined, depth: number): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return maskInText(value);
    }
    if (parsed !== null && typeof parsed === 'object') return JSON.stringify(walk(parsed, parentKey, depth + 1));
  }
  return maskInText(value);
}

function walk(value: unknown, parentKey: string | undefined, depth = 0): unknown {
  if (depth > MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((item) => walk(item, parentKey, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (REMOVED_KEY.test(key)) continue;
      if (LABEL_KEY.test(key) && !(key === 'label' && parentKey !== undefined && APP_LABEL_PARENTS.has(parentKey))) continue;
      if (MASKED_KEYS.has(key) && typeof item === 'string') {
        out[key] = maskAddress(item);
        continue;
      }
      // Keys too: a map may be keyed by address.
      out[maskInText(key)] = VERSION_KEYS.has(key) && typeof item === 'string' ? item : walk(item, key, depth + 1);
    }
    return out;
  }
  return typeof value === 'string' ? walkString(value, parentKey, depth) : value;
}

/** A parsed JSON value, redacted. A new value; the argument is left alone. */
export function redact(value: unknown): unknown {
  return walk(value, undefined);
}

/**
 * JSON lines, redacted line by line, as a stream: a client file can be tens of
 * megabytes. A line that does not parse is dropped, never passed on as it is.
 */
export function redactJsonLines(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let rest = '';
  const line = (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!text.trim()) return;
    try {
      controller.enqueue(encoder.encode(`${JSON.stringify(redact(JSON.parse(text)))}\n`));
    } catch {
      // Not a sample: nothing of it goes out.
    }
  };
  return new TransformStream({
    transform(chunk, controller) {
      rest += decoder.decode(chunk, { stream: true });
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const text of lines) line(text, controller);
    },
    flush(controller) {
      rest += decoder.decode();
      line(rest, controller);
    },
  });
}
