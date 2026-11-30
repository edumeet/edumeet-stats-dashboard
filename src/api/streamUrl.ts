/**
 * The address to fetch a client's sample file from, given what the API answered.
 *
 * The API answers with a presigned URL, which is complete, or with a path on
 * the API's own host (`S3_PROXY_STREAMS`). A browser resolves a path against
 * the page it is on. That is the right host unless the API is somewhere else
 * (`NEXT_PUBLIC_API_BASE_URL` with an origin), and then the path is resolved
 * against that origin here.
 *
 * In a file of its own, without imports, so that it can be tested without the
 * rest of the API client.
 */
export function streamUrl(url: string, apiBase: string): string {
  if (!url.startsWith('/') || url.startsWith('//')) return url;
  if (!/^https?:\/\//i.test(apiBase)) return url;
  return new URL(url, apiBase).href;
}
