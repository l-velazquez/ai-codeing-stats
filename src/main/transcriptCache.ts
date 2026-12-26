import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { deserialize, serialize } from "node:v8";
import type { SubscriptionUsage, UsageRecord } from "../shared/types";
import type { CodexState } from "./transcripts";

/**
 * Identifies the code whose results are saved: this whole bundle, parsers
 * included, plus the two things outside it that decide how a date is read. An
 * unchanged transcript is never parsed again, so results from any other build
 * must not be used, or an old parser's numbers would stay on screen for good.
 * Read once at startup: an update can replace the file while this code still runs.
 */
const BUILD = ((): Buffer | null => {
  try {
    return createHash("sha256")
      .update(readFileSync(import.meta.filename))
      .update(`${process.versions.v8} ${Intl.DateTimeFormat().resolvedOptions().timeZone}`)
      .digest();
  } catch {
    // Unknown code cannot vouch for its results: nothing is loaded or saved.
    return null;
  }
})();

/** How much of a transcript, ending at the resume offset, has to be unchanged to resume there. */
const TAIL_BYTES = 4096;

export interface CodexContext {
  state: CodexState;
  subscription: SubscriptionUsage | null;
}

export interface TranscriptFile<C> {
  /** Byte offset of the end of the last complete line read from this file. */
  readonly offset: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly ino: number;
  readonly dev: number;
  /** Fingerprint of the bytes just before `offset`; null when they could not be read. */
  readonly tail: string | null;
  readonly records: UsageRecord[];
  readonly context: C;
  /** Loaded from disk and not yet compared with the transcript in this run. */
  readonly restored?: true;
}

export interface TranscriptFiles {
  readonly codex: Map<string, TranscriptFile<CodexContext>>;
  readonly claude: Map<string, TranscriptFile<null>>;
}

/**
 * Null when the file is shorter than `offset` or unreadable, which never proves
 * anything. Synchronous because it runs once per parsed file, right next to the
 * read of that file: three trips to the thread pool for 4 KB cost four times more.
 */
export function tailFingerprint(path: string, offset: number): string | null {
  const start = Math.max(0, offset - TAIL_BYTES);
  const buffer = Buffer.alloc(offset - start);
  try {
    const file = openSync(path, "r");
    try {
      if (readSync(file, buffer, 0, buffer.length, start) !== buffer.length) return null;
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
  return createHash("sha256").update(buffer).digest("base64");
}

/**
 * Inode and size cannot tell an append from a rewrite in place that ended up
 * larger. The bytes before the resume point can: they hold ids and timestamps.
 */
export function sameTail(path: string, file: TranscriptFile<unknown>): boolean {
  return file.tail !== null && tailFingerprint(path, file.offset) === file.tail;
}

/**
 * Columns instead of objects: a large history decodes about four times faster
 * and takes a third of the space, because models, sessions, and workspaces
 * repeat on nearly every record.
 */
interface Columns<C> {
  strings: string[];
  files: (Omit<TranscriptFile<C>, "records"> & { path: string; count: number })[];
  timestamp: Float64Array;
  model: Uint32Array;
  session: Uint32Array;
  workspace: Uint32Array;
  /** NaN stands for null; a parsed cost is always finite. */
  cost: Float64Array;
  tokens: Float64Array;
  /** All dedupe keys end to end, cut by length because a key may hold any character. */
  keys: string;
  keyLength: Uint32Array;
}

const TOKEN_FIELDS = 6;
const NO_KEY = 0xffffffff;

function toColumns<C>(files: Map<string, TranscriptFile<C>>): Columns<C> {
  let total = 0;
  for (const file of files.values()) total += file.records.length;
  const indexes = new Map<string, number>();
  const intern = (value: string): number => {
    const index = indexes.get(value) ?? indexes.size;
    if (index === indexes.size) indexes.set(value, index);
    return index;
  };
  const keys: string[] = [];
  const columns: Columns<C> = {
    strings: [], files: [], keys: "",
    timestamp: new Float64Array(total),
    model: new Uint32Array(total),
    session: new Uint32Array(total),
    workspace: new Uint32Array(total),
    cost: new Float64Array(total),
    tokens: new Float64Array(total * TOKEN_FIELDS),
    keyLength: new Uint32Array(total),
  };
  let row = 0;
  for (const [path, { records, ...file }] of files) {
    columns.files.push({ ...file, path, count: records.length });
    for (const { tokens, ...record } of records) {
      columns.timestamp[row] = record.timestamp;
      columns.model[row] = intern(record.model);
      columns.session[row] = intern(record.sessionId);
      columns.workspace[row] = intern(record.workspace);
      columns.cost[row] = record.reportedCost ?? Number.NaN;
      columns.tokens.set([
        tokens.uncachedInput, tokens.cachedInput, tokens.cacheWrite5m,
        tokens.cacheWrite1h, tokens.output, tokens.reasoning,
      ], row * TOKEN_FIELDS);
      columns.keyLength[row] = record.dedupeKey?.length ?? NO_KEY;
      if (record.dedupeKey !== null) keys.push(record.dedupeKey);
      row += 1;
    }
  }
  columns.strings = [...indexes.keys()];
  columns.keys = keys.join("");
  return columns;
}

function fromColumns<C>(columns: Columns<C>, provider: "codex" | "claude"): Map<string, TranscriptFile<C>> {
  const { strings, timestamp, model, session, workspace, cost, tokens, keys, keyLength } = columns;
  const files = new Map<string, TranscriptFile<C>>();
  let row = 0;
  let key = 0;
  for (const { path, count, ...file } of columns.files) {
    const records: UsageRecord[] = [];
    for (const end = row + count; row < end; row += 1) {
      const at = row * TOKEN_FIELDS;
      records.push({
        provider,
        timestamp: timestamp[row],
        model: strings[model[row]],
        sessionId: strings[session[row]],
        workspace: strings[workspace[row]],
        tokens: {
          uncachedInput: tokens[at],
          cachedInput: tokens[at + 1],
          cacheWrite5m: tokens[at + 2],
          cacheWrite1h: tokens[at + 3],
          output: tokens[at + 4],
          reasoning: tokens[at + 5],
        },
        reportedCost: Number.isNaN(cost[row]) ? null : cost[row],
        dedupeKey: keyLength[row] === NO_KEY ? null : keys.slice(key, key += keyLength[row]),
      });
    }
    files.set(path, { ...file, records, restored: true });
  }
  return files;
}

const SEAL_BYTES = 32;

/**
 * Covers the build and every byte after it. A match means this same code wrote
 * exactly this data, so nothing in it needs checking field by field. A damaged
 * token count would still be a valid number; only this can tell.
 */
function seal(payload: Uint8Array): Buffer {
  if (BUILD === null) throw new Error("This build could not be identified.");
  return createHash("sha256").update(BUILD).update(payload).digest();
}

/** Null when the file is missing, damaged, or from another build; everything is then parsed. */
export async function readTranscriptCache(path: string): Promise<TranscriptFiles | null> {
  try {
    const data = await readFile(path);
    const payload = data.subarray(SEAL_BYTES);
    if (!data.subarray(0, SEAL_BYTES).equals(seal(payload))) return null;
    const saved = deserialize(payload) as { codex: Columns<CodexContext>; claude: Columns<null> };
    return { codex: fromColumns(saved.codex, "codex"), claude: fromColumns(saved.claude, "claude") };
  } catch {
    return null;
  }
}

/** Synchronous so that it also completes while the app is quitting. */
export function writeTranscriptCache(path: string, files: TranscriptFiles): void {
  const temporary = `${path}.tmp`;
  try {
    const payload = serialize({ codex: toColumns(files.codex), claude: toColumns(files.claude) });
    // A crash can leave a temporary file behind; "wx" then makes this a new one,
    // which is what guarantees the mode below.
    rmSync(temporary, { force: true });
    writeFileSync(temporary, Buffer.concat([seal(payload), payload]), { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch {
    // A full disk or read-only folder only costs the next launch a slower start.
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Nothing more to clean up.
    }
  }
}
