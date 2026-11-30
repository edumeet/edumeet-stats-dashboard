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
 * - Device identifiers are removed, and the labels that name cameras and
 *   microphones: those of device and track events and meta items (`payload`),
 *   and of tracks and media sources. Labels the app sets stay: data channels,
 *   and the router's data producers and consumers, which the dashboard joins on.
 * - Any other string holding an IP address has it masked the same way: the
 *   samples are open-ended (events, extension stats), and a field this list
 *   does not know must not carry an address through.
 */

const MASKED_KEYS = new Set(['address', 'relatedAddress', 'ip', 'localIp', 'remoteIp', 'localAddress', 'remoteAddress']);
const REMOVED_KEYS = new Set(['deviceId', 'groupId']);
/** Where a `label` is a device's name. */
const DEVICE_LABEL_PARENTS = new Set(['payload', 'mediaSources', 'inboundTracks', 'outboundTracks', 'tracks']);

const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}\b/g;
const IPV6 = /^[0-9a-f]{0,4}(:[0-9a-f]{0,4}){2,7}$/i;
/** IPv6 inside text: `::`, or six groups or more, so a clock time (12:34:56) is not one. */
const IPV6_IN_TEXT = /(?<![0-9a-f:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![0-9a-f:])/gi;
/** Fields that hold versions, which look like addresses: Chrome is 131.0.0.0. */
const VERSION_KEY = /version|useragent/i;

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
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return v.replace(IPV4, '$1.$2.x.x');
  if (IPV6.test(v)) return maskIpv6(v);
  if (/^\[[0-9a-f:]+\](:\d+)?$/i.test(v)) return `[${maskIpv6(v.slice(1, v.indexOf(']')))}]${v.slice(v.indexOf(']') + 1)}`;
  if (/\.local$/i.test(v)) return 'x.local';
  // Something else in an address field: its addresses masked, or nothing of it.
  const masked = v.replace(IPV4, '$1.$2.x.x');
  return masked !== v ? masked : 'x';
}

/** Addresses inside a longer string (a candidate line, a URL, an event text). */
function maskInText(value: string): string {
  if (IPV6.test(value.trim())) return maskIpv6(value.trim());
  return value
    .replace(IPV6_IN_TEXT, (m) => (m.includes('::') || m.split(':').length >= 6 ? maskIpv6(m) : m))
    .replace(IPV4, '$1.$2.x.x');
}

function walk(value: unknown, parentKey: string | undefined): unknown {
  if (Array.isArray(value)) return value.map((item) => walk(item, parentKey));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (REMOVED_KEYS.has(key)) continue;
      if (key === 'label' && parentKey !== undefined && DEVICE_LABEL_PARENTS.has(parentKey)) continue;
      if (MASKED_KEYS.has(key) && typeof item === 'string') {
        out[key] = maskAddress(item);
        continue;
      }
      out[key] = VERSION_KEY.test(key) && typeof item === 'string' ? item : walk(item, key);
    }
    return out;
  }
  return typeof value === 'string' ? maskInText(value) : value;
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
