import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageRecord } from "../shared/types";

const home = { path: "" };
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});

/** Every price lookup, so a test can tell reused days from re-summed ones. */
const priced = { count: 0 };
vi.mock("../shared/pricing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/pricing")>();
  return {
    ...actual,
    priceTokens: (...args: Parameters<typeof actual.priceTokens>) => {
      priced.count += 1;
      return actual.priceTokens(...args);
    },
  };
});

const { aggregate, cachedDailyCosts, cachedStats, dailyCosts, markPricingChanged, refreshStats, resetStatsCache } = await import("./scanner");
const { setRemoteRates } = await import("../shared/pricing");

const zone = process.env.TZ;
let projects = "";
let codex = "";

function setZone(name: string): void {
  process.env.TZ = name;
  // The day boundaries below mean nothing if the runner ignores the switch.
  expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(name);
}

beforeEach(async () => {
  home.path = mkdtempSync(join(tmpdir(), "azul-daily-"));
  projects = join(home.path, ".claude", "projects", "demo");
  codex = join(home.path, ".codex", "sessions");
  await mkdir(projects, { recursive: true });
  await mkdir(codex, { recursive: true });
  resetStatsCache();
  setZone("America/New_York");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-15T18:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  setRemoteRates({});
  rmSync(home.path, { recursive: true, force: true });
  resetStatsCache();
});

let nextId = 0;
function claude(at: string | number, output: number, session = "session-1", model = "claude-sonnet-5"): string {
  const id = `msg-${nextId++}`;
  return `${JSON.stringify({
    type: "assistant", timestamp: new Date(at).toISOString(), sessionId: session, cwd: "/tmp/project", requestId: id,
    message: { id, model, usage: { input_tokens: 7, cache_read_input_tokens: output * 3, output_tokens: output } },
  })}\n`;
}

/** What the views read before the narrow call existed. */
function fromSnapshot() {
  return cachedStats("all").daily.map(({ date, cost, sessions }) => ({ date, cost, sessions }));
}

/** Re-reads the disk, checks the narrow result against the full one, and returns it. */
async function pass() {
  await refreshStats();
  const daily = cachedDailyCosts();
  expect(daily).toEqual(fromSnapshot());
  return new Map(daily.map((day) => [day.date, day]));
}

it("refuses to answer before the first scan", () => {
  expect(() => cachedDailyCosts()).toThrow("not been scanned");
});

it("lists today alone when nothing is recorded", async () => {
  expect([...(await pass()).values()]).toEqual([{ date: "2026-06-15", cost: 0, sessions: 0 }]);
});

describe.each([
  // Clocks change at 2am, at midnight (a day with no 00:00, and one with two), and never.
  ["America/New_York", "2026-02-20T12:00:00Z", "2026-03-20T18:00:00Z"],
  ["America/New_York", "2026-10-20T12:00:00Z", "2026-11-15T18:00:00Z"],
  ["America/Havana", "2026-02-20T12:00:00Z", "2026-03-20T18:00:00Z"],
  ["America/Havana", "2026-10-20T12:00:00Z", "2026-11-01T18:00:00Z"],
  ["America/Santiago", "2026-08-20T12:00:00Z", "2026-09-20T18:00:00Z"],
  ["America/Santiago", "2026-03-20T12:00:00Z", "2026-04-20T18:00:00Z"],
  ["UTC", "2026-02-20T12:00:00Z", "2026-03-20T18:00:00Z"],
])("in %s from %s", (name, from, to) => {
  it("matches the full snapshot exactly on an unordered history", async () => {
    setZone(name);
    vi.setSystemTime(new Date(to));
    let seed = 11;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const start = Date.parse(from);
    // Past the end on purpose: a record from the future is not counted yet.
    const span = Date.parse(to) + 2 * 86_400_000 - start;
    const models = ["claude-sonnet-5", "claude-opus-5", "unpriced-model"];
    for (let file = 0; file < 6; file += 1) {
      const lines = Array.from({ length: 150 }, (_, index) => {
        // Rounded to ten minutes so records tie, where only a stable sort keeps the sum order.
        const at = start + Math.floor((random() * span) / 600_000) * 600_000;
        return claude(at, 1 + Math.floor(random() * 9_999), index % 9 === 0 ? "" : `session-${index % 13}`, models[index % 3]);
      });
      await writeFile(join(projects, `${file}.jsonl`), lines.join(""));
    }
    await writeFile(join(codex, "rollout.jsonl"), [
      { type: "session_meta", timestamp: from, payload: { id: "codex-1", cwd: "/tmp/project" } },
      { type: "turn_context", timestamp: from, payload: { model: "gpt-5.5" } },
      ...Array.from({ length: 80 }, (_, index) => ({
        type: "event_msg", timestamp: new Date(start + index * 28_800_000).toISOString(),
        payload: { type: "token_count", info: { last_token_usage: { input_tokens: 900 + index, output_tokens: 10 + index } } },
      })),
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    await pass();

    // Every hour of the last days, so each one also closes under reused totals.
    for (let hour = 0; hour < 60; hour += 1) {
      vi.setSystemTime(Date.parse(to) + hour * 3_600_000);
      expect(cachedDailyCosts()).toEqual(fromSnapshot());
    }
  });
});

describe("reuse of closed days", () => {
  const path = () => join(projects, "a.jsonl");
  beforeEach(async () => {
    await writeFile(path(), Array.from({ length: 50 }, (_, index) =>
      claude(Date.parse("2026-06-01T12:00:00Z") + index * 3_600_000, 100 + index)).join(""));
    await pass();
  });

  it("prices nothing before today when today grows", async () => {
    await appendFile(path(), claude("2026-06-15T17:00:00Z", 500));
    await refreshStats();
    priced.count = 0;
    const daily = cachedDailyCosts();
    // The one new record: once for its day, once for the monthly pace aggregate also works out.
    expect(priced.count).toBe(2);
    expect(daily).toEqual(fromSnapshot());
    expect(daily.at(-1)).toMatchObject({ date: "2026-06-15", sessions: 1 });
  });

  it("follows an old transcript that is added, edited, and deleted", async () => {
    const old = join(projects, "0-older.jsonl");
    await writeFile(old, claude("2026-05-20T12:00:00Z", 4_000, "older"));
    const added = await pass();
    expect(added.get("2026-05-20")?.sessions).toBe(1);

    await writeFile(old, claude("2026-05-20T12:00:00Z", 40, "older"));
    const edited = await pass();
    expect(edited.get("2026-05-20")!.cost).toBeLessThan(added.get("2026-05-20")!.cost);

    await rm(old);
    expect((await pass()).has("2026-05-20")).toBe(false);
  });

  it("notices an edit that keeps the record count and every token total", async () => {
    const lines = (first: string, second: string) =>
      claude("2026-06-03T12:00:00Z", 100, "s", first) + claude("2026-06-04T12:00:00Z", 900, "s", second);
    await writeFile(path(), lines("claude-opus-5", "claude-sonnet-5"));
    const before = await pass();
    await writeFile(path(), lines("claude-sonnet-5", "claude-opus-5"));
    expect((await pass()).get("2026-06-03")!.cost).toBeLessThan(before.get("2026-06-03")!.cost);
  });

  it("reuses OpenCode days, whose records are new objects on every pass, until one changes", async () => {
    const folder = join(home.path, ".local", "share", "opencode");
    await mkdir(folder, { recursive: true });
    const at = Date.parse("2026-06-05T12:00:00Z");
    const sql = (text: string) => execFileSync("sqlite3", [join(folder, "opencode.db")], { input: text });
    sql(`create table session(id text primary key, directory text, model text, agent text, cost real, tokens_input integer,
      tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer, time_created integer, time_updated integer);
      insert into session values('a','/tmp/project','gpt-5.5','build',1.25,10,10,0,0,0,${at},${at}),('b','/tmp/project','gpt-5.5','build',2.5,10,10,0,0,0,${at},${at});`);
    const before = await pass();
    await refreshStats();
    priced.count = 0;
    cachedDailyCosts();
    expect(priced.count).toBe(0);

    // Same rows, same times, same total: only the split between the two moves.
    sql("update session set cost = 1.5 where id = 'a'; update session set cost = 2.25 where id = 'b'; update session set model = 'x';");
    await refreshStats();
    priced.count = 0;
    expect(cachedDailyCosts()).toEqual(fromSnapshot());
    expect(priced.count).toBeGreaterThan(0);

    // A session that continues today leaves the day it was last seen on.
    sql(`update session set time_updated = ${Date.now()} where id = 'a';`);
    const after = await pass();
    expect(before.get("2026-06-05")!.sessions - after.get("2026-06-05")!.sessions).toBe(1);
    expect(after.get("2026-06-15")).toMatchObject({ cost: 1.5, sessions: 1 });
  });

  it("reprices closed days when prices change while running", async () => {
    const before = await pass();
    setRemoteRates({ "claude-sonnet-5": [{ since: null, rate: { input: 50, cached: 50, cacheWrite5m: 50, cacheWrite1h: 50, output: 50 } }] });
    markPricingChanged();
    // Before any new scan: the update that follows a price change may read either way round.
    expect(cachedDailyCosts()).toEqual(fromSnapshot());
    expect((await pass()).get("2026-06-01")!.cost).not.toBe(before.get("2026-06-01")!.cost);
  });

  it("closes today at local midnight, with no new records", async () => {
    await appendFile(path(), claude("2026-06-15T17:00:00Z", 500));
    const cost = (await pass()).get("2026-06-15")!.cost;
    // Midnight in New York is 04:00 UTC.
    vi.setSystemTime(new Date("2026-06-16T03:59:59.999Z"));
    expect(cachedDailyCosts().at(-1)?.date).toBe("2026-06-15");
    vi.setSystemTime(new Date("2026-06-16T04:00:00.000Z"));
    const daily = cachedDailyCosts();
    expect(daily).toEqual(fromSnapshot());
    expect(daily.slice(-2)).toEqual([{ date: "2026-06-15", cost, sessions: 1 }, { date: "2026-06-16", cost: 0, sessions: 0 }]);
  });

  it("moves records to other days when the time zone changes", async () => {
    const before = cachedDailyCosts();
    setZone("Asia/Tokyo");
    const after = cachedDailyCosts();
    expect(after).toEqual(fromSnapshot());
    expect(after.find((day) => day.date === "2026-06-02")).not.toEqual(before.find((day) => day.date === "2026-06-02"));
  });

  it("counts a record from the future once its time comes", async () => {
    await appendFile(path(), claude("2026-06-15T20:00:00Z", 500));
    expect((await pass()).get("2026-06-15")).toMatchObject({ cost: 0, sessions: 0 });
    vi.setSystemTime(new Date("2026-06-15T20:00:00Z"));
    expect((await pass()).get("2026-06-15")).toMatchObject({ sessions: 1 });
  });
});

/**
 * One history taken through a random series of the things that happen to it, with
 * the kept days carried from step to step as they are in the app. The full
 * calculation is the reference at every step.
 */
describe("random histories", () => {
  const HOUR = 3_600_000;
  const zones = ["America/New_York", "America/Havana", "America/Santiago", "Africa/Cairo", "Asia/Tokyo", "Asia/Kolkata", "Pacific/Apia", "Pacific/Chatham", "UTC"];
  const models = ["claude-sonnet-5", "claude-opus-5", "gpt-5.5", "unpriced-model"];

  function run(seed: number, steps: number): void {
    let state = (seed * 2_654_435_761) >>> 0;
    const random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), state | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
    const below = (count: number) => Math.floor(random() * count);
    const pick = <T,>(list: readonly T[]) => list[below(list.length)];

    // Any time of year, so clock changes fall inside, at the edge of, and outside the history.
    let now = Date.UTC(2026, below(12), 1 + below(28), below(24), below(60));
    const span = pick([2, 5, 40, 250]) * 24 * HOUR;
    // Whole half hours, so records tie and land exactly on midnight.
    const at = (from: number, length: number) => Math.floor((from + random() * length) / (HOUR / 2)) * (HOUR / 2);
    const make = (timestamp: number, provider: UsageRecord["provider"] = pick(["claude", "codex", "opencode"])): UsageRecord => ({
      provider, timestamp, model: pick(models), sessionId: random() < 0.1 ? "" : `session-${below(8)}`, workspace: "/tmp/project",
      tokens: { uncachedInput: below(9_999), cachedInput: below(99_999), cacheWrite5m: below(999), cacheWrite1h: below(999), output: below(9_999), reasoning: 0 },
      reportedCost: provider === "opencode" ? random() * 3 : null, dedupeKey: null,
    });
    let records = Array.from({ length: below(60) }, () => make(at(now - span, span + 24 * HOUR)));

    const changes: Record<string, () => void> = {
      "today grows": () => { records = [...records, make(now - below(HOUR))]; },
      "late record": () => { records = [...records]; records.splice(below(records.length + 1), 0, make(at(now - span, span))); },
      "record from the future": () => { records = [...records, make(now + 1 + below(30 * HOUR))]; },
      "deleted": () => { records = records.filter((_, index) => index !== below(records.length)); },
      "edited": () => { const target = below(records.length); records = records.map((record, index) => index === target ? make(record.timestamp, record.provider) : record); },
      "costs swapped, count and total kept": () => {
        const a = below(records.length); const b = below(records.length);
        records = records.map((record, index) => index === a ? { ...record, tokens: records[b].tokens } : index === b ? { ...record, tokens: records[a].tokens } : record);
      },
      "files found in another order": () => { const cut = below(records.length); records = [...records.slice(cut), ...records.slice(0, cut)]; },
      "rows read again": () => { records = records.map((record) => record.provider === "opencode" ? structuredClone(record) : record); },
      "session moves to today": () => {
        const target = records.findIndex((record) => record.provider === "opencode");
        records = records.map((record, index) => index === target ? { ...record, timestamp: now - below(HOUR), reportedCost: random() * 3 } : record);
      },
      "prices change": () => {
        const rate = () => ({ input: random() * 20, cached: random(), cacheWrite5m: random() * 9, cacheWrite1h: random() * 9, output: random() * 80 });
        setRemoteRates(random() < 0.2 ? {} : { [pick(models)]: [{ since: null, rate: rate() }, { since: at(now - span, span), rate: rate() }] });
      },
      "time passes": () => { now += below(3 * HOUR); },
      "next local midnight": () => { now = new Date(now).setHours(24, 0, 0, 0) - below(2); },
      "days pass": () => { now += below(4 * 24 * HOUR); },
      "clock set back": () => { now -= below(30 * HOUR); },
      "time zone changes": () => { process.env.TZ = pick(zones); },
      "everything goes": () => { if (random() < 0.2) records = []; },
    };

    process.env.TZ = pick(zones);
    setRemoteRates({});
    resetStatsCache();
    const past: string[] = [];
    for (let step = 0; step < steps; step += 1) {
      const name = pick(Object.keys(changes));
      past.push(name);
      changes[name]();
      const whole = aggregate(records, [], [], "all", null, now).daily.map(({ date, cost, sessions }) => ({ date, cost, sessions }));
      const daily = dailyCosts(records, now);
      // A cheap exact check first; toEqual on every step would dominate the run.
      if (JSON.stringify(daily) !== JSON.stringify(whole)) {
        expect(daily, `seed ${seed} in ${process.env.TZ} after: ${past.join(", ")}`).toEqual(whole);
        throw new Error("Different, though toEqual sees no difference.");
      }
    }
  }

  it("never differs from the full calculation", () => {
    const histories = Number(process.env.DAILY_HISTORIES ?? 2_000);
    const first = Number(process.env.DAILY_SEED ?? 0);
    for (let seed = first; seed < first + histories; seed += 1) run(seed, 12);
  }, 60_000);
});
