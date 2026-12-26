import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

const shaOf = (subject: string, index: number) => createHash("sha1").update(`${subject} ${index}`).digest("hex");

function answer(url: URL): unknown {
  const page = Number(url.searchParams.get("page"));
  const slice = <T>(items: T[]) => items.slice((page - 1) * 100, page * 100);
  if (url.pathname === "/user") return { id: login.length, login };
  if (url.pathname === "/user/repos") {
    return slice([...repos].sort((a, b) => b.pushed_at.localeCompare(a.pushed_at))).map(({ branches: _, ...listed }) => listed);
  }
  if (url.pathname === "/search/issues") return { items: [] };
  const found = repos.find((item) => url.pathname === `/repos/${item.full_name}/commits`);
  const since = Date.parse(url.searchParams.get("since") ?? "");
  return slice((found?.branches[found.default_branch] ?? []).map((subject, index) => ({ subject, sha: shaOf(subject, index) }))).map(({ subject, sha }) => ({
    sha,
    html_url: `https://github.com/${found?.full_name}/commit/${sha}`,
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

type Read = { readAt: number; commits: { sha: string; message: string; at: number }[] };
type StoreFile = { version: number; account: string; months: [string, [string, Read][]][] };
const storedText = () => readFileSync(path, "utf8");
const storedReads = () => (JSON.parse(storedText()) as StoreFile).months.flatMap(([, reads]) => reads.map(([, read]) => read));
const storedSubjects = () => storedReads().flatMap((read) => read.commits.map((commit) => commit.message)).sort();

/** What `gh` does to its own file when it signs in, signs out, or switches accounts. */
let hostsTime = 1_000;
function touchHosts(): void {
  const hosts = join(directory, "gh", "hosts.yml");
  mkdirSync(join(directory, "gh"), { recursive: true });
  writeFileSync(hosts, "");
  utimesSync(hosts, (hostsTime += 10), hostsTime);
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "azul-github-store-"));
  mkdirSync(join(directory, "app"));
  path = join(directory, "app", "github-commits.json");
  // Never the real one: these tests must not depend on this machine's sign-in.
  vi.stubEnv("GH_CONFIG_DIR", join(directory, "gh"));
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
  chmodSync(join(directory, "app"), 0o700);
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
    expect(storedSubjects()).toEqual(["Change 0", "Change 2", "Different repository"]);
  });

  it("forgets a repository that was deleted or closed to this account", async () => {
    repos.splice(0, 1);
    expect(await relaunch()).toEqual([]);
    expect(storedSubjects()).toEqual(["Change 1", "Change 2"]);
  });

  it("reads everything again after a day", async () => {
    serverTime! += DAY - 1000;
    expect(await relaunch()).toEqual([]);
    serverTime! += 1000;
    expect(await relaunch()).toHaveLength(3);
  });

  it("does not trust an entry from the future", async () => {
    serverTime! -= HOUR;
    expect(await relaunch()).toHaveLength(3);
  });

  it("keeps months apart, including the same month in another time zone", async () => {
    serverTime = Date.UTC(2026, 9, 2, 0);
    await relaunch();
    push(repos[0], ["October"], "2026-10-01T18:00:00Z");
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
    expect(storedText()).not.toContain("Change");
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
    expect(storedSubjects()).toEqual(["Change 2"]);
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
  it("holds only what the listing cannot supply", async () => {
    repos[0].branches.main = ["Kept", "Merge pull request #1 from acme/secret"];
    await github.fetchGithubMonth(MONTH);
    expect(storedText()).not.toMatch(new RegExp(`acme|repo-|main|github|${login}|Merge|Body|${TOKEN}`));
    expect(new Set(storedReads().flatMap((read) => read.commits.flatMap(Object.keys)))).toEqual(new Set(["sha", "message", "at"]));
  });

  it("is private and leaves no temporary file", async () => {
    writeFileSync(`${path}.tmp`, "left by a killed launch", { mode: 0o644 });
    await github.fetchGithubMonth(MONTH);
    expect(readdirSync(join(directory, "app"))).toEqual(["github-commits.json"]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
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
    expect(readdirSync(join(directory, "app"))).toEqual([]);
  });

  const firstRead = (file: StoreFile) => file.months[0][1][0][1] as Record<string, any>;
  it.each<[string, (file: any, text: string) => unknown]>([
    ["is empty", () => ""],
    ["is truncated", (_file, text) => text.slice(0, -20)],
    ["holds null", () => "null"],
    ["is not an object", () => "[]"],
    ["has another version", (file) => ({ ...file, version: 0 })],
    ["has no account", (file) => ({ ...file, account: 5 })],
    ["has no months", (file) => ({ ...file, months: {} })],
    ["has a bad month", (file) => { file.months[0] = null; }],
    ["has a bad month key", (file) => { file.months[0][0] = 5; }],
    ["has a bad repository key", (file) => { file.months[0][1][0][0] = null; }],
    ["has a bad read time", (file) => { firstRead(file).readAt = null; }],
    ["has bad commits", (file) => { firstRead(file).commits = {}; }],
    ["has a bad commit time", (file) => { firstRead(file).commits[0].at = "now"; }],
    ["has a bad subject", (file) => { firstRead(file).commits[0].message = {}; }],
    ["would change a link", (file) => { firstRead(file).commits[0].sha = "../../elsewhere"; }],
    ["is far too large", (_file, text) => text + " ".repeat(8 * 1024 * 1024)],
  ])("is ignored and replaced when it %s", async (_name, damage) => {
    await github.fetchGithubMonth(MONTH);
    const text = readFileSync(path, "utf8");
    const file = JSON.parse(text) as StoreFile;
    const damaged = damage(file, text) ?? file;
    writeFileSync(path, typeof damaged === "string" ? damaged : JSON.stringify(damaged));
    expect(await relaunch()).toHaveLength(3);
    expect(await relaunch()).toEqual([]);
  });

  it("does not matter when the directory is read-only", async () => {
    chmodSync(join(directory, "app"), 0o500);
    expect(await relaunch()).toHaveLength(3);
    expect(readdirSync(join(directory, "app"))).toEqual([]);
  });

  it("drops the months unused for longest when it grows too large", async () => {
    const { GithubStore } = await import("./githubStore");
    const store = new GithubStore(path);
    const message = "x".repeat(3 * 1024 * 1024);
    const month = () => new Map([["repository", { readAt: 0, commits: [{ sha: "a".repeat(40), message, at: 1 }] }]]);
    const [first, second] = [month(), month()];
    store.replace("account", "first", first, 0);
    store.replace("account", "second", second, 0);
    store.replace("account", "first", first, 0);
    store.replace("account", "third", month(), 0);
    expect(statSync(path).size).toBeLessThan(8 * 1024 * 1024);
    const reopened = new GithubStore(path);
    expect(["first", "second", "third"].map((name) => reopened.month("account", name).size)).toEqual([1, 0, 1]);
  });
});

describe("a running app", () => {
  let clock: number;

  beforeEach(async () => {
    repos = Array.from({ length: 10 }, (_, index) => repo(index));
    clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    await github.fetchGithubMonth(MONTH);
    requests = [];
  });

  afterEach(() => vi.restoreAllMocks());

  const later = async (ms: number) => {
    clock += ms;
    serverTime! += ms;
    requests = [];
    const snapshot = await github.fetchGithubMonth(MONTH);
    return { snapshot, read: commitReads().map((request) => request.split("/")[3]) };
  };

  it("asks again about the oldest answers a few at a time", async () => {
    expect((await later(HOUR - 1000)).read).toHaveLength(0);
    const first = (await later(HOUR)).read;
    const second = (await later(10 * 60_000)).read;
    expect([first.length, second.length]).toEqual([6, 4]);
    expect(new Set([...first, ...second]).size).toBe(10);
    expect((await later(10 * 60_000)).read).toHaveLength(0);
  });

  it("finds a change that the listing did not show", async () => {
    for (const item of repos) item.branches.main.push("From another address");
    await later(HOUR);
    expect((await later(10 * 60_000)).snapshot.totals.commits).toBe(20);
    expect(await relaunch()).toEqual([]);
  });

  it("keeps an answer it could not check, but not one GitHub now refuses", async () => {
    intercept = (request) => (request.startsWith("/repos/") ? 502 : undefined);
    const unchecked = (await later(HOUR)).snapshot;
    expect([unchecked.totals.commits, unchecked.detail]).toEqual([10, ""]);
    intercept = (request) => (request.startsWith("/repos/") ? 404 : undefined);
    expect((await later(10 * 60_000)).snapshot.detail).toBe("6 repositories could not be read.");
    expect(storedReads()).toHaveLength(4);
  });

  it("shows the new account at once after a switch, in every month", async () => {
    await github.fetchGithubMonth("2026-08");
    login = "hubot";
    vi.stubEnv("GITHUB_TOKEN", "another-synthetic-token");
    touchHosts();
    expect((await github.fetchGithubMonth(MONTH)).login).toBe("hubot");
    expect((await github.fetchGithubMonth("2026-08")).login).toBe("hubot");
  });

  it("forgets the other months when a new sign-in is found without that hint", async () => {
    await github.fetchGithubMonth("2026-08");
    login = "hubot";
    vi.stubEnv("GITHUB_TOKEN", "another-synthetic-token");
    await github.fetchGithubMonth(MONTH, true);
    expect((await github.fetchGithubMonth("2026-08")).login).toBe("hubot");
  });

  it("does not show or keep the first account when it changes during a read", async () => {
    push(repos[0], ["Newer"]);
    let switched = false;
    intercept = (request) => {
      if (switched || !request.startsWith("/repos/")) return;
      switched = true;
      login = "hubot";
      for (const item of repos) item.branches.main = ["By hubot"];
      vi.stubEnv("GITHUB_TOKEN", "another-synthetic-token");
      touchHosts();
      void github.fetchGithubMonth("2026-08");
    };
    const { snapshot } = await later(HOUR);
    expect([snapshot.login, snapshot.totals.commits]).toEqual(["hubot", 10]);
    expect(new Set(storedSubjects())).toEqual(new Set(["By hubot"]));
  });
});

describe("a refused sign-in", () => {
  beforeEach(async () => {
    await github.fetchGithubMonth(MONTH);
    await launch();
  });

  it("deletes the file and shows nothing", async () => {
    await github.fetchGithubMonth("2026-08");
    intercept = () => 401;
    await expect(github.fetchGithubMonth(MONTH)).rejects.toThrow("rejected the stored credentials");
    await expect(github.fetchGithubMonth("2026-08")).rejects.toThrow("rejected the stored credentials");
    expect(readdirSync(join(directory, "app"))).toEqual([]);
  });

  it("is not undone by the answers that came before it", async () => {
    push(repos[0], ["Newer"]);
    intercept = (request) => (request.startsWith("/search/") ? 401 : undefined);
    await github.fetchGithubMonth(MONTH).catch(() => undefined);
    expect(readdirSync(join(directory, "app"))).toEqual([]);
  });

  it.each<[string, () => number]>([
    ["HTTP 500", () => 500],
    ["HTTP 503", () => 503],
    ["HTTP 403", () => 403],
    ["a rate limit", () => 429],
    ["no connection", () => { throw new TypeError("fetch failed"); }],
    ["a timeout", () => { throw new DOMException("No data received", "TimeoutError"); }],
  ])("is not what %s means", async (_name, fail) => {
    intercept = fail;
    await expect(github.fetchGithubMonth(MONTH)).rejects.toThrow();
    intercept = () => undefined;
    expect(await relaunch()).toEqual([]);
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

  const signOut = () => { vi.stubEnv("GITHUB_TOKEN", ""); vi.stubEnv("GH_TOKEN", ""); touchHosts(); };

  it("shows nothing and deletes the file", async () => {
    signOut();
    const snapshot = await github.fetchGithubMonth(MONTH);
    expect([snapshot.state, snapshot.repos]).toEqual(["setup", []]);
    expect(readdirSync(join(directory, "app"))).toEqual([]);
  });

  it("is noticed at the next scan by an app that is already running", async () => {
    await github.fetchGithubMonth(MONTH);
    signOut();
    expect((await github.fetchGithubMonth(MONTH)).state).toBe("setup");
    expect(readdirSync(join(directory, "app"))).toEqual([]);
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
    expect((await github.fetchGithubMonth(MONTH)).state).toBe("setup");
    expect((await signedOutRead)?.state).toBe("setup");
    expect(readdirSync(join(directory, "app"))).toEqual([]);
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
