import { afterEach, expect, it, vi } from "vitest";
import { LIVE_INTERVAL_MS, StatsService } from "./statsService";
import type { StatsSnapshot } from "../shared/types";

const snapshot = () => ({ generatedAt: Date.now(), summary: { cost: 12, totalTokens: 1000, pricedPercent: 1 },
  providers: [], sources: [], subscriptions: [] }) as unknown as StatsSnapshot;

afterEach(() => vi.useRealTimers());

it("coalesces simultaneous panel, dashboard and refresh requests into one scan", async () => {
  let release!: () => void;
  const refresh = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
  const read = vi.fn(snapshot);
  const service = new StatsService({ refresh, read });
  const events = vi.fn();
  service.subscribe(events);
  const first = service.refresh();
  expect(service.refresh()).toBe(first);
  const dashboard = service.read("30d");
  await Promise.resolve();
  expect(refresh).toHaveBeenCalledTimes(1);
  release();
  await Promise.all([first, dashboard]);
  expect(service.getState().refreshing).toBe(false);
  expect(service.getState().summary?.cost).toBe(12);
  expect(events.mock.calls.filter((call) => call[1] === true)).toHaveLength(1);
  await service.read("all");
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("retains previous values on failure and recovers on the next refresh", async () => {
  let fail = false;
  const service = new StatsService({ refresh: async () => { if (fail) throw new Error("disk unavailable"); }, read: snapshot });
  await service.refresh();
  const summary = service.getState().summary;
  fail = true;
  await service.refresh();
  expect(service.getState()).toMatchObject({ summary, refreshing: false, error: "disk unavailable" });
  await expect(service.read("7d")).rejects.toThrow("disk unavailable");
  fail = false;
  await service.refresh();
  expect(service.getState().error).toBeNull();
});

it("refreshes without a renderer, at local midnight, and stops cleanly", async () => {
  vi.useFakeTimers();
  // Two seconds short of midnight, so the rollover lands before a whole interval.
  vi.setSystemTime(new Date(2026, 8, 5, 23, 59, 58));
  const refresh = vi.fn(async () => {});
  const service = new StatsService({ refresh, read: snapshot });
  service.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(service.getState().summary?.day).toBe("2026-09-05");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(service.getState().summary?.day).toBe("2026-09-06");
  await vi.advanceTimersByTimeAsync(LIVE_INTERVAL_MS);
  expect(refresh).toHaveBeenCalledTimes(3);
  service.stop();
  await vi.advanceTimersByTimeAsync(LIVE_INTERVAL_MS * 20);
  expect(refresh).toHaveBeenCalledTimes(3);
  service.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(4);
  service.stop();
});

it("keeps a background tick quiet until the underlying usage actually changes", async () => {
  let revision = 7;
  let foundUsage = false;
  // A real scan moves the revision while it runs, not before it is asked to.
  const service = new StatsService({
    refresh: async () => { if (foundUsage) revision += 1; },
    read: snapshot,
    revision: () => revision,
  });
  const events = vi.fn();
  service.subscribe(events);

  await service.refresh({ silent: true });
  events.mockClear();
  await service.refresh({ silent: true });
  // The state still goes out -- the menu bar reads its scan time from it -- but
  // nothing tells the renderers to re-aggregate, and no spinner is raised.
  expect(events).toHaveBeenCalledTimes(1);
  expect(events.mock.calls.map((call) => call[1])).toEqual([false]);
  expect(events.mock.calls.every((call) => call[0].refreshing === false)).toBe(true);

  foundUsage = true;
  await service.refresh({ silent: true });
  expect(events.mock.calls.at(-1)?.[1]).toBe(true);
});

it("shows the spinner for a refresh the user asked for", async () => {
  const service = new StatsService({ refresh: async () => {}, read: snapshot, revision: () => 1 });
  await service.refresh({ silent: true });
  const events = vi.fn();
  service.subscribe(events);
  const pending = service.refresh();
  expect(events.mock.calls.at(-1)?.[0].refreshing).toBe(true);
  await pending;
  expect(events.mock.calls.at(-1)?.[0].refreshing).toBe(false);
  // An unchanged revision must not stop a manual refresh from reporting back.
  expect(events.mock.calls.at(-1)?.[1]).toBe(false);
});

it("passes reported files on, and never lets them stand in for a full pass", async () => {
  const releases: (() => void)[] = [];
  const refresh = vi.fn((_paths?: readonly string[] | null) => new Promise<void>((resolve) => { releases.push(resolve); }));
  const service = new StatsService({ refresh, read: snapshot, revision: () => 1 });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const reported = service.refresh({ silent: true, paths: ["/a.jsonl"] });
  await settle();
  // The refresh button and the poll arrive while only one file is being read.
  const manual = service.refresh();
  void service.refresh({ silent: true });
  expect(service.getState().refreshing).toBe(true);
  releases[0]();
  await settle();
  expect(refresh.mock.calls).toEqual([[["/a.jsonl"]], []]);
  expect(service.getState().refreshing).toBe(true);
  releases[1]();
  await Promise.all([reported, manual]);
  expect(service.getState().refreshing).toBe(false);

  // A full pass covers a report that comes in meanwhile, and no paths means a full pass.
  const full = service.refresh({ silent: true, paths: null });
  await settle();
  void service.refresh({ silent: true, paths: ["/b.jsonl"] });
  releases[2]();
  await full;
  expect(refresh.mock.calls.slice(2)).toEqual([[]]);
});

it("checks everything after a failed pass, whatever was reported since", async () => {
  let fail = true;
  const refresh = vi.fn(async (_paths?: readonly string[] | null) => { if (fail) throw new Error("disk unavailable"); });
  const service = new StatsService({ refresh, read: snapshot });
  await service.refresh({ silent: true });
  fail = false;
  await service.refresh({ silent: true, paths: ["/a.jsonl"] });
  await service.refresh({ silent: true, paths: ["/b.jsonl"] });
  expect(refresh.mock.calls).toEqual([[], [], [["/b.jsonl"]]]);
});

it("publishes prices changed before refresh and then leaves idle scans quiet", async () => {
  let revision = 1;
  const service = new StatsService({ refresh: async () => {}, read: snapshot, revision: () => revision });
  const events = vi.fn();
  service.subscribe(events);
  await service.refresh({ silent: true });
  expect(events.mock.calls.at(-1)?.[1]).toBe(true);
  events.mockClear();

  revision += 1;
  await service.refresh({ silent: true });
  await service.refresh({ silent: true });
  expect(events.mock.calls.map((call) => call[1])).toEqual([true, false]);
});

it("passes a contribution-period cutoff through the coordinated cache read", async () => {
  const read = vi.fn(snapshot);
  const service = new StatsService({ refresh: async () => {}, read });
  const since = new Date(2026, 5, 1).getTime();
  await service.read("all", false, since);
  expect(read).toHaveBeenLastCalledWith("all", false, since);
});

it("notifies renderers at midnight even when the usage revision is unchanged", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 8, 5, 23, 59, 58));
  const service = new StatsService({ refresh: async () => {}, read: snapshot, revision: () => 7 });
  const events = vi.fn();
  service.subscribe(events);
  service.start();
  await vi.advanceTimersByTimeAsync(0);
  events.mockClear();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(service.getState().summary?.day).toBe("2026-09-06");
  expect(events.mock.calls.at(-1)?.[1]).toBe(true);
  await vi.advanceTimersByTimeAsync(LIVE_INTERVAL_MS);
  expect(events.mock.calls.at(-1)?.[1]).toBe(false);
  service.stop();
});

it("does not restart a timer when stopped during an in-flight scan", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const service = new StatsService({ refresh: () => new Promise<void>((resolve) => { release = resolve; }), read: snapshot });
  service.start();
  await Promise.resolve();
  service.stop();
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
});
