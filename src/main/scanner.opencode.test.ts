import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const home = { path: "" };
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});

const { cachedStats, refreshStats, resetStatsCache, statsRevision } = await import("./scanner");
const { SourceWatcher } = await import("./sourceWatcher");

const realPath = process.env.PATH ?? "";
const NOW = Date.now();
let directory = "";
let database = "";
let queryLog = "";

beforeEach(() => {
  home.path = mkdtempSync(join(tmpdir(), "azul-opencode-"));
  directory = join(home.path, ".local", "share", "opencode");
  database = join(directory, "opencode.db");
  mkdirSync(directory, { recursive: true });
  // Counts the scanner's own queries; the fixtures below use the real PATH.
  const bin = join(home.path, "bin");
  queryLog = join(home.path, "queries.log");
  mkdirSync(bin);
  writeFileSync(queryLog, "");
  writeFileSync(join(bin, "sqlite3"), `#!/bin/sh\necho query >> "${queryLog}"\nPATH="${realPath}" exec sqlite3 "$@"\n`);
  chmodSync(join(bin, "sqlite3"), 0o755);
  process.env.PATH = `${bin}${delimiter}${realPath}`;
  resetStatsCache();
});

afterEach(() => {
  process.env.PATH = realPath;
  rmSync(home.path, { recursive: true, force: true });
  resetStatsCache();
});

function sql(statement: string, path = database): void {
  execFileSync("sqlite3", [path, statement], { env: { ...process.env, PATH: realPath }, stdio: ["ignore", "ignore", "pipe"] });
}

/** WAL mode, like OpenCode. Every session reports 1,000 tokens. */
function createDatabase(sessions = 1, path = database): void {
  sql(`PRAGMA journal_mode=WAL;
    CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, model TEXT, agent TEXT, cost REAL,
      tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER,
      tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${sessions})
      INSERT INTO session SELECT 'session-' || i, '/tmp/project', '{"id":"gpt-5.5"}', 'build', 1, 900, 100, 0, 0, 0, ${NOW}, ${NOW} FROM n;
    PRAGMA wal_checkpoint(TRUNCATE);`, path);
}

/** Backdates the files, standing in for a database nobody has written to for a while. */
function settle(): void {
  const past = new Date(Date.now() - 60_000);
  for (const suffix of ["", "-wal"]) {
    try {
      utimesSync(`${database}${suffix}`, past, past);
    } catch {
      // No -wal beside this database.
    }
  }
}

const queries = () => readFileSync(queryLog, "utf8").split("\n").length - 1;
const openCode = () => cachedStats("all").sources.find((source) => source.provider === "opencode")!;
const tokens = () => cachedStats("all").summary.totalTokens;

it("stops querying a settled database and keeps its usage", async () => {
  createDatabase(3);
  settle();
  await refreshStats();
  expect(openCode()).toMatchObject({ state: "connected", records: 3 });
  const revision = statsRevision();

  for (let pass = 0; pass < 3; pass += 1) await refreshStats();
  expect(queries()).toBe(1);
  expect(tokens()).toBe(3_000);
  expect(openCode()).toMatchObject({ state: "connected", records: 3 });
  expect(statsRevision()).toBe(revision);
});

it("queries again while the last write is too fresh to be trusted", async () => {
  createDatabase();
  await refreshStats();
  await refreshStats();
  expect(queries()).toBe(2);
  settle();
  await refreshStats();
  await refreshStats();
  expect(queries()).toBe(3);
});

it("reports usage that grew without moving time_updated", async () => {
  createDatabase();
  settle();
  await refreshStats();
  for (const change of ["tokens_output = tokens_output + 500", "cost = cost + 5", "model = 'other'", "directory = '/tmp/moved'"]) {
    const revision = statsRevision();
    sql(`UPDATE session SET ${change}`);
    await refreshStats();
    expect(statsRevision(), change).toBe(revision + 1);
  }
  expect(tokens()).toBe(1_500);
  expect(cachedStats("all").summary.cost).toBe(6);
});

it("reads a leftover -wal, checkpoints it, and then settles", async () => {
  createDatabase();
  // Copied while a writer holds it open: what a killed OpenCode leaves behind.
  const source = join(home.path, "source.db");
  createDatabase(1, source);
  const writer = openWriter(source);
  try {
    writer.exec("UPDATE session SET tokens_output = 600;");
    for (const suffix of ["", "-wal"]) copyFileSync(`${source}${suffix}`, `${database}${suffix}`);
  } finally {
    writer.close();
  }
  expect(statSync(`${database}-wal`).size).toBeGreaterThan(0);
  settle();

  await refreshStats();
  expect(tokens()).toBe(1_500);
  const revision = statsRevision();
  // Our own checkpoint moved the files, so one more look is due, and only one.
  await refreshStats();
  settle();
  await refreshStats();
  const settled = queries();
  await refreshStats();
  expect(queries()).toBe(settled);
  expect(tokens()).toBe(1_500);
  expect(statsRevision()).toBe(revision);
});

it("sees commits that reuse the -wal after a checkpoint without growing it", async () => {
  createDatabase();
  const writer = openWriter(database);
  try {
    writer.exec("UPDATE session SET tokens_output = 200; PRAGMA wal_checkpoint(PASSIVE);");
    writer.exec("UPDATE session SET tokens_output = 300;");
    settle();
    await refreshStats();
    expect(tokens()).toBe(1_200);
    for (let output = 400; output <= 800; output += 100) {
      const { size } = statSync(`${database}-wal`);
      writer.exec(`PRAGMA wal_checkpoint(PASSIVE); UPDATE session SET tokens_output = ${output};`);
      expect(statSync(`${database}-wal`).size).toBe(size);
      await refreshStats();
      expect(tokens()).toBe(900 + output);
      settle();
      await refreshStats();
    }
  } finally {
    writer.close();
  }
});

it("follows a database that appears, is replaced, and is deleted", async () => {
  await refreshStats();
  expect(openCode()).toMatchObject({ state: "missing", records: 0 });

  createDatabase();
  settle();
  await refreshStats();
  await refreshStats();
  expect(openCode()).toMatchObject({ state: "connected", records: 1 });

  const replacement = join(home.path, "replacement.db");
  createDatabase(4, replacement);
  renameSync(replacement, database);
  settle();
  await refreshStats();
  expect(openCode()).toMatchObject({ state: "connected", records: 4 });

  rmSync(database);
  const revision = statsRevision();
  await refreshStats();
  expect(openCode()).toMatchObject({ state: "missing", records: 0 });
  expect(tokens()).toBe(0);
  expect(statsRevision()).toBe(revision + 1);
});

it("never caches a failed read and recovers when the database is repaired", async () => {
  createDatabase(2);
  settle();
  await refreshStats();
  const good = readFileSync(database);

  writeFileSync(database, "this is not a database, and it is long enough to have a header. ".repeat(64));
  settle();
  const before = queries();
  await refreshStats();
  await refreshStats();
  expect(openCode()).toMatchObject({ state: "error", records: 0 });
  expect(queries()).toBe(before + 2);

  writeFileSync(database, good);
  settle();
  await refreshStats();
  expect(openCode()).toMatchObject({ state: "connected", records: 2 });
  expect(tokens()).toBe(2_000);
});

it("waits out a short lock instead of dropping OpenCode for a pass", async () => {
  createDatabase();
  const writer = openWriter(database);
  try {
    writer.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE session SET tokens_output = 300; COMMIT;");
    const scan = refreshStats();
    setTimeout(() => { if (writer.isOpen) writer.close(); }, 500);
    await scan;
    expect(openCode()).toMatchObject({ state: "connected", records: 1 });
    expect(tokens()).toBe(1_200);
  } finally {
    if (writer.isOpen) writer.close();
  }
}, 15_000);

it("does not let its own reads wake the watcher forever", async () => {
  createDatabase();
  settle();
  let scans = 0;
  const watcher = new SourceWatcher([{ path: directory, recursive: false }], async () => {
    scans += 1;
    await refreshStats();
  }, { debounceMs: 50, minGapMs: 50 });
  try {
    expect(watcher.start()).toBe(1);
    await refreshStats();
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    // The first read touches the -shm once; without the cache every scan causes another.
    expect(scans).toBeLessThanOrEqual(3);
    expect(queries()).toBeLessThanOrEqual(2);
  } finally {
    watcher.stop();
  }
}, 15_000);

/** A second connection that stays open between statements, as a running OpenCode does. */
function openWriter(path: string): DatabaseSync {
  const writer = new DatabaseSync(path);
  writer.exec("PRAGMA wal_autocheckpoint=0;");
  return writer;
}
