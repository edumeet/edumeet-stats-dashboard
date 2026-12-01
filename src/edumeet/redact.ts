/**
 * What a room owner may not see: full network addresses and device names.
 *
 * Applied by `guarded()` to every answer a room owner gets, JSON and JSON
 * lines alike, so no route can forget it. Display names stay: the owner saw
 * them in the room.
 *
 * - Address fields, wherever they are, keep their start: of IPv4 the first
 *   two numbers (`192.168.x.x`), of IPv6 the first two groups (`2001:db8::x`).
 *   Enough to tell a local network from a public one, or one provider from
 *   another, not to point at a household: four IPv6 groups are one
 *   subscriber's line.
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
 * these exact names only, and in them only where a version stands (see
 * `maskInText`). A version anywhere else is masked like an address; that costs
 * a version number, never an address. A value that is nothing but four dotted
 * numbers cannot be told from a version, and stays.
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
/** The IPv4 forms of IPv6, whose first groups say nothing: `::ffff:`, `::`. */
const IPV4_IN_IPV6 = /^(?:0{0,4}:){1,6}(?:ffff:)?$/i;
/**
 * Hex groups joined by colons, as long as they go (`remote:2001:db8:…` is one
 * run), together with the dotted numbers that follow them directly: the IPv4
 * end of a mixed address (`::ffff:81.166.12.34`), a port or anything else
 * written after it. One match, so no later step sees half an address.
 */
const HEX_RUN = /([0-9a-f]*(?::[0-9a-f]*){2,})((?:\.\d+)*)/gi;

/** The groups of an IPv6 address a room owner sees: a provider's block, as the first two numbers of IPv4. */
const IPV6_GROUPS_KEPT = 2;

function maskIpv6(value: string): string {
  const [head, tail] = value.split('::');
  const left = head ? head.split(':') : [];
  const right = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, IPV6_GROUPS_KEPT).join(':')}::x`;
}

/** One address, masked: `a.b.x.x`, the first two IPv6 groups, `x.local` for an mDNS name. */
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
 * or six groups or more, so a clock time (12:34:56.789) is not one and is left
 * to the next step with its dotted end. An address is cut to its first two
 * groups; a longer run (a word before it, a key fingerprint) to its own first
 * two. Masking too much costs a word, too little an address.
 *
 * With dotted numbers after it, the run's last group and those are its IPv4
 * end: masked with it, whatever its prefix, however the first number is
 * written (`0081`) and whatever follows (`.5000`). Of the IPv4 forms
 * (`::ffff:`), the prefix says nothing and the IPv4 half keeps its own first
 * half; of any other, the first two groups stay. Dotted numbers after a run
 * that is an address are never passed on.
 */
function maskHexRun(match: string, run: string, dotted: string): string {
  if (!run.includes('::') && run.split(':').length < 6) return match;
  const numbers = dotted === '' ? [] : dotted.slice(1).split('.');
  const end = run.lastIndexOf(':') + 1;
  const last = run.slice(end);
  if (numbers.length >= 3 && /^\d+$/.test(last)) {
    const prefix = run.slice(0, end);
    return IPV4_IN_IPV6.test(prefix) ? `${prefix}${last}.${numbers[0]}.x.x` : maskIpv6(`${prefix}0:0`);
  }
  const groups = run.split(':');
  const oneAddress = groups.length <= 8 && run.split('::').length <= 2 && groups.every((g) => g.length <= 4);
  return oneAddress ? maskIpv6(run) : `${groups.slice(0, IPV6_GROUPS_KEPT).join(':')}::x`;
}

/**
 * Addresses inside a longer string (a candidate line, a URL, an event text).
 *
 * `versions` is for the fields that hold versions (`VERSION_KEYS`): there, four
 * dotted numbers are kept where a version stands, as the whole value
 * (`131.0.6778.86`) or right after a product's slash (`Chrome/131.0.0.0`).
 * Anywhere else in such a field they are masked like everywhere.
 */
function maskInText(value: string, versions = false): string {
  // Hex runs first, each with its dotted end; then what is left of plain IPv4.
  return value.replace(HEX_RUN, maskHexRun).replace(DOTTED, (match: string, a: string, b: string, offset: number, text: string) =>
    versions && (text.trim() === match || text[offset - 1] === '/') ? match : `${a}.${b}.x.x`,
  );
}

/** Would a room owner see this text changed? Then it cannot name a room for them. */
export const isMaskedText = (value: string): boolean => maskInText(value) !== value;

/**
 * A string that is JSON itself, as older samples keep `payload`: read,
 * redacted, and written back. Anything else is text.
 */
function walkString(value: string, parentKey: string | undefined, depth: number): string {
  const versions = parentKey !== undefined && VERSION_KEYS.has(parentKey);
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return maskInText(value, versions);
    }
    if (parsed !== null && typeof parsed === 'object') return JSON.stringify(walk(parsed, parentKey, depth + 1));
  }
  return maskInText(value, versions);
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
      out[maskInText(key)] = walk(item, key, depth + 1);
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
