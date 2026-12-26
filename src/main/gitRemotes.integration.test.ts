import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: string;
let githubRemotes: typeof import("./gitRemotes").githubRemotes;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "git-remotes-"));
  vi.resetModules();
  ({ githubRemotes } = await import("./gitRemotes"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function repo(name: string, origin?: string): string {
  const path = join(root, name);
  execFileSync("git", ["init", "-q", path]);
  if (origin) execFileSync("git", ["-C", path, "remote", "add", "origin", origin]);
  return path;
}

it("reads real repositories, and says null for folders without a GitHub origin", async () => {
  const github = repo("github", "https://github.com/acme/webapp.git");
  const gitlab = repo("gitlab", "https://gitlab.com/acme/webapp.git");
  const none = repo("none");
  const missing = join(root, "missing");
  expect(await githubRemotes([github, gitlab, none, missing, "relative", 7])).toEqual({
    [github]: "acme/webapp", [gitlab]: null, [none]: null, [missing]: null,
  });
});

it("says null when git is not installed", async () => {
  vi.stubEnv("PATH", join(root, "empty"));
  expect(await githubRemotes([root])).toEqual({ [root]: null });
});

it("ends a git that ignores SIGTERM", async () => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\ntrap '' TERM\necho $$ > "${root}/pid"\nexec /bin/sleep 20\n`);
  chmodSync(join(bin, "git"), 0o755);
  vi.stubEnv("PATH", bin);
  expect(await githubRemotes([root])).toEqual({ [root]: false });
  const pid = Number(readFileSync(join(root, "pid"), "utf8"));
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2_000 });
}, 10_000);
