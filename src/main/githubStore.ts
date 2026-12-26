import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Raise it whenever the fields change or a stored answer would mean something else. */
const VERSION = 1;
/** Tens of thousands of commits. Past this, the months unused for longest go. */
const MAX_BYTES = 8 * 1024 * 1024;
/**
 * A push is not the only thing that changes an answer: an email address linked
 * to the account later adds commits, and a token can lose access to a repository
 * it still lists. This bounds how long either goes unnoticed without a refresh,
 * at the cost of one full read a day.
 */
export const MAX_AGE = 24 * 60 * 60_000;

/** Only what the listing cannot supply: it names the repository, and that makes the link. */
export interface StoredCommit {
  readonly sha: string;
  readonly message: string;
  readonly at: number;
}

/** One repository's commits in one month. */
export interface StoredRead {
  /** By GitHub's clock, like every time compared with it. */
  readonly readAt: number;
  readonly commits: readonly StoredCommit[];
}

type StoredMonth = Map<string, StoredRead>;

/** Lets the file recognize an account or a repository's state without naming it. */
export function digest(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCommit(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.sha === "string" &&
    // It becomes part of a link, so an edited file must not choose where that leads.
    /^[0-9a-f]{40,64}$/.test(value.sha) &&
    typeof value.message === "string" &&
    Number.isFinite(value.at)
  );
}

/** Also asked before storing, so one odd answer cannot make the whole file invalid. */
export function isStoredRead(value: unknown): value is StoredRead {
  return isRecord(value) && Number.isFinite(value.readAt) && Array.isArray(value.commits) && value.commits.every(isCommit);
}

/** Restores a Map saved as its entries. Throws on anything else. */
function parseMap<T>(value: unknown, parse: (item: unknown) => T): Map<string, T> {
  return new Map(
    (value as unknown[]).map((entry) => {
      const [key, item] = entry as unknown[];
      if (typeof key !== "string") throw new Error("Invalid key.");
      return [key, parse(item)];
    }),
  );
}

function parseRead(value: unknown): StoredRead {
  if (!isStoredRead(value)) throw new Error("Invalid commits.");
  return value;
}

/**
 * Remembers commits between launches, for one account at a time: asking for
 * another deletes the file. Months are kept in order of last use.
 *
 * Saving is best-effort. Without a usable file every repository is read again.
 */
export class GithubStore {
  private account: string | null = null;
  private months = new Map<string, StoredMonth>();
  private loaded = false;

  constructor(private readonly path: string) {}

  month(account: string, month: string): ReadonlyMap<string, StoredRead> {
    this.load();
    if (this.account !== account) {
      if (this.account !== null) this.clear();
      this.account = account;
    }
    return this.months.get(month) ?? new Map();
  }

  /** Replaces the whole month, so repositories no longer listed for this account go too. */
  replace(account: string, month: string, reads: StoredMonth, now: number): void {
    const before = this.month(account, month);
    let changed = before.size !== reads.size || [...reads].some(([key, read]) => before.get(key) !== read);
    this.months.delete(month);
    this.months.set(month, reads);
    for (const stored of this.months.values()) {
      for (const [key, read] of stored) {
        if (now - read.readAt >= MAX_AGE) changed = stored.delete(key);
      }
    }
    if (changed) this.save();
  }

  clear(): void {
    this.loaded = true;
    this.account = null;
    this.months.clear();
    this.remove();
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      // Left behind if the app was killed while saving.
      rmSync(this.temporary, { force: true });
    } catch {
      // Harmless: it is never read.
    }
    try {
      if (statSync(this.path).size > MAX_BYTES) return;
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      if (raw.version !== VERSION || typeof raw.account !== "string") return;
      this.months = parseMap(raw.months, (month) => parseMap(month, parseRead));
      this.account = raw.account;
    } catch {
      // Missing, unreadable, or corrupt: start empty.
    }
  }

  private serialize(): string {
    const months = [...this.months].map(([month, reads]) => [month, [...reads]]);
    return JSON.stringify({ version: VERSION, account: this.account, months });
  }

  private save(): void {
    let text = this.serialize();
    while (Buffer.byteLength(text) > MAX_BYTES) {
      const [unusedLongest] = this.months.keys();
      this.months.delete(unusedLongest);
      text = this.serialize();
    }
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      // An existing file would keep its own mode, so always create it.
      rmSync(this.temporary, { force: true });
      writeFileSync(this.temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(this.temporary, this.path);
    } catch {
      // The old file may hold answers a refresh has just corrected.
      this.remove();
    }
  }

  private get temporary(): string {
    return `${this.path}.tmp`;
  }

  private remove(): void {
    for (const path of [this.path, this.temporary]) {
      try {
        rmSync(path, { force: true });
      } catch {
        // A read-only directory keeps the file. It is still only used for its own account.
      }
    }
  }
}
