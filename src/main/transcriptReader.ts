import { open } from "node:fs/promises";

const NEWLINE = 0x0a;
const RETURN = 0x0d;
const BLOCK_SIZE = 1024 * 1024;

export type ReadMarkedLines = (
  path: string,
  start: number,
  onLine: (line: string) => void,
) => Promise<number>;

/**
 * Creates a reader that passes on only the complete lines containing at least
 * one marker, in file order.
 *
 * Most of a transcript is prompt text and tool output that no parser wants, so
 * markers are searched as bytes over a whole block, and only a line around a hit
 * is ever decoded. Markers must be ASCII without line breaks: such bytes never
 * occur inside a multi-byte UTF-8 character, so this selects the same lines as
 * decoding everything and testing `line.includes(marker)`.
 *
 * All reads of one reader share a buffer, so they must not overlap.
 */
export function createMarkedLineReader(markers: readonly string[], blockSize = BLOCK_SIZE): ReadMarkedLines {
  const needles = markers.map((marker) => Buffer.from(marker));
  let buffer: Buffer | null = null;

  /** `region` holds complete lines only: it ends just past a newline. */
  function emitMarked(region: Buffer, onLine: (line: string) => void): void {
    // Remembering each marker's next position means one that is rare or absent
    // is searched for once per region, not once per line found by another marker.
    const upcoming = needles.map((needle) => region.indexOf(needle));
    let offset = 0;
    while (offset < region.length) {
      let hit = -1;
      for (let index = 0; index < needles.length; index += 1) {
        if (upcoming[index] !== -1 && upcoming[index] < offset) {
          upcoming[index] = region.indexOf(needles[index], offset);
        }
        if (upcoming[index] !== -1 && (hit === -1 || upcoming[index] < hit)) hit = upcoming[index];
      }
      if (hit === -1) return;
      const lineStart = region.lastIndexOf(NEWLINE, hit) + 1;
      const newline = region.indexOf(NEWLINE, hit);
      onLine(region.toString("utf8", lineStart, region[newline - 1] === RETURN ? newline - 1 : newline));
      offset = newline + 1;
    }
  }

  /**
   * Reads from a byte offset and returns the offset just past the last newline.
   * Stopping on a line boundary is what makes resuming safe: a transcript caught
   * mid-write leaves its half-written final line for the next pass instead of
   * feeding a truncated line to the parser and losing it.
   */
  return async (path, start, onLine) => {
    const handle = await open(path, "r");
    try {
      let block = (buffer ??= Buffer.allocUnsafeSlow(blockSize));
      let position = start;
      // Bytes at the front of the block that belong to a line with no newline yet.
      let filled = 0;
      for (;;) {
        if (filled === block.length) {
          // Doubling keeps the copying linear in the length of the line.
          const larger = Buffer.allocUnsafeSlow(block.length * 2);
          block.copy(larger, 0, 0, filled);
          block = larger;
        }
        const { bytesRead } = await handle.read(block, filled, Math.min(blockSize, block.length - filled), position);
        if (bytesRead === 0) return position - filled;
        position += bytesRead;
        const end = filled + bytesRead;
        // Only the new bytes can hold a newline, so a long line is never rescanned.
        const complete = filled + block.subarray(filled, end).lastIndexOf(NEWLINE) + 1;
        if (complete === filled) {
          filled = end;
          continue;
        }

        emitMarked(block.subarray(0, complete), onLine);
        filled = end - complete;
        if (block.length > blockSize && filled <= blockSize) {
          // Back to the shared block, so one huge line does not pin its memory.
          block.copy(buffer, 0, complete, end);
          block = buffer;
        } else {
          block.copyWithin(0, complete, end);
        }
      }
    } finally {
      await handle.close();
    }
  };
}
