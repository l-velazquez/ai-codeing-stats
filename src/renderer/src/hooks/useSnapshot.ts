import { useCallback, useEffect, useRef, useState } from "react";
import type { RangeKey, StatsSnapshot, SubscriptionUsage } from "@shared/types";
import { scan } from "@renderer/lib/bridge";

export type SnapshotStatus = "loading" | "ready" | "error";

export interface SnapshotState {
  readonly snapshot: StatsSnapshot | null;
  readonly status: SnapshotStatus;
  readonly error: string | null;
  /** True while re-scanning with a previous snapshot still on screen. */
  readonly refreshing: boolean;
  readonly reload: () => void;
  readonly applySubscriptions: (subscriptions: SubscriptionUsage[]) => void;
  readonly setError: (message: string | null) => void;
}

/**
 * An explicit status replaces the old `!snapshot ? <LoadingScreen/>` test.
 * That test could not distinguish "still loading" from "failed with nothing to
 * show", so a failed scan rendered the error banner and a permanently spinning
 * "Reading local usage" panel at the same time, with no way out.
 */
export function useSnapshot(range: RangeKey): SnapshotState {
  const [snapshot, setSnapshot] = useState<StatsSnapshot | null>(null);
  const [status, setStatus] = useState<SnapshotStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const requestId = useRef(0);
  /** Main has announced new usage or a failed scan since the last load began, or that load failed. */
  const stale = useRef(false);

  const load = useCallback(async (target: RangeKey, refresh = false) => {
    const id = ++requestId.current;
    // Cleared at the start, so an update that lands during the load still counts.
    stale.current = false;
    setRefreshing(true);
    setError(null);
    try {
      const next = await scan(target, refresh);
      if (id !== requestId.current) return;
      setSnapshot(next);
      setStatus("ready");
    } catch (reason) {
      if (id !== requestId.current) return;
      stale.current = true;
      setError(reason instanceof Error ? reason.message : "The local scan could not finish.");
      // Keep a previous snapshot on screen if we have one; only a first-load
      // failure leaves the page with nothing to render.
      setStatus((current) => (current === "ready" ? "ready" : "error"));
    } finally {
      if (id === requestId.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    // Not held back when hidden: the window is created hidden and shown once ready.
    void load(range);
    // Updates arrive every few seconds while an agent works. Nobody can see a
    // hidden, minimised, or fully covered window, so it only notes that it fell
    // behind and catches up as soon as it is visible.
    const catchUp = () => {
      if (stale.current && document.visibilityState !== "hidden") void load(range);
    };
    const unsubscribe = window.azulCode?.onStatsChanged?.(() => {
      stale.current = true;
      catchUp();
    });
    document.addEventListener("visibilitychange", catchUp);
    const unsubscribeState = window.azulCode?.menuBar?.onChange((state) => {
      if (state.error) {
        stale.current = true;
        setError(state.error);
      } else if (!state.refreshing) {
        // The scan after a failure announces no update if usage has not moved
        // again, which would leave the error, or an update missed because of it.
        catchUp();
      }
    });
    return () => {
      unsubscribe?.();
      unsubscribeState?.();
      document.removeEventListener("visibilitychange", catchUp);
      requestId.current += 1;
    };
  }, [load, range]);

  const reload = useCallback(() => void load(range, true), [load, range]);

  const applySubscriptions = useCallback((subscriptions: SubscriptionUsage[]) => {
    setSnapshot((current) => (current ? { ...current, subscriptions } : current));
  }, []);

  return { snapshot, status, error, refreshing, reload, applySubscriptions, setError };
}
