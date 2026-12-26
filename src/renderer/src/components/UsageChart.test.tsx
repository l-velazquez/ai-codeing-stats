import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DailyPoint, Provider } from "@shared/types";
import { UsageChart } from "./UsageChart";

const WIDTH = 600; // The chart's width until its first resize notification.
let resize: (width: number) => void;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) {
      resize = (width) => callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

function days(count: number, cost = 1): DailyPoint[] {
  return Array.from({ length: count }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    cost: cost * 3, sessions: 1, tokens: 100,
    byProvider: { codex: cost, claude: cost, opencode: cost },
  }));
}

const slider = () => screen.getByRole<HTMLInputElement>("slider", { name: "Inspect daily spend" });
const hoverDay = (index: number, count: number, width = WIDTH) =>
  fireEvent.mouseMove(slider(), { clientX: (index + 0.5) * width / count });

/** What is painted: the bars in the shared group, and the selected day's bar above it. */
function chart(container: HTMLElement) {
  const group = container.querySelector("svg g:has(> g)")!;
  const bars = [...group.children];
  const next = group.nextElementSibling;
  return {
    bars,
    fade: group.getAttribute("opacity"),
    hidden: bars.flatMap((bar, i) => bar.getAttribute("visibility") === "hidden" ? [i] : []),
    selected: next?.tagName === "g" ? next : null,
  };
}

it("changes only the selected day when the hover moves", async () => {
  const { container } = render(<UsageChart data={days(400)} highlight={null} />);
  hoverDay(10, 400);
  const changed: MutationRecord[] = [];
  const observer = new MutationObserver((records) => changed.push(...records));
  observer.observe(chart(container).bars[0].parentElement!, { attributes: true, childList: true, subtree: true });
  hoverDay(300, 400);
  await Promise.resolve();
  observer.disconnect();
  expect(chart(container).hidden).toEqual([300]);
  expect(new Set(changed.map(({ target }) => target))).toEqual(new Set([chart(container).bars[10], chart(container).bars[300]]));
});

it.each<Provider | null>([null, "claude"])("draws the first, middle and last day once at full strength with highlight %s", (highlight) => {
  const { container } = render(<UsageChart data={days(30)} highlight={highlight} />);
  expect(chart(container)).toMatchObject({ fade: "1", hidden: [], selected: null });
  for (const index of [0, 15, 29]) {
    hoverDay(index, 30);
    const { bars, fade, hidden, selected } = chart(container);
    expect(fade).toBe("0.55");
    expect(hidden).toEqual([index]);
    // Same segments, size, position and highlight as the bar it stands in for.
    expect(selected?.innerHTML).toBe(bars[index].innerHTML);
  }
});

it("restores every bar when the pointer leaves or Escape is pressed", () => {
  const { container } = render(<UsageChart data={days(30)} highlight={null} />);
  for (const leave of [() => fireEvent.mouseLeave(slider()), () => fireEvent.keyDown(slider(), { key: "Escape" })]) {
    hoverDay(3, 30);
    hoverDay(20, 30);
    leave();
    expect(chart(container)).toMatchObject({ fade: "1", hidden: [], selected: null });
  }
});

it("follows data that changes while a day is selected", () => {
  const { container, rerender } = render(<UsageChart data={days(30)} highlight={null} />);
  hoverDay(29, 30);
  // The window slides by one day, so the element for each index is a different one.
  rerender(<UsageChart data={days(31, 2).slice(1)} highlight={null} />);
  expect(chart(container).hidden).toEqual([29]);
  expect(chart(container).selected?.innerHTML).toBe(chart(container).bars[29].innerHTML);
  // Fewer days than the selected index: the last one is selected.
  rerender(<UsageChart data={days(5)} highlight={null} />);
  expect(chart(container).hidden).toEqual([4]);
  rerender(<UsageChart data={[]} highlight={null} />);
  expect(screen.getByText("No recorded usage in this range")).toBeInTheDocument();
  rerender(<UsageChart data={days(30)} highlight={null} />);
  expect(chart(container).hidden).toHaveLength(1);
});

it("moves the selected bar with the others when resized", () => {
  const { container } = render(<UsageChart data={days(30)} highlight={null} />);
  hoverDay(12, 30);
  const before = chart(container).selected?.innerHTML;
  act(() => resize(300));
  const { bars, hidden, selected } = chart(container);
  expect(hidden).toEqual([12]);
  expect(selected?.innerHTML).not.toBe(before);
  expect(selected?.innerHTML).toBe(bars[12].innerHTML);
});

it("handles a single day and a day without cost", () => {
  const { container, rerender } = render(<UsageChart data={days(1)} highlight={null} />);
  hoverDay(0, 1);
  expect(chart(container).hidden).toEqual([0]);
  expect(chart(container).selected?.querySelectorAll("rect")).toHaveLength(3);
  rerender(<UsageChart data={days(1, 0)} highlight={null} />);
  expect(chart(container).selected?.querySelectorAll("rect")).toHaveLength(0);
  expect(slider()).toHaveAttribute("aria-valuetext", "Jan 1, $0.00, 1 session. ");
});
