'use client';
import { useCallback, useRef, useState } from 'react';
import Link from 'next/link';
import { apiFetch } from '../api/client.ts';
import { LoadingSpinner } from '../components/layout/LoadingSpinner.tsx';
import { useTimezoneTick } from '../stores/index.ts';
import { formatDateTime } from '../utils/formatting.ts';
import styles from '../views/HomePage.module.css';
import own from './RecentCalls.module.css';
import type { RecentCall, RecentCallsResult } from './recentCalls.ts';

/**
 * The latest calls of all rooms, newest first: when, which room, how long,
 * how many people, how good, how many issues. Loaded on demand, like the room
 * list, since it reads storage. No names of people.
 */

const STATUS: Record<RecentCall['status'], string> = {
  ended: '',
  'in-progress': 'in progress',
  'no-summary': 'no summary',
};

/** For a row whose summaries could not all be read (`RecentCall.incomplete`). */
const INCOMPLETE = 'A summary of this call could not be read: people, quality and issues may be too low. Refresh to try again.';

const minutes = (ms?: number): string => (ms === undefined ? '' : ms < 60_000 ? '<1 min' : `${Math.round(ms / 60_000)} min`);

export function RecentCalls() {
  const tz = useTimezoneTick();
  const [calls, setCalls] = useState<RecentCall[] | null>(null);
  const [partial, setPartial] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch('/api?recent=1', ac.signal);
      if (!res.ok) throw new Error(`The calls could not be listed (${res.status}).`);
      const body = (await res.json()) as RecentCallsResult;
      if (ac.signal.aborted) return;
      setCalls(body.calls ?? []);
      setPartial(Boolean(body.partial));
    } catch (err) {
      if (!ac.signal.aborted && (err as Error).name !== 'AbortError') {
        setError(err instanceof Error ? err.message : 'The calls could not be listed.');
      }
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
  }, []);

  return (
    <div className={styles.card}>
      <div className={styles.sectionHeader}>
        <h3 className={styles.title}>Recent calls</h3>
        <div className={styles.headerActions}>
          <button className={styles.btnPrimary} onClick={load} disabled={loading}>
            {loading ? 'Loading…' : calls ? 'Refresh' : 'Load recent calls'}
          </button>
        </div>
      </div>

      {loading && <LoadingSpinner>Loading calls...</LoadingSpinner>}
      {error && <p className={styles.empty}>{error}</p>}

      {calls && !loading && (
        <div className={own.scroll}>
          {calls.length === 0 ? (
            <p className={styles.empty}>No calls found.</p>
          ) : (
            <table className={own.table}>
              <thead>
                <tr>
                  <th>Last activity</th>
                  <th>Room</th>
                  <th className={own.num}>Duration</th>
                  <th className={own.num}>People</th>
                  <th className={own.num}>Quality</th>
                  <th className={own.num}>Issues</th>
                </tr>
              </thead>
              <tbody>
                {calls.map((call) => (
                  <tr key={`${call.roomId}/${call.callId}`}>
                    <td>{call.lastModified ? formatDateTime(call.lastModified, tz) : ''}</td>
                    <td className={own.room} title={call.roomId}>
                      <Link href={`/${encodeURIComponent(call.roomId)}/${encodeURIComponent(call.callId)}`}>{call.roomId}</Link>
                    </td>
                    <td className={own.num}>
                      {STATUS[call.status] ? (
                        <span className={own.status} title={call.incomplete ? INCOMPLETE : undefined}>
                          {call.incomplete ? 'summary unreadable' : STATUS[call.status]}
                        </span>
                      ) : (
                        <>
                          {minutes(call.durationInMs)}
                          {call.incomplete && <span className={own.status} title={INCOMPLETE}> incomplete</span>}
                        </>
                      )}
                    </td>
                    <td className={own.num}>{call.participants ?? ''}</td>
                    <td className={own.num}>{call.quality !== undefined ? `${call.quality.toFixed(1)}/5` : ''}</td>
                    <td className={own.num}>{call.issues ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {partial && (
            <p className={styles.empty}>Only the most recently active rooms were read; older calls may be missing.</p>
          )}
        </div>
      )}
    </div>
  );
}
