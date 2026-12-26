import type { UsageRecord } from "../shared/types";
import type { TranscriptFile } from "./transcriptCache";

type ParsedFile = TranscriptFile<unknown>;

/** One transcript's share of a provider's records. */
interface Segment {
  readonly path: string;
  /** The parse this was built from; undefined for a listed file that could not be read. */
  readonly file: ParsedFile | undefined;
  /** Without the records an earlier transcript already holds. */
  readonly records: readonly UsageRecord[];
  readonly latest: number;
}

/**
 * A provider's records, kept per transcript in path order, so an append touches
 * one segment instead of merging the whole history again.
 *
 * Claude repeats a message across resumed transcripts, so dedupe spans files:
 * the first one in path order keeps the record.
 */
export interface MergedRecords {
  readonly segments: readonly Segment[];
  /** Which transcript holds each dedupe key. */
  readonly owners: Map<string, string>;
  readonly count: number;
}

/** Merges everything. `paths` must be sorted. Returns `previous` itself when nothing moved since. */
export function mergeAll(paths: string[], files: ReadonlyMap<string, ParsedFile>, previous?: MergedRecords): MergedRecords {
  if (
    previous !== undefined && previous.segments.length === paths.length &&
    previous.segments.every(({ path, file }, index) => path === paths[index] && file === files.get(path))
  ) return previous;

  const segments: Segment[] = [];
  const owners = new Map<string, string>();
  let count = 0;
  for (const path of paths) {
    const file = files.get(path);
    const all = file?.records ?? [];
    // Most transcripts repeat nothing and can share the array they were parsed into.
    let kept: UsageRecord[] | null = null;
    let latest = -Infinity;
    for (let index = 0; index < all.length; index += 1) {
      const record = all[index];
      if (record.dedupeKey !== null) {
        if (owners.has(record.dedupeKey)) {
          kept ??= all.slice(0, index);
          continue;
        }
        owners.set(record.dedupeKey, path);
      }
      kept?.push(record);
      if (record.timestamp > latest) latest = record.timestamp;
    }
    const records = kept ?? all;
    segments.push({ path, file, records, latest });
    count += records.length;
  }
  return { segments, owners, count };
}

/** Where `path` is, or where it belongs, in the order `Array.sort` gives. */
function position(segments: readonly Segment[], path: string): number {
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (segments[middle].path < path) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Whether `path` was merged from exactly `file`, so that what is added to one can be added to the other. */
export function mergedFrom(merged: MergedRecords, path: string, file: ParsedFile | undefined): boolean {
  const segment = merged.segments[position(merged.segments, path)];
  return (segment?.path === path ? segment.file : undefined) === file;
}

/**
 * Adds transcripts that are new, or that only gained records at their end since
 * they were merged. The result equals `mergeAll` over the same files.
 *
 * Returns null, with nothing changed, when a record would have to move from a
 * later transcript to an earlier one; only `mergeAll` can settle that. Otherwise
 * `merged` stays valid for its own records but must not be added to again.
 */
export function mergeAppended(merged: MergedRecords, changed: ReadonlyMap<string, ParsedFile>): MergedRecords | null {
  const segments = [...merged.segments];
  const claimed = new Map<string, string>();
  let count = merged.count;
  // Path order decides between two of these files too.
  for (const path of [...changed.keys()].sort()) {
    const file = changed.get(path)!;
    const index = position(segments, path);
    const segment = segments[index]?.path === path ? segments[index] : undefined;
    const added: UsageRecord[] = [];
    let latest = segment?.latest ?? -Infinity;
    for (const record of file.records.slice(segment?.file?.records.length ?? 0)) {
      if (record.dedupeKey !== null) {
        const owner = claimed.get(record.dedupeKey) ?? merged.owners.get(record.dedupeKey);
        if (owner !== undefined) {
          if (owner > path) return null;
          continue;
        }
        claimed.set(record.dedupeKey, path);
      }
      added.push(record);
      if (record.timestamp > latest) latest = record.timestamp;
    }
    // A new array: whoever read the previous records keeps an unchanged list.
    const records = added.length === 0 && segment !== undefined ? segment.records : [...(segment?.records ?? []), ...added];
    segments.splice(index, segment === undefined ? 0 : 1, { path, file, records, latest });
    count += added.length;
  }
  for (const [key, path] of claimed) merged.owners.set(key, path);
  return { segments, owners: merged.owners, count };
}

/** Appends to `into` every record at or after `since`, in merged order, looking only at transcripts that reach it. */
export function collectSince(merged: MergedRecords, since: number, into: UsageRecord[]): void {
  for (const { records, latest } of merged.segments) {
    if (latest < since) continue;
    for (const record of records) if (record.timestamp >= since) into.push(record);
  }
}
