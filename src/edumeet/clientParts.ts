/**
 * One client, several files.
 *
 * The eduMEET media node stores a client's samples as `<clientId>.jsonl`. A
 * client that left and came back into the same call gets a file of its own
 * next to it, `<clientId>~<created ms>.jsonl`, and a node that cuts long
 * sessions into parts names each part that way. They are all the same person
 * in the same call, so the dashboard lists them as one client and reads the
 * parts one after the other, oldest first.
 *
 * Kept in this module so that the upstream route handlers change in a line or
 * two each.
 */

/** `<clientId>.jsonl` or `<clientId>~<ms>.jsonl`. */
const PART = /^(.+?)(?:~(\d{1,15}))?\.jsonl$/;

/**
 * Parts read of one client. Each costs a request, and a URL to sign. The media
 * node's shortest part is 5 minutes, so this is 50 hours of one client.
 */
export const MAX_PARTS = 600;

export interface ClientFile {
  clientId: string;
  /** The part's start in ms, or `null` for the plain `<clientId>.jsonl`. */
  startedAt: number | null;
}

/** What a file name in a call folder says about its client, or `null` when it is no client file. */
export function clientFileOf(name: string): ClientFile | null {
  const match = PART.exec(name);
  if (!match || !match[1]) return null;
  return { clientId: match[1], startedAt: match[2] === undefined ? null : Number(match[2]) };
}

/**
 * The clients of a call folder, each once, with the newest change of any of
 * its parts. Names that are not `.jsonl` files are left to the caller.
 */
export function groupClients(objects: Array<{ name: string; lastModified?: number }>) {
  const clients = new Map<string, number | undefined>();
  for (const { name, lastModified } of objects) {
    const file = clientFileOf(name);
    if (!file) continue;
    const before = clients.get(file.clientId);
    clients.set(file.clientId, Math.max(before ?? 0, lastModified ?? 0) || undefined);
  }
  return [...clients].map(([clientId, lastModified]) => ({ clientId, lastModified }));
}

/**
 * The file names of one client, in the order they were written: the plain
 * file first (the first session, from before parts had names of their own),
 * then the parts by their start.
 */
export function partsOf(names: string[], clientId: string): string[] {
  const parts = names
    .map((name) => ({ name, file: clientFileOf(name) }))
    .filter((p): p is { name: string; file: ClientFile } => p.file !== null && p.file.clientId === clientId);
  parts.sort((a, b) => (a.file.startedAt ?? -1) - (b.file.startedAt ?? -1) || a.name.localeCompare(b.name));
  if (parts.length === 0) {
    // An address from before parts were grouped names one part as the client: `<id>~<ms>`.
    const single = `${clientId}.jsonl`;
    return names.includes(single) ? [single] : [];
  }
  // Past the bound, the newest are kept: the end of a session is what is looked for.
  return parts.map((p) => p.name).slice(-MAX_PARTS);
}

/**
 * The file names of one client as storage has them: `<clientId>.jsonl`, asked
 * for by its name, and the parts, listed under `<clientId>~`.
 *
 * Not everything whose name begins with the id: that would also list the
 * files of every client whose id only starts the same, and with enough of
 * those ahead of them the client's own parts would fall outside the pages a
 * listing reads.
 */
export async function clientFileNames(
  folder: string,
  clientId: string,
  exists: (key: string) => Promise<boolean>,
  list: (prefix: string) => Promise<{ objects: Array<{ key: string }> }>,
): Promise<string[]> {
  const plain = `${clientId}.jsonl`;
  const [hasPlain, parts] = await Promise.all([exists(`${folder}/${plain}`), list(`${folder}/${clientId}~`)]);
  return [...(hasPlain ? [plain] : []), ...parts.objects.map(({ key }) => key.split('/').at(-1) ?? '')];
}

/**
 * The parts' texts as one JSONL text.
 *
 * Each line is a sample of its own. A part can end in the middle of a line, as
 * a file does when the media node's disk was full: that line is dropped, so it
 * is not glued to the first line of the next part, and does not make the whole
 * client unreadable.
 */
export function joinParts(texts: string[]): string {
  const lines: string[] = [];
  for (const text of texts) {
    const own = text.split('\n');
    const last = own.pop() ?? '';
    // A text that ends with a newline leaves '' here: nothing was cut.
    if (last.trim() !== '' && parses(last)) own.push(last);
    for (const line of own) if (line.trim() !== '') lines.push(line);
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

function parses(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}
