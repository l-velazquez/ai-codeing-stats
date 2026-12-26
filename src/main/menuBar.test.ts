import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuBarState, MenuBarSummary } from "../shared/menuBar";
import { DEFAULT_SETTINGS, type Settings } from "../shared/settings";
import type { StatsService } from "./statsService";

const electron = vi.hoisted(() => {
  class FakeTray {
    static all: FakeTray[] = [];
    readonly setTitle = vi.fn();
    readonly setToolTip = vi.fn();
    readonly setIgnoreDoubleClickEvents = vi.fn();
    readonly on = vi.fn();
    readonly destroy = vi.fn();
    constructor() { FakeTray.all.push(this); }
  }
  return { FakeTray };
});

vi.mock("electron", () => ({
  BrowserWindow: class {},
  Menu: { buildFromTemplate: vi.fn() },
  nativeImage: { createFromPath: () => ({ addRepresentation: vi.fn(), setTemplateImage: vi.fn(), toPNG: () => Buffer.alloc(0) }) },
  nativeTheme: { shouldUseDarkColors: true },
  screen: { on: vi.fn(), removeListener: vi.fn() },
  Tray: electron.FakeTray,
}));
vi.mock("../../resources/trayTemplate.png?asset", () => ({ default: "tray.png" }));
vi.mock("../../resources/trayTemplate@2x.png?asset", () => ({ default: "tray@2x.png" }));

const { MenuBar } = await import("./menuBar");

const NOON = new Date(2026, 0, 15, 12, 0, 0).getTime();
const settings: Settings = { ...DEFAULT_SETTINGS, menuBarEnabled: true, menuBarDisplay: "cost" };

function summary(patch: Partial<MenuBarSummary> = {}): MenuBarSummary {
  return {
    day: "2026-01-15", updatedAt: Date.now(), cost: 1.25, tokens: 100, pricedPercent: 1, providers: [],
    sources: [{ provider: "claude", state: "connected" }] as unknown as MenuBarSummary["sources"],
    subscriptions: [], ...patch,
  };
}

/** Stands in for StatsService: `publish` is what a finished scan pass does. */
function harness(initial: MenuBarState = { summary: summary(), refreshing: false, error: null }) {
  let state = initial;
  let listener = () => {};
  const stats = {
    getState: () => state,
    subscribe: (next: () => void) => { listener = next; return () => { listener = () => {}; }; },
  } as unknown as StatsService;
  const menuBar = new MenuBar(stats, settings, vi.fn());
  return { menuBar, publish: (patch: Partial<MenuBarState>) => { state = { ...state, ...patch }; listener(); } };
}

const tray = () => electron.FakeTray.all.at(-1)!;
const titles = () => tray().setTitle.mock.calls.map(([title]) => title);
const tooltips = () => tray().setToolTip.mock.calls.map(([tooltip]) => tooltip as string);

describe("menu bar title and tooltip", () => {
  const platform = process.platform;
  beforeEach(() => {
    // The tray exists only on macOS; CI may run elsewhere.
    Object.defineProperty(process, "platform", { value: "darwin" });
    vi.useFakeTimers({ now: NOON });
    electron.FakeTray.all = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, "platform", { value: platform });
  });

  it("does not set an unchanged title again when only the scan time moved", () => {
    const { publish } = harness();
    for (let pass = 0; pass < 3; pass += 1) {
      vi.advanceTimersByTime(2_000);
      publish({ summary: summary() });
    }
    expect(titles()).toEqual(["$1.25"]);
    expect(new Set(tooltips()).size).toBe(4);
    expect(tooltips()).toHaveLength(4);
  });

  it("sets a changed title when the tooltip reads the same", () => {
    const { publish } = harness();
    // Two passes within one second share a scan time.
    publish({ summary: summary({ cost: 1.5 }) });
    expect(titles()).toEqual(["$1.25", "$1.50"]);
    expect(tooltips()).toHaveLength(1);
  });

  it("sets neither when nothing changed", () => {
    const { publish } = harness();
    publish({ refreshing: true });
    publish({ refreshing: false });
    expect(titles()).toHaveLength(1);
    expect(tooltips()).toHaveLength(1);
  });

  it("gives a re-enabled menu bar both texts, even if they did not change", () => {
    const { menuBar } = harness();
    const first = tray();
    menuBar.configure({ ...settings, menuBarEnabled: false });
    expect(first.destroy).toHaveBeenCalledOnce();
    menuBar.configure(settings);
    expect(tray()).not.toBe(first);
    expect(titles()).toEqual(["$1.25"]);
    expect(tooltips()).toEqual([first.setToolTip.mock.calls[0]![0]]);
  });

  it("gives a re-enabled menu bar what was published while it was off", () => {
    const { menuBar, publish } = harness();
    menuBar.configure({ ...settings, menuBarEnabled: false });
    vi.advanceTimersByTime(2_000);
    publish({ summary: summary({ cost: 2 }) });
    menuBar.configure(settings);
    expect(electron.FakeTray.all).toHaveLength(2);
    expect(titles()).toEqual(["$2.00"]);
    expect(tooltips()).toHaveLength(1);
  });

  it("marks the title and explains it in the tooltip when a scan fails, then recovers", () => {
    const { publish } = harness();
    publish({ error: "disk unavailable" });
    // The same failure again changes neither text.
    publish({ error: "disk unavailable" });
    // Another failure changes only the explanation.
    publish({ error: "permission denied" });
    publish({ error: null });
    expect(titles()).toEqual(["$1.25", "$1.25*", "$1.25"]);
    expect(tooltips()).toHaveLength(4);
    expect(tooltips()[1]).toContain("Update failed: disk unavailable");
    expect(tooltips()[2]).toContain("Update failed: permission denied");
    expect(tooltips()[3]).toContain("Last scan:");
  });

  it("applies a display setting to the title without touching the tooltip", () => {
    const { menuBar } = harness();
    menuBar.configure({ ...settings, menuBarDisplay: "icon" });
    menuBar.configure({ ...settings, menuBarDisplay: "allowance" });
    menuBar.configure({ ...settings, menuBarDisplay: "allowance", theme: "light" });
    expect(titles()).toEqual(["$1.25", "", "Codex —"]);
    expect(tooltips()).toHaveLength(1);
  });
});
