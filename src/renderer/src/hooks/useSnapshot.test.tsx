import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RangeKey } from "@shared/types";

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

  function show(next: DocumentVisibilityState) {
    visibility = next;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  }

  beforeEach(() => {
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    window.azulCode = {
      onStatsChanged: (listener: () => void) => {
        statsChanged = listener;
        return () => { statsChanged = () => {}; };
      },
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

  it("follows every update while visible", async () => {
    renderHook(() => useSnapshot("30d"));
    await flush();
    act(() => statsChanged());
    act(() => statsChanged());
    await flush();
    expect(calls).toHaveLength(3);
  });

  it("skips updates while hidden and catches up once, at once, when shown", async () => {
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    show("hidden");
    for (let update = 0; update < 5; update += 1) act(() => statsChanged());
    await flush();
    expect(calls).toHaveLength(1);

    impl = async () => snapshotFixture(42);
    show("visible");
    // Synchronously, so old numbers are never on screen without a refresh under way.
    expect(calls).toHaveLength(2);
    expect(result.current.refreshing).toBe(true);
    await flush();
    expect(result.current.snapshot?.summary.cost).toBe(42);

    show("hidden");
    show("visible");
    await flush();
    expect(calls).toHaveLength(2);
  });

  it("does not reload on return when nothing changed", async () => {
    renderHook(() => useSnapshot("30d"));
    await flush();
    show("hidden");
    show("visible");
    await flush();
    expect(calls).toHaveLength(1);
  });

  it("keeps the last numbers and says so when the catch-up scan fails", async () => {
    const { result } = renderHook(() => useSnapshot("30d"));
    await flush();
    show("hidden");
    act(() => statsChanged());
    impl = async () => { throw new Error("disk unavailable"); };
    show("visible");
    await flush();
    expect(result.current.status).toBe("ready");
    expect(result.current.error).toBe("disk unavailable");

    impl = async () => snapshotFixture(7);
    act(() => statsChanged());
    await flush();
    expect(result.current.error).toBeNull();
    expect(result.current.snapshot?.summary.cost).toBe(7);
  });
});
