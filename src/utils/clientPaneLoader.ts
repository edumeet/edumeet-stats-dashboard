/**
 * Fetch one client's `.jsonl` stats and put them in the pane store.
 *
 * Extracted from the client report page because the consumer→producer compare
 * needs to load a *different* client's stats on demand, and the search for
 * which client owns a producer may have to walk several of them.
 */

import type { ClientSample } from '../schema/ClientSample.ts';
import { fetchClientStats, fetchSignedUrl, resolveStreamUrl } from '../api/client.ts';
import { usePaneStore } from '../stores/paneStore.ts';
import { joinParts } from '../edumeet/clientParts.ts';

export type DecompressFn = (jsonl: string) => Promise<ClientSample[]>;

/**
 * Load `clientId` into the pane store unless it is already there.
 * Returns false when the client has no stats object, or the fetch was aborted.
 */
export async function loadClientPane(
  roomId: string,
  callId: string,
  clientId: string,
  decompress: DecompressFn,
  signal?: AbortSignal,
): Promise<boolean> {
  if (usePaneStore.getState().panes.has(clientId)) return true;

  const statsRes = await fetchClientStats(roomId, callId, clientId, signal);
  if (signal?.aborted) return false;
  if (!statsRes.stats || statsRes.stats.length === 0) return false;

  // edumeet: a client can have several files, joined in the order given
  // (src/edumeet/clientParts.ts), fetched a few at a time. One part missing
  // does not lose the others.
  const fetched: Array<string | null> = new Array(statsRes.stats.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < statsRes.stats.length && !signal?.aborted) {
      const at = next++;
      fetched[at] = await fetchSignedUrl(statsRes.stats[at].signedUrl, signal);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, statsRes.stats.length) }, worker));
  if (signal?.aborted) return false;
  const texts = fetched.filter((text): text is string => Boolean(text));
  if (texts.length === 0) return false;
  // Joined even when there is one: a file cut off in a line keeps its whole lines.
  const statsJsonl = joinParts(texts);

  let statsData: ClientSample[] | null = null;
  try {
    statsData = await decompress(statsJsonl);
  } catch (err) {
    console.warn('[clientPaneLoader] Failed to decompress stats for', clientId, err);
  }

  if (signal?.aborted) return false;
  // The download offers what is shown: one file, or the parts joined. A joined
  // file is a `blob:` URL the pane owns and releases (src/stores/paneStore.ts),
  // made only now that nothing can stop the pane from taking it.
  const downloadUrl =
    statsRes.stats.length === 1
      ? resolveStreamUrl(statsRes.stats[0].signedUrl)
      : URL.createObjectURL(new Blob([statsJsonl], { type: 'application/x-ndjson' }));
  usePaneStore.getState().addPane(clientId, statsData, downloadUrl);
  return true;
}
