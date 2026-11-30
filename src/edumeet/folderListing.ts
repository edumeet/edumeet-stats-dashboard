import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { bucketName, fromStorageKey, s3Client, toStorageKey, type ObjectEntry } from '../lib/s3.ts';

/**
 * The objects directly in a folder, over as many pages as it takes, up to a
 * bound.
 *
 * `listObjects()` reads one page, 1000 keys. A call folder of a media node
 * that cuts long sessions into parts can hold more: 40 people for two hours
 * in 5-minute parts are close to a thousand objects. Past the first page,
 * clients and their newest parts would go missing without a word. This
 * reads on, at most `maxPages` pages, and says when even that was not all.
 */
export async function listFolder(
  prefix: string,
  maxPages = 20,
): Promise<{ objects: ObjectEntry[]; truncated: boolean }> {
  const objects: ObjectEntry[] = [];
  let token: string | undefined;
  let pages = 0;
  do {
    const res = await s3Client().send(
      new ListObjectsV2Command({
        Bucket: bucketName(),
        Prefix: toStorageKey(prefix),
        Delimiter: '/',
        ContinuationToken: token,
      }),
    );
    for (const o of res.Contents ?? []) {
      if (!o.Key) continue;
      const key = fromStorageKey(o.Key);
      if (key !== '' && key !== prefix) objects.push({ key, lastModified: o.LastModified });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
    pages += 1;
  } while (token && pages < maxPages);
  return { objects, truncated: Boolean(token) };
}
