import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubMonthSnapshot } from "../shared/types";

/**
 * Every case compares a launch that has the stored file with one that has none.
 * The fake GitHub below answers from `repos`, by its own clock.
 */
const MONTH = "2026-09";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TOKEN = "synthetic-token-value";

interface Repo {
  id: number;
  full_name: string;
  pushed_at: string;
  default_branch: string;
  /** Subjects per branch, newest first. */
  branches: Record<string, string[]>;
}

let directory: string;
let path: string;
let repos: Repo[];
let login: string;
let serverTime: number | null;
/** Runs before a request is answered; a returned status replaces the answer. */
let intercept: (path: string) => number | void;
let requests: string[];
let github: typeof import("./github");

const commitReads = () => requests.filter((request) => request.startsWith("/repos/"));
const listReads = () => requests.filter((request) => request.startsWith("/user/repos"));

function repo(index: number, subjects = [`Change ${index}`]): Repo {
  return {
    id: 1000 + index,
    full_name: `acme/repo-${index}`,
    pushed_at: new Date(Date.UTC(2026, 8, 20, 12) - index * 60_000).toISOString().replace(".000", ""),
    default_branch: "main",
    branches: { main: subjects },
  };
}

function push(target: Repo, subjects: string[], at = "2026-09-24T09:00:00Z"): void {
  target.branches[target.default_branch] = subjects;
  target.pushed_at = at;
}

function answer(url: URL): unknown {
  const page = Number(url.searchParams.get("page"));
  const slice = <T>(items: T[]) => items.slice((page - 1) * 100, page * 100);
  if (url.pathname === "/user") return { login };
  if (url.pathname === "/user/repos") {
    return slice([...repos].sort((a, b) => b.pushed_at.localeCompare(a.pushed_at))).map(({ branches: _, ...listed }) => listed);
  }
  if (url.pathname === "/search/issues") return { items: [] };
  const found = repos.find((item) => url.pathname === `/repos/${item.full_name}/commits`);
  const since = Date.parse(url.searchParams.get("since") ?? "");
  return slice(found?.branches[found.default_branch] ?? []).map((subject, index) => ({
    sha: `${subject}-${index}`,
    html_url: `https://github.com/${found?.full_name}/commit/${index}`,
    commit: { message: `${subject}\n\nBody`, author: { name: login, date: new Date(since + 36 * HOUR).toISOString() }, committer: null },
  }));
}

async function launch(stored = true): Promise<void> {
  vi.resetModules();
  github = await import("./github");
  if (stored) github.setGithubStorePath(path);
  requests = [];
}

const comparable = (snapshot: GitHubMonthSnapshot) => ({ ...snapshot, fetchedAt: 0 });

/** Launches with the file, checks the month against a launch without it, and returns the repositories read. */
async function relaunch(month = MONTH): Promise<string[]> {
  await launch(false);
  const expected = comparable(await github.fetchGithubMonth(month));
  await launch();
  const actual = comparable(await github.fetchGithubMonth(month));
  const read = commitReads().map((request) => request.split("/")[3]);
  expect(actual).toEqual(expected);
  return read;
}

const storedFile = () => JSON.parse(readFileSync(path, "utf8")) as { login: string; months: { repos: { name: string }[] }[] };
const storedNames = () => storedFile().months.flatMap((month) => month.repos.map((item) => item.name)).sort();

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "azul-github-store-"));
  path = join(directory, "github-commits.json");
  repos = [repo(0), repo(1), repo(2)];
  login = "octo";
  serverTime = Date.UTC(2026, 8, 25, 12);
  intercept = () => undefined;
  vi.stubEnv("GITHUB_TOKEN", TOKEN);
  vi.stubGlobal("fetch", async (address: string) => {
    const url = new URL(address);
    requests.push(url.pathname + url.search);
    const status = intercept(url.pathname + url.search) ?? 200;
    const headers = serverTime === null ? undefined : { date: new Date(serverTime).toUTCString() };
    return new Response(JSON.stringify(status === 200 ? answer(url) : { message: "Failed" }), { status, headers });
  });
  await launch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  chmodSync(directory, 0o700);
  rmSync(directory, { recursive: true, force: true });
});

describe("a later launch", () => {
  beforeEach(async () => { await github.fetchGithubMonth(MONTH); });

  it("reads no commits when nothing was pushed", async () => {
    expect(await relaunch()).toEqual([]);
    expect(requests.filter((request) => request.startsWith("/search/issues"))).toHaveLength(1);
  });

  it("reads only the repository that was pushed", async () => {
    push(repos[1], ["Newer", "Change 1"]);
    expect(await relaunch()).toEqual(["repo-1"]);
    expect(await relaunch()).toEqual([]);
  });

  it("notices a force push that removed commits", async () => {
    push(repos[0], []);
    expect(await relaunch()).toEqual(["repo-0"]);
  });

  it("notices a switched default branch, which is not a push", async () => {
    repos[0].branches.next = ["Only on next"];
    repos[0].default_branch = "next";
    expect(await relaunch()).toEqual(["repo-0"]);
  });

  it("notices a renamed repository, and another one under an old name", async () => {
    repos[0].full_name = "acme/renamed";
    repos[1] = { ...repos[1], id: 5000, branches: { main: ["Different repository"] } };
    expect((await relaunch()).sort()).toEqual(["renamed", "repo-1"]);
    expect(storedNames()).toEqual(["acme/renamed", "acme/repo-1", "acme/repo-2"]);
  });

  it("forgets a repository that was deleted or closed to this account", async () => {
    repos.splice(0, 1);
    expect(await relaunch()).toEqual([]);
    expect(storedNames()).toEqual(["acme/repo-1", "acme/repo-2"]);
  });

  it("reads everything again after a week", async () => {
    serverTime! += 7 * DAY - 1000;
    expect(await relaunch()).toEqual([]);
    serverTime! += 1000;
    expect(await relaunch()).toHaveLength(3);
  });

  it("does not trust an entry from the future", async () => {
    serverTime! -= HOUR;
    expect(await relaunch()).toHaveLength(3);
  });

  it("keeps months apart, including the same month in another time zone", async () => {
    push(repos[0], ["October"], "2026-10-01T18:00:00Z");
    serverTime = Date.UTC(2026, 9, 2);
    expect(await relaunch("2026-10")).toEqual(["repo-0"]);
    expect(await relaunch()).toEqual(["repo-0"]);
    vi.stubEnv("TZ", new Date(2026, 8, 1).getTimezoneOffset() === -840 ? "Pacific/Niue" : "Pacific/Kiritimati");
    expect(await relaunch()).toHaveLength(3);
    expect(await relaunch()).toEqual([]);
  });

  it("starts empty for another account and drops the first one's data", async () => {
    login = "hubot";
    for (const item of repos) item.branches.main = ["By hubot"];
    expect(await relaunch()).toHaveLength(3);
    expect(readFileSync(path, "utf8")).not.toMatch(/octo|Change/);
    login = "octo";
    expect(await relaunch()).toHaveLength(3);
  });

  it("keeps what is stored when GitHub cannot be reached", async () => {
    await launch();
    intercept = () => 502;
    await expect(github.fetchGithubMonth(MONTH)).rejects.toThrow("HTTP 502");
    intercept = () => undefined;
    expect(await relaunch()).toEqual([]);
  });
});

describe("what is not stored", () => {
  it.each([[299, 1], [300, 0]])("treats a push %s seconds before the read as settled: %s read again", async (seconds, reads) => {
    repos[0].pushed_at = new Date(serverTime! - seconds * 1000).toISOString();
    await github.fetchGithubMonth(MONTH);
    expect(await relaunch()).toHaveLength(reads);
  });

  it("does not hide a second push in the same second", async () => {
    repos[0].pushed_at = new Date(serverTime!).toISOString();
    await github.fetchGithubMonth(MONTH);
    repos[0].branches.main = ["Second push", "Change 0"];
    expect(await relaunch()).toEqual(["repo-0"]);
  });

  it("notices a push that landed during the read", async () => {
    intercept = (request) => {
      if (request.startsWith("/repos/acme/repo-2/")) push(repos[0], ["During the read"], new Date(serverTime! + 1000).toISOString());
    };
    await github.fetchGithubMonth(MONTH);
    intercept = () => undefined;
    serverTime! += HOUR;
    expect(await relaunch()).toEqual(["repo-0"]);
    expect(await relaunch()).toEqual([]);
  });

  it("stores nothing when GitHub sends no time", async () => {
    serverTime = null;
    await github.fetchGithubMonth(MONTH);
    expect(existsSync(path)).toBe(false);
  });

  it.each([404, 409, 502])("reads a repository again after HTTP %s", async (status) => {
    intercept = (request) => (request.startsWith("/repos/acme/repo-0/") ? status : undefined);
    expect((await github.fetchGithubMonth(MONTH)).detail).toBe("1 repository could not be read.");
    intercept = () => undefined;
    expect(await relaunch()).toEqual(["repo-0"]);
  });

  it("reads a repository again when a later page failed or the page limit was reached", async () => {
    repos[0].branches.main = Array.from({ length: 150 }, (_, index) => `Partial ${index}`);
    repos[1].branches.main = Array.from({ length: 1000 }, (_, index) => `Capped ${index}`);
    intercept = (request) => (/repo-0\/.*&page=2$/.test(request) ? 502 : undefined);
    await github.fetchGithubMonth(MONTH);
    expect(storedNames()).toEqual(["acme/repo-2"]);
    intercept = () => undefined;
    expect(new Set(await relaunch())).toEqual(new Set(["repo-0", "repo-1"]));
  });
});

describe("refresh", () => {
  it("reads everything again and replaces what was stored", async () => {
    await github.fetchGithubMonth(MONTH);
    // An address linked to the account: more commits match, nothing was pushed.
    for (const item of repos) item.branches.main.push("From another address");
    await launch();
    expect((await github.fetchGithubMonth(MONTH, true)).totals.commits).toBe(6);
    expect(commitReads()).toHaveLength(3);
    expect(await relaunch()).toEqual([]);
  });

  it("does not leave the old answer for a repository it could not read", async () => {
    await github.fetchGithubMonth(MONTH);
    for (const item of repos) item.branches.main.push("From another address");
    intercept = (request) => (request.startsWith("/repos/acme/repo-0/") ? 502 : undefined);
    await github.fetchGithubMonth(MONTH, true);
    intercept = () => undefined;
    expect(await relaunch()).toEqual(["repo-0"]);
  });
});

describe("the file", () => {
  it("is private, has no token, and leaves no temporary file", async () => {
    writeFileSync(`${path}.tmp`, "left by a killed launch", { mode: 0o644 });
    await github.fetchGithubMonth(MONTH);
    expect(readdirSync(directory)).toEqual(["github-commits.json"]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toContain(TOKEN);
  });

  it("is not written when nothing changed", async () => {
    await github.fetchGithubMonth(MONTH);
    const before = statSync(path).ino;
    await launch();
    await github.fetchGithubMonth(MONTH);
    expect(statSync(path).ino).toBe(before);
  });

  it("does not exist without a path", async () => {
    await launch(false);
    await github.fetchGithubMonth(MONTH);
    await launch(false);
    await github.fetchGithubMonth(MONTH);
    expect(commitReads()).toHaveLength(3);
    expect(readdirSync(directory)).toEqual([]);
  });

  type Json = Record<string, any>;
  const firstRepo = (file: Json) => file.months[0].repos[0] as Json;
  it.each<[string, (file: Json, text: string) => unknown]>([
    ["is empty", () => ""],
    ["is truncated", (_file, text) => text.slice(0, -20)],
    ["is not an object", () => "[]"],
    ["has another version", (file) => ({ ...file, version: 0 })],
    ["has no login", (file) => ({ ...file, login: 5 })],
    ["has a bad month", (file) => { file.months[0].start = "2026"; }],
    ["has a bad id", (file) => { firstRepo(file).id = "1000"; }],
    ["has a bad push time", (file) => { firstRepo(file).pushedAt = null; }],
    ["has a bad branch", (file) => { firstRepo(file).defaultBranch = 1; }],
    ["has a bad read time", (file) => { firstRepo(file).readAt = null; }],
    ["has a bad commit time", (file) => { firstRepo(file).commits[0].at = "now"; }],
    ["has a bad subject", (file) => { firstRepo(file).commits[0].message = {}; }],
    ["links somewhere else", (file) => { firstRepo(file).commits[0].url = "https://example.com/"; }],
    ["is far too large", (_file, text) => text + " ".repeat(8 * 1024 * 1024)],
  ])("is ignored and replaced when it %s", async (_name, damage) => {
    await github.fetchGithubMonth(MONTH);
    const text = readFileSync(path, "utf8");
    const file = JSON.parse(text) as Json;
    const damaged = damage(file, text) ?? file;
    writeFileSync(path, typeof damaged === "string" ? damaged : JSON.stringify(damaged));
    expect(await relaunch()).toHaveLength(3);
    expect(await relaunch()).toEqual([]);
  });

  it("does not matter when the directory is read-only", async () => {
    chmodSync(directory, 0o500);
    expect(await relaunch()).toHaveLength(3);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("drops the months unused for longest when it grows too large", async () => {
    const { GithubStore } = await import("./githubStore");
    const store = new GithubStore(path);
    const message = "x".repeat(3 * 1024 * 1024);
    const month = (start: number) => new Map([["acme/x", {
      id: 1, name: "acme/x", pushedAt: "2026-09-20T12:00:00Z", defaultBranch: "main", readAt: 0,
      commits: [{ sha: "a", message, at: start, url: "https://github.com/acme/x" }],
    }]]);
    const [first, second] = [month(1), month(2)];
    store.replace("octo", 1, 2, first, 0);
    store.replace("octo", 2, 3, second, 0);
    store.replace("octo", 1, 2, first, 0);
    store.replace("octo", 3, 4, month(3), 0);
    expect(statSync(path).size).toBeLessThan(8 * 1024 * 1024);
    const reopened = new GithubStore(path);
    expect([1, 2, 3].map((start) => reopened.month("octo", start, start + 1).size)).toEqual([1, 0, 1]);
  });
});

describe("signing out", () => {
  beforeEach(async () => {
    await github.fetchGithubMonth(MONTH);
    // Replaces every `gh` lookup, so a real sign-in on this machine is never read.
    vi.doMock("node:child_process", () => ({
      execFile: (_file: string, _args: string[], _options: unknown, done: (error: Error) => void) => done(new Error("ENOENT")),
    }));
    await launch();
  });

  afterEach(() => vi.doUnmock("node:child_process"));

  const signOut = () => { vi.stubEnv("GITHUB_TOKEN", ""); vi.stubEnv("GH_TOKEN", ""); };

  it("shows nothing and deletes the file", async () => {
    signOut();
    const snapshot = await github.fetchGithubMonth(MONTH);
    expect([snapshot.state, snapshot.repos]).toEqual(["setup", []]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("is not undone by a read that was still running", async () => {
    push(repos[0], ["Newer"]);
    let signedOutRead: Promise<GitHubMonthSnapshot> | undefined;
    intercept = (request) => {
      if (!request.startsWith("/repos/") || signedOutRead) return;
      signOut();
      signedOutRead = github.fetchGithubMonth("2026-08");
    };
    // The commits answer waits until the other month has found the account signed out.
    const answered = globalThis.fetch;
    vi.stubGlobal("fetch", async (address: string, init: RequestInit) => {
      const response = await answered(address, init);
      await signedOutRead;
      return response;
    });
    await github.fetchGithubMonth(MONTH);
    expect((await signedOutRead)?.state).toBe("setup");
    expect(readdirSync(directory)).toEqual([]);
  });
});

describe("listing repositories", () => {
  it("stops at the first page that reaches repositories not pushed this month", async () => {
    repos = Array.from({ length: 250 }, (_, index) => repo(index, []));
    for (const item of repos.slice(60)) item.pushed_at = "2026-08-01T00:00:00Z";
    await github.fetchGithubMonth(MONTH);
    expect(listReads()).toHaveLength(1);
    expect(commitReads()).toHaveLength(60);
  });

  it("reads up to 500 when the first page is all from this month", async () => {
    repos = Array.from({ length: 620 }, (_, index) => repo(index, []));
    await github.fetchGithubMonth(MONTH);
    expect(listReads()).toHaveLength(5);
    expect(commitReads()).toHaveLength(500);
  });
});
