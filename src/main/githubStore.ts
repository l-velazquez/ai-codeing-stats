import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FetchedCommit } from "./github";

/** Raise it whenever the fields change or a stored answer would mean something else. */
const VERSION = 1;
/** Thousands of commits in each of many months. Past this, the months unused for longest go. */
const MAX_BYTES = 8 * 1024 * 1024;
/**
 * A push is not the only thing that changes an answer: linking an email address
 * to the account later adds commits to every month alike, so open and closed
 * months share one limit. Refresh fixes that at once; this bounds it for anyone
 * who does not press it. Much less than a week would expire between two launches
 * of someone who opens the app every day or two, and save them nothing.
 */
export const MAX_AGE = 7 * 24 * 60 * 60_000;

/** One repository's commits in one month, and what the listing said when they were read. */
export interface StoredRepo {
  readonly id: number;
  readonly name: string;
  readonly pushedAt: string;
  readonly defaultBranch: string;
  /** By GitHub's clock, like every time compared with it. */
  readonly readAt: number;
  readonly commits: readonly Omit<FetchedCommit, "repo">[];
}

interface StoredMonth {
  readonly start: number;
  readonly end: number;
  readonly repos: ReadonlyMap<string, StoredRepo>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function isCommit(value: unknown): boolean {
  return (
    isRecord(value) &&
    isText(value.sha) &&
    typeof value.message === "string" &&
    Number.isFinite(value.at) &&
    // The dashboard opens these, so an edited file must not choose where they lead.
    typeof value.url === "string" &&
    value.url.startsWith("https://github.com/")
  );
}

/** Also asked before storing, so one odd answer cannot make the whole file invalid. */
export function isStoredRepo(value: unknown): value is StoredRepo {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.id) &&
    isText(value.name) &&
    isText(value.pushedAt) &&
    isText(value.defaultBranch) &&
    Number.isFinite(value.readAt) &&
    Array.isArray(value.commits) &&
    value.commits.every(isCommit)
  );
}

function parseMonth(value: unknown): StoredMonth | null {
  if (!isRecord(value) || !Number.isFinite(value.start) || !Number.isFinite(value.end)) return null;
  if (!Array.isArray(value.repos) || !value.repos.every(isStoredRepo)) return null;
  return {
    start: value.start as number,
    end: value.end as number,
    repos: new Map(value.repos.map((repo) => [repo.name, repo])),
  };
}

const monthKey = (start: number, end: number) => `${start}-${end}`;

/**
 * Remembers commits between launches, for one account at a time: another login
 * starts empty and replaces the file. Months are keyed by their exact bounds,
 * which move with the time zone, and are kept in order of last use.
 *
 * Saving is best-effort. Without a usable file every repository is read again.
 */
export class GithubStore {
  private login: string | null = null;
  private months = new Map<string, StoredMonth>();
  private loaded = false;

  constructor(private readonly path: string) {}

  month(login: string, start: number, end: number): ReadonlyMap<string, StoredRepo> {
    this.load();
    return (this.login === login ? this.months.get(monthKey(start, end))?.repos : undefined) ?? new Map();
  }

  /** Replaces the month, so repositories that were deleted, renamed, or closed to this account go too. */
  replace(login: string, start: number, end: number, repos: ReadonlyMap<string, StoredRepo>, now: number): void {
    const before = this.month(login, start, end);
    let changed = before.size !== repos.size || [...repos].some(([name, repo]) => before.get(name) !== repo);
    if (this.login !== login) {
      this.login = login;
      this.months.clear();
      changed = true;
    }
    this.months.delete(monthKey(start, end));
    this.months.set(monthKey(start, end), { start, end, repos });
    for (const [key, month] of this.months) {
      const kept = new Map([...month.repos].filter(([, repo]) => now - repo.readAt < MAX_AGE));
      if (kept.size === month.repos.size && kept.size > 0) continue;
      changed ||= kept.size !== month.repos.size;
      if (kept.size > 0) this.months.set(key, { ...month, repos: kept });
      else this.months.delete(key);
    }
    if (changed) this.save();
  }

  clear(): void {
    this.loaded = true;
    this.login = null;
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
      const raw: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (!isRecord(raw) || raw.version !== VERSION || !isText(raw.login) || !Array.isArray(raw.months)) return;
      const months = new Map<string, StoredMonth>();
      for (const value of raw.months) {
        const month = parseMonth(value);
        if (month === null) return;
        months.set(monthKey(month.start, month.end), month);
      }
      this.login = raw.login;
      this.months = months;
    } catch {
      // Missing, unreadable, or corrupt: start empty.
    }
  }

  private serialize(): string {
    const months = [...this.months.values()].map((month) => ({ ...month, repos: [...month.repos.values()] }));
    return JSON.stringify({ version: VERSION, login: this.login, months });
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
        // A read-only directory keeps the file. It is still only used for its own login.
      }
    }
  }
}
