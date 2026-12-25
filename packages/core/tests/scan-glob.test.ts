import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listWorkspaceFiles, scanGlob } from "../src/lib/fs";

let dir = "";

const FILES = [
  "a.ts",
  ".env",
  "src/b.ts",
  "src/deep/c.ts",
  "src/.env",
  "src/.h/f.ts",
  ".github/w/d.yml",
  "node_modules/x/g.ts",
];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsforge-scan-"));

  for (const file of FILES) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), "export const x = 1;\n");
  }

  await symlink("a.ts", join(dir, "link.ts"));
  await symlink("src", join(dir, "dirlink"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function collect(files: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];

  for await (const file of files) {
    out.push(file);
  }

  return out.sort();
}

for (const pattern of [
  "**/*",
  "*",
  "a.ts",
  "missing.ts",
  "src/**",
  "./src/**",
  ".github/**",
  "**/.env",
  "**/.h/*",
  "{src,x}/**/*.ts",
  "src/**/*.ts",
  "src/*.ts",
  "src/[ab].ts",
  "dirlink/*.ts",
  "**/*.{ts,tsx}",
  "nope/**",
]) {
  test(`scanGlob matches Bun.Glob.scan for ${pattern}`, async () => {
    const expected = await collect(
      new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles: true })
    );

    expect(await collect(scanGlob(pattern, { cwd: dir }))).toEqual(expected);
  });
}

test("scanGlob supports parent-relative and absolute patterns", async () => {
  const cwd = join(dir, "src", "deep");

  expect(await collect(scanGlob("../*.ts", { cwd }))).toEqual(["../b.ts"]);
  expect(await collect(scanGlob(`${dir}/src/*.ts`, { cwd }))).toEqual([
    `${dir}/src/b.ts`,
  ]);
});

// Bun's own scan finds nothing for this one, though Glob.match accepts it.
test("scanGlob expands a brace group that contains a slash", async () => {
  expect(await collect(scanGlob("{src/deep,x}/*.ts", { cwd: dir }))).toEqual([
    "src/deep/c.ts",
  ]);
});

test("scanGlob does not enter pruned directories", async () => {
  const seen: string[] = [];
  const files = await collect(
    scanGlob("**/*.ts", {
      cwd: dir,
      prune: (name) => {
        seen.push(name);

        return name === "node_modules";
      },
    })
  );

  expect(files).toEqual(["a.ts", "src/b.ts", "src/deep/c.ts"]);
  expect(seen).not.toContain("x");
});

// macOS refuses some folders under ~/Library even to their owner. Bun's scan
// rejects on the first one and returns nothing.
test("an unreadable directory is skipped, not fatal", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsforge-scan-locked-"));
  const locked = join(root, "locked");

  await mkdir(locked);
  await writeFile(join(root, "a.ts"), "");
  await writeFile(join(locked, "hidden.ts"), "");
  await chmod(locked, 0o000);

  try {
    expect(await collect(scanGlob("**/*", { cwd: root }))).toEqual(["a.ts"]);
    expect(await listWorkspaceFiles(root)).toEqual(["a.ts"]);
  } finally {
    await chmod(locked, 0o755);
    await rm(root, { recursive: true, force: true });
  }
});

// Session code must not call Bun's scan directly: one protected folder rejects
// the whole scan, and in a background task that ended the session. These are
// eval / doc-generator paths, where failing loudly is the right behaviour.
const STRICT_SCAN_ALLOWED = [
  "architecture/index.ts",
  "eval/loc.ts",
  "self-harness/evaluate.ts",
];

test("session code scans through scanGlob, never Bun.Glob.scan", async () => {
  const src = join(import.meta.dir, "..", "src");
  const direct: string[] = [];

  for await (const rel of new Bun.Glob("**/*.ts").scan(src)) {
    const text = await Bun.file(join(src, rel)).text();

    if (
      /\bGlob\b/u.test(text) &&
      /(?:\bglob|\))\s*\.scan(?:Sync)?\(/iu.test(text)
    ) {
      direct.push(rel);
    }
  }

  expect(direct.sort()).toEqual(STRICT_SCAN_ALLOWED);
});
