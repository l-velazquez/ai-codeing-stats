import { useEffect, useMemo, useState } from "react";
import type { DailyCost } from "@shared/types";
import { fetchDailyCosts } from "@renderer/lib/bridge";

export interface DayCost {
  readonly sessions: number;
  readonly cost: number;
}

/**
 * Daily AI cost for every recorded day, independent of the selected range.
 *
 * The Contributions page pairs each day's commits with what that day cost,
 * which is the one place the app connects spend to output. It used to read
 * `snapshot.daily`, which only covers the selected range: on the default 30-day
 * range an older month showed no correlation at all, and on 7d the chips
 * vanished from most of the current month. This reads the full history through
 * its own narrow call: it runs again after every usage update, and asking for the
 * whole "all" snapshot made main re-aggregate and send every session each time.
 * App calls it once and shares the result with each page that needs it.
 */
export function useDailyCostIndex(generatedAt: number | null): Map<string, DayCost> {
  const [daily, setDaily] = useState<DailyCost[]>([]);

  useEffect(() => {
    let cancelled = false;
    void fetchDailyCosts()
      .then((next) => {
        if (!cancelled) setDaily(next);
      })
      .catch(() => {
        // The correlation chips are additive; losing them must not break the page.
      });
    return () => {
      cancelled = true;
    };
  }, [generatedAt]);

  return useMemo(() => {
    const map = new Map<string, DayCost>();
    for (const point of daily) map.set(point.date, { sessions: point.sessions, cost: point.cost });
    return map;
  }, [daily]);
}
