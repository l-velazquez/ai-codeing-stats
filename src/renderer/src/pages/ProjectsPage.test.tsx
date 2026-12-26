import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { GitHubMonthSnapshot, StatsSnapshot } from "@shared/types";
import { EMPTY_TOKENS } from "@shared/tokenMath";

const now = new Date(2026, 10, 4, 12).getTime();
const cutoff = new Date(2026, 5, 1).getTime();
const project = { name: "webapp", path: "/projects/webapp", cost: 600, tokens: 1000, sessions: 1, providers: ["claude" as const], lastActive: now };
const requests = { months: [] as string[], cutoffs: [] as (number | undefined)[] };
let scanImpl: (since?: number) => Promise<StatsSnapshot>;
let remotesImpl: (paths: string[]) => Promise<Record<string, string | null | false>>;

function usage(since: number | null, cost = 600): StatsSnapshot {
  return {
    generatedAt: now, range: since === null ? "all" : "90d", since,
    projects: [{ ...project, cost }], summary: { cost, tokens: EMPTY_TOKENS },
  } as StatsSnapshot;
}

function github(month: string): GitHubMonthSnapshot {
  const at = month === "2026-06" ? cutoff : month === "2026-11" ? now - 1000 : null;
  return {
    month, state: "ok", login: "demo", detail: "", fetchedAt: now, repos: [],
    totals: { commits: at === null ? 0 : 1, activeDays: at === null ? 0 : 1, repos: at === null ? 0 : 1, pullRequests: 0 },
    days: at === null ? [] : [{
      date: `${month}-01`, commits: 1, pullRequests: [],
      repos: [{ repo: "acme/webapp", commits: [{ at, sha: month, message: "work", url: "" }] }],
    }],
  };
}

vi.mock("@renderer/lib/bridge", () => ({
  fetchGithubMonth: async (month: string) => { requests.months.push(month); return github(month); },
  fetchGithubRemotes: (paths: string[]) => remotesImpl(paths),
  scan: (_range: string, _refresh: boolean, since?: number) => { requests.cutoffs.push(since); return scanImpl(since); },
}));

const { useProjectCommits } = await import("@renderer/hooks/useProjectCommits");
const { ProjectsPage } = await import("./ProjectsPage");

beforeEach(() => {
  requests.months = [];
  requests.cutoffs = [];
  scanImpl = async (since) => usage(since ?? null, 60);
  remotesImpl = async () => ({ "/projects/webapp": "acme/webapp" });
});

it("uses six-month spend for both ratios while preserving all-time project totals", async () => {
  render(<ProjectsPage snapshot={usage(null)} />);
  await waitFor(() => expect(screen.getByText("$30.00 / commit")).toBeInTheDocument());
  expect(screen.getByText("$30.00")).toBeInTheDocument();
  expect(screen.getAllByText("$600.00").length).toBeGreaterThan(0);
  expect(requests.cutoffs).toEqual([cutoff]);
  expect(requests.months).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
});

it("reuses selected-range spend when it already matches the commit window", async () => {
  const snapshot = usage(now - 90 * 86_400_000, 90);
  const { result } = renderHook(() => useProjectCommits(snapshot));
  await waitFor(() => expect(result.current.state).toBe("ok"));
  expect(result.current.since).toBe(snapshot.since);
  expect(result.current.byProject.get(project.path)?.cost).toBe(90);
  expect(requests.cutoffs).toEqual([]);
});

it("ignores a late all-time cost response after changing ranges", async () => {
  let release!: (snapshot: StatsSnapshot) => void;
  scanImpl = () => new Promise((resolve) => { release = resolve; });
  const { result, rerender } = renderHook(({ snapshot }) => useProjectCommits(snapshot), { initialProps: { snapshot: usage(null) } });
  const next = usage(now - 7 * 86_400_000, 7);
  rerender({ snapshot: next });
  await waitFor(() => expect(result.current.state).toBe("ok"));
  await act(async () => { release(usage(cutoff, 60)); });
  expect(result.current.since).toBe(next.since);
  expect(result.current.byProject.get(project.path)?.cost).toBe(7);
});

it("withholds ratios when period-specific spend cannot be read", async () => {
  scanImpl = () => Promise.reject(new Error("usage unavailable"));
  const snapshot = usage(null);
  const { result } = renderHook(() => useProjectCommits(snapshot));
  await waitFor(() => expect(result.current.state).toBe("error"));
  expect(result.current.byProject.size).toBe(0);
});

it("sorts and searches workspaces by path without changing the summary", async () => {
  const snapshot = usage(null);
  const other = { ...project, name: "api", path: "/sandbox/api", cost: 0, sessions: 3, lastActive: now + 1 };
  render(<ProjectsPage snapshot={{ ...snapshot, projects: [project, other] }} />);
  const rows = within(screen.getByRole("region", { name: "Workspace usage" }));
  await rows.findByText("$30.00 / commit");
  expect(rows.getAllByRole("button")[0]).toHaveTextContent("webapp");
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Sort projects" }), "recent");
  expect(rows.getAllByRole("button")[0]).toHaveTextContent("api");
  const search = screen.getByRole("textbox", { name: "Search by name or path" });
  await userEvent.type(search, "SANDBOX");
  expect(rows.queryByText("webapp")).not.toBeInTheDocument();
  expect(screen.getByText("$30.00")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(search).toHaveFocus();
  expect(rows.getAllByRole("button")).toHaveLength(2);
});

it("does not guess a repository for an unread remote, and asks again until it is known", async () => {
  vi.useFakeTimers();
  try {
    const asked: string[][] = [];
    let answer: string | false = false;
    remotesImpl = async (paths) => {
      asked.push(paths);
      return Object.fromEntries(paths.map((path) => [path, path === "/sandbox/api" ? null : answer]));
    };
    const snapshot = usage(now - 90 * 86_400_000);
    const other = { ...project, name: "api", path: "/sandbox/api" };
    const view = render(<ProjectsPage snapshot={{ ...snapshot, projects: [project, other] }} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    // The folder is called webapp, like acme/webapp, but nobody has read its remote.
    expect(screen.getByText("Git remote not read")).toBeInTheDocument();
    expect(screen.getByText("No repo matched")).toBeInTheDocument();

    // Asks only about the unread folder, less and less often: after 1, 3, 7, 15, 31, 63, 123 s...
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(asked[1]).toEqual(["/projects/webapp"]);
    expect(asked.length).toBeLessThan(18);

    answer = "acme/webapp";
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.queryByText("Git remote not read")).not.toBeInTheDocument();
    expect(screen.getByTitle("acme/webapp · matched by git remote")).toBeInTheDocument();
    const finished = asked.length;
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(asked).toHaveLength(finished);

    answer = false;
    view.rerender(<ProjectsPage snapshot={{ ...snapshot, projects: [project] }} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    view.unmount();
    const closed = asked.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(asked).toHaveLength(closed);
  } finally {
    vi.useRealTimers();
  }
});
