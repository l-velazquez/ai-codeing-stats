import type { ComponentType } from "react";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubCommitEntry, GitHubDay, GitHubMonthSnapshot } from "@shared/types";
import type { DayOrder } from "@shared/settings";
import type { DayCost } from "@renderer/hooks/useDailyCostIndex";
import { RefreshProvider } from "@renderer/providers/RefreshProvider";

// The page's cards are memoised, so the danger is one that keeps showing old data.
// These tests drive the page through each thing that can change on it, and check
// both sides: what had to change did, and nothing else was rendered again.

let costs = new Map<string, DayCost>();
/** Commit messages rendered since the last reset; each names its day. */
const renderedLines: string[] = [];
const renderedPanels: string[] = [];

vi.mock("@renderer/hooks/useDailyCostIndex", () => ({ useDailyCostIndex: () => costs }));
vi.mock("@renderer/lib/bridge", () => ({
  openUrl: () => {},
  readSettings: () => Promise.resolve({ invoiceExcludedRepos: [] }),
  writeSettings: () => Promise.resolve({}),
}));
vi.mock("@renderer/components/github/CommitLine", async (original) => {
  const { CommitLine } = await original<typeof import("@renderer/components/github/CommitLine")>();
  return { CommitLine: (props: Parameters<typeof CommitLine>[0]) => { renderedLines.push(props.commit.message.slice(0, 10)); return <CommitLine {...props} />; } };
});
vi.mock("@renderer/components/github/ShipStrips", async (original) => {
  const { ShipStrips } = await original<typeof import("@renderer/components/github/ShipStrips")>();
  return { ShipStrips: (props: Parameters<typeof ShipStrips>[0]) => { renderedPanels.push("ribbon"); return <ShipStrips {...props} />; } };
});
vi.mock("@renderer/components/primitives/CardTitle", async (original) => {
  const { CardTitle } = await original<typeof import("@renderer/components/primitives/CardTitle")>();
  return { CardTitle: (props: Parameters<typeof CardTitle>[0]) => { renderedPanels.push(String(props.children)); return <CardTitle {...props} />; } };
});

const { GithubPage } = await import("./GithubPage");

// The same page with memo switched off always renders from current props, which
// makes it the reference for what the memoised one must show.
vi.resetModules();
vi.doMock("react", async (original) => ({ ...await original<typeof import("react")>(), memo: (component: unknown) => component }));
const { GithubPage: UnmemoisedPage } = await import("./GithubPage");
const { RefreshProvider: UnmemoisedProvider } = await import("@renderer/providers/RefreshProvider");
vi.doUnmock("react");

const NOW = new Date(2026, 8, 20, 15, 0).getTime();
const REPOS = ["acme/webapp", "acme/infra", "me/dotfiles"];

function commit(date: string, index: number): GitHubCommitEntry {
  const [year, month, day] = date.split("-").map(Number);
  return { sha: `${date}-${index}`, message: `${date} change ${index}`, at: new Date(year, month - 1, day, 9 + index, 5).getTime(), url: "u" };
}

/** A month where the listed days have that many commits; every other day is empty. */
function monthOf(month: string, counts: Record<number, number>): GitHubMonthSnapshot {
  const length = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
  const days: GitHubDay[] = Array.from({ length }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, "0")}`;
    const commits = Array.from({ length: counts[index + 1] ?? 0 }, (__, item) => commit(date, item));
    const repos = REPOS.map((repo, at) => ({ repo, commits: commits.filter((___, item) => item % REPOS.length === at) })).filter((group) => group.commits.length > 0);
    return { date, commits: commits.length, repos, pullRequests: commits.length > 3 ? [{ number: index, title: "Retry queue", repo: REPOS[1], at: 0, url: "u", merged: index % 2 === 0 }] : [] };
  });
  const total = days.reduce((sum, day) => sum + day.commits, 0);
  return {
    month, login: "demo", state: "ok", detail: "", fetchedAt: Date.now(), days,
    repos: REPOS.map((repo) => ({ repo, commits: days.flatMap((day) => day.repos).filter((group) => group.repo === repo).reduce((sum, group) => sum + group.commits.length, 0), activeDays: 1, lastAt: 0 })),
    totals: { commits: total, activeDays: days.filter((day) => day.commits > 0).length, repos: REPOS.length, pullRequests: days.filter((day) => day.pullRequests.length > 0).length },
  };
}

interface View { order: DayOrder; month: string; data: GitHubMonthSnapshot }

/** Mounts a page; `update` is what App does when any of its state changes. */
function mount(view: View, Page: ComponentType<Parameters<typeof GithubPage>[0]> = GithubPage, Provider = RefreshProvider) {
  const page = () => (
    <Provider>
      <Page
        snapshot={null}
        order={view.order}
        onToggleOrder={() => {}}
        month={{ month: view.month, currentMonth: "2026-09", data: view.data, stale: view.data.month !== view.month, loading: false, error: null, step: () => {}, reload: () => {} }}
      />
    </Provider>
  );
  const { container, rerender } = render(page());
  const button = (name: RegExp) => within(container).getByRole("button", { name });
  return {
    container,
    button,
    update: (next: Partial<View> = {}) => { Object.assign(view, next); rerender(page()); },
    card: (date: string) => container.querySelector<HTMLElement>(`#gh-day-${date}`)!,
    chip: (date: string) => container.querySelector(`#gh-day-${date} .gh-ai-chip`)?.textContent,
  };
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const reset = () => { renderedLines.length = 0; renderedPanels.length = 0; };
const renderedDays = () => [...new Set(renderedLines)].sort();

/** The page with every day open, so each card's render shows up in `renderedLines`. */
async function openPage() {
  const page = mount({ order: "oldest", month: "2026-09", data: monthOf("2026-09", { 2: 2, 9: 5, 18: 1 }) });
  await settle();
  fireEvent.click(page.button(/expand all/i));
  reset();
  return page;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  costs = new Map([["2026-09-02", { sessions: 1, cost: 2 }], ["2026-09-09", { sessions: 3, cost: 4.5 }]]);
  Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("GithubPage updates", () => {
  it("leaves every day alone when a usage update changes no figure", async () => {
    const page = await openPage();
    const before = page.container.innerHTML;
    costs = new Map([...costs].map(([date, cost]) => [date, { ...cost }]));
    page.update();
    expect(renderedLines).toEqual([]);
    expect(page.container.innerHTML).toBe(before);
  });

  it("updates only the day whose cost or sessions changed", async () => {
    const page = await openPage();
    costs = new Map([...costs, ["2026-09-09", { sessions: 3, cost: 6 }]]);
    page.update();
    expect(renderedDays()).toEqual(["2026-09-09"]);
    expect(page.chip("2026-09-09")).toBe("3 AI sessions · $6.00");
    expect(page.container.querySelector(".ship-figure--spend strong")).toHaveTextContent("$8.00");

    reset();
    costs = new Map([...costs, ["2026-09-02", { sessions: 2, cost: 2 }]]);
    page.update();
    expect(renderedDays()).toEqual(["2026-09-02"]);
    expect(page.chip("2026-09-02")).toBe("2 AI sessions · $2.00");

    // A day's first session adds the chip; losing its records takes it away again.
    reset();
    costs = new Map([["2026-09-09", { sessions: 3, cost: 6 }], ["2026-09-18", { sessions: 1, cost: 0 }]]);
    page.update();
    expect(renderedDays()).toEqual(["2026-09-02", "2026-09-18"]);
    expect(page.chip("2026-09-18")).toBe("1 AI session · $0.00");
    expect(page.chip("2026-09-02")).toBeUndefined();
  });

  it("renders no day, ribbon or side panel for an invoice tick", async () => {
    const page = await openPage();
    fireEvent.click(page.button(/copy invoice summary/i));
    const box = within(page.container).getByRole("checkbox", { name: /acme\/webapp/ });
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    expect(renderedLines).toEqual([]);
    expect(renderedPanels).toEqual([]);
  });

  it("shows and clears copy feedback on the copied day alone", async () => {
    const page = await openPage();
    const copy = within(page.card("2026-09-09")).getByRole("button", { name: "Copy" });
    fireEvent.click(copy);
    await settle();
    expect(copy).toHaveTextContent("Copied");
    expect(renderedDays()).toEqual(["2026-09-09"]);
    expect(within(page.container).getAllByRole("button", { name: "Copy" })).toHaveLength(2);

    reset();
    await act(async () => { await vi.advanceTimersByTimeAsync(1800); });
    expect(copy).toHaveTextContent(/^\s*Copy$/);
    expect(renderedDays()).toEqual(["2026-09-09"]);
    expect(renderedPanels).toEqual([]);
  });

  it("moves copy feedback when a second day is copied, and reports a failure", async () => {
    const page = await openPage();
    fireEvent.click(within(page.card("2026-09-02")).getByRole("button", { name: "Copy" }));
    await settle();
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error("blocked"));
    fireEvent.click(within(page.card("2026-09-18")).getByRole("button", { name: "Copy" }));
    await settle();
    expect(page.card("2026-09-02").querySelector(".gh-copy")).toHaveTextContent(/^\s*Copy$/);
    expect(page.card("2026-09-18").querySelector(".gh-copy")).toHaveTextContent("Copy failed");
  });

  it("opens and closes one day, or all of them", async () => {
    const page = await openPage();
    fireEvent.click(page.card("2026-09-09").querySelector(".gh-day-title")!);
    expect(page.card("2026-09-09")).toHaveClass("is-collapsed");
    expect(renderedLines).toEqual([]);
    fireEvent.click(page.card("2026-09-09").querySelector(".gh-day-title")!);
    expect(renderedDays()).toEqual(["2026-09-09"]);
    fireEvent.click(page.button(/collapse all/i));
    expect(page.container.querySelectorAll(".gh-day-body")).toHaveLength(0);
    fireEvent.click(page.button(/expand all/i));
    expect(page.container.querySelectorAll(".gh-day-body")).toHaveLength(3);
  });

  it("reorders the days without rendering them again", async () => {
    const page = await openPage();
    page.update({ order: "newest" });
    expect([...page.container.querySelectorAll(".gh-day")].map((node) => node.id)).toEqual(["gh-day-2026-09-18", "gh-day-2026-09-09", "gh-day-2026-09-02"]);
    expect(renderedLines).toEqual([]);
  });

  it("keeps the old month until the next one arrives, then shows that", async () => {
    const page = await openPage();
    page.update({ month: "2026-08" });
    expect(page.container.querySelector(".gh-content")).toHaveClass("is-stale");
    expect(renderedLines).toEqual([]);
    page.update({ data: monthOf("2026-08", { 2: 1, 30: 2 }) });
    expect([...page.container.querySelectorAll(".gh-day")].map((node) => node.id)).toEqual(["gh-day-2026-08-02", "gh-day-2026-08-30"]);
    expect(page.card("2026-08-30")).toHaveTextContent("2026-08-30 change 1");
  });

  it("shows new commits from a GitHub refresh in the day, ribbon and side panels", async () => {
    const page = await openPage();
    page.update({ data: monthOf("2026-09", { 2: 3, 9: 5, 18: 1 }) });
    expect(page.card("2026-09-02")).toHaveTextContent("3 commits");
    expect(page.card("2026-09-02")).toHaveTextContent("2026-09-02 change 2");
    expect(page.container.querySelector(".ship-figure strong")).toHaveTextContent("9");
    expect(page.container.querySelector('.ship-day[aria-label^="2026-09-02"]')).toHaveAccessibleName(/3 commits/);
    expect(renderedPanels).toEqual(expect.arrayContaining(["ribbon", "Commit times", "By project"]));
  });

  it("moves today at midnight, and the fetched time with the clock", async () => {
    const page = await openPage();
    const today = () => page.container.querySelector(".ship-day.is-today")!.getAttribute("aria-label");
    expect(today()).toMatch(/^2026-09-20/);
    expect(page.container).toHaveTextContent("fetched just now");
    vi.setSystemTime(NOW + 5 * 60_000);
    page.update();
    expect(page.container).toHaveTextContent("fetched 5m ago");
    expect(renderedPanels).toEqual([]);
    vi.setSystemTime(new Date(2026, 8, 21, 0, 1));
    page.update();
    expect(today()).toMatch(/^2026-09-21/);
    expect(page.container.querySelector(".ship-figure em")).toHaveTextContent("/21");
    expect(renderedLines).toEqual([]);
  });

  it("follows a time zone change, as formatters keep the zone they were built in", async () => {
    const page = await openPage();
    const time = () => page.card("2026-09-18").querySelector(".gh-commit-time")!.textContent!.replace(/\s/g, " ");
    expect(time()).toBe("9:05 AM");
    const actual = Intl.DateTimeFormat;
    // What the browser does when the system zone changes: the default for new formatters.
    const zone = actual().resolvedOptions().timeZone === "Asia/Tokyo" ? "America/New_York" : "Asia/Tokyo";
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale, options) { return new actual(locale, { timeZone: zone, ...options }); } as typeof Intl.DateTimeFormat);
    try {
      page.update();
      expect(time()).toBe(new actual("en-US", { hour: "numeric", minute: "2-digit", timeZone: zone }).format(commit("2026-09-18", 0).at).replace(/\s/g, " "));
      expect(time()).not.toBe("9:05 AM");
    } finally {
      vi.mocked(Intl.DateTimeFormat).mockRestore();
    }
  });

  it("matches the page without memo through random sequences of actions", async () => {
    let seed = 7;
    const pick = (count: number) => { seed = (seed * 48271) % 2147483647; return seed % count; };
    const view = { order: "oldest" as DayOrder, month: "2026-09", data: monthOf("2026-09", { 2: 2, 9: 5, 18: 1 }) };
    const pages = [mount({ ...view }), mount({ ...view }, UnmemoisedPage, UnmemoisedProvider)];
    await settle();
    const updateAll = (next: Partial<View> = {}) => { Object.assign(view, next); for (const page of pages) page.update(next); };
    const clickAll = (selector: string, index: number) => {
      for (const page of pages) {
        const found = page.container.querySelectorAll(selector);
        if (found.length > 0) fireEvent.click(found[index % found.length]);
      }
    };
    const actions: (() => void)[] = [
      () => clickAll(".gh-day-title", pick(20)),
      () => clickAll(".gh-copy", pick(20)),
      () => clickAll(".report-tools .order-toggle:last-child", 0),
      () => clickAll(".ship-day", pick(31)),
      () => clickAll(".invoice-copy > button", 0),
      () => clickAll(".invoice-repo input", pick(3)),
      () => { const day = view.data.days[pick(28)].date; costs = new Map(costs).set(day, { sessions: pick(3), cost: pick(900) / 100 }); updateAll(); },
      // Cost alone moves on a day that has a card, as it does while an agent is working.
      () => { const { date } = view.data.days.find((day) => day.commits > 0) ?? view.data.days[0]; costs = new Map(costs).set(date, { sessions: 1, cost: pick(900) / 100 }); updateAll(); },
      () => { costs = new Map([...costs].slice(1)); updateAll(); },
      () => updateAll({ order: view.order === "oldest" ? "newest" : "oldest" }),
      () => updateAll({ month: view.month === "2026-09" ? "2026-08" : "2026-09" }),
      () => updateAll({ data: monthOf(view.month, { [1 + pick(28)]: 1 + pick(6), [1 + pick(28)]: 1 + pick(6), 9: pick(5) }) }),
      () => { vi.setSystemTime(Date.now() + pick(30) * 3_600_000); updateAll(); },
      () => { vi.advanceTimersByTime(900); },
    ];
    for (let step = 0; step < 150; step += 1) {
      const action = pick(actions.length);
      await act(async () => { actions[action](); await vi.advanceTimersByTimeAsync(0); });
      expect(pages[0].container.innerHTML, `step ${step}, action ${action}`).toBe(pages[1].container.innerHTML);
    }
  });
});
