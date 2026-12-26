import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { parseGithubRemote } from "../shared/projectRepos";

const execFileAsync = promisify(execFile);
const MAX_PATHS = 300;
const CONCURRENCY = 8;
const CACHE_TTL = 30 * 60_000;
/** As long as one git may take, so a single hung folder costs a call no more than it always did. */
const DEADLINE = 3_000;
const GIT_TIMEOUT = 3_000;
/** How long a folder that timed out is left alone before git is tried there again. */
const RETRY_AFTER = 2 * 60_000;
/** Includes killed processes that never exited, which hold no place in CONCURRENCY. */
const MAX_PROCESSES = 32;

/** False means git has not answered, which is not the same as having no GitHub origin. */
type Remote = string | null | false;

const cache = new Map<string, { repo: Remote; at: number }>();
const pending = new Map<string, Promise<Remote>>();
const queue: (() => void)[] = [];
/** Folders whose git process still exists. One stuck in the kernel can outlive SIGKILL. */
const processes = new Set<string>();
let running = 0;

async function readRemote(path: string): Promise<Remote> {
  processes.add(path);
  try {
    const { stdout } = await execFileAsync("git", ["-C", path, "remote", "get-url", "origin"], { timeout: GIT_TIMEOUT, killSignal: "SIGKILL" });
    return parseGithubRemote(stdout);
  } catch (error) {
    // Unless it timed out: not a git checkout, no origin, a deleted folder, or git is missing.
    return (error as { killed?: boolean }).killed ? false : null;
  } finally {
    processes.delete(path);
    startQueued();
  }
}

function startQueued(): void {
  while (running < CONCURRENCY && processes.size < MAX_PROCESSES && queue.length > 0) queue.shift()!();
}

function remoteFor(path: string): Remote | Promise<Remote> {
  const cached = cache.get(path);
  if (cached && Date.now() - cached.at < (cached.repo === false ? RETRY_AFTER : CACHE_TTL)) return cached.repo;
  const shared = pending.get(path);
  if (shared) return shared;
  if (processes.has(path)) return false;
  const lookup = new Promise<Remote>((resolve) => {
    queue.push(() => {
      running++;
      const settle = (repo: Remote) => {
        // Only the first of the answer and the timer counts.
        if (pending.get(path) !== lookup) return;
        clearTimeout(timer);
        running--;
        cache.set(path, { repo, at: Date.now() });
        pending.delete(path);
        resolve(repo);
        startQueued();
      };
      // Not left to execFile's own timeout, which waits for the process to exit.
      const timer = setTimeout(() => settle(false), GIT_TIMEOUT);
      void readRemote(path).then(settle);
    });
  });
  pending.set(path, lookup);
  startQueued();
  return lookup;
}

/**
 * owner/name of the GitHub origin for each workspace path, null without one, or
 * false when git has not answered by the deadline. Unanswered lookups carry on
 * and fill the cache, so asking again later completes the list. Only reads the
 * remote URL -- no network access and nothing about the working tree.
 */
export async function githubRemotes(paths: unknown): Promise<Record<string, Remote>> {
  if (!Array.isArray(paths)) throw new Error("A list of workspace paths is required.");
  const unique = [...new Set(paths.filter((path): path is string => typeof path === "string" && isAbsolute(path)))].slice(0, MAX_PATHS);
  const result: Record<string, Remote> = Object.fromEntries(unique.map((path) => [path, false]));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(unique.map(async (path) => { result[path] = await remoteFor(path); })),
    new Promise((resolve) => { timer = setTimeout(resolve, DEADLINE); }),
  ]);
  clearTimeout(timer);
  // A copy, because late answers still write to the original.
  return { ...result };
}
