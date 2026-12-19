/**
 * `read` with a line range: the way to see part of a large file without
 * dropping to `sed`, which bypasses the hash snapshot `edit_lines` relies on.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toRead } from "../src/agent/tools";
import { computeFileHash } from "../src/files/hashline-format";
import type { IChatMessage } from "../src/inference";
import { pruneEphemeralToolResidue } from "../src/loop/context-hygiene";
import { readFile } from "../src/loop/tools/file-ops";
import type { IToolContext } from "../src/loop/tools/tool-context";

let dir = "";
const BIG = Array.from(
  { length: 2000 },
  (_, i) => `line ${String(i + 1)}`
).join("\n");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsforge-read-range-"));
  await writeFile(join(dir, "big.txt"), BIG);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function ctx(): IToolContext {
  return {
    cwd: dir,
    files: ["**/*"],
    task: "t",
    report: () => undefined,
    tsService: null,
  };
}

describe("toRead", () => {
  test("parses a range, tolerating numeric strings", () => {
    expect(toRead({ file: "a.ts", startLine: 10, endLine: "20" })).toEqual({
      file: "a.ts",
      startLine: 10,
      endLine: 20,
    });
  });

  test("ignores a range that is not a positive integer", () => {
    expect(toRead({ file: "a.ts", startLine: 0, endLine: "x" })).toEqual({
      file: "a.ts",
    });
  });
});

describe("read with a range", () => {
  test("returns just those lines, with their real numbers and the whole-file hash", async () => {
    const out = await readFile(
      { file: "big.txt", startLine: 1700, endLine: 1702 },
      ctx()
    );
    const lines = out.split("\n");

    expect(lines[0]).toContain(`#${computeFileHash(BIG)}`);
    expect(lines.slice(1, 4)).toEqual([
      "1700:line 1700",
      "1701:line 1701",
      "1702:line 1702",
    ]);
    expect(out).toContain("lines 1700-1702 of 2000");
    expect(out).not.toContain("line 1699");
    expect(out).not.toContain("line 1703");
  });

  test("an open-ended range runs to the end of the file", async () => {
    const out = await readFile({ file: "big.txt", startLine: 1999 }, ctx());

    expect(out).toContain("1999:line 1999\n2000:line 2000");
    expect(out).toContain("lines 1999-2000 of 2000");
  });

  test("a start past the end says so instead of returning nothing", async () => {
    const out = await readFile({ file: "big.txt", startLine: 5000 }, ctx());

    expect(out).toContain("has 2000 lines");
  });

  test("the truncation note points at read's own range, not sed", async () => {
    const out = await readFile({ file: "big.txt" }, ctx());

    expect(out).toContain("startLine: 1501");
    expect(out).not.toContain("sed -n");
  });
});

test("a ranged read does not supersede an earlier whole-file read", () => {
  const call = (id: string, args: Record<string, unknown>): IChatMessage => ({
    role: "assistant",
    content: "",
    toolCalls: [{ id, name: "read", arguments: args }],
  });
  const messages: IChatMessage[] = [
    call("1", { file: "a.ts" }),
    { role: "tool", content: "WHOLE", toolCallId: "1" },
    call("2", { file: "a.ts", startLine: 5, endLine: 9 }),
    { role: "tool", content: "PART", toolCallId: "2" },
    call("3", { file: "a.ts", startLine: 5, endLine: 9 }),
    { role: "tool", content: "PART AGAIN", toolCallId: "3" },
  ];

  pruneEphemeralToolResidue(messages);

  expect(messages[1]?.content).toBe("WHOLE");
  // The same range read twice: the older copy IS superseded.
  expect(messages[3]?.content).toContain("read-omitted");
  expect(messages[5]?.content).toBe("PART AGAIN");
});
