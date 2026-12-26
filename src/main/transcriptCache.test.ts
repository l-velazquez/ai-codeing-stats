import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { appendFile, chmod, copyFile, mkdir, rename, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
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
const { decodeTranscripts, encodeTranscripts, TRANSCRIPT_CACHE_VERSION, writeTranscriptCache } = await import("./transcriptCache");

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
/** Changes the saved file while keeping it well formed. */
function editSaved(edit: (files: ReturnType<typeof decodeTranscripts>) => void): void {
  const files = decodeTranscripts(readFileSync(cache));
  edit(files);
  writeTranscriptCache(cache, { codex: files.codex!, claude: files.claude! });
}
/** Marks the saved results, so a test can tell whether a file was reused or parsed again. */
function markSaved(path: string): void {
  editSaved(({ claude: files }) => {
    const file = files!.get(path)!;
    files!.set(path, { ...file, records: file.records.map((record) => ({ ...record, model: "from-cache" })) });
  });
}
const reused = (snapshot: { models: { model: string }[] }) => snapshot.models.some(({ model }) => model === "from-cache");

describe("a second launch", () => {
  it("shows the same numbers from the saved file as from the transcripts", async () => {
    const first = await saveFrom();
    expect(first.summary.totalTokens).toBe(100 + 200 + 300 + 30 + 30 + 6);
    expect(await launch(cache)).toEqual(first);
    expect(await cold()).toEqual(first);
    markSaved(claude);
    expect(reused(await launch(cache))).toBe(true);
  });

  it("restores exactly what was saved, whatever the strings contain", async () => {
    await writeFile(claude, [
      assistant("line\nbreak", 1), assistant("ünï-🙂-\ud800", 2, { costUSD: 0.25 }), assistant("", 3, { requestId: "" }),
      assistant("d", 4, { requestId: undefined, costUSD: 0, cwd: "/tmp/\u0000odd" }),
    ].join(""));
    await saveFrom();
    const { codex: codexFiles, claude: claudeFiles } = decodeTranscripts(readFileSync(cache));
    expect(claudeFiles?.get(claude)?.records.map(({ dedupeKey, reportedCost }) => [dedupeKey, reportedCost])).toEqual([
      ["line\nbreak:r-line\nbreak", null], ["ünï-🙂-\ud800:r-ünï-🙂-\ud800", 0.25], [null, null], ["d:", 0],
    ]);
    const again = decodeTranscripts(encodeTranscripts({ codex: codexFiles!, claude: claudeFiles! }));
    expect(again).toEqual({ codex: codexFiles, claude: claudeFiles });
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

  it("resumes only the new part of a transcript that grew", async () => {
    await saveFrom();
    markSaved(claude);
    await appendFile(claude, assistant("d", 400));
    const snapshot = await launch(cache);
    expect(reused(snapshot)).toBe(true);
    expect(snapshot.models.some(({ model }) => model === "claude-sonnet-5")).toBe(true);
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
    await appendFile(codex, tokens(12, 300) + tokens(500, 9_000) + tokens(500, 9_500, 40) + tokens(501, 9_900, 50));
    const after = await launch(cache);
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

describe("a volume that got another device number after a restart", () => {
  const renumber = () => editSaved((files) => {
    for (const map of [files.codex!, files.claude!] as Map<string, { dev: number }>[]) {
      for (const [path, file] of map) map.set(path, { ...file, dev: file.dev + 1 });
    }
  });

  it("is still recognised by content, and saved with its new number", async () => {
    const first = await saveFrom();
    renumber();
    expect(await launch(cache)).toEqual(first);
    saveTranscripts();
    expect(decodeTranscripts(readFileSync(cache)).claude?.get(claude)?.dev).toBe(statSync(claude).dev);
    markSaved(claude);
    renumber();
    expect(reused(await launch(cache))).toBe(true);
  });

  it("is parsed again when the content before the resume point differs", async () => {
    await saveFrom();
    markSaved(claude);
    renumber();
    editSaved(({ claude: files }) => { files!.set(claude, { ...files!.get(claude)!, tail: "different" }); });
    expect(reused(await launch(cache))).toBe(false);
  });
});

describe("a saved file that cannot be trusted", () => {
  const damage: Record<string, (data: Buffer) => Buffer> = {
    "empty": () => Buffer.alloc(0),
    "cut in half": (data) => data.subarray(0, data.length >> 1),
    "cut inside its header": (data) => data.subarray(0, 10),
    "missing its last byte": (data) => data.subarray(0, -1),
    // Still a believable number, so only the digest can tell.
    "changed in a single token count": (data) => {
      const copy = Buffer.from(data);
      const position = copy.indexOf(Buffer.from(new Float64Array([300]).buffer));
      expect(position).toBeGreaterThan(0);
      Buffer.from(new Float64Array([301]).buffer).copy(copy, position);
      return copy;
    },
    "from another version": (data) => Buffer.from(data.toString("latin1").replace(
      `transcripts ${TRANSCRIPT_CACHE_VERSION}\n`, `transcripts ${TRANSCRIPT_CACHE_VERSION + 1}\n`), "latin1"),
    "something else entirely": () => Buffer.from(JSON.stringify({ version: 1, records: [] })),
    "random bytes": () => Buffer.from(Array.from({ length: 5_000 }, (_, index) => (index * 7_919) % 251)),
    "a valid header around something else": () => sealed(Buffer.from("not serialized data")),
    "a valid header around other data": () => sealed(serialize({ codex: 1, claude: { strings: [], files: [{ count: 3 }] } })),
  };
  function sealed(payload: Buffer): Buffer {
    const header = readFileSync(cache).subarray(0, `azul-code transcripts ${TRANSCRIPT_CACHE_VERSION}\n`.length);
    return Buffer.concat([header, createHash("sha256").update(payload).digest(), payload]);
  }

  it.each(Object.keys(damage))("is ignored and replaced when it is %s", async (name) => {
    const expected = await saveFrom();
    markSaved(claude);
    await writeFile(cache, damage[name](readFileSync(cache)));
    expect(await launch(cache)).toEqual(expected);
    expect(transcriptSaveDue()).toBe(true);
    saveTranscripts();
    expect(decodeTranscripts(readFileSync(cache)).claude?.size).toBe(2);
  });

  it("restores the other provider completely when one has a single bad value", async () => {
    await saveFrom();
    const broken: ((file: Record<string, unknown>) => unknown)[] = [
      (file) => ({ ...file, offset: -1 }),
      (file) => ({ ...file, mtimeMs: Number.NaN }),
      (file) => ({ ...file, ino: "1" }),
      (file) => ({ ...file, context: { state: {}, subscription: null } }),
      (file) => ({ ...file, records: [{ ...(file.records as object[])[0], timestamp: Number.NaN }] }),
      (file) => ({ ...file, records: [{ ...(file.records as object[])[0], tokens: { uncachedInput: -1 } }] }),
      (file) => ({ ...file, records: [{ ...(file.records as object[])[0], reportedCost: Infinity }] }),
    ];
    const good = decodeTranscripts(readFileSync(cache));
    for (const breakFile of broken) {
      const bad = new Map(good.codex!);
      bad.set(codex, breakFile(good.codex!.get(codex) as unknown as Record<string, unknown>) as never);
      const result = decodeTranscripts(encodeTranscripts({ codex: bad, claude: good.claude! }));
      expect(result.codex).toBeNull();
      expect(result.claude).toEqual(good.claude);
    }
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
    vi.useFakeTimers({ toFake: ["Date"] });
    await launch(cache);
    expect(transcriptSaveDue()).toBe(true);
    saveTranscripts();
    vi.setSystemTime(Date.now() + TRANSCRIPT_SAVE_INTERVAL_MS);
    expect(transcriptSaveDue()).toBe(false);

    await launch(cache);
    await appendFile(claude, assistant("d", 400));
    await refreshStats();
    expect(transcriptSaveDue()).toBe(false);
    vi.setSystemTime(Date.now() + TRANSCRIPT_SAVE_INTERVAL_MS);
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

/**
 * What the parsers made of the fixture below in each version. If this fails, a
 * parser changed: raise TRANSCRIPT_CACHE_VERSION and ADD the new value. Never
 * edit an existing one, or saved files from the old parser stay in use.
 */
const FINGERPRINTS: Record<number, string> = {
  1: "4b54f0a10cbb5fcc",
};

it("has a new version whenever the parsers read the same transcripts differently", async () => {
  await writeFile(claude, [
    assistant("a", 1), assistant("a", 1), assistant("cost", 2, { costUSD: 0.5 }), assistant("", 3, { requestId: "" }),
    assistant("synthetic", 4, { message: { id: "s", model: "<synthetic>", usage: { output_tokens: 4 } } }),
    assistant("cache", 5, { message: { id: "c", model: "claude-opus-5", usage: {
      input_tokens: 1.9, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 11,
      cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 },
    } } }),
    assistant("invalid", 6, { timestamp: "never" }), assistant("bare", 7, { cwd: undefined, sessionId: undefined }),
    line({ type: "user", usage: 1 }), "{\"usage\" broken\n",
  ].join(""));
  await writeFile(codex, [
    tokens(1, 0), meta({ source: { subagent: { thread_spawn: { parent_thread_id: "p" } } } }), meta({ id: "ignored" }),
    turn("gpt-5.5-codex"), tokens(10, 100), tokens(11, 900), tokens(500, 9_000), tokens(500, 9_100, 40), turn("gpt-5.5"),
    tokens(501, 9_900, 250), line({ type: "event_msg", timestamp: at(9_950), payload: { type: "token_count", info: null,
      rate_limits: { secondary: { used_percent: 7, window_minutes: 10_080, resets_at: 2_000_000_000 } } } }),
  ].join(""));
  await saveFrom();
  const saved = decodeTranscripts(readFileSync(cache));
  const parsed = [saved.codex!, saved.claude!].map((files) =>
    [...files.values()].map(({ offset, records, context }) => ({ offset, records, context })));
  expect(createHash("sha256").update(JSON.stringify(parsed)).digest("hex").slice(0, 16)).toBe(FINGERPRINTS[TRANSCRIPT_CACHE_VERSION]);
});
