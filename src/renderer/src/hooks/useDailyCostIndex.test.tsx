import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { DailyCost } from "@shared/types";
import { demoSnapshot } from "@renderer/demo";
import { useDailyCostIndex } from "./useDailyCostIndex";

const requests: string[] = [];
let answer: () => Promise<DailyCost[]>;

beforeEach(() => {
  requests.length = 0;
  answer = async () => [{ date: "2026-06-01", cost: 1.5, sessions: 2 }];
  window.azulCode = {
    scan: (range: string) => { requests.push(`scan ${range}`); return new Promise(() => {}); },
    dailyCosts: () => { requests.push("daily"); return answer(); },
  } as unknown as typeof window.azulCode;
});

afterEach(() => { delete window.azulCode; });

it("reads the narrow call once per snapshot, never the whole history", async () => {
  const { result, rerender } = renderHook(({ at }) => useDailyCostIndex(at), { initialProps: { at: 1 } });
  await waitFor(() => expect(result.current.get("2026-06-01")).toEqual({ cost: 1.5, sessions: 2 }));
  rerender({ at: 1 });
  expect(requests).toEqual(["daily"]);

  answer = async () => [{ date: "2026-06-01", cost: 9, sessions: 3 }];
  rerender({ at: 2 });
  await waitFor(() => expect(result.current.get("2026-06-01")?.cost).toBe(9));
  expect(requests).toEqual(["daily", "daily"]);
});

it("keeps the last index when a read fails, and recovers on the next snapshot", async () => {
  const { result, rerender } = renderHook(({ at }) => useDailyCostIndex(at), { initialProps: { at: 1 } });
  await waitFor(() => expect(result.current.size).toBe(1));
  answer = () => Promise.reject(new Error("disk unavailable"));
  rerender({ at: 2 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(result.current.get("2026-06-01")?.cost).toBe(1.5);

  answer = async () => [{ date: "2026-06-02", cost: 4, sessions: 1 }];
  rerender({ at: 3 });
  await waitFor(() => expect(result.current.get("2026-06-02")?.cost).toBe(4));
});

it("serves the demo history in a plain browser", async () => {
  delete window.azulCode;
  const { result } = renderHook(() => useDailyCostIndex(1));
  await waitFor(() => expect(result.current.size).toBeGreaterThan(0));
  expect([...result.current]).toEqual(
    demoSnapshot("all").daily.map(({ date, cost, sessions }) => [date, { cost, sessions }]),
  );
});
