import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuBarState } from "@shared/menuBar";
import type { RangeKey, StatsSnapshot } from "@shared/types";
import { StatsService } from "../../../main/statsService";

/**
 * Backed by a plain function rather than vi.fn(). A spy records the promise it
 * returned and derives a tracking promise from it; when the call rejects, that
 * derived promise has no catch attached and surfaces as an unhandled rejection
 * even though this hook handled the original. Calls are recorded by hand
 * instead, which keeps the failure paths assertable.
 */
let impl: (range: RangeKey) => Promise<unknown> = async () => ({});
const calls: RangeKey[] = [];

vi.mock("@renderer/lib/bridge", () => ({
  scan: (range: RangeKey) => {
    calls.push(range);
    return impl(range);
  },
}));

const { useSnapshot } = await import("./useSnapshot");

function snapshotFixture(cost: number) {
  return { generatedAt: Date.now(), summary: { cost }, subscriptions: [], warnings: [] } as never;
}

// Inside act, so pending updates are applied before it returns, however busy the machine is.
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

beforeEach(() => {
  calls.length = 0;
  impl = async () => snapshotFixture(1);
});

describe("useSnapshot", () => {
  it("reaches ready with the scanned snapshot", async () => {
    impl = async () => snapshotFixture(12);
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    expect(result.current.status).toBe("ready");
    expect(result.current.error).toBeNull();
  });

  it("reports a first-load failure as error, never as endless loading", async () => {
    impl = async () => {
      throw new Error("no transcripts");
    };
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    // The old code kept snapshot null and rendered the loading panel forever,
    // with the error banner above it and no way out.
    expect(result.current.status).toBe("error");
    expect(result.current.error).toBe("no transcripts");
    expect(result.current.snapshot).toBeNull();
  });

  it("retries after a failure", async () => {
    let call = 0;
    impl = async () => {
      if (call++ === 0) throw new Error("boom");
      return snapshotFixture(3);
    };
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    expect(result.current.status).toBe("error");

    act(() => result.current.reload());
    await flush();
    expect(result.current.status).toBe("ready");
    expect(result.current.error).toBeNull();
  });

  it("keeps a good snapshot on screen when a later scan fails", async () => {
    let call = 0;
    impl = async () => {
      if (call++ === 0) return snapshotFixture(5);
      throw new Error("transient");
    };
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    expect(result.current.status).toBe("ready");

    act(() => result.current.reload());
    await flush();
    // A transient failure must not blank a dashboard that is already useful.
    expect(result.current.error).toBe("transient");
    expect(result.current.status).toBe("ready");
    expect(result.current.snapshot).not.toBeNull();
  });

  it("rescans when the range changes", async () => {
    const { rerender } = renderHook(({ range }) => useSnapshot(range), {
      initialProps: { range: "30d" as RangeKey },
    });
    await flush();
    expect(calls).toContain("30d");

    rerender({ range: "7d" });
    await flush();
    expect(calls).toContain("7d");
  });
});

describe("useSnapshot while the window cannot be seen", () => {
  let visibility: DocumentVisibilityState = "visible";
  let statsChanged = () => {};
  let stateChanged = (_state: MenuBarState) => {};

  function show(next: DocumentVisibilityState) {
    visibility = next;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  }
  const update = () => act(() => statsChanged());
  const scanned = (error: string | null) => act(() => stateChanged({ summary: null, refreshing: false, error }));

  beforeEach(() => {
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    window.azulCode = {
      onStatsChanged: (listener: () => void) => {
        statsChanged = listener;
        return () => { statsChanged = () => {}; };
      },
      menuBar: { onChange: (listener: (state: MenuBarState) => void) => {
        stateChanged = listener;
        return () => { stateChanged = () => {}; };
      } },
    } as unknown as typeof window.azulCode;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete window.azulCode;
  });

  it("loads the first snapshot even when the window starts hidden", async () => {
    visibility = "hidden";
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    expect(calls).toEqual(["30d"]);
    expect(result.current.status).toBe("ready");
  });

  it("follows every update while visible, and good scans alone load nothing", async () => {
    renderHook(() => useSnapshot("30d"));
    await flush();
    update();
    scanned(null);
    update();
    scanned(null);
    await flush();
    expect(calls).toHaveLength(3);
  });

  it("skips updates while hidden and catches up once, at once, when shown", async () => {
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    show("hidden");
    const before = result.current.snapshot;
    for (let count = 0; count < 5; count += 1) { update(); scanned(null); }
    await flush();
    expect(calls).toHaveLength(1);
    // The daily cost index and project commits re-read when this changes, so they wait too.
    expect(result.current.snapshot).toBe(before);

    impl = async () => snapshotFixture(42);
    show("visible");
    // Synchronously, so old numbers are never on screen without a refresh under way.
    expect(calls).toHaveLength(2);
    expect(result.current.refreshing).toBe(true);
    await flush();
    expect(result.current.snapshot?.summary.cost).toBe(42);

    // Nothing new since: hiding and showing again costs nothing.
    show("hidden");
    show("visible");
    await flush();
    expect(calls).toHaveLength(2);
  });

  it("keeps an update that lands between the window appearing and its event", async () => {
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    show("hidden");
    update();
    visibility = "visible";
    impl = async () => snapshotFixture(8);
    update();
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(result.current.snapshot?.summary.cost).toBe(8);
    expect(calls).toHaveLength(2);
  });

  it("keeps an update that arrives hidden while an earlier load is still running", async () => {
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    let finish = (_value: unknown) => {};
    impl = () => new Promise((resolve) => { finish = resolve; });
    update();
    show("hidden");
    update();
    await act(async () => finish(snapshotFixture(2)));
    expect(result.current.snapshot?.summary.cost).toBe(2);

    impl = async () => snapshotFixture(3);
    show("visible");
    await flush();
    expect(result.current.snapshot?.summary.cost).toBe(3);
  });

  it("recovers by itself when the catch-up fails and usage does not move again", async () => {
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    show("hidden");
    update();
    scanned("disk unavailable");
    impl = async () => { throw new Error("disk unavailable"); };
    show("visible");
    await flush();
    expect(result.current.status).toBe("ready");
    expect(result.current.error).toBe("disk unavailable");
    expect(calls).toHaveLength(2);

    // Main reports the good scan, but no stats-changed: the revision was already published.
    impl = async () => snapshotFixture(7);
    scanned(null);
    await flush();
    expect(result.current.error).toBeNull();
    expect(result.current.snapshot?.summary.cost).toBe(7);
    scanned(null);
    await flush();
    expect(calls).toHaveLength(3);
  });

  it("recovers when a scan failed and came back entirely while hidden", async () => {
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    show("hidden");
    scanned("disk unavailable");
    scanned(null);
    expect(result.current.error).toBe("disk unavailable");
    expect(calls).toHaveLength(1);
    impl = async () => snapshotFixture(9);
    show("visible");
    await flush();
    expect(result.current.error).toBeNull();
    expect(result.current.snapshot?.summary.cost).toBe(9);
  });

  describe("driven by the service that announces updates", () => {
    let revision = 1;
    let broken = false;
    let service: StatsService;

    beforeEach(async () => {
      revision = 1;
      broken = false;
      service = new StatsService({
        refresh: async () => { if (broken) throw new Error("disk unavailable"); },
        read: () => ({ ...(snapshotFixture(revision) as StatsSnapshot), providers: [], sources: [] }),
        revision: () => revision,
      });
      // The same two messages index.ts broadcasts.
      service.subscribe((state, updated) => { stateChanged(state); if (updated) statsChanged(); });
      impl = (range) => service.read(range);
      await service.refresh({ silent: true });
    });

    const scan = () => act(async () => { await service.refresh({ silent: true }); });

    it("shows current usage after an update, a failure, and a recovery that announces nothing", async () => {
      const { result } = renderHook(() => useSnapshot("30d"));
      await flush();
      show("hidden");
      revision = 2;
      await scan();
      broken = true;
      await scan();
      show("visible");
      await flush();
      expect(result.current.error).toBe("disk unavailable");
      expect(result.current.snapshot?.summary.cost).toBe(1);

      broken = false;
      await scan();
      await flush();
      expect(result.current.error).toBeNull();
      expect(result.current.snapshot?.summary.cost).toBe(2);
    });

    it("reloads on return when the day changed while hidden, though usage did not", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15, 23, 50) });
      try {
        renderHook(() => useSnapshot("30d"));
        await scan();
        await flush();
        show("hidden");
        await scan();
        calls.length = 0;
        vi.setSystemTime(new Date(2026, 5, 16, 0, 10));
        await scan();
        expect(calls).toHaveLength(0);
        show("visible");
        expect(calls).toHaveLength(1);
        await flush();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
