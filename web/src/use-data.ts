import { useEffect, useRef, useState } from 'preact/hooks';
import type { DashboardData } from './types.js';
import { applyEvent } from './live-event.js';
import { authHeaders, claimSession, eventsUrl, takeLoginCode } from './auth.js';

// EventSource.CLOSED, spelled out so a stubbed EventSource without the
// static constants (tests) still compares correctly.
const ES_CLOSED = 2;
// Backoff for reopening an EventSource the browser closed permanently.
const SSE_RETRY_MIN_MS = 2_000;
const SSE_RETRY_MAX_MS = 60_000;

export function useData() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [connError, setConnError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionInFlight, setActionInFlight] = useState(false);
  // The server refused this browser's session (none yet, expired, or the
  // server restarted): the page shows how to sign in instead of retrying.
  const [needsLogin, setNeedsLogin] = useState(false);
  const onRefreshed = useRef<(d: DashboardData) => void>(() => {});
  // Guards two manual refreshes from overlapping (rapid double-click).
  const refreshInFlight = useRef(false);
  // Monotonic request counter: get()/refresh() each grab the next value
  // before awaiting their fetch, then compare against the current value
  // right before applying the result. refreshInFlight only stops two
  // refreshes from overlapping each other — it says nothing about a plain
  // get() racing a refresh() (or a second get()). Without this, a slow
  // get() that started before a refresh() but resolves after it completes
  // would overwrite the fresh refreshed snapshot with stale data, and the
  // UI would silently revert until the next SSE broadcast. If a newer request has
  // been issued by the time this one resolves, its result is discarded.
  const requestSeq = useRef(0);

  const get = async () => {
    const seq = ++requestSeq.current;
    const d = await (await fetch('/api/data', { headers: authHeaders() })).json();
    if (seq !== requestSeq.current) return; // superseded by a newer request
    setData(d);
    setLoading(false);
  };

  const refresh = async () => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    const seq = ++requestSeq.current;
    try {
      const res = await fetch('/api/refresh', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() } });
      if (!res.ok) throw new Error(`refresh ${res.status}`);
      const d: DashboardData = await res.json();
      if (seq === requestSeq.current) {
        setData(d);
        setConnError(null);
        // onRefreshed (confetti) is NOT fired here: the server broadcasts
        // this same refresh over /api/events, and the SSE handler fires it
        // exactly once per new updatedAt. Firing here too would double it.
      }
    } catch (e) {
      if (seq === requestSeq.current) setConnError((e as Error).message);
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
      setLoading(false);
    }
  };

  // Resolves true when the action succeeded (callers announce it), false when
  // it failed — the failure itself is already surfaced via actionError.
  const act = async (body: object): Promise<boolean> => {
    setActionInFlight(true);
    try {
      const res = await fetch('/api/action', { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() }, body: JSON.stringify(body) });
      if (!res.ok) {
        let message = `action ${res.status}`;
        try {
          const j = await res.json();
          if (j.error) message = j.error;
        } catch { /* non-JSON error body, keep the status-based message */ }
        throw new Error(message);
      }
      const j = await res.json().catch(() => ({})) as { applied?: boolean };
      await get();
      // The server had nothing to dismiss (#222): its board differs from this
      // tab's. Say so rather than let the entry vanish and come back.
      if (j.applied === false) {
        setActionError('Nothing was dismissed: the server no longer shows that entry. The board has been reloaded.');
        return false;
      }
      setActionError(null);
      return true;
    } catch (e) {
      setActionError(`Action failed: ${(e as Error).message}`);
      return false;
    } finally {
      setActionInFlight(false);
    }
  };

  // updatedAt of the last SSE event seen; undefined = none yet this page
  // load. Fed to applyEvent (live-event.ts), which decides whether an event
  // is a genuinely fresh refresh (fire confetti) or a replay (connect
  // event, action re-broadcast, reconnect) — see that file for the rules.
  const lastEventAt = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    // Server pushes the current snapshot on connect and after every
    // refresh/mutation, replacing the old client-side poll timers (which
    // throttled in background tabs). EventSource reconnects on its own
    // after a transient network drop — but NOT after a non-200 response
    // (503 from the server's client cap, 403 from the origin check): then
    // it closes for good (readyState CLOSED) and we must open a new one
    // ourselves, with backoff so a full server isn't hammered.
    let es: EventSource;
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = SSE_RETRY_MIN_MS;

    const connect = () => {
      // Handlers close over this instance, not the outer es, so a late event
      // from a replaced source can't act on its successor.
      const source = new EventSource(eventsUrl());
      es = source;
      source.onopen = () => { retryDelay = SSE_RETRY_MIN_MS; };
      source.onmessage = (ev) => {
        let d: DashboardData;
        // A torn frame (server killed mid-write) must not throw inside
        // onmessage and vanish; surface it like any other connection blip.
        try {
          d = JSON.parse(ev.data) as DashboardData;
        } catch {
          setConnError('connection lost — retrying');
          return;
        }
        ++requestSeq.current; // supersede any in-flight get()/refresh()
        setData(d);
        setLoading(false);
        setConnError(null);
        const { fire, next } = applyEvent(lastEventAt.current, d);
        lastEventAt.current = next;
        if (fire) onRefreshed.current(d);
      };
      // Suppressed server ticks (content unchanged) send only the fresh
      // updatedAt so the header's "Updated Xm ago" tracks the last successful
      // check, not the last content change.
      source.addEventListener('tick', (ev) => {
        try {
          const { updatedAt } = JSON.parse((ev as MessageEvent).data) as { updatedAt: string | null };
          setData(d => d && { ...d, updatedAt });
          setConnError(null);
        } catch { /* torn frame; the next event corrects it */ }
      });
      // Fires on every reconnect attempt too; the banner clears on the next
      // successful message.
      source.onerror = () => {
        if (source.readyState !== ES_CLOSED) {
          setConnError('connection lost — retrying');
          return;
        }
        // The browser gave up on this EventSource. A 401 (no or stale session)
        // won't fix itself by retrying, and EventSource doesn't expose the
        // status, so ask /api/data once.
        source.close();
        void fetch('/api/data', { headers: authHeaders() }).then(r => {
          if (r.status === 401 && !disposed) { setNeedsLogin(true); if (retryTimer) clearTimeout(retryTimer); retryTimer = null; }
        }, () => {});
        const delay = retryDelay;
        retryDelay = Math.min(retryDelay * 2, SSE_RETRY_MAX_MS);
        setConnError(`connection lost — reconnecting in ${Math.round(delay / 1000)}s`);
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (!disposed) connect();
        }, delay);
      };
    };

    // Opened by `devhud open`: trade the one-time code for a session first.
    const code = takeLoginCode();
    if (code === null) connect();
    else void claimSession(code).then(ok => { if (disposed) return; if (ok) connect(); else setNeedsLogin(true); });
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      es.close();
    };
  }, []);

  const clearActionError = () => setActionError(null);

  return { data, loading, refreshing, connError, actionError, actionInFlight, needsLogin, refresh, act, onRefreshed, clearActionError };
}
