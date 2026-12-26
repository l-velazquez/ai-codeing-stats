import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** A fake git: each path hangs, or answers after a delay. */
interface Git { readonly after?: number; readonly fails?: boolean; readonly survivesKill?: boolean }
const HANGS: Git = {};
let behaviour: (path: string) => Git;
let started: string[];
let alive: number;
let mostAlive: number;
let exits: (() => void)[];

vi.mock("node:child_process", () => {
  const execFile = () => { throw new Error("Only the promise form is used."); };
  const run = (_file: string, args: string[], options: { timeout: number; killSignal: string }) => new Promise((resolve, reject) => {
    const path = args[1];
    const { after, fails, survivesKill } = behaviour(path);
    started.push(path);
    mostAlive = Math.max(mostAlive, ++alive);
    const exit = (finish: () => void) => { alive--; finish(); };
    if (after !== undefined && after < options.timeout) {
      setTimeout(() => exit(() => fails ? reject(new Error("no origin")) : resolve({ stdout: `git@github.com:acme${path}.git\n`, stderr: "" })), after);
    } else {
      const killed = () => exit(() => reject(Object.assign(new Error("timed out"), { killed: true })));
      if (survivesKill || options.killSignal !== "SIGKILL") exits.push(killed);
      else setTimeout(killed, options.timeout);
    }
  });
  Object.defineProperty(execFile, promisify.custom, { value: run });
  return { execFile };
});

let githubRemotes: typeof import("./gitRemotes").githubRemotes;
const paths = (count: number, name = "repo") => Array.from({ length: count }, (_, index) => `/${name}${index}`);
const unanswered = (result: Record<string, unknown>) => Object.keys(result).filter((path) => result[path] === false);

/** Runs a call to its end on the fake clock and reports how long it took. */
async function ask(list: string[]) {
  const start = Date.now();
  let took = 0;
  const call = githubRemotes(list).then((result) => { took = Date.now() - start; return result; });
  let done = false;
  void call.then(() => { done = true; });
  for (let waited = 0; !done && waited < 200_000; waited += 100) await vi.advanceTimersByTimeAsync(100);
  return { result: await call, took };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  started = [];
  exits = [];
  alive = mostAlive = 0;
  behaviour = () => ({ after: 10 });
  ({ githubRemotes } = await import("./gitRemotes"));
});
afterEach(() => { vi.useRealTimers(); });

it("answers by the deadline when every folder hangs, without calling them remote-less", async () => {
  behaviour = () => HANGS;
  const { result, took } = await ask(paths(300));
  expect(took).toBeLessThanOrEqual(3_100);
  expect(unanswered(result)).toHaveLength(300);
  // Eight lookups, plus those just killed and about to exit.
  expect(mostAlive).toBeLessThanOrEqual(16);
});

it("answers the healthy folders around one that hangs", async () => {
  behaviour = (path) => path === "/repo0" ? HANGS : { after: 10 };
  const { result, took } = await ask(paths(100));
  expect(took).toBeLessThanOrEqual(3_100);
  expect(unanswered(result)).toEqual(["/repo0"]);
  expect(result["/repo99"]).toBe("acme/repo99");
  // While it is left alone, asking again neither waits nor starts git.
  expect((await ask(paths(100))).took).toBeLessThanOrEqual(100);
  expect(started).toHaveLength(100);
});

it("completes the list of a slow but working git from late answers", async () => {
  behaviour = () => ({ after: 1_000 });
  const first = await ask(paths(60));
  expect(first.took).toBeLessThanOrEqual(3_100);
  expect(unanswered(first.result).length).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(6_000);
  const second = await ask(paths(60));
  expect(unanswered(second.result)).toEqual([]);
  expect(started).toHaveLength(60);
});

it("shares lookups between overlapping calls", async () => {
  behaviour = () => ({ after: 100 });
  const results = await Promise.all([ask(paths(40)), ask(paths(40)), ask(paths(40))]);
  for (const { result } of results) expect(unanswered(result)).toEqual([]);
  expect(started).toHaveLength(40);
  expect(mostAlive).toBe(8);
});

it("reads a folder again once it recovers", async () => {
  behaviour = () => HANGS;
  await ask(["/repo0"]);
  behaviour = () => ({ after: 10 });
  expect((await ask(["/repo0"])).result).toEqual({ "/repo0": false });
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  expect((await ask(["/repo0"])).result).toEqual({ "/repo0": "acme/repo0" });
});

it("bounds processes that survive SIGKILL, and goes on when they exit", async () => {
  behaviour = (path) => path.startsWith("/stuck") ? { survivesKill: true } : { after: 10 };
  // Fewer than the limit: other folders are still read, and no folder gets a second process.
  await ask(paths(8, "stuck"));
  expect(unanswered((await ask(paths(20))).result)).toEqual([]);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect((await ask(paths(8, "stuck"))).took).toBeLessThanOrEqual(100);
  expect(alive).toBe(8);

  for (let call = 0; call < 20; call++) {
    expect((await ask(paths(300, "stuck"))).took).toBeLessThanOrEqual(3_100);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
  }
  expect(mostAlive).toBe(32);
  expect(unanswered((await ask(["/late"])).result)).toEqual(["/late"]);
  behaviour = () => ({ after: 10 });
  for (const exit of exits) exit();
  await vi.advanceTimersByTimeAsync(3_000);
  expect((await ask(["/late"])).result).toEqual({ "/late": "acme/late" });
});

it("keeps a definite no for half an hour", async () => {
  behaviour = () => ({ after: 10, fails: true });
  expect((await ask(["/repo0"])).result).toEqual({ "/repo0": null });
  await vi.advanceTimersByTimeAsync(29 * 60_000);
  await ask(["/repo0"]);
  expect(started).toHaveLength(1);
});
