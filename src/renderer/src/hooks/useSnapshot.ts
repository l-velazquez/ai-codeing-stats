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

  const load = useCallback(async (target: RangeKey, refresh = false) => {
    const id = ++requestId.current;
    setRefreshing(true);
    setError(null);
    try {
      const next = await scan(target, refresh);
      if (id !== requestId.current) return;
      setSnapshot(next);
      setStatus("ready");
    } catch (reason) {
      if (id !== requestId.current) return;
      setError(reason instanceof Error ? reason.message : "The local scan could not finish.");
      // Keep a previous snapshot on screen if we have one; only a first-load
      // failure leaves the page with nothing to render.
      setStatus((current) => (current === "ready" ? "ready" : "error"));
    } finally {
      if (id === requestId.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    // Never gated on visibility: the window is created hidden and shown once it is ready.
    void load(range);
    // Updates arrive every few seconds while an agent works, and nobody can see
    // a hidden, minimised, or fully covered window. Remember that it fell behind
    // and catch up the moment it is visible again.
    let stale = false;
    const unsubscribe = window.azulCode?.onStatsChanged?.(() => {
      if (document.visibilityState === "hidden") stale = true;
      else void load(range);
    });
    const catchUp = () => {
      if (!stale || document.visibilityState === "hidden") return;
      stale = false;
      void load(range);
    };
    document.addEventListener("visibilitychange", catchUp);
    const unsubscribeState = window.azulCode?.menuBar?.onChange((state) => {
      if (state.error) setError(state.error);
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
