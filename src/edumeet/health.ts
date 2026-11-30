/**
 * The health answer for a caller who is not the installation's operator: with
 * the eduMEET sign-in, everybody; otherwise anybody not signed in.
 *
 * Only the verdict: `ok`, `misconfigured` or `unreachable`. The storage check
 * (`?deep=1`) runs for a signed-in caller only, so the page can warn that an
 * empty list is an outage; the container's healthcheck, which is not signed
 * in, never makes a storage call.
 */
export type HealthVerdict = 'ok' | 'misconfigured' | 'unreachable';

export async function healthVerdict(
  problems: readonly string[],
  signedIn: boolean,
  deep: boolean,
  probe: () => Promise<unknown>,
): Promise<HealthVerdict> {
  if (problems.length > 0) return 'misconfigured';
  if (!signedIn || !deep) return 'ok';
  try {
    await probe();
    return 'ok';
  } catch (err) {
    console.error('[api/health] storage unreachable: %s', err instanceof Error ? err.message : String(err));
    return 'unreachable';
  }
}
