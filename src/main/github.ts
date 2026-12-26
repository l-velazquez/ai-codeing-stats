import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GitHubCommitEntry, GitHubDay, GitHubMonthSnapshot, GitHubRepoMonthActivity } from "../shared/types";
import { digest, GithubStore, isStoredRead, MAX_AGE, type StoredRead } from "./githubStore";

const execFileAsync = promisify(execFile);

const API_ROOT = "https://api.github.com";
const MAX_REPOS = 500;
const REPO_CONCURRENCY = 6;
const CACHE_TTL = 10 * 60_000;
/** How long a failed or incomplete month, or a missing sign-in, is kept before it is checked again. */
const RETRY_TTL = 60_000;
/**
 * A request ends when nothing arrives for this long, before the headers or
 * between parts of the body. It is not a limit on the whole request: on a slow
 * link six large pages share the bandwidth, and each may need far longer.
 */
const IDLE_TIMEOUT = 10_000;
/** Ends a response that keeps trickling without ever getting anywhere. */
const REQUEST_LIMIT = 2 * 60_000;
/** Failures in a row that end a fetch: every concurrent repository read failed. */
const MAX_FAILURES_IN_A_ROW = REPO_CONCURRENCY;
/** Timeouts that end a fetch even when other requests succeed in between. */
const MAX_TIMEOUTS = 5 * REPO_CONCURRENCY;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
/**
 * How long after its last push a repository's commits may be stored. `pushed_at`
 * has whole seconds, so a second push can hide behind the first, and GitHub may
 * show the new time before the new commits. Both pass within seconds. Reads are
 * ten minutes apart, so waiting five minutes costs one more request per push.
 */
const PUSH_SETTLE_TIME = 5 * 60_000;
/**
 * While the app runs, each read also asks again about the few stored answers
 * that are oldest, from this age. They then rarely reach MAX_AGE together, which
 * would make one read slow.
 */
const RECHECK_AGE = 60 * 60_000;
const MERGE_SUBJECT = /^Merge (pull request|branch|remote-tracking branch|tag)/i;

export interface FetchedCommit {
  readonly repo: string;
  readonly sha: string;
  readonly message: string;
  readonly at: number;
  readonly url: string;
}

export interface FetchedPullRequest {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly at: number;
  readonly url: string;
  readonly merged: boolean;
}

interface RestCommit {
  readonly sha: string;
  readonly html_url: string;
  readonly commit: {
    readonly message: string;
    readonly author: { readonly name: string; readonly date: string } | null;
    readonly committer: { readonly date: string } | null;
  };
}

interface RestRepo {
  readonly id: number;
  readonly full_name: string;
  readonly pushed_at: string;
  readonly default_branch: string;
}

interface SearchIssue {
  readonly number: number;
  readonly title: string;
  readonly html_url: string;
  readonly created_at: string;
  readonly repository_url: string;
  readonly pull_request: { readonly merged_at: string | null } | null;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function localDayKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function monthBounds(month: string): { start: number; end: number } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Error(`Invalid month "${month}" — expected YYYY-MM.`);
  }
  const year = Number(month.slice(0, 4));
  const monthIndex = Number(month.slice(5, 7)) - 1;
  return {
    start: new Date(year, monthIndex, 1).getTime(),
    end: new Date(year, monthIndex + 1, 1).getTime(),
  };
}

export function isoWithLocalOffset(ms: number): string {
  const date = new Date(ms);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function buildMonthSnapshot(
  month: string,
  login: string,
  commits: readonly FetchedCommit[],
  pullRequests: readonly FetchedPullRequest[],
  fetchedAt: number,
  detail = "",
): GitHubMonthSnapshot {
  const { start, end } = monthBounds(month);
  const buckets = new Map<string, { commits: FetchedCommit[]; pullRequests: FetchedPullRequest[] }>();
  const bucketFor = (ms: number) => {
    if (ms < start || ms >= end) return null;
    const key = localDayKey(ms);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { commits: [], pullRequests: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  };
  for (const commit of commits) {
    if (!MERGE_SUBJECT.test(commit.message)) {
      bucketFor(commit.at)?.commits.push(commit);
    }
  }
  for (const pullRequest of pullRequests) {
    bucketFor(pullRequest.at)?.pullRequests.push(pullRequest);
  }

  const days: GitHubDay[] = [];
  const repoTotals = new Map<string, { commits: number; days: Set<string>; lastAt: number }>();
  const cursor = new Date(start);
  while (cursor.getTime() < end) {
    const key = localDayKey(cursor.getTime());
    const bucket = buckets.get(key);
    const repoGroups = new Map<string, GitHubCommitEntry[]>();
    for (const commit of bucket?.commits ?? []) {
      let group = repoGroups.get(commit.repo);
      if (!group) {
        group = [];
        repoGroups.set(commit.repo, group);
      }
      group.push({ sha: commit.sha, message: commit.message, at: commit.at, url: commit.url });
      let total = repoTotals.get(commit.repo);
      if (!total) {
        total = { commits: 0, days: new Set<string>(), lastAt: 0 };
        repoTotals.set(commit.repo, total);
      }
      total.commits += 1;
      total.days.add(key);
      total.lastAt = Math.max(total.lastAt, commit.at);
    }
    days.push({
      date: key,
      commits: bucket?.commits.length ?? 0,
      repos: [...repoGroups.entries()].map(([repo, entries]) => ({ repo, commits: entries })),
      pullRequests: (bucket?.pullRequests ?? []).map((pullRequest) => {
        let total = repoTotals.get(pullRequest.repo);
        if (!total) {
          total = { commits: 0, days: new Set<string>(), lastAt: 0 };
          repoTotals.set(pullRequest.repo, total);
        }
        total.days.add(key);
        total.lastAt = Math.max(total.lastAt, pullRequest.at);
        return { ...pullRequest };
      }),
    });
    cursor.setDate(cursor.getDate() + 1);
  }

  const repos: GitHubRepoMonthActivity[] = [...repoTotals.entries()]
    .map(([repo, total]) => ({ repo, commits: total.commits, activeDays: total.days.size, lastAt: total.lastAt }))
    .sort((a, b) => b.commits - a.commits || a.repo.localeCompare(b.repo));

  const activeDays = days.filter((day) => day.commits > 0 || day.pullRequests.length > 0).length;
  const monthCommits = days.reduce((sum, day) => sum + day.commits, 0);
  const monthPullRequests = days.reduce((sum, day) => sum + day.pullRequests.length, 0);
  return {
    month,
    login,
    state: "ok",
    detail,
    fetchedAt,
    days,
    repos,
    totals: {
      commits: monthCommits,
      activeDays,
      repos: repos.length,
      pullRequests: monthPullRequests,
    },
  };
}

function setupSnapshot(month: string, cliInstalled: boolean): GitHubMonthSnapshot {
  const setup = cliInstalled
    ? {
        reason: "needs-auth" as const,
        command: "gh auth login",
        helpUrl: "https://docs.github.com/en/rest/quickstart",
      }
    : {
        reason: "missing-cli" as const,
        command: "brew install gh",
        helpUrl: "https://cli.github.com/",
      };
  return {
    month,
    login: "",
    state: "setup",
    detail: cliInstalled
      ? "GitHub CLI is installed, but azul-code could not find a sign-in. Run `gh auth login` in Terminal, then check again."
      : "GitHub CLI is not installed. Install `gh`, run `gh auth login` in Terminal, then check again. You can also launch azul-code with GH_TOKEN set.",
    fetchedAt: Date.now(),
    days: [],
    repos: [],
    totals: { commits: 0, activeDays: 0, repos: 0, pullRequests: 0 },
    setup,
  };
}

export function githubCliCandidates(platform = process.platform, pathValue = process.env.PATH): string[] {
  const candidates = ["gh"];
  if (platform === "darwin") {
    candidates.push("/opt/homebrew/bin/gh", "/usr/local/bin/gh");
  }
  const home = homedir();
  candidates.push(join(home, ".local", "bin", "gh"), join(home, "bin", "gh"));

  // Absolute PATH entries let packaged apps use a CLI installed outside the
  // small environment inherited from Finder/Dock launches.
  for (const directory of pathValue?.split(":") ?? []) {
    if (directory.startsWith("/")) candidates.push(join(directory, "gh"));
  }
  return [...new Set(candidates)];
}

async function resolveCredentials(): Promise<{ token: string | null; cliInstalled: boolean }> {
  const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (fromEnv?.trim()) return { token: fromEnv.trim(), cliInstalled: false };
  let cliInstalled = false;
  for (const executable of githubCliCandidates()) {
    try {
      await execFileAsync(executable, ["--version"], { timeout: 4_000 });
      cliInstalled = true;
      const { stdout } = await execFileAsync(executable, ["auth", "token"], { timeout: 10_000 });
      const token = stdout.trim();
      if (token) return { token, cliInstalled: true };
    } catch {
      // Try the next common installation path.
    }
  }
  return { token: null, cliInstalled };
}

/**
 * `temporary` separates what affects every request until it passes (network,
 * timeout, 5xx, rate limit, expired sign-in) from one repository's own answer,
 * such as the 409 GitHub gives for an empty one.
 */
class GithubError extends Error {
  constructor(message: string, readonly temporary: boolean) {
    super(message);
  }
}

/** One month fetch. Aborting it cancels its open requests and fails later ones at once. */
interface Session {
  readonly token: string;
  readonly abort: AbortController;
  failuresInARow: number;
  timeouts: number;
  /**
   * GitHub's clock at the first response, NaN if it sent none. Everything else is
   * read later, so a push that looks settled at this time was settled when read.
   */
  serverTime?: number;
}

function isRateLimited(response: Response, body: string): boolean {
  if (response.status === 429) return true;
  // A 403 is also how GitHub refuses one repository, for example when an
  // organization requires single sign-on. Only a limit is worth waiting for.
  return (
    response.status === 403 &&
    (response.headers.has("retry-after") ||
      response.headers.get("x-ratelimit-remaining") === "0" ||
      /rate limit/i.test(body))
  );
}

async function request<T>(path: string, session: Session): Promise<T> {
  const idle = new AbortController();
  const timer = setTimeout(() => idle.abort(new DOMException("No data received", "TimeoutError")), IDLE_TIMEOUT);
  try {
    const response = await fetch(`${API_ROOT}${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${session.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "azul-code-local",
      },
      signal: AbortSignal.any([session.abort.signal, idle.signal, AbortSignal.timeout(REQUEST_LIMIT)]),
    });
    timer.refresh();
    session.serverTime ??= Date.parse(response.headers.get("date") ?? "");
    const decoder = new TextDecoder();
    let body = "";
    for await (const chunk of response.body ?? []) {
      timer.refresh();
      body += decoder.decode(chunk, { stream: true });
    }
    if (response.ok) return JSON.parse(body) as T;
    if (response.status === 401) {
      // GitHub's own refusal, unlike a timeout or an outage. A read that still
      // uses an earlier token says nothing about the present sign-in.
      if (session.token === currentToken) forgetSignIn();
      throw new GithubError("GitHub rejected the stored credentials. Run `gh auth login` to refresh them.", true);
    }
    if (isRateLimited(response, body)) {
      throw new GithubError("GitHub API rate limit reached. Try again in a few minutes.", true);
    }
    throw new GithubError(`GitHub API request failed (HTTP ${response.status}).`, response.status >= 500);
  } finally {
    clearTimeout(timer);
  }
}

async function ghApi<T>(path: string, session: Session): Promise<T> {
  const { signal } = session.abort;
  try {
    const result = await request<T>(path, session);
    session.failuresInARow = 0;
    return result;
  } catch (reason) {
    if (signal.aborted) throw signal.reason;
    const timedOut = reason instanceof Error && reason.name === "TimeoutError";
    const error =
      reason instanceof GithubError
        ? reason
        : new GithubError(
            timedOut
              ? "GitHub stopped answering. Check your connection and try again."
              : "GitHub could not be reached. Check your connection and try again.",
            true,
          );
    session.failuresInARow = error.temporary ? session.failuresInARow + 1 : 0;
    if (timedOut) session.timeouts += 1;
    // Hundreds of repositories, each waiting out its own timeout, would take
    // many minutes to report what the first few already showed.
    if (session.failuresInARow >= MAX_FAILURES_IN_A_ROW || session.timeouts >= MAX_TIMEOUTS) session.abort.abort(error);
    throw error;
  }
}

async function ghApiPages<T>(path: string, session: Session): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const batch = await ghApi<T[]>(`${path}${separator}per_page=${PAGE_SIZE}&page=${page}`, session);
    items.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return items;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

function listRepoPage(session: Session, page: number): Promise<RestRepo[]> {
  const affiliation = encodeURIComponent("owner,collaborator,organization_member");
  return ghApi<RestRepo[]>(
    `/user/repos?sort=pushed&direction=desc&visibility=all&affiliation=${affiliation}&per_page=${PAGE_SIZE}&page=${page}`,
    session,
  );
}

async function listCandidateRepos(session: Session, firstPage: RestRepo[], monthStartMs: number): Promise<RestRepo[]> {
  const repos = [...firstPage];
  // The newest push comes first, so once a page ends before the month, later
  // pages hold nothing. A missing date proves nothing and does not count.
  const last = firstPage.at(-1);
  if (firstPage.length === PAGE_SIZE && !(Date.parse(last?.pushed_at ?? "") < monthStartMs)) {
    const pages = Array.from({ length: MAX_REPOS / PAGE_SIZE - 1 }, (_, index) => listRepoPage(session, index + 2));
    repos.push(...(await Promise.all(pages)).flat());
  }
  const seen = new Set<string>();
  return repos.filter((repo) => {
    if (seen.has(repo.full_name)) return false;
    seen.add(repo.full_name);
    return new Date(repo.pushed_at).getTime() >= monthStartMs;
  });
}

async function fetchPullRequests(session: Session, login: string, start: number, end: number): Promise<FetchedPullRequest[]> {
  const range = `${localDayKey(start)}..${localDayKey(end - 1)}`;
  const query = `type:pr author:${login} created:${range}`;
  const items: SearchIssue[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = await ghApi<{ items: SearchIssue[] }>(
      `/search/issues?q=${encodeURIComponent(query)}&sort=created&order=asc&per_page=${PAGE_SIZE}&page=${page}`,
      session,
    );
    items.push(...result.items);
    if (result.items.length < PAGE_SIZE) break;
  }
  return items.map((item) => ({
    repo: item.repository_url.replace(/^.*\/repos\//, ""),
    number: item.number,
    title: item.title,
    at: new Date(item.created_at).getTime(),
    url: item.html_url,
    merged: Boolean(item.pull_request?.merged_at),
  }));
}

interface LoadedMonth {
  readonly snapshot: GitHubMonthSnapshot;
  /** Something is missing that a later read may well find. */
  readonly incomplete: boolean;
  /** The token it was read with, or null when there was none. */
  readonly token: string | null;
}

/**
 * The last check that found no sign-in. Checking runs `gh` several times, which
 * every scan would otherwise repeat. It is not kept per month: once a refresh
 * finds a sign-in, every month must see it.
 */
let signedOut: { cliInstalled: boolean; at: number } | null = null;

let store: GithubStore | null = null;

/**
 * The token the last check found, or null when there was none or GitHub refused
 * it. What was read with any other token belongs to an earlier sign-in, so it is
 * neither kept nor shown.
 */
let currentToken: string | null = null;

function setToken(token: string | null): void {
  if (token === currentToken) return;
  currentToken = token;
  cache.clear();
  failures.clear();
}

/** Private commit subjects should not outlast the access they came from. */
function forgetSignIn(): void {
  setToken(null);
  store?.clear();
}

/** Changes when `gh` signs in, signs out, or switches accounts. Costs one stat, where asking `gh` starts a process. */
function ghSignInStamp(): number {
  const config = process.env.GH_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gh");
  try {
    return statSync(join(config, "hosts.yml")).mtimeMs;
  } catch {
    return 0;
  }
}

let signInStamp = ghSignInStamp();

/** Makes the next read ask `gh` again, instead of showing the earlier account until the cache expires. */
function noticeSignInChange(): void {
  const stamp = ghSignInStamp();
  if (stamp === signInStamp) return;
  signInStamp = stamp;
  signedOut = null;
  setToken(null);
}

/** Keeps commits in this file between launches. Until it is called, nothing is stored. */
export function setGithubStorePath(path: string): void {
  store = new GithubStore(path);
}

async function loadMonth(month: string, flight: Flight): Promise<LoadedMonth> {
  const { abort, manual } = flight;
  if (!manual && signedOut && Date.now() - signedOut.at < RETRY_TTL) {
    return { snapshot: setupSnapshot(month, signedOut.cliInstalled), incomplete: false, token: null };
  }
  const credentials = await resolveCredentials();
  signedOut = credentials.token ? null : { cliInstalled: credentials.cliInstalled, at: Date.now() };
  if (!credentials.token) {
    // If `gh` only failed to answer, the cost is one full read.
    forgetSignIn();
    return { snapshot: setupSnapshot(month, credentials.cliInstalled), incomplete: false, token: null };
  }
  setToken(credentials.token);
  const session: Session = { token: credentials.token, abort, failuresInARow: 0, timeouts: 0 };

  const { start, end } = monthBounds(month);
  const [user, firstPage] = await Promise.all([ghApi<{ id: number; login: string }>("/user", session), listRepoPage(session, 1)]);
  const pullRequestRead = fetchPullRequests(session, user.login, start, end).then(
    (items) => ({ items, error: null }),
    (error: unknown) => ({ items: [], error }),
  );
  const repos = await listCandidateRepos(session, firstPage, start);
  const now = session.serverTime ?? Number.NaN;
  const account = digest(user.id, user.login);
  // The exact bounds, because they move with the time zone.
  const storedMonth = `${start}-${end}`;
  const stored = session.token === currentToken ? store?.month(account, storedMonth) : undefined;
  // Whatever the listing can show about a change is in the key: a stored answer
  // is found only if none of it did. Commits are read from the default branch,
  // and switching that is not a push.
  const keyOf = (repo: RestRepo) => digest(repo.id, repo.full_name, repo.pushed_at, repo.default_branch);
  const known = new Map<string, StoredRead>();
  // A refresh reads everything again, because some changes do not show in the listing.
  for (const repo of manual ? [] : repos) {
    const read = stored?.get(keyOf(repo));
    if (read && now >= read.readAt && now - read.readAt < MAX_AGE) known.set(keyOf(repo), read);
  }
  // Not on the first read after launch, which somebody is waiting for.
  const rechecks = new Map(
    [...known]
      .filter(([, read]) => cache.has(month) && now - read.readAt >= RECHECK_AGE)
      .sort(([, a], [, b]) => a.readAt - b.readAt)
      .slice(0, REPO_CONCURRENCY),
  );
  let failedRepos = 0;
  let temporaryFailure: GithubError | null = null;
  const noteFailure = (error: unknown) => {
    if (error instanceof GithubError && error.temporary) temporaryFailure = error;
  };
  const commits = (
    await mapLimit(repos, REPO_CONCURRENCY, async (listed) => {
      const repo = listed.full_name;
      const key = keyOf(listed);
      const urlOf = (sha: string) => `https://github.com/${repo}/commit/${sha}`;
      const toCommits = (read: StoredRead) => read.commits.map((commit) => ({ ...commit, repo, url: urlOf(commit.sha) }));
      const entry = known.get(key);
      if (entry && !rechecks.has(key)) return toCommits(entry);
      try {
        const items = await ghApiPages<RestCommit>(
          `/repos/${repo}/commits?author=${encodeURIComponent(user.login)}` +
            `&since=${encodeURIComponent(isoWithLocalOffset(start))}` +
            `&until=${encodeURIComponent(isoWithLocalOffset(end))}`,
          session,
        );
        const commits = items
          .map((item) => ({
            repo,
            sha: item.sha,
            message: (item.commit.message.split("\n")[0] ?? "").trim(),
            at: new Date(item.commit.author?.date ?? item.commit.committer?.date ?? 0).getTime(),
            url: item.html_url,
          }))
          // The snapshot leaves these out too; dropping them here keeps them off the disk.
          .filter((commit) => !MERGE_SUBJECT.test(commit.message) && commit.at >= start && commit.at < end);
        const read = { readAt: now, commits: commits.map(({ sha, message, at }) => ({ sha, message, at })) };
        const capped = items.length >= MAX_PAGES * PAGE_SIZE;
        const settled = now - Date.parse(listed.pushed_at) >= PUSH_SETTLE_TIME;
        const linked = commits.every((commit) => commit.url === urlOf(commit.sha));
        known.delete(key);
        if (!capped && settled && linked && isStoredRead(read)) known.set(key, read);
        return commits;
      } catch (error) {
        // A stored answer that could not be checked is still within its age.
        if (entry && error instanceof GithubError && error.temporary) return toCommits(entry);
        known.delete(key);
        failedRepos += 1;
        noteFailure(error);
        return [];
      }
    })
  ).flat();
  // Nothing was read and the cause is passing: "0 commits" would be a guess.
  if (temporaryFailure && failedRepos === repos.length) throw temporaryFailure;
  // Kept even when incomplete, so the next read only asks for the rest.
  if (!flight.replacedBy && session.token === currentToken) store?.replace(account, storedMonth, known, now);

  const { items: pullRequests, error: pullRequestError } = await pullRequestRead;
  if (pullRequestError) noteFailure(pullRequestError);

  const warnings: string[] = [];
  if (failedRepos > 0) warnings.push(`${failedRepos} ${failedRepos === 1 ? "repository" : "repositories"} could not be read.`);
  if (pullRequestError) warnings.push("Pull requests could not be read.");
  return {
    snapshot: buildMonthSnapshot(month, user.login, commits, pullRequests, Date.now(), warnings.join(" ")),
    incomplete: temporaryFailure !== null,
    token: session.token,
  };
}

interface Flight {
  readonly manual: boolean;
  readonly abort: AbortController;
  promise: Promise<GitHubMonthSnapshot>;
  /** Set when a refresh took over; callers already waiting get its result. */
  replacedBy?: Promise<GitHubMonthSnapshot>;
  /** The one fetch queued behind a manual one, shared by every later press. */
  followUp?: Promise<GitHubMonthSnapshot>;
}

const cache = new Map<string, { snapshot: GitHubMonthSnapshot; at: number; ttl: number; incompleteRuns: number }>();
const failures = new Map<string, { error: unknown; at: number }>();
const inFlight = new Map<string, Flight>();

function remember(month: string, { snapshot, incomplete }: LoadedMonth, manual: boolean): void {
  failures.delete(month);
  // `signedOut` covers setup for all months; see loadMonth.
  if (snapshot.state !== "ok") return;
  // Reading an incomplete month again costs a request per repository. The wait
  // doubles each time, up to the normal lifetime, so one repository that keeps
  // failing cannot use up a large account's hourly request allowance. A press
  // starts the waiting over.
  const incompleteRuns = incomplete ? (manual ? 0 : (cache.get(month)?.incompleteRuns ?? 0)) + 1 : 0;
  const ttl = incomplete ? Math.min(CACHE_TTL, RETRY_TTL * 2 ** (incompleteRuns - 1)) : CACHE_TTL;
  cache.set(month, { snapshot, at: Date.now(), ttl, incompleteRuns });
}

async function runFlight(month: string, flight: Flight): Promise<GitHubMonthSnapshot> {
  try {
    let loaded = await loadMonth(month, flight);
    // The sign-in changed during the read: read again as whoever is signed in now.
    if (loaded.token !== currentToken) loaded = await loadMonth(month, flight);
    if (!flight.replacedBy) {
      if (loaded.token === currentToken) remember(month, loaded, flight.manual);
      return loaded.snapshot;
    }
  } catch (error) {
    if (!flight.replacedBy) {
      failures.set(month, { error, at: Date.now() });
      throw error;
    }
  } finally {
    // Requests run side by side, so one failure can leave others open.
    flight.abort.abort();
    if (inFlight.get(month) === flight) inFlight.delete(month);
  }
  return flight.replacedBy;
}

function startFlight(month: string, manual: boolean): Flight {
  const flight = { manual, abort: new AbortController() } as Flight;
  flight.promise = runFlight(month, flight);
  inFlight.set(month, flight);
  return flight;
}

/**
 * Automatic callers share one fetch per month and the cached result.
 *
 * A refresh always returns data requested after the press, because the user may
 * have just pushed:
 * - Over an automatic fetch it takes over. The old fetch is cancelled rather
 *   than left to compete for the same connection, and its callers get the new
 *   result.
 * - Over another refresh it queues one more fetch, shared by every press made
 *   meanwhile. Restarting on each press would let a slow connection never
 *   finish, and starting beside it would stack.
 */
export async function fetchGithubMonth(month: string, refresh = false): Promise<GitHubMonthSnapshot> {
  monthBounds(month);
  noticeSignInChange();
  const running = inFlight.get(month);
  if (!refresh) {
    const cached = cache.get(month);
    if (cached && Date.now() - cached.at < cached.ttl) return cached.snapshot;
    if (running) return running.promise;
    const failure = failures.get(month);
    if (failure && Date.now() - failure.at < RETRY_TTL) throw failure.error;
    return startFlight(month, false).promise;
  }
  if (running?.manual) {
    running.followUp ??= running.promise
      .catch(() => null)
      .then(() => (inFlight.get(month) ?? startFlight(month, true)).promise);
    return running.followUp;
  }
  const flight = startFlight(month, true);
  if (running) {
    running.replacedBy = flight.promise;
    running.abort.abort();
  }
  return flight.promise;
}
