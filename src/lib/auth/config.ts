/**
 * Who may open the dashboard, configured from the environment.
 *
 * The bucket holds the diagnostics of every meeting: names, IP addresses,
 * devices. So the dashboard serves nothing until it knows who is asking. There
 * are three states and no fourth:
 *
 *   oidc           sign-in with OpenID Connect is configured. The normal state.
 *   disabled       `AUTH_DISABLED=true`. For a developer's own machine only.
 *   misconfigured  anything else, including "nothing set". Every request is
 *                  refused, so an installation that forgot the settings is
 *                  closed, not open.
 *
 * Read at run time, like the storage settings, so one image serves any
 * installation. Used by the middleware too, so this file imports nothing that
 * needs Node.
 */

import { BASE_PATH } from '../basePath.ts';

export interface AccessRule {
  /** Dotted path of the claim, for example `roles` or `realm_access.roles`. */
  claim: string;
  /** The user is let in when the claim equals, or contains, one of these. */
  values: string[];
}

export interface OidcSettings {
  issuer: URL;
  clientId: string;
  /** Empty for a public client, which then relies on PKCE alone. */
  clientSecret: string;
  scope: string;
  rule: AccessRule;
}

export interface AuthSettings {
  mode: 'oidc';
  /** The address users type, with the sub-path if there is one. */
  publicUrl: URL;
  /** The sub-path of that address without a trailing slash: `/stats`, or `''` at the root. */
  basePath: string;
  /** Signs the session cookie. */
  secret: string;
  /** Lifetime of a session in seconds. */
  sessionTtl: number;
  oidc: OidcSettings;
}

/**
 * Sign-in with eduMEET's own accounts (`AUTH_MODE=management`).
 *
 * The dashboard is served on every host name of the installation (`/stats`
 * next to the meetings), and a user who is signed in to eduMEET there has the
 * management server's token in that site's storage. The sign-in page hands it
 * to the dashboard, which asks the management server who it belongs to. See
 * `src/edumeet/management.ts` for who gets in and what they see.
 */
export interface ManagementSettings {
  mode: 'management';
  /** The sub-path of this build: `/stats`, or `''` at the root. */
  basePath: string;
  /** Signs the session cookie. */
  secret: string;
  /** Lifetime of a session in seconds. Short, so that a role taken away takes effect soon. */
  sessionTtl: number;
  /** The management server as the dashboard reaches it, e.g. `http://edumeet-management-server:3030`. */
  managementUrl: URL;
}

export type AuthConfig =
  | AuthSettings
  | ManagementSettings
  | { mode: 'disabled' }
  | { mode: 'misconfigured'; problems: string[] };

type Env = Record<string, string | undefined>;

const DEFAULT_SESSION_TTL = 8 * 60 * 60;
const DEFAULT_MANAGEMENT_SESSION_TTL = 30 * 60;

const isDisabled = (env: Env): boolean => (env.AUTH_DISABLED ?? '').trim().toLowerCase() === 'true';

/**
 * Is the eduMEET sign-in chosen? Then every storage key is limited to the
 * folder of the signed-in user's site, and a key without one is an error.
 */
export const isManagementMode = (env: Env = process.env): boolean =>
  !isDisabled(env) && (env.AUTH_MODE ?? '').trim().toLowerCase() === 'management';
const MIN_SECRET_LENGTH = 32;

const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

/** `https:` anywhere, `http:` only on the machine itself. */
function parseUrl(raw: string, name: string, problems: string[]): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`${name} is not a URL`);
    return undefined;
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    problems.push(`${name} must start with https:// (http:// is accepted for localhost only)`);
    return undefined;
  }
  if (url.search || url.hash || url.username || url.password) {
    problems.push(`${name} must not carry a query, a fragment or credentials`);
    return undefined;
  }
  return url;
}

export function readAuthConfig(env: Env = process.env, buildBasePath: string = BASE_PATH): AuthConfig {
  if (isDisabled(env)) return { mode: 'disabled' };

  const mode = (env.AUTH_MODE ?? '').trim().toLowerCase();
  if (mode === 'management') return readManagementConfig(env, buildBasePath);

  const problems: string[] = [];
  const value = (name: string): string => (env[name] ?? '').trim();
  const required = (name: string): string => {
    const v = value(name);
    if (!v) problems.push(`${name} is not set`);
    return v;
  };

  if (mode !== '' && mode !== 'oidc') problems.push('AUTH_MODE must be oidc or management');
  // Two sign-ins configured is one too many: which one was meant cannot be guessed.
  if (value('MGMT_URL')) problems.push('MGMT_URL is for AUTH_MODE=management; remove it or set AUTH_MODE');

  const rawPublicUrl = required('AUTH_PUBLIC_URL');
  const publicUrl = rawPublicUrl ? parseUrl(rawPublicUrl, 'AUTH_PUBLIC_URL', problems) : undefined;

  // The build serves under one path only. An address with another path would
  // send the browser back from the provider to a page that does not exist.
  if (publicUrl && publicUrl.pathname.replace(/\/+$/, '') !== buildBasePath) {
    problems.push(
      `AUTH_PUBLIC_URL has the path "${publicUrl.pathname}", but this build serves under "${buildBasePath || '/'}" ` +
        '(NEXT_PUBLIC_BASE_PATH, set when the image is built)',
    );
  }

  const secret = required('AUTH_SECRET');
  if (secret && secret.length < MIN_SECRET_LENGTH) {
    problems.push(`AUTH_SECRET must have at least ${MIN_SECRET_LENGTH} characters`);
  }

  const rawIssuer = required('OIDC_ISSUER');
  const issuer = rawIssuer ? parseUrl(rawIssuer, 'OIDC_ISSUER', problems) : undefined;
  const clientId = required('OIDC_CLIENT_ID');

  // No rule would mean "everybody the provider knows". On a provider where
  // people can register themselves that is everybody, so there is no default.
  const claim = required('OIDC_ALLOW_CLAIM');
  const rawValues = required('OIDC_ALLOW_VALUES');
  const values = rawValues
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (rawValues && values.length === 0) problems.push('OIDC_ALLOW_VALUES names no value');

  let sessionTtl = DEFAULT_SESSION_TTL;
  const rawTtl = value('AUTH_SESSION_TTL');
  if (rawTtl) {
    const parsed = Number(rawTtl);
    if (Number.isInteger(parsed) && parsed >= 60) sessionTtl = parsed;
    else problems.push('AUTH_SESSION_TTL must be a whole number of seconds, 60 or more');
  }

  if (problems.length > 0 || !publicUrl || !issuer) return { mode: 'misconfigured', problems };

  return {
    mode: 'oidc',
    publicUrl,
    basePath: publicUrl.pathname.replace(/\/+$/, ''),
    secret,
    sessionTtl,
    oidc: {
      issuer,
      clientId,
      clientSecret: value('OIDC_CLIENT_SECRET'),
      scope: value('OIDC_SCOPE') || 'openid profile email',
      rule: { claim, values },
    },
  };
}

function readManagementConfig(env: Env, buildBasePath: string): AuthConfig {
  const problems: string[] = [];
  const value = (name: string): string => (env[name] ?? '').trim();

  const secret = value('AUTH_SECRET');
  if (!secret) problems.push('AUTH_SECRET is not set');
  else if (secret.length < MIN_SECRET_LENGTH) problems.push(`AUTH_SECRET must have at least ${MIN_SECRET_LENGTH} characters`);

  // Reached over the installation's internal network, where plain http is usual,
  // so http is accepted for any host here. The token travels to it.
  let managementUrl: URL | undefined;
  const rawUrl = value('MGMT_URL');
  if (!rawUrl) {
    problems.push('MGMT_URL is not set');
  } else {
    try {
      managementUrl = new URL(rawUrl);
      if (managementUrl.protocol !== 'https:' && managementUrl.protocol !== 'http:') {
        problems.push('MGMT_URL must start with http:// or https://');
      } else if (managementUrl.search || managementUrl.hash || managementUrl.username || managementUrl.password) {
        problems.push('MGMT_URL must not carry a query, a fragment or credentials');
      }
    } catch {
      problems.push('MGMT_URL is not a URL');
    }
  }

  // The settings of the other sign-in. Left in place they would suggest that a
  // provider or one public address still matters, and neither does here.
  for (const name of ['AUTH_PUBLIC_URL', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_SCOPE', 'OIDC_ALLOW_CLAIM', 'OIDC_ALLOW_VALUES']) {
    if (value(name)) problems.push(`${name} is for the OIDC sign-in; remove it with AUTH_MODE=management`);
  }

  // A presigned URL stays valid for S3_PRESIGN_TTL whatever happens to the
  // session it was made for: past its end, past a role taken away. Through the
  // dashboard every read is checked against the session of that moment.
  // Exactly as storage reads it (src/lib/s3.ts): `true `, `TRUE` there presign.
  if (env.S3_PROXY_STREAMS !== 'true') {
    problems.push('S3_PROXY_STREAMS must be true with AUTH_MODE=management: a presigned URL outlives the session');
  }

  let sessionTtl = DEFAULT_MANAGEMENT_SESSION_TTL;
  const rawTtl = value('AUTH_SESSION_TTL');
  if (rawTtl) {
    const parsed = Number(rawTtl);
    if (Number.isInteger(parsed) && parsed >= 60 && parsed <= 8 * 60 * 60) sessionTtl = parsed;
    else problems.push('AUTH_SESSION_TTL must be a whole number of seconds from 60 to 28800 with AUTH_MODE=management');
  }

  if (problems.length > 0 || !managementUrl) return { mode: 'misconfigured', problems };
  return { mode: 'management', basePath: buildBasePath, secret, sessionTtl, managementUrl };
}

/** `https://host/stats` + `/auth/login` -> `https://host/stats/auth/login`. */
export function publicHref(settings: AuthSettings, path: string): string {
  return `${settings.publicUrl.origin}${settings.basePath}${path}`;
}

/** The path the cookies are limited to: the sub-path, or `/`. */
export function cookiePath(settings: AuthSettings): string {
  return settings.basePath || '/';
}
