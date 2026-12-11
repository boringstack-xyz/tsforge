/**
 * The suite's per-test deadline is 20 s, and it has to hold for EVERY file.
 *
 * Tests that run the real gate (ESLint + tsc) take 1–3 s idle and cross Bun's
 * 5 s default under load. The first fix put `setDefaultTimeout` in a preload
 * and was "proven" with one 7 s test file — but a preload's default only takes
 * effect for a single file of a multi-file run, so the suite kept its 5 s
 * limit almost everywhere. Measured with three 7 s files: preload 1/3 pass,
 * bunfig `timeout` 0/3, `--timeout 20000` 3/3.
 *
 * So the deadline lives on the `test` scripts. This pins it there: a script
 * edited back to a bare `bun test` silently restores the flaky limit.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord } from "../src/lib/guards";

const ROOT = join(import.meta.dir, "..", "..", "..");

async function testScript(packageJson: string): Promise<string> {
  const pkg: unknown = JSON.parse(await Bun.file(packageJson).text());
  const scripts = isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts : {};

  return typeof scripts.test === "string" ? scripts.test : "";
}

test("both `test` scripts pass the 20 s deadline on the command line", async () => {
  for (const file of [
    join(ROOT, "package.json"),
    join(ROOT, "packages", "core", "package.json"),
  ]) {
    const script = await testScript(file);

    expect(script.startsWith("bun test")).toBe(true);
    expect(script).toMatch(/--timeout 20000(\s|$)/u);
  }
});

test("nothing pretends to set it from a preload", async () => {
  const bunfig = await Bun.file(join(ROOT, "bunfig.toml")).text();

  expect(bunfig).not.toContain("test-timeout");
  expect(
    await Bun.file(join(import.meta.dir, "helpers", "test-timeout.ts")).exists()
  ).toBe(false);
});
