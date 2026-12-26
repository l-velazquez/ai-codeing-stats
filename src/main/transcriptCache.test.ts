import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { appendFile, chmod, copyFile, mkdir, rename, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = { path: "" };
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});

const {
  cachedStats, refreshStats, resetStatsCache, saveTranscripts, setTranscriptCachePath,
  TRANSCRIPT_SAVE_INTERVAL_MS, transcriptSaveDue,
} = await import("./scanner");
const { readTranscriptCache, writeTranscriptCache } = await import("./transcriptCache");

let folder = "";
let cache = "";
let claude = "";
let codex = "";

beforeEach(async () => {
  home.path = mkdtempSync(join(tmpdir(), "azul-transcript-cache-"));
  folder = join(home.path, "user-data");
  cache = join(folder, "transcripts.cache");
  const projects = join(home.path, ".claude", "projects", "demo");
  const sessions = join(home.path, ".codex", "sessions", "2026");
  for (const path of [folder, projects, sessions]) await mkdir(path, { recursive: true });
  claude = join(projects, "a.jsonl");
  codex = join(sessions, "a.jsonl");
  await writeFile(claude, assistant("a", 100) + assistant("b", 200));
  await writeFile(join(projects, "b.jsonl"), assistant("b", 200) + assistant("c", 300));
  await writeFile(codex, meta() + turn("gpt-5.5-codex") + tokens(10, 1_000) + tokens(20, 2_000));
});

afterEach(async () => {
  vi.useRealTimers();
  setTranscriptCachePath(null);
  resetStatsCache();
  await chmod(folder, 0o700).catch(() => undefined);
  rmSync(home.path, { recursive: true, force: true });
});

const START = Date.parse("2026-09-05T12:00:00.000Z");
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const at = (offset: number): string => new Date(START + offset).toISOString();

function assistant(id: string, output: number, extra: Record<string, unknown> = {}): string {
  return line({
    type: "assistant", timestamp: at(0), sessionId: "session-1", cwd: "/tmp/project", requestId: `r-${id}`,
    message: { id, model: "claude-sonnet-5", usage: { input_tokens: 10, output_tokens: output } }, ...extra,
  });
}
const meta = (extra: Record<string, unknown> = {}): string =>
  line({ type: "session_meta", timestamp: at(0), payload: { id: "codex-1", cwd: "/tmp/codex", ...extra } });
const turn = (model: string): string =>
  line({ type: "turn_context", timestamp: at(1), payload: { model, cwd: "/tmp/codex" } });
const tokens = (input: number, offset: number, usedPercent = 5): string => line({
  type: "event_msg", timestamp: at(offset),
  payload: {
    type: "token_count",
    info: { last_token_usage: { input_tokens: input, cached_input_tokens: 1, output_tokens: 3, reasoning_output_tokens: 1 } },
    rate_limits: { plan_type: "plus", primary: { used_percent: usedPercent, window_minutes: 300, resets_at: 2_000_000_000 } },
  },
});

/** A new process: nothing in memory, only what is on disk. */
async function launch(path: string | null) {
  resetStatsCache();
  setTranscriptCachePath(path);
  await refreshStats();
  return { ...cachedStats("all"), generatedAt: 0 };
}
const cold = () => launch(null);
async function saveFrom(path = cache) {
  const snapshot = await launch(path);
  saveTranscripts();
  return snapshot;
}
/** Marks the saved results, so a test can tell whether a file was reused or parsed again. */
async function markSaved(path: string, change: { dev?: number } = {}): Promise<void> {
  const files = (await readTranscriptCache(cache))!;
  const file = files.claude.get(path)!;
  files.claude.set(path, { ...file, ...change, records: file.records.map((record) => ({ ...record, model: "from-cache" })) });
  writeTranscriptCache(cache, files);
}
const reused = (snapshot: { models: { model: string }[] }) => snapshot.models.some(({ model }) => model === "from-cache");

describe("a second launch", () => {
  it("shows the same numbers from the saved file as from the transcripts", async () => {
    const first = await saveFrom();
    expect(first.summary.totalTokens).toBe(100 + 200 + 300 + 30 + 30 + 6);
    expect(await launch(cache)).toEqual(first);
    expect(await cold()).toEqual(first);
    await markSaved(claude);
    expect(reused(await launch(cache))).toBe(true);
  });

  it("restores exactly what was saved, whatever the strings contain", async () => {
    await writeFile(claude, [
      assistant("line\nbreak", 1), assistant("ünï-🙂-\ud800", 2, { costUSD: 0.25 }), assistant("", 3, { requestId: "" }),
      assistant("d", 4, { requestId: undefined, costUSD: 0, cwd: "/tmp/\u0000odd" }),
    ].join(""));
    await saveFrom();
    const saved = (await readTranscriptCache(cache))!;
    expect(saved.claude.get(claude)?.records.map(({ dedupeKey, reportedCost }) => [dedupeKey, reportedCost])).toEqual([
      ["line\nbreak:r-line\nbreak", null], ["ünï-🙂-\ud800:r-ünï-🙂-\ud800", 0.25], [null, null], ["d:", 0],
    ]);
    writeTranscriptCache(cache, saved);
    expect(await readTranscriptCache(cache)).toEqual(saved);
  });

  // Each case is compared with a launch that has no saved file at all.
  const changes: Record<string, () => Promise<unknown>> = {
    "appended to": () => appendFile(claude, assistant("d", 400)),
    "deleted": async () => rmSync(claude),
    "truncated": () => truncate(claude, 40),
    "truncated, then grown past its old size": async () => {
      await truncate(claude, 0);
      await writeFile(claude, assistant("x", 1) + assistant("y", 2) + assistant("z", 3));
    },
    "rewritten in place and larger": () =>
      writeFile(claude, assistant("x", 1) + assistant("y", 2) + assistant("z", 3) + assistant("w", 4)),
    "rewritten in place at the same size": () => writeFile(claude, assistant("a", 900) + assistant("b", 200)),
    "replaced by a larger file": async () => {
      await writeFile(`${claude}.tmp`, assistant("x", 1) + assistant("y", 2) + assistant("z", 3));
      await rename(`${claude}.tmp`, claude);
    },
    "added": () => copyFile(claude, join(home.path, ".claude", "projects", "demo", "c.jsonl"))
      .then(() => appendFile(join(home.path, ".claude", "projects", "demo", "c.jsonl"), assistant("new", 5))),
    "replaced by an older copy with its old times": async () => {
      await writeFile(`${claude}.tmp`, assistant("a", 100) + assistant("b", 999));
      const { atime, mtime } = await stat(claude);
      await utimes(`${claude}.tmp`, atime, mtime);
      await rename(`${claude}.tmp`, claude);
    },
    "replaced by a symbolic link": async () => {
      await writeFile(join(home.path, "elsewhere"), assistant("x", 1));
      rmSync(claude);
      await symlink(join(home.path, "elsewhere"), claude);
    },
    "removed with its whole provider": async () => rmSync(join(home.path, ".claude"), { recursive: true }),
    "left with a half-written last line": () => appendFile(claude, assistant("d", 400).slice(0, 80)),
  };
  it.each(Object.keys(changes))("matches a full parse after a transcript was %s", async (name) => {
    const before = await saveFrom();
    await changes[name]();
    const after = await launch(cache);
    expect(after).toEqual(await cold());
    if (!name.includes("half-written")) expect(after).not.toEqual(before);
  });

  it("parses a transcript that grew while the app was closed from its beginning", async () => {
    // The end of the old part is unchanged, so only the beginning shows that this is not an append.
    const rest = Array.from({ length: 40 }, (_, index) => assistant(`rest-${index}`, 1)).join("");
    expect(rest.length).toBeGreaterThan(4096);
    await writeFile(claude, assistant("a", 100) + rest);
    await saveFrom();
    await writeFile(claude, assistant("a", 900) + rest + assistant("d", 400));
    expect(await launch(cache)).toEqual(await cold());
  });

  it("finishes a line that was half written when the app last saved", async () => {
    const last = assistant("d", 400);
    await appendFile(claude, last.slice(0, 80));
    const before = await saveFrom();
    await appendFile(claude, last.slice(80));
    const after = await launch(cache);
    expect(after.summary.totalTokens).toBe(before.summary.totalTokens + 410);
    expect(after).toEqual(await cold());
  });

  it("keeps everything Codex remembers between lines", async () => {
    // Saved in the middle of the replayed start of a forked session, before its
    // first own turn, and with a repeated token count right after the restart.
    await writeFile(codex, meta({ forked_from_id: "parent" }) + turn("gpt-5.5-codex") + tokens(10, 100) + tokens(11, 200));
    await saveFrom();
    await launch(cache);
    await appendFile(codex, tokens(12, 300) + tokens(500, 9_000) + tokens(500, 9_500, 40) + tokens(501, 9_900, 50));
    await refreshStats();
    const after = { ...cachedStats("all"), generatedAt: 0 };
    expect(after).toEqual(await cold());
    expect(after.sources.find(({ provider }) => provider === "codex")?.records).toBe(2);
    expect(after.subscriptions.find(({ provider }) => provider === "codex")?.windows[0].usedPercent).toBe(50);
  });

  it("parses a same-size edit again even when its modification time was put back", async () => {
    await saveFrom();
    const { atime, mtime } = await stat(claude);
    await utimes(claude, atime, mtime);
    await saveFrom(); // The saved time is now one that utimes can reproduce exactly.
    await writeFile(claude, assistant("a", 900) + assistant("b", 200));
    await utimes(claude, atime, mtime);
    expect(await launch(cache)).toEqual(await cold());
  });

  it("drops a saved transcript it can no longer read", async () => {
    await saveFrom();
    await chmod(claude, 0);
    expect(await launch(cache)).toEqual(await cold());
  });
});

it("still recognises transcripts on a volume that got another device number after a restart", async () => {
  await saveFrom();
  await markSaved(claude, { dev: statSync(claude).dev + 1 });
  expect(reused(await launch(cache))).toBe(true);
  // From here on the running app compares with the new number.
  await appendFile(claude, assistant("d", 400));
  await refreshStats();
  expect(reused({ ...cachedStats("all") })).toBe(true);
});

describe("a saved file that cannot be trusted", () => {
  const damage: Record<string, (data: Buffer) => Buffer> = {
    "empty": () => Buffer.alloc(0),
    "cut in half": (data) => data.subarray(0, data.length >> 1),
    "cut inside its seal": (data) => data.subarray(0, 10),
    "missing its last byte": (data) => data.subarray(0, -1),
    // Still a believable number, so only the seal can tell.
    "changed in a single token count": (data) => {
      const copy = Buffer.from(data);
      const position = copy.indexOf(Buffer.from(new Float64Array([300]).buffer));
      expect(position).toBeGreaterThan(0);
      Buffer.from(new Float64Array([301]).buffer).copy(copy, position);
      return copy;
    },
    "something else entirely": () => Buffer.from(JSON.stringify({ version: 1, records: [] })),
    // Undamaged, but not sealed by any build.
    "sealed by its content alone": (data) =>
      Buffer.concat([createHash("sha256").update(data.subarray(32)).digest(), data.subarray(32)]),
  };

  it.each(Object.keys(damage))("is ignored and replaced when it is %s", async (name) => {
    const expected = await saveFrom();
    await markSaved(claude);
    await writeFile(cache, damage[name](readFileSync(cache)));
    expect(await launch(cache)).toEqual(expected);
    expect(transcriptSaveDue()).toBe(true);
    saveTranscripts();
    expect((await readTranscriptCache(cache))?.claude.size).toBe(2);
  });
});

describe("a file from another build", () => {
  afterEach(() => {
    vi.doUnmock("node:fs");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is not used once anything in the compiled code changed", async () => {
    await saveFrom();
    vi.resetModules();
    const same = await import("./transcriptCache");
    expect(await same.readTranscriptCache(cache)).not.toBeNull();

    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return { ...actual, readFileSync: (path: string) => Buffer.concat([actual.readFileSync(path), Buffer.from(" ")]) };
    });
    const updated = await import("./transcriptCache");
    expect(await updated.readTranscriptCache(cache)).toBeNull();
  });

  it("is not used in another time zone, which can change how a date is read", async () => {
    await saveFrom();
    vi.resetModules();
    vi.stubEnv("TZ", Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Tokyo" ? "Europe/Oslo" : "Asia/Tokyo");
    const moved = await import("./transcriptCache");
    expect(await moved.readTranscriptCache(cache)).toBeNull();
  });

  it("is neither read nor written when the running code cannot be identified", async () => {
    await saveFrom();
    const before = readFileSync(cache);
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => ({
      ...await importOriginal<typeof import("node:fs")>(), readFileSync: () => { throw new Error("unreadable"); },
    }));
    const unknown = await import("./transcriptCache");
    expect(await unknown.readTranscriptCache(cache)).toBeNull();
    unknown.writeTranscriptCache(cache, { codex: new Map(), claude: new Map() });
    expect(readFileSync(cache).equals(before)).toBe(true);
    expect(existsSync(`${cache}.tmp`)).toBe(false);
  });
});

describe("saving", () => {
  it("leaves a private file with no prompt text and no temporary file", async () => {
    await appendFile(claude, line({ type: "user", timestamp: at(0), message: { role: "user", content: "SECRET PROMPT" } }) +
      line({ ...JSON.parse(assistant("p", 1)), message: { ...JSON.parse(assistant("p", 1)).message, content: "SECRET REPLY" } }));
    await writeFile(`${cache}.tmp`, "left by a crash", { mode: 0o644 });
    await saveFrom();
    expect(statSync(cache).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder)).toEqual(["transcripts.cache"]);
    const data = readFileSync(cache);
    for (const encoding of ["latin1", "utf16le"] as const) expect(data.toString(encoding)).not.toContain("SECRET");
  });

  it("does nothing without a path", async () => {
    await cold();
    expect(transcriptSaveDue()).toBe(false);
    saveTranscripts();
    expect(readdirSync(folder)).toEqual([]);
  });

  it("is due after a slow first scan, then only after the interval and a change", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    await launch(cache);
    expect(transcriptSaveDue()).toBe(true);
    saveTranscripts();
    vi.advanceTimersByTime(TRANSCRIPT_SAVE_INTERVAL_MS);
    expect(transcriptSaveDue()).toBe(false);

    await launch(cache);
    await appendFile(claude, assistant("d", 400));
    await refreshStats();
    expect(transcriptSaveDue()).toBe(false);
    vi.advanceTimersByTime(TRANSCRIPT_SAVE_INTERVAL_MS);
    // Setting the clock back must not postpone it.
    vi.setSystemTime(0);
    expect(transcriptSaveDue()).toBe(true);
  });

  it("is not due while the first scan is still running", async () => {
    resetStatsCache();
    setTranscriptCachePath(cache);
    let finished = false;
    const scan = refreshStats().then(() => { finished = true; });
    while (!finished) {
      expect(transcriptSaveDue()).toBe(false);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await scan;
    expect(transcriptSaveDue()).toBe(true);
  });

  it("does not rewrite the file when nothing changed", async () => {
    await saveFrom();
    const { mtimeMs, ino } = statSync(cache);
    await launch(cache);
    saveTranscripts();
    expect(statSync(cache)).toMatchObject({ mtimeMs, ino });
  });

  it("does not empty the file when the app quits before the first scan", async () => {
    await saveFrom();
    const before = readFileSync(cache);
    resetStatsCache();
    setTranscriptCachePath(cache);
    saveTranscripts();
    expect(readFileSync(cache).equals(before)).toBe(true);
  });

  it("survives a folder it cannot write to, and keeps the older file usable", async () => {
    await saveFrom();
    const before = readFileSync(cache);
    await appendFile(claude, assistant("d", 400));
    await chmod(folder, 0o500);
    await launch(cache);
    expect(() => saveTranscripts()).not.toThrow();
    expect(readFileSync(cache).equals(before)).toBe(true);
    expect(await launch(cache)).toEqual(await cold());
    expect(await launch(join(home.path, "missing", "transcripts.cache"))).toEqual(await cold());
    expect(() => saveTranscripts()).not.toThrow();
  });

  it("removes its temporary file when the final rename fails", async () => {
    await mkdir(join(cache, "in-the-way"), { recursive: true });
    await saveFrom();
    expect(existsSync(`${cache}.tmp`)).toBe(false);
  });
});

it("notices a transcript rewritten in place and larger while the app is running", async () => {
  await cold();
  await writeFile(claude, assistant("x", 1) + assistant("y", 2) + assistant("z", 3) + assistant("w", 4));
  await refreshStats();
  const running = { ...cachedStats("all"), generatedAt: 0 };
  expect(running).toEqual(await cold());
});

/** Any mix of changes, launches, crashes, and damage must show what a first launch would show. */
it("matches a full parse after 200 random changes and launches", async () => {
  let seed = 20_261_226;
  const random = (limit: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * limit);
  };
  const folderOf = { claude: join(claude, ".."), codex: join(codex, "..") };
  let id = 0;
  const content = (provider: "claude" | "codex"): string => {
    id += 1;
    if (provider === "claude") return assistant(`n-${random(4) === 0 ? random(id) : id}`, 1 + random(500));
    return [turn(`gpt-5.${random(3)}-codex`), tokens(1 + random(4), id * 700, random(100)), meta({ id: `m-${id}`, forked_from_id: "p" })][random(3)];
  };
  await launch(cache);
  for (let step = 0; step < 200; step += 1) {
    const provider = random(2) === 0 ? "claude" : "codex";
    const path = join(folderOf[provider], `${"abcdef"[random(6)]}.jsonl`);
    const old = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
    const times = existsSync(path) ? statSync(path) : null;
    const actions: (() => Promise<unknown>)[] = [
      () => appendFile(path, content(provider)),
      () => appendFile(path, content(provider) + content(provider).slice(0, 30)),
      () => writeFile(path, content(provider) + content(provider)),
      () => writeFile(path, Buffer.concat([Buffer.from(content(provider)), old])),
      async () => rmSync(path, { force: true }),
      async () => { if (times !== null) await truncate(path, random(times.size + 1)); },
      async () => {
        await writeFile(`${path}.tmp`, content(provider));
        if (times !== null) await utimes(`${path}.tmp`, times.atime, times.mtime);
        await rename(`${path}.tmp`, path);
      },
      async () => { if (times !== null) await writeFile(path, old.toString().replace(/"output_tokens":\d/, `"output_tokens":${1 + random(9)}`)); },
      async () => { if (times !== null) await utimes(path, times.atime, times.mtime); },
      () => refreshStats(),
      async () => saveTranscripts(),
      async () => { if (existsSync(cache)) await truncate(cache, random(statSync(cache).size)); },
    ];
    await actions[random(actions.length)]();
    if (random(3) > 0) continue;
    if (random(2) === 0) saveTranscripts(); // otherwise the app crashed
    const restored = await launch(cache);
    const expected = await cold();
    expect(restored, `step ${step}`).toEqual(expected);
    await launch(cache);
  }
});
