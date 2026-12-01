import { logField } from '@/edumeet/csp';

export const dynamic = 'force-dynamic';

/**
 * POST /auth/csp-report
 *
 * Browsers send here what the Content-Security-Policy blocked, or with
 * `CSP_MODE=report-only` would have blocked (src/edumeet/csp.ts). One short
 * log line per report, for the operator to read before switching to enforce.
 *
 * Open, since a browser sends reports without the session: so it takes small
 * bodies only, logs a bounded number per minute, writes only the directive
 * and the origins and paths involved (no query strings), and answers nothing.
 *
 * The bound is per server process: 60 lines a minute for each running
 * instance of the dashboard, not for all of them together. eduMEET runs one.
 * Behind a load balancer with several, expect that many times the lines.
 */

const MAX_BODY = 8 * 1024;
const MAX_PER_MINUTE = 60;
let windowStart = 0;
let logged = 0;

/** Origin and path of a URL, without query or fragment; keywords such as `inline` as they are. */
function where(value: unknown): string {
  if (typeof value !== 'string' || !value) return '-';
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.slice(0, 200);
  } catch {
    return value.replace(/[^\w:.-]/g, '').slice(0, 40);
  }
}

/** The body as text, or `null` once it passes `max` bytes; the rest is not read. */
async function readAtMost(request: Request, max: number): Promise<string | null> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}


export async function POST(request: Request) {
  // Refused by its stated size before anything is read.
  const length = Number(request.headers.get('content-length') ?? '0');
  if (!Number.isFinite(length) || length > MAX_BODY) return new Response(null, { status: 413 });
  // And by what arrives, for a sender that states no length: read up to the bound only.
  const text = await readAtMost(request, MAX_BODY);
  if (text === null) return new Response(null, { status: 413 });

  const now = Date.now();
  if (now - windowStart > 60_000) {
    windowStart = now;
    logged = 0;
  }

  let reports: unknown[] = [];
  try {
    const body = JSON.parse(text) as unknown;
    // report-uri sends { "csp-report": {...} }; the Reporting API an array of { body }.
    reports = Array.isArray(body) ? body.map((r) => (r as { body?: unknown })?.body) : [(body as Record<string, unknown>)?.['csp-report']];
  } catch {
    return new Response(null, { status: 400 });
  }

  for (const report of reports.slice(0, 10)) {
    if (!report || typeof report !== 'object' || logged >= MAX_PER_MINUTE) continue;
    const r = report as Record<string, unknown>;
    logged += 1;
    console.warn(
      '[csp] %s blocked %s on %s (source %s, disposition %s)',
      logField(r['effective-directive'] ?? r.effectiveDirective ?? r['violated-directive'], 40),
      where(r['blocked-uri'] ?? r.blockedURL),
      where(r['document-uri'] ?? r.documentURL),
      where(r['source-file'] ?? r.sourceFile),
      logField(r.disposition, 12),
    );
  }
  return new Response(null, { status: 204 });
}
