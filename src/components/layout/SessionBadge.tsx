'use client';
import { useEffect, useState } from 'react';
import { BASE_URL, SIGN_OUT_URL, fetchSessionUser } from '../../api/client.ts';
import { withoutBasePath } from '../../lib/basePath.ts';
import styles from './SessionBadge.module.css';

/**
 * Who is signed in, how long the session has left, and the way out.
 *
 * Nothing is rendered when the sign-in is switched off, where there is nobody
 * to name and nothing to sign out of.
 *
 * The time left is counted down in the browser from what the server said when
 * the page loaded: minutes, then seconds in the last five. When it is over the
 * next request is refused anyway; the badge says so before that happens, with
 * a way to sign in again from where the user is.
 *
 * Signing out is a form post, not a link: a link could be followed by any page
 * that names it, and the server accepts the request from this origin only.
 */

const WARN_MS = 5 * 60 * 1000;

function timeLeft(ms: number): string {
  if (ms >= WARN_MS) return `${Math.ceil(ms / 60_000)} min`;
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function SessionBadge() {
  const [name, setName] = useState<string | null>(null);
  const [endsAt, setEndsAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const controller = new AbortController();
    fetchSessionUser(controller.signal).then((user) => {
      setName(user?.name ?? null);
      setEndsAt(user?.endsAt ?? null);
      // The clock of the countdown starts with the answer, not with the page.
      setNow(Date.now());
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (endsAt === null) return;
    // Every second near the end, otherwise every 15 seconds is plenty for minutes.
    const tick = () => setNow(Date.now());
    const id = setInterval(tick, endsAt - Date.now() < WARN_MS + 15_000 ? 1000 : 15_000);
    return () => clearInterval(id);
  }, [endsAt, now]);

  if (!name) return null;

  const left = endsAt === null ? null : endsAt - now;
  const here = typeof window === 'undefined' ? '/' : `${withoutBasePath(window.location.pathname)}${window.location.search}`;

  return (
    <form className={styles.badge} method="post" action={SIGN_OUT_URL}>
      <span className={styles.name} title={name}>{name}</span>
      {left !== null && left > 0 && (
        <span
          className={left < WARN_MS ? `${styles.timer} ${styles.timerWarn}` : styles.timer}
          title="Time left in this session. Then you sign in again."
          aria-live={left < WARN_MS ? 'polite' : 'off'}
        >
          {timeLeft(left)}
        </span>
      )}
      {left !== null && left <= 0 ? (
        <a className={styles.signOut} href={`${BASE_URL}/auth/login?returnTo=${encodeURIComponent(here)}`}>
          Session ended – sign in again
        </a>
      ) : (
        <button className={styles.signOut} type="submit">Sign out</button>
      )}
    </form>
  );
}
