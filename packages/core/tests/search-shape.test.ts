/**
 * Search results shaped for a model: fair per file, long lines windowed around
 * the match, and every cut said out loud.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doSearch } from "../src/loop/tools/lsp-ops";
import {
  SEARCH_LINE_CHARS,
  SEARCH_PER_FILE,
  shapeSearchOutput,
  windowLine,
} from "../src/loop/tools/search-shape";

describe("windowLine", () => {
  test("a short line is untouched", () => {
    expect(windowLine("const a = 1;", 7)).toBe("const a = 1;");
  });

  test("a long line keeps the match in view and marks both cuts", () => {
    const text = `${"a".repeat(3000)}NEEDLE${"b".repeat(3000)}`;
    const out = windowLine(text, 3001);

    expect(out).toContain("NEEDLE");
    expect(out.startsWith("…")).toBe(true);
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(SEARCH_LINE_CHARS + 2);
  });
});

describe("shapeSearchOutput", () => {
  test("groups by file, relative to the workspace", () => {
    const raw = [
      "/w/src/a.ts:3:7:const x = 1;",
      "/w/src/a.ts:9:1:x += 1;",
    ].join("\n");

    expect(shapeSearchOutput(raw, "/w", 4000)).toBe(
      "src/a.ts\n  3: const x = 1;\n  9: x += 1;"
    );
  });

  test("one noisy file cannot crowd out the others, and says what it hid", () => {
    const noisy = Array.from(
      { length: 40 },
      (_, i) => `/w/noisy.ts:${String(i + 1)}:1:hit`
    );
    const raw = [...noisy, "/w/quiet.ts:5:1:hit"].join("\n");
    const out = shapeSearchOutput(raw, "/w", 4000);

    expect(out).toContain("quiet.ts\n  5: hit");
    expect(out).toContain(
      `… ${String(40 - SEARCH_PER_FILE)} more match(es) in this file`
    );
    expect(out).toContain(
      `[showing ${String(SEARCH_PER_FILE + 1)} of 41 matches`
    );
  });

  test("over budget, whole files are dropped and counted", () => {
    const raw = Array.from(
      { length: 30 },
      (_, i) => `/w/f${String(i)}.ts:1:1:${"x".repeat(100)}`
    ).join("\n");
    const out = shapeSearchOutput(raw, "/w", 600);

    expect(out.length).toBeLessThan(900);
    expect(out).toMatch(/\[showing \d+ of 30 matches, \d+ of 30 files/);
  });

  test("no match lines gives an empty string", () => {
    expect(shapeSearchOutput("", "/w", 4000)).toBe("");
  });
});

test("the search tool returns shaped output: a minified line does not eat the budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-search-"));

  await writeFile(
    join(dir, "min.js"),
    `${"a".repeat(20_000)}NEEDLE${"b".repeat(20_000)}\n`
  );
  await writeFile(join(dir, "real.ts"), "export const NEEDLE = 1;\n");

  const out = await doSearch(
    { pattern: "NEEDLE" },
    {
      cwd: dir,
      files: ["**/*"],
      task: "t",
      report: () => undefined,
      tsService: null,
    }
  );

  await rm(dir, { recursive: true, force: true });

  expect(out).toContain("real.ts\n  1: export const NEEDLE = 1;");
  expect(out).toContain("min.js");
  expect(out.length).toBeLessThan(800);
});
