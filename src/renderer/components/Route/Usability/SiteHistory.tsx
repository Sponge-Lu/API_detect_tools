import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  historyScopeKey,
  type HistoryEndpointTrack,
  type RouteHistorySnapshot,
} from '../../../../shared/types/route-proxy';

// null means standalone, undefined means the page is awaiting its first snapshot.
const HistoryContext = createContext<RouteHistorySnapshot | undefined | null>(null);

function useHistoryPoll<T>(load: (() => Promise<T | undefined>) | null): T | undefined {
  const [result, setResult] = useState<{ load: typeof load; data: T }>();
  useEffect(() => {
    if (!load) return;
    let cancelled = false;
    let pending = false;
    const poll = async () => {
      if (cancelled || pending) return;
      pending = true;
      try {
        const data = await load();
        if (!cancelled && data !== undefined) setResult({ load, data });
      } catch {
        // Keep the last successful snapshot until the next poll.
      } finally {
        pending = false;
      }
    };
    // Let a same-turn unmount (including StrictMode replay) cancel the initial read.
    queueMicrotask(poll);
    const timer = setInterval(poll, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [load]);
  return result?.load === load ? result.data : undefined;
}

async function loadSnapshot() {
  const response = await window.electronAPI.route?.getHistorySnapshot();
  return response?.success ? response.data : undefined;
}

export function SiteHistoryProvider({ children }: { children: ReactNode }) {
  const snapshot = useHistoryPoll(loadSnapshot);
  return <HistoryContext.Provider value={snapshot}>{children}</HistoryContext.Provider>;
}

async function loadTracks(
  siteId?: string,
  accountId?: string
): Promise<HistoryEndpointTrack[] | undefined> {
  const response = await window.electronAPI.route?.getHistoryBuckets({
    window: '48h',
    bucketSize: '2h',
    siteId,
    accountId,
  });
  return response?.success ? response.data : undefined;
}

async function loadEndpoints() {
  const tracks = await loadTracks();
  return tracks?.map(track => track.targetEndpoint);
}

export function useHistoryEndpoints() {
  const snapshot = useContext(HistoryContext);
  const endpoints = useHistoryPoll(snapshot === null ? loadEndpoints : null);
  return snapshot === null ? endpoints : snapshot?.endpoints;
}

export function useHistoryTracks(siteId: string, accountId: string) {
  const snapshot = useContext(HistoryContext);
  const load = useCallback(() => loadTracks(siteId, accountId), [siteId, accountId]);
  const tracks = useHistoryPoll(snapshot === null ? load : null);
  return useMemo(
    () =>
      snapshot === null
        ? tracks
        : (snapshot?.tracksByScope[historyScopeKey(siteId, accountId)] ?? []),
    [snapshot, siteId, accountId, tracks]
  );
}
