/**
 * Every eval seed's read-only context files pass the gate's own lint.
 *
 * The gate lints the whole run directory, and the model may not edit a task's
 * context files. A lint error in one is therefore a failure nothing in the run
 * can fix: the `rate-limit` seed shipped a test with two `prefer-const`
 * errors, and half its runs were lost to them.
 */
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const CORPUS = resolve(import.meta.dir, "../../../evals/corpus");
const CORE = resolve(import.meta.dir, "..");

/** `seed/path` for every file a seed's spec lists under `context:`. */
async function contextFiles(): Promise<string[]> {
  const out: string[] = [];

  for (const spec of new Bun.Glob("*/*.spec.md").scanSync(CORPUS)) {
    const seed = spec.split("/")[0] ?? "";
    const text = await readFile(join(CORPUS, spec), "utf8");

    for (const m of text.matchAll(/^\s*context:\s*(.+)$/gm)) {
      for (const file of (m[1] ?? "").split(",")) {
        const name = file.trim();

        if (/\.(?:ts|tsx)$/.test(name)) {
          out.push(join(seed, name));
        }
      }
    }
  }

  return [...new Set(out)].sort();
}

test("no seed ships a context file the gate's lint rejects", async () => {
  const files = await contextFiles();

  // The corpus has seeds, and they have context files: an empty list would
  // make this test pass while checking nothing.
  expect(files.length).toBeGreaterThan(10);
  expect(files).toContain("rate-limit/rate-limit.test.ts");

  const proc = Bun.spawn(
    [
      "bun",
      join(CORE, "node_modules/.bin/eslint"),
      "--no-config-lookup",
      "-c",
      join(CORE, "strict.eslint.config.mjs"),
      ...files,
    ],
    { cwd: CORPUS, stdout: "pipe", stderr: "pipe" }
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  expect(`${stdout}${stderr}`.trim()).toBe("");
  expect(code).toBe(0);
});
