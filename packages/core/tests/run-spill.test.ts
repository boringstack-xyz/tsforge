/**
 * A `run` whose output is cut for the model keeps the whole thing on disk and
 * says where — so the detail that was cut is one `read` away, not gone.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPILL_DIR } from "../src/loop/context-hygiene";
import { runShell } from "../src/loop/tools/file-ops";
import type { IToolContext } from "../src/loop/tools/tool-context";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsforge-run-spill-"));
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

test("cut output is saved whole and the result names the file", async () => {
  // Distinct lines, far over the output cap, with a marker in the middle that
  // head-and-tail truncation drops.
  const out = await runShell(
    {
      command:
        "for i in $(seq 1 400); do echo \"row $i $(printf 'x%.0s' $(seq 1 40))\"; done; echo MIDDLE-MARKER; for i in $(seq 401 800); do echo \"row $i $(printf 'y%.0s' $(seq 1 40))\"; done",
    },
    ctx()
  );
  const match = /full output \(\d+ chars\) saved to (\S+)/.exec(out);

  expect(match).not.toBeNull();

  const rel = match?.[1] ?? "";

  expect(rel.startsWith(SPILL_DIR)).toBe(true);
  expect(out).not.toContain("MIDDLE-MARKER");
  expect(await readFile(join(dir, rel), "utf8")).toContain("MIDDLE-MARKER");
});

test("short output is not spilled", async () => {
  const out = await runShell({ command: "echo hello" }, ctx());

  expect(out).toContain("hello");
  expect(out).not.toContain("saved to");
});
