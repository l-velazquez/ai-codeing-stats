import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRate } from "../shared/pricing";

const home = { path: "" };
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});
// Counts directory reads: a pass over reported paths alone makes none.
const walks = { count: 0 };
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: (...args: unknown[]) => { walks.count += 1; return (actual.readdir as (...all: unknown[]) => unknown)(...args); } };
});

/** A process of its own: nothing shared with the other scanners, not even prices. */
async function launch() {
  vi.resetModules();
  const scanner = await import("./scanner");
  const pricing = await import("../shared/pricing");
  return { ...scanner, setRemoteRates: pricing.setRemoteRates };
}
type Scanner = Awaited<ReturnType<typeof launch>>;

/** Text, so that order and the last bit of every sum count, and so does what is computed when read. */
function everything(scanner: Scanner): string {
  const summary = scanner.cachedStats("7d", true);
  // The menu bar's short way to today against the long one, over every record.
  expect(JSON.stringify(summary)).toBe(JSON.stringify(scanner.cachedStats("7d", false, new Date().setHours(0, 0, 0, 0))));
  return JSON.stringify([summary, scanner.cachedStats("7d"), scanner.cachedStats("all")]);
}
const total = (scanner: Scanner): number => scanner.cachedStats("all").summary.totalTokens;
const today = (scanner: Scanner): number => scanner.cachedStats("7d", true).summary.totalTokens;

const NOON = new Date(2026, 8, 5, 12).getTime();
let claude = "";
let codex = "";

beforeEach(async () => {
  home.path = mkdtempSync(join(tmpdir(), "azul-reported-"));
  claude = join(home.path, ".claude", "projects", "demo");
  codex = join(home.path, ".codex", "sessions", "2026");
  await mkdir(claude, { recursive: true });
  await mkdir(codex, { recursive: true });
  vi.useFakeTimers({ toFake: ["Date"], now: NOON });
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(home.path, { recursive: true, force: true });
});

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
function assistant(id: string, output: number, extra: Record<string, unknown> = {}): string {
  return line({
    type: "assistant", timestamp: new Date(Date.now()).toISOString(), sessionId: "session-1", cwd: "/tmp/project", requestId: id,
    message: { id, model: "claude-sonnet-5", usage: { input_tokens: 0, output_tokens: output } }, ...extra,
  });
}
const codexStart = (id: string): string =>
  line({ type: "session_meta", timestamp: new Date(NOON).toISOString(), payload: { id, cwd: "/tmp/codex" } }) +
  line({ type: "turn_context", timestamp: new Date(NOON).toISOString(), payload: { model: "gpt-5.5", cwd: "/tmp/codex" } });
const codexTokens = (input: number, at: number, usedPercent: number): string => line({
  type: "event_msg", timestamp: new Date(at).toISOString(),
  payload: {
    type: "token_count", info: { last_token_usage: { input_tokens: input, output_tokens: 7 } },
    rate_limits: { plan_type: "plus", primary: { used_percent: usedPercent, window_minutes: 300, resets_at: 2_000_000_000 } },
  },
});

describe("a pass over reported transcripts", () => {
  /** Runs the pass and tells whether the reported paths were enough. */
  async function enough(scanner: Scanner, ...paths: string[]): Promise<boolean> {
    walks.count = 0;
    await scanner.refreshStats(paths);
    const result = walks.count === 0;
    const fresh = await launch();
    await fresh.refreshStats();
    expect(everything(scanner)).toBe(everything(fresh));
    return result;
  }
  async function start(files: Record<string, string>): Promise<Scanner> {
    for (const [name, text] of Object.entries(files)) await writeFile(join(claude, name), text);
    const scanner = await launch();
    await scanner.refreshStats();
    return scanner;
  }

  it("reads an append without walking the directories, and walks them for a new transcript", async () => {
    const scanner = await start({ "b.jsonl": assistant("b", 100) });
    await appendFile(join(claude, "b.jsonl"), assistant("b2", 10));
    const before = scanner.statsRevision();
    expect(await enough(scanner, join(claude, "b.jsonl"))).toBe(true);
    expect(today(scanner)).toBe(110);
    expect(scanner.statsRevision()).toBe(before + 1);

    await writeFile(join(claude, "a.jsonl"), assistant("a", 1));
    expect(await enough(scanner, join(claude, "b.jsonl"), join(claude, "a.jsonl"))).toBe(false);
    expect(scanner.cachedStats("all").sources.find(({ provider }) => provider === "claude"))
      .toMatchObject({ files: 2, records: 3, detail: "2 local transcripts" });
  });

  it("leaves the revision alone for a write that holds no usage", async () => {
    const scanner = await start({ "a.jsonl": assistant("a", 100) });
    const before = scanner.statsRevision();
    await appendFile(join(claude, "a.jsonl"), line({ type: "user" }));
    expect(await enough(scanner, join(claude, "a.jsonl"))).toBe(true);
    expect(await enough(scanner, join(claude, "a.jsonl"))).toBe(true);
    expect(scanner.statsRevision()).toBe(before);
  });

  it("counts a half-written line once, when it is complete", async () => {
    const scanner = await start({ "a.jsonl": assistant("a", 100) });
    const next = assistant("b", 10);
    await appendFile(join(claude, "a.jsonl"), next.slice(0, 40));
    expect(await enough(scanner, join(claude, "a.jsonl"))).toBe(true);
    expect(total(scanner)).toBe(100);
    await appendFile(join(claude, "a.jsonl"), next.slice(40));
    expect(await enough(scanner, join(claude, "a.jsonl"))).toBe(true);
    expect(total(scanner)).toBe(110);
  });

  it("drops repeats held by an earlier transcript and lets an earlier one take a record over", async () => {
    const scanner = await start({ "b.jsonl": assistant("x", 100), "c.jsonl": assistant("c", 1) });
    await appendFile(join(claude, "b.jsonl"), assistant("x", 999));
    await appendFile(join(claude, "c.jsonl"), assistant("x", 999));
    expect(await enough(scanner, join(claude, "b.jsonl"), join(claude, "c.jsonl"))).toBe(true);
    expect(total(scanner)).toBe(101);
    // Sorts before c.jsonl, so from now on this copy is the one that counts.
    await appendFile(join(claude, "b.jsonl"), assistant("c", 500));
    expect(await enough(scanner, join(claude, "b.jsonl"))).toBe(true);
    expect(total(scanner)).toBe(600);
  });

  it("reads a truncated, rewritten, or replaced transcript again, and walks the directories for a deleted one", async () => {
    const scanner = await start({ "a.jsonl": assistant("a", 100) + assistant("b", 10), "z.jsonl": assistant("z", 1) });
    const a = join(claude, "a.jsonl");
    const steps: [string, () => Promise<unknown>, number][] = [
      ["truncated", () => truncate(a, assistant("a", 100).length), 101],
      ["rewritten in place and larger", () => writeFile(a, assistant("c", 5) + assistant("d", 6) + assistant("e", 7)), 19],
      ["replaced", async () => { await writeFile(`${a}.tmp`, assistant("f", 1).repeat(9) + assistant("g", 2)); await rename(`${a}.tmp`, a); }, 4],
      ["deleted", () => unlink(a), 1],
    ];
    for (const [name, change, expected] of steps) {
      const before = scanner.statsRevision();
      await change();
      expect([name, await enough(scanner, a)]).toEqual([name, name !== "deleted"]);
      expect([name, total(scanner)]).toEqual([name, expected]);
      expect(scanner.statsRevision()).toBeGreaterThan(before);
    }
  });

  it("checks everything when a transcript moved and only its new path was reported", async () => {
    const session = join(codex, "a.jsonl");
    await writeFile(session, codexStart("one") + codexTokens(10, NOON, 5));
    const scanner = await start({});
    await rename(session, join(codex, "b.jsonl"));
    expect(await enough(scanner, join(codex, "b.jsonl"))).toBe(false);
    expect(total(scanner)).toBe(17);
  });

  it("checks everything for a directory, another source, a file that is not a transcript, and an outside path", async () => {
    const scanner = await start({ "a.jsonl": assistant("a", 100) });
    const outside = join(home.path, "outside.jsonl");
    await writeFile(outside, assistant("o", 100));
    for (const path of [
      claude, join(claude, "notes.txt"), join(home.path, ".t3", "caches", "claudeAgent.json"),
      join(home.path, ".local", "share", "opencode", "opencode.db-wal"), outside,
      join(home.path, ".claude", "projects", "..", "..", "outside.jsonl"), join(home.path, ".claude", "projects-2", "a.jsonl"),
    ]) expect([path, await enough(scanner, path)]).toEqual([path, false]);
    expect(total(scanner)).toBe(100);
  });

  it("does not follow a link, or count a transcript again under another spelling", async () => {
    const scanner = await start({ "a.jsonl": assistant("a", 100), "caf\u00e9.jsonl": assistant("b", 10) });
    const outside = join(home.path, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "o.jsonl"), line({ type: "user" }));
    await symlink(outside, join(claude, "linked"));
    expect(await enough(scanner, join(claude, "linked", "o.jsonl"))).toBe(false);
    // Both names open the same file on macOS and do not exist elsewhere.
    expect(await enough(scanner, join(claude, "cafe\u0301.jsonl"))).toBe(false);
    expect(await enough(scanner, join(claude, "A.jsonl"))).toBe(false);
    expect(total(scanner)).toBe(110);
  });

  it("follows a provider directory that is created, removed, and created again", async () => {
    rmSync(join(home.path, ".claude", "projects"), { recursive: true });
    const scanner = await start({}).catch(() => launch());
    await scanner.refreshStats();
    const a = join(claude, "a.jsonl");
    for (let round = 0; round < 3; round += 1) {
      await mkdir(claude, { recursive: true });
      await writeFile(a, assistant(`a${round}`, 100));
      expect(await enough(scanner, a)).toBe(false);
      expect(total(scanner)).toBe(100);
      await appendFile(a, assistant(`b${round}`, 10));
      expect(await enough(scanner, a)).toBe(true);
      rmSync(join(home.path, ".claude", "projects"), { recursive: true });
      expect(await enough(scanner, a)).toBe(false);
      expect(scanner.cachedStats("all").sources.find(({ provider }) => provider === "claude")?.state).toBe("missing");
    }
  });

  it("starts a new day at midnight in the middle of a burst", async () => {
    vi.setSystemTime(new Date(2026, 8, 5, 23, 59, 59));
    const scanner = await start({ "a.jsonl": assistant("a", 100) });
    await appendFile(join(claude, "a.jsonl"), assistant("b", 10));
    expect(await enough(scanner, join(claude, "a.jsonl"))).toBe(true);
    expect(today(scanner)).toBe(110);
    vi.setSystemTime(new Date(2026, 8, 6, 0, 0, 1));
    await appendFile(join(claude, "a.jsonl"), assistant("c", 1));
    expect(await enough(scanner, join(claude, "a.jsonl"))).toBe(true);
    expect(today(scanner)).toBe(1);
    expect(scanner.cachedStats("7d", true).daily.map(({ date }) => date)).toEqual(["2026-09-06"]);
  });

  it("keeps OpenCode usage as it was until its database is reported", async () => {
    const database = join(home.path, ".local", "share", "opencode", "opencode.db");
    await mkdir(dirname(database), { recursive: true });
    const session = (id: string, tokens: number) => execFileSync("sqlite3", [database, `
      create table if not exists session(id, directory, model, agent, cost, tokens_input, tokens_output, tokens_reasoning,
        tokens_cache_read, tokens_cache_write, time_created, time_updated);
      insert into session values('${id}', '/tmp/project', 'gpt-5.5', 'build', 0.1, ${tokens}, 0, 0, 0, 0, ${NOON}, ${NOON});`]);
    session("one", 1_000);
    const scanner = await start({ "a.jsonl": assistant("a", 100) });
    await appendFile(join(claude, "a.jsonl"), assistant("b", 10));
    expect(await enough(scanner, join(claude, "a.jsonl"))).toBe(true);
    expect(total(scanner)).toBe(1_110);
    session("two", 10_000);
    expect(await enough(scanner, join(claude, "a.jsonl"), database)).toBe(false);
    expect(total(scanner)).toBe(11_110);
  });

  it("catches up on changes nobody reported at the next full pass", async () => {
    const scanner = await start({ "a.jsonl": assistant("a", 100), "b.jsonl": assistant("b", 10), "c.jsonl": assistant("c", 1) });
    await appendFile(join(claude, "a.jsonl"), assistant("a2", 1_000));
    await unlink(join(claude, "c.jsonl"));
    await writeFile(join(claude, "d.jsonl"), assistant("d", 10_000));
    await appendFile(join(claude, "b.jsonl"), assistant("b2", 5));
    walks.count = 0;
    await scanner.refreshStats([join(claude, "b.jsonl")]);
    expect([walks.count, total(scanner)]).toEqual([0, 116]);
    await scanner.refreshStats();
    expect(total(scanner)).toBe(11_115);
  });

  it("moves the Codex allowance forward, and keeps the latest one", async () => {
    await writeFile(join(codex, "a.jsonl"), codexStart("one") + codexTokens(10, NOON, 5));
    await writeFile(join(codex, "b.jsonl"), codexStart("two") + codexTokens(10, NOON - 5_000, 90));
    const scanner = await start({});
    const used = () => scanner.cachedStats("all").subscriptions.find(({ provider }) => provider === "codex")?.windows[0].usedPercent;
    const before = scanner.statsRevision();
    // The same tokens again add no record, but the reading is new.
    await appendFile(join(codex, "a.jsonl"), codexTokens(10, NOON + 1_000, 6));
    expect(await enough(scanner, join(codex, "a.jsonl"))).toBe(true);
    expect(used()).toBe(6);
    expect(scanner.statsRevision()).toBe(before + 1);
    await appendFile(join(codex, "b.jsonl"), codexTokens(20, NOON - 1_000, 91));
    expect(await enough(scanner, join(codex, "b.jsonl"))).toBe(true);
    expect(used()).toBe(6);
  });

  it("saves what it read for the next launch, whose first pass checks everything", async () => {
    const saved = join(home.path, "transcripts.cache");
    const a = join(claude, "a.jsonl");
    const scanner = await start({ "a.jsonl": assistant("a", 100) });
    scanner.setTranscriptCachePath(saved);
    await scanner.refreshStats([a]);
    expect(scanner.transcriptSaveDue()).toBe(false);
    await appendFile(a, assistant("b", 10));
    expect(await enough(scanner, a)).toBe(true);
    expect(scanner.transcriptSaveDue()).toBe(true);
    scanner.saveTranscripts();

    await writeFile(join(claude, "b.jsonl"), assistant("c", 1));
    const restored = await launch();
    restored.setTranscriptCachePath(saved);
    expect(await enough(restored, a)).toBe(false);
    expect(total(restored)).toBe(111);
    await appendFile(a, assistant("d", 1_000));
    expect(await enough(restored, a)).toBe(true);
    expect(total(restored)).toBe(1_111);
  });
});

/** mulberry32: a failure names the seed, and the seed repeats it. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

it.each([1, 2, 3, 4])("equals a full pass from scratch after every one of 200 random changes (seed %i)", async (seed) => {
  const next = random(seed);
  const below = (limit: number): number => Math.floor(next() * limit);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)];
  const roots = [join(home.path, ".claude", "projects"), join(home.path, ".codex", "sessions")];
  const rates = (input: number): ModelRate => ({ input, cached: input / 10, cacheWrite5m: input, cacheWrite1h: input, output: input * 5.1 });
  const partial = new Map<string, string>();
  let files: string[] = [];
  let ids = 0;

  const isCodex = (path: string): boolean => path.startsWith(roots[1]);
  // Costs that do not add up exactly, equal timestamps, and repeats make the order of every sum visible.
  const claudeLine = (): string => assistant(`m${next() < 0.2 ? below(ids + 1) : ids += 1}`, 1 + below(5_000), {
    timestamp: new Date(Date.now() - pick([0, 0, 0, 1_000, 3_600_000, 86_400_000 * below(45)])).toISOString(),
    sessionId: `s${below(5)}`, cwd: `/tmp/p${below(3)}`,
    ...(next() < 0.3 ? { costUSD: next() / 3 } : {}), ...(next() < 0.1 ? { requestId: undefined } : {}),
  });
  const text = (path: string, lines: number): string => Array.from({ length: lines }, () =>
    next() < 0.2 ? line({ type: "user" }) : isCodex(path) ? codexTokens(1 + below(3_000), Date.now() - below(1e7), below(100)) : claudeLine()).join("");
  const create = async (): Promise<string> => {
    const path = join(pick(roots), pick(["a", "b", "b/subagents"]), `${pick(["a", "k", "z"])}${ids += 1}.jsonl`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, (isCodex(path) ? codexStart(`c${ids}`) : "") + text(path, below(6)));
    files.push(path);
    return path;
  };
  const forget = (path: string): void => { files = files.filter((file) => file !== path); partial.delete(path); };

  /** Each makes one change and returns what the watcher would report for it. */
  const changes: Record<string, () => Promise<string[] | null>> = {
    append: async () => { const path = pick(files); await appendFile(path, (partial.get(path) ?? "") + text(path, 1 + below(4))); partial.delete(path); return [path]; },
    half: async () => {
      const path = pick(files);
      if (partial.has(path)) return [path];
      const whole = text(path, 1);
      const cut = 1 + below(whole.length - 1);
      await appendFile(path, whole.slice(0, cut));
      partial.set(path, whole.slice(cut));
      return [path];
    },
    create: async () => [await create()],
    many: async () => {
      const paths = [await create(), await create()];
      for (const path of files.slice(0, 4)) { await appendFile(path, (partial.get(path) ?? "") + text(path, 1)); partial.delete(path); paths.push(path); }
      return paths.sort(() => next() - 0.5);
    },
    copy: async () => {
      const from = pick(files);
      const path = join(dirname(from), `${pick(["0", "m"])}${ids += 1}.jsonl`);
      await writeFile(path, await readFile(from));
      files.push(path);
      if (partial.has(from)) partial.set(path, partial.get(from)!);
      return [path];
    },
    remove: async () => { const path = pick(files); await unlink(path); forget(path); return [path]; },
    move: async () => {
      const path = pick(files);
      const to = join(dirname(path), `${pick(["0", "m"])}${ids += 1}.jsonl`);
      await rename(path, to);
      const rest = partial.get(path);
      forget(path);
      files.push(to);
      if (rest !== undefined) partial.set(to, rest);
      return next() < 0.5 ? [path, to] : [to];
    },
    truncate: async () => { const path = pick(files); await truncate(path, below((await readFile(path)).length + 1)); partial.set(path, "\n"); return [path]; },
    rewrite: async () => { const path = pick(files); await writeFile(path, (isCodex(path) ? codexStart(`r${ids}`) : "") + text(path, 1 + below(9))); partial.delete(path); return [path]; },
    missed: async () => { await changes[pick(["append", "create", "remove"])](); return null; },
    prices: async () => {
      const history = { "claude-sonnet-5": [{ since: null, rate: rates(1 + next()) }, { since: Date.now(), rate: rates(1 + next()) }] };
      for (const scanner of [reported, full, scratch]) { scanner.setRemoteRates(history); scanner.markPricingChanged(); }
      return changes.append();
    },
    time: async () => { vi.setSystemTime(Date.now() + pick([1_000, 60_000, 3_600_000, 13 * 3_600_000])); return changes.append(); },
  };
  const often = ["append", "append", "append", "append", "half", "create", "many"];

  const reported = await launch();
  const full = await launch();
  const scratch = await launch();
  for (let index = 0; index < 8; index += 1) await create();
  for (const scanner of [reported, full]) await scanner.refreshStats();
  let small = 0;
  for (let step = 0; step < 200; step += 1) {
    const change = files.length < 4 ? "create" : next() < 0.6 ? pick(often) : pick(Object.keys(changes));
    const paths = await changes[change]();
    walks.count = 0;
    await reported.refreshStats(paths);
    if (walks.count === 0) small += 1;
    await full.refreshStats();
    scratch.resetStatsCache();
    await scratch.refreshStats();
    const where = `seed ${seed}, step ${step}, ${change}`;
    // A new process has no earlier allowance to fall back on, so that comes from the one that ran along.
    const usage = (scanner: Scanner) => JSON.stringify(JSON.parse(everything(scanner)).map((item: object) => ({ ...item, subscriptions: null })));
    expect(usage(reported), where).toBe(usage(scratch));
    expect(everything(reported), where).toBe(everything(full));
    expect(reported.statsRevision(), where).toBe(full.statsRevision());
  }
  // The comparison proves nothing about reported paths if every step fell back.
  expect(small).toBeGreaterThan(60);
}, 60_000);
