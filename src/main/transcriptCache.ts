import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { deserialize, serialize } from "node:v8";
import type { Provider, SubscriptionUsage, SubscriptionWindow, UsageRecord } from "../shared/types";
import type { CodexState } from "./transcripts";

/**
 * Version of what the parsers produce and of this file's layout.
 *
 * Bump it with ANY change to what a transcript line turns into: parseCodexLine,
 * parseClaudeLine, parseCodexSubscription, the line filters in scanner.ts,
 * CodexState, or UsageRecord. An unchanged transcript is never parsed again, so
 * without a bump the old parser's numbers stay on screen for good. The
 * fingerprint test in transcriptCache.test.ts fails when a bump is missing.
 */
export const TRANSCRIPT_CACHE_VERSION = 1;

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
 * than JSON and takes a third of the space, because models, sessions, and
 * workspaces repeat on nearly every record.
 */
interface Section {
  strings: string[];
  files: { path: string; count: number; context: unknown; [field: string]: unknown }[];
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

function encodeSection(files: Map<string, TranscriptFile<unknown>>): Section {
  let total = 0;
  for (const file of files.values()) total += file.records.length;
  const strings: string[] = [];
  const indexes = new Map<string, number>();
  const intern = (value: string): number => {
    let index = indexes.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indexes.set(value, index);
    }
    return index;
  };
  const keys: string[] = [];
  const section: Section = {
    strings, files: [], keys: "",
    timestamp: new Float64Array(total),
    model: new Uint32Array(total),
    session: new Uint32Array(total),
    workspace: new Uint32Array(total),
    cost: new Float64Array(total),
    tokens: new Float64Array(total * TOKEN_FIELDS),
    keyLength: new Uint32Array(total),
  };
  let row = 0;
  for (const [path, { records, restored: _restored, ...file }] of files) {
    section.files.push({ ...file, path, count: records.length });
    for (const record of records) {
      const { tokens } = record;
      section.timestamp[row] = record.timestamp;
      section.model[row] = intern(record.model);
      section.session[row] = intern(record.sessionId);
      section.workspace[row] = intern(record.workspace);
      section.cost[row] = record.reportedCost ?? Number.NaN;
      section.tokens.set([
        tokens.uncachedInput, tokens.cachedInput, tokens.cacheWrite5m,
        tokens.cacheWrite1h, tokens.output, tokens.reasoning,
      ], row * TOKEN_FIELDS);
      section.keyLength[row] = record.dedupeKey?.length ?? NO_KEY;
      if (record.dedupeKey !== null) keys.push(record.dedupeKey);
      row += 1;
    }
  }
  section.keys = keys.join("");
  return section;
}

function check(condition: boolean): asserts condition {
  if (!condition) throw new Error("The transcript cache is not valid.");
}

function object(value: unknown): Record<string, unknown> {
  check(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  check(typeof value === "string");
  return value;
}

function finite(value: unknown): number {
  check(typeof value === "number" && Number.isFinite(value));
  return value;
}

function count(value: unknown): number {
  check(Number.isInteger(value) && (value as number) >= 0);
  return value as number;
}

function boolean(value: unknown): boolean {
  check(typeof value === "boolean");
  return value;
}

function column<T extends Float64Array | Uint32Array>(value: unknown, type: new (length: number) => T, length: number): T {
  check(value instanceof type && value.length === length);
  return value;
}

function subscription(value: unknown): SubscriptionUsage | null {
  if (value === null) return null;
  const usage = object(value);
  check(usage.provider === "codex" && usage.state === "live" && Array.isArray(usage.windows) && usage.windows.length > 0);
  return {
    provider: "codex",
    state: "live",
    plan: usage.plan === null ? null : string(usage.plan),
    updatedAt: finite(usage.updatedAt),
    windows: usage.windows.map((entry): SubscriptionWindow => {
      const window = object(entry);
      return {
        label: string(window.label),
        usedPercent: finite(window.usedPercent),
        windowMinutes: finite(window.windowMinutes),
        resetsAt: finite(window.resetsAt),
      };
    }),
    detail: string(usage.detail),
  };
}

function codexContext(value: unknown): CodexContext {
  const context = object(value);
  const state = object(context.state);
  return {
    state: {
      model: string(state.model),
      sessionId: string(state.sessionId),
      workspace: string(state.workspace),
      lastSignature: state.lastSignature === null ? null : string(state.lastSignature),
      sawMeta: boolean(state.sawMeta),
      suppressingFork: boolean(state.suppressingFork),
      forkAnchor: finite(state.forkAnchor),
    },
    subscription: subscription(context.subscription),
  };
}

function noContext(value: unknown): null {
  check(value === null);
  return null;
}

/** Throws on anything unexpected, so a provider is restored completely or not at all. */
function decodeSection<C>(value: unknown, provider: Provider, context: (value: unknown) => C): Map<string, TranscriptFile<C>> {
  const section = object(value);
  const { strings, files } = section;
  check(Array.isArray(strings) && strings.every((entry) => typeof entry === "string") && Array.isArray(files));
  const total = files.reduce<number>((sum, file) => sum + count(object(file).count), 0);
  const timestamp = column(section.timestamp, Float64Array, total);
  const model = column(section.model, Uint32Array, total);
  const session = column(section.session, Uint32Array, total);
  const workspace = column(section.workspace, Uint32Array, total);
  const cost = column(section.cost, Float64Array, total);
  const tokens = column(section.tokens, Float64Array, total * TOKEN_FIELDS);
  const keyLength = column(section.keyLength, Uint32Array, total);
  const keys = string(section.keys);

  const restored = new Map<string, TranscriptFile<C>>();
  let row = 0;
  let key = 0;
  for (const entry of files) {
    const file = object(entry);
    const path = string(file.path);
    check(!restored.has(path));
    const records: UsageRecord[] = [];
    for (const end = row + count(file.count); row < end; row += 1) {
      const at = row * TOKEN_FIELDS;
      let dedupeKey: string | null = null;
      if (keyLength[row] !== NO_KEY) {
        check(key + keyLength[row] <= keys.length);
        dedupeKey = keys.slice(key, key += keyLength[row]);
      }
      records.push({
        provider,
        timestamp: finite(timestamp[row]),
        model: string(strings[model[row]]),
        sessionId: string(strings[session[row]]),
        workspace: string(strings[workspace[row]]),
        tokens: {
          uncachedInput: count(tokens[at]),
          cachedInput: count(tokens[at + 1]),
          cacheWrite5m: count(tokens[at + 2]),
          cacheWrite1h: count(tokens[at + 3]),
          output: count(tokens[at + 4]),
          reasoning: count(tokens[at + 5]),
        },
        reportedCost: Number.isNaN(cost[row]) ? null : finite(cost[row]),
        dedupeKey,
      });
    }
    restored.set(path, {
      // May exceed `size`: the transcript can grow between its stat and its read.
      offset: count(file.offset),
      size: count(file.size),
      mtimeMs: finite(file.mtimeMs),
      ctimeMs: finite(file.ctimeMs),
      ino: count(file.ino),
      dev: finite(file.dev),
      tail: file.tail === null ? null : string(file.tail),
      records,
      context: context(file.context),
      restored: true,
    });
  }
  check(key === keys.length);
  return restored;
}

/**
 * First bytes of the file, followed by a SHA-256 of everything after it. Both are
 * checked before the payload is decoded: a flipped bit in a token count is still
 * a valid number, so no check on the decoded fields could catch it.
 */
const HEADER = Buffer.from(`azul-code transcripts ${TRANSCRIPT_CACHE_VERSION}\n`);
const DIGEST_BYTES = 32;

function digest(payload: Uint8Array): Buffer {
  return createHash("sha256").update(payload).digest();
}

export function encodeTranscripts(files: TranscriptFiles): Buffer {
  const payload = serialize({ codex: encodeSection(files.codex), claude: encodeSection(files.claude) });
  return Buffer.concat([HEADER, digest(payload), payload]);
}

/** Null for a provider whose saved state cannot be trusted; it is then parsed from its transcripts. */
export function decodeTranscripts(data: Buffer): { [K in keyof TranscriptFiles]: TranscriptFiles[K] | null } {
  const attempt = <T>(decode: () => T): T | null => {
    try {
      return decode();
    } catch {
      return null;
    }
  };
  const start = HEADER.length + DIGEST_BYTES;
  const payload = data.subarray(start);
  const intact = data.length > start && data.subarray(0, HEADER.length).equals(HEADER) &&
    data.subarray(HEADER.length, start).equals(digest(payload));
  const sections = intact ? attempt(() => object(deserialize(payload))) : null;
  return {
    codex: attempt(() => decodeSection(sections?.codex, "codex", codexContext)),
    claude: attempt(() => decodeSection(sections?.claude, "claude", noContext)),
  };
}

export async function readTranscriptCache(path: string): Promise<ReturnType<typeof decodeTranscripts>> {
  try {
    return decodeTranscripts(await readFile(path));
  } catch {
    // Missing or unreadable: the transcripts are still there to parse.
    return { codex: null, claude: null };
  }
}

/** Synchronous so that it also completes while the app is quitting. */
export function writeTranscriptCache(path: string, files: TranscriptFiles): void {
  const temporary = `${path}.tmp`;
  try {
    // A crash can leave a temporary file behind; "wx" then makes this a new one,
    // which is what guarantees the mode below.
    rmSync(temporary, { force: true });
    writeFileSync(temporary, encodeTranscripts(files), { mode: 0o600, flag: "wx" });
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
