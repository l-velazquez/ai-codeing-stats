import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { appendFile, chmod, readFile, rename, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createMarkedLineReader, type ReadMarkedLines } from "./transcriptReader";

const CLAUDE = ['"usage"'];
const CODEX = ['"token_count"', '"turn_context"', '"session_meta"'];

let directory = "";
let path = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "azul-reader-"));
  path = join(directory, "session.jsonl");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

async function collect(read: ReadMarkedLines, start = 0) {
  const lines: string[] = [];
  const offset = await read(path, start, (line) => lines.push(line));
  return { lines, offset };
}

/** The obvious implementation: decode every complete line, then filter. */
async function reference(markers: string[], start = 0) {
  const bytes = (await readFile(path)).subarray(start);
  const lines: string[] = [];
  let from = 0;
  for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, from)) {
    const line = bytes.toString("utf8", from, end > from && bytes[end - 1] === 13 ? end - 1 : end);
    if (markers.some((marker) => line.includes(marker))) lines.push(line);
    from = end + 1;
  }
  return { lines, offset: start + from };
}

it("matches decoding every line, wherever block edges fall and after resuming", async () => {
  const pieces = [
    '"usage"', '"usag', 'e"', '"token_count"', '"turn_context"', '"session_meta"', '"', "é", "😀", "日本",
    "\r", "\r\n", "\n", "\n", "\n\n", "\u2028", "text ".repeat(9), Buffer.from([0xff, 0xf0, 0x9f]),
  ].map((piece) => Buffer.from(piece as string));
  let seed = 11;
  const random = (limit: number) => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (seed >> 8) % limit;
  };
  const bytes = (count: number) => Buffer.concat(Array.from({ length: count }, () => pieces[random(pieces.length)]));

  let matched = 0;
  for (let round = 0; round < 120; round += 1) {
    const markers = round % 2 === 0 ? CLAUDE : CODEX;
    // One reader for the whole round: a reused buffer must not leak between reads.
    const read = createMarkedLineReader(markers, [5, 16, 64, 257][random(4)]);
    await writeFile(path, bytes(random(60)));
    const first = await collect(read);
    expect(first).toEqual(await reference(markers));
    await appendFile(path, bytes(random(40)));
    expect(await collect(read, first.offset)).toEqual(await reference(markers, first.offset));
    matched += first.lines.length;
  }
  expect(matched).toBeGreaterThan(120);
});

it("returns the start offset for an empty file and leaves an unterminated line unread", async () => {
  const read = createMarkedLineReader(CLAUDE);
  await writeFile(path, "");
  expect(await collect(read)).toEqual({ lines: [], offset: 0 });
  await writeFile(path, '{"usage":1}\r\n{"usage":2}');
  expect(await collect(read)).toEqual({ lines: ['{"usage":1}'], offset: 13 });
  expect(await collect(read, 13)).toEqual({ lines: [], offset: 13 });
});

it("reads a line many blocks long in time linear in its length", async () => {
  const read = createMarkedLineReader(CLAUDE);
  const line = `{"text":"${"lorem ipsum ".repeat(2_800_000)}","usage":1}`;
  await writeFile(path, `{"usage":0}\n${line}\n{"usage":2}\n`);
  const started = performance.now();
  const { lines, offset } = await collect(read);
  // Rescanning from the start of the line for every chunk takes over a second.
  expect(performance.now() - started).toBeLessThan(800);
  expect(lines.length).toBe(3);
  expect(lines[1] === line).toBe(true);
  expect(lines[2]).toBe('{"usage":2}');
  expect(offset).toBe(line.length + 25);
});

it("follows a file that grows or is truncated while it is being read", async () => {
  const read = createMarkedLineReader(CLAUDE, 64);
  const line = `{"usage":1,"text":"${"x".repeat(40)}"}\n`;
  const during = async (change: () => Promise<void>) => {
    await writeFile(path, line.repeat(2_000));
    let pending: Promise<void> | undefined;
    let count = 0;
    const offset = await read(path, 0, () => {
      count += 1;
      pending ??= change();
    });
    await pending;
    return { count, offset };
  };

  const grown = await during(() => appendFile(path, line.repeat(10)));
  expect(grown).toEqual({ count: 2_010, offset: line.length * 2_010 });
  const cut = await during(() => truncate(path, line.length * 100));
  // However far it got, the offset covers exactly the lines it reported.
  expect(cut.offset).toBe(line.length * cut.count);
  const replaced = await during(async () => {
    await writeFile(`${path}.new`, "other\n");
    await rename(`${path}.new`, path);
  });
  expect(replaced).toEqual({ count: 2_000, offset: line.length * 2_000 });
  const deleted = await during(() => unlink(path));
  expect(deleted).toEqual({ count: 2_000, offset: line.length * 2_000 });
});

it("closes the file when reading, parsing, or opening fails", async () => {
  const read = createMarkedLineReader(CLAUDE);
  const openFiles = () => readdirSync("/dev/fd").length;
  await writeFile(path, '{"usage":1}\n');
  await collect(read);
  const before = openFiles();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await expect(read(path, 0, () => { throw new Error("parse"); })).rejects.toThrow("parse");
    await expect(read(directory, 0, () => {})).rejects.toThrow("EISDIR");
    await expect(read(join(directory, "missing"), 0, () => {})).rejects.toThrow("ENOENT");
  }
  expect(openFiles()).toBeLessThan(before + 20);
  // The failed reads leave the reader usable.
  expect((await collect(read)).lines).toEqual(['{"usage":1}']);
});

it.skipIf(process.getuid?.() === 0)("rejects a file it may not read", async () => {
  await writeFile(path, '{"usage":1}\n');
  await chmod(path, 0);
  await expect(collect(createMarkedLineReader(CLAUDE))).rejects.toThrow("EACCES");
});
