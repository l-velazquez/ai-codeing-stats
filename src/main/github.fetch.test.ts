import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Runs the real fetch against a local server, so timeouts, resets, and stalled
 * bodies come from the network stack rather than from a mock of it. The ten
 * second idle timeout and the two minute request limit are shortened.
 */
const IDLE_MS = 400;
const LIMIT_MS = 2_000;
const MONTH = "2026-09";
const OTHER_MONTH = "2026-08";

type Kind = "user" | "list" | "commits" | "prs";
type Fault = "hang" | "reset" | "stall" | "midreset" | "slow" | "trickle" | "limited" | number;

let server: Server;
let repoCount: number;
let latency: number;
/** Returns the fault for a request, given how many of its kind came before it. */
let fault: (kind: Kind, index: number, path: string) => Fault | null;
let requests: Record<Kind, number>;
let open: number;
let peakOpen: number;
let clock: number;
let fetchGithubMonth: typeof import("./github").fetchGithubMonth;

const total = () => Object.values(requests).reduce((sum, count) => sum + count, 0);
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function kindOf(path: string): Kind {
  if (path === "/user") return "user";
  if (path === "/user/repos") return "list";
  return path.startsWith("/repos/") ? "commits" : "prs";
}

function answer(kind: Kind, url: URL): unknown {
  if (kind === "user") return { login: "octo" };
  if (kind === "prs") return { items: [] };
  if (kind === "list") {
    const from = (Number(url.searchParams.get("page")) - 1) * 100;
    return Array.from({ length: Math.min(100, Math.max(0, repoCount - from)) }, (_, index) => ({
      full_name: `acme/repo-${from + index}`,
      pushed_at: "2026-09-20T12:00:00Z",
    }));
  }
  const date = new Date(Date.parse(url.searchParams.get("since") ?? "") + 36 * 3_600_000).toISOString();
  return [{ sha: "abc1234", html_url: "https://github.com/acme/x", commit: { message: "Change", author: { name: "o", date }, committer: null } }];
}

function handle(request: IncomingMessage, response: ServerResponse): void {
  const url = new URL(request.url ?? "/", "http://localhost");
  const kind = kindOf(url.pathname);
  const failure = fault(kind, requests[kind]++, url.pathname);
  open += 1;
  peakOpen = Math.max(peakOpen, open);
  response.on("close", () => { open -= 1; });
  if (failure === "hang") return;
  if (failure === "reset") return void request.socket.destroy();
  setTimeout(() => {
    if (typeof failure === "number") return void response.writeHead(failure).end('{"message":"Failed"}');
    if (failure === "limited") return void response.writeHead(403, { "x-ratelimit-remaining": "0" }).end('{"message":"API rate limit exceeded"}');
    const body = JSON.stringify(answer(kind, url));
    response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    if (failure === "stall" || failure === "midreset") {
      response.write(body.slice(0, 5));
      if (failure === "midreset") setTimeout(() => request.socket.destroy(), 5);
      return;
    }
    if (failure === "slow" || failure === "trickle") {
      // "slow" arrives in 8 parts and takes twice the idle timeout in total.
      const size = failure === "slow" ? Math.ceil(body.length / 8) : 1;
      let sent = 0;
      const timer = setInterval(() => {
        response.write(body.slice(sent, (sent += size)));
        if (sent >= body.length) response.end();
        if (sent >= body.length || response.destroyed) clearInterval(timer);
      }, IDLE_MS / 4);
      return;
    }
    response.end(body);
  }, latency);
}

beforeEach(async () => {
  repoCount = 3;
  latency = 0;
  fault = () => null;
  requests = { user: 0, list: 0, commits: 0, prs: 0 };
  open = 0;
  peakOpen = 0;
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => realFetch(url.replace("https://api.github.com", root), init));
  const shorten = (ms: number) => (ms === 10_000 ? IDLE_MS : ms === 120_000 ? LIMIT_MS : ms);
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => realTimeout(shorten(ms)));
  const realSetTimeout = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", (run: () => void, ms: number) => realSetTimeout(run, shorten(ms)));
  clock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.stubEnv("GITHUB_TOKEN", "synthetic-token");
  vi.resetModules();
  ({ fetchGithubMonth } = await import("./github"));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("sharing one fetch", () => {
  it("gives overlapping callers the same fetch", async () => {
    latency = 10;
    const results = await Promise.all(Array.from({ length: 10 }, () => fetchGithubMonth(MONTH)));
    expect(new Set(results).size).toBe(1);
    expect(results[0].totals.commits).toBe(3);
    expect(requests).toEqual({ user: 1, list: 1, commits: 3, prs: 1 });
  });

  it("keeps different months apart", async () => {
    latency = 10;
    const [september, august] = await Promise.all([fetchGithubMonth(MONTH), fetchGithubMonth(OTHER_MONTH)]);
    expect([september.month, august.month]).toEqual([MONTH, OTHER_MONTH]);
    expect([september.totals.commits, august.totals.commits]).toEqual([3, 3]);
    expect(requests.user).toBe(2);
  });

  it("does not let one month's failure affect another", async () => {
    let firstUser = true;
    fault = (kind) => (kind === "user" && firstUser ? ((firstUser = false), 502) : null);
    const [september, august] = await Promise.allSettled([fetchGithubMonth(MONTH), fetchGithubMonth(OTHER_MONTH)]);
    expect([september.status, august.status].sort()).toEqual(["fulfilled", "rejected"]);
  });
});

describe("refresh during a fetch", () => {
  it("replaces an automatic fetch and hands its callers the new result", async () => {
    repoCount = 60;
    latency = 10;
    const automatic = fetchGithubMonth(MONTH);
    while (requests.commits < 12) await settle(2);
    const before = requests.commits;
    const pressed = fetchGithubMonth(MONTH, true);
    expect(await automatic).toBe(await pressed);
    expect(requests.user).toBe(2);
    // The replaced fetch stopped instead of reading its remaining repositories.
    expect(requests.commits).toBeLessThanOrEqual(before + 6 + 60);
    expect((await pressed).totals.commits).toBe(60);
    const settled = total();
    expect(await fetchGithubMonth(MONTH)).toBe(await pressed);
    expect(total()).toBe(settled);
  });

  it("queues one follow-up for any number of presses", async () => {
    latency = 10;
    const first = fetchGithubMonth(MONTH, true);
    while (requests.commits === 0) await settle(2);
    const presses = Array.from({ length: 8 }, () => fetchGithubMonth(MONTH, true));
    const results = await Promise.all(presses);
    expect(new Set(results).size).toBe(1);
    expect(results[0]).not.toBe(await first);
    expect(requests.user).toBe(2);
    expect(peakOpen).toBeLessThanOrEqual(6);
  });
});

describe("a server that stops answering", () => {
  it.each<[Kind, Fault]>([
    ["user", "hang"],
    ["user", "stall"],
    ["list", "hang"],
    ["list", "stall"],
    ["commits", "hang"],
    ["commits", "stall"],
  ])("reports %s %s as a timeout", async (kind, mode) => {
    fault = (requested) => (requested === kind ? mode : null);
    await expect(fetchGithubMonth(MONTH)).rejects.toThrow("GitHub stopped answering");
    await vi.waitFor(() => expect(open).toBe(0));
  });

  it.each<Kind>(["user", "list", "commits", "prs"])("waits for a slow %s response that keeps arriving", async (kind) => {
    fault = (requested) => (requested === kind ? "slow" : null);
    const snapshot = await fetchGithubMonth(MONTH);
    expect(snapshot.totals.commits).toBe(3);
    expect(snapshot.detail).toBe("");
  });

  it("ends a response that trickles past the request limit", async () => {
    fault = (kind) => (kind === "list" ? "trickle" : null);
    await expect(fetchGithubMonth(MONTH)).rejects.toThrow("GitHub stopped answering");
    await vi.waitFor(() => expect(open).toBe(0));
  });

  it("gives up after one round of repository timeouts", async () => {
    repoCount = 500;
    fault = (kind) => (kind === "commits" ? "hang" : null);
    await expect(fetchGithubMonth(MONTH)).rejects.toThrow("stopped answering");
    expect(requests.commits).toBe(6);
    // Read beside the commits, so it was already sent.
    expect(requests.prs).toBe(1);
  });

  it("bounds timeouts even when other repositories answer", async () => {
    repoCount = 200;
    fault = (kind, index) => (kind === "commits" && index % 3 !== 0 ? "hang" : null);
    const snapshot = await fetchGithubMonth(MONTH);
    expect(requests.commits).toBeLessThan(60);
    expect(snapshot.totals.commits).toBeGreaterThan(0);
    expect(snapshot.detail).toMatch(/repositories could not be read/);
  });

  it("keeps the commits when only pull requests hang", async () => {
    fault = (kind) => (kind === "prs" ? "hang" : null);
    const snapshot = await fetchGithubMonth(MONTH);
    expect(snapshot.totals.commits).toBe(3);
    expect(snapshot.detail).toBe("Pull requests could not be read.");
  });
});

describe("failed fetches", () => {
  it.each<[Fault, string]>([
    ["reset", "GitHub could not be reached"],
    ["midreset", "GitHub could not be reached"],
    ["limited", "rate limit reached"],
    [429, "rate limit reached"],
    [401, "rejected the stored credentials"],
    [502, "HTTP 502"],
  ])("stops early when every repository read fails with %s", async (mode, message) => {
    repoCount = 200;
    fault = (kind) => (kind === "commits" ? mode : null);
    await expect(fetchGithubMonth(MONTH)).rejects.toThrow(message);
    expect(requests.commits).toBeLessThanOrEqual(12);
  });

  it.each<Kind>(["user", "list"])("waits a minute before retrying a failed %s request, except on refresh", async (kind) => {
    fault = (requested) => (requested === kind ? 502 : null);
    await expect(fetchGithubMonth(MONTH)).rejects.toThrow("HTTP 502");
    expect(requests[kind]).toBe(1);
    for (let scan = 0; scan < 10; scan += 1) await expect(fetchGithubMonth(MONTH)).rejects.toThrow("HTTP 502");
    expect(requests[kind]).toBe(1);

    await expect(fetchGithubMonth(MONTH, true)).rejects.toThrow("HTTP 502");
    expect(requests[kind]).toBe(2);

    fault = () => null;
    clock += 60_000;
    expect((await fetchGithubMonth(MONTH)).totals.commits).toBe(3);
  });

  it("recovers at once on refresh when the network returns", async () => {
    fault = () => "reset";
    await expect(fetchGithubMonth(MONTH)).rejects.toThrow("could not be reached");
    fault = () => null;
    expect((await fetchGithubMonth(MONTH, true)).totals.commits).toBe(3);
    expect((await fetchGithubMonth(MONTH)).totals.commits).toBe(3);
  });

  it("keeps a good cached month when a refresh fails", async () => {
    const good = await fetchGithubMonth(MONTH);
    fault = () => 502;
    await expect(fetchGithubMonth(MONTH, true)).rejects.toThrow("HTTP 502");
    expect(await fetchGithubMonth(MONTH)).toBe(good);
  });
});

describe("incomplete months", () => {
  it("are read again after a minute, then less often while they stay incomplete", async () => {
    fault = (kind, _index, path) => (kind === "commits" && path.includes("repo-1/") ? 502 : null);
    const snapshot = await fetchGithubMonth(MONTH);
    expect(snapshot.totals.commits).toBe(2);
    expect(snapshot.detail).toBe("1 repository could not be read.");

    for (const minutes of [1, 2, 4, 8, 10, 10]) {
      const runs = requests.user;
      clock += minutes * 60_000 - 1;
      await fetchGithubMonth(MONTH);
      expect(requests.user).toBe(runs);
      clock += 1;
      await fetchGithubMonth(MONTH);
      expect(requests.user).toBe(runs + 1);
    }

    fault = () => null;
    clock += 10 * 60_000;
    expect((await fetchGithubMonth(MONTH)).detail).toBe("");
  });

  it.each([403, 404, 409])("keep the normal lifetime when a repository refuses with HTTP %s", async (status) => {
    // More refusals in a row than would end the fetch if they counted as failures.
    repoCount = 20;
    fault = (kind, index) => (kind === "commits" && index < 15 ? status : null);
    const snapshot = await fetchGithubMonth(MONTH);
    expect(snapshot.totals.commits).toBe(5);
    expect(snapshot.detail).toBe("15 repositories could not be read.");
    const settled = total();
    clock += 9 * 60_000;
    await fetchGithubMonth(MONTH);
    expect(total()).toBe(settled);
  });
});

describe("without a sign-in", () => {
  let spawns: string[];
  let token: string;

  beforeEach(async () => {
    spawns = [];
    token = "";
    // Replaces every `gh` lookup, so a real sign-in on this machine is never read.
    vi.doMock("node:child_process", () => ({
      execFile: (file: string, args: string[], _options: unknown, done: (error: Error | null, result?: { stdout: string }) => void) => {
        spawns.push([file, ...args].join(" "));
        if (file !== "gh") return done(new Error("ENOENT"));
        if (args[0] === "auth" && !token) return done(new Error("not logged in"));
        done(null, { stdout: args[0] === "auth" ? token : "gh version 2" });
      },
    }));
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_TOKEN", "");
    vi.resetModules();
    ({ fetchGithubMonth } = await import("./github"));
  });

  afterEach(() => vi.doUnmock("node:child_process"));

  it("runs gh once a minute, not once per call", async () => {
    expect((await fetchGithubMonth(MONTH)).setup?.reason).toBe("needs-auth");
    const perCheck = spawns.length;
    expect(spawns).toEqual(expect.arrayContaining(["gh --version", "gh auth token"]));
    for (let scan = 0; scan < 10; scan += 1) {
      expect((await fetchGithubMonth(MONTH)).setup?.reason).toBe("needs-auth");
      expect((await fetchGithubMonth(OTHER_MONTH)).month).toBe(OTHER_MONTH);
    }
    expect(spawns).toHaveLength(perCheck);

    clock += 60_000;
    await fetchGithubMonth(MONTH);
    expect(spawns).toHaveLength(2 * perCheck);
  });

  it("checks again at once on refresh, and then for every month", async () => {
    await fetchGithubMonth(MONTH);
    await fetchGithubMonth(OTHER_MONTH);
    const before = spawns.length;
    expect((await fetchGithubMonth(MONTH, true)).state).toBe("setup");
    expect(spawns.length).toBe(2 * before);

    token = "synthetic-token";
    expect((await fetchGithubMonth(MONTH, true)).state).toBe("ok");
    expect((await fetchGithubMonth(OTHER_MONTH)).state).toBe("ok");
  });

  it("notices a sign-in within a minute without a refresh", async () => {
    await fetchGithubMonth(MONTH);
    token = "synthetic-token";
    clock += 60_000;
    expect((await fetchGithubMonth(MONTH)).state).toBe("ok");
  });
});
