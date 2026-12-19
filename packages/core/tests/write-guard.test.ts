import { test, expect, describe } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionSnapshotStore } from "../src/files/hashline";
import { computeFileHash } from "../src/files/hashline-format";
import {
  appendReformatEcho,
  reformatEcho,
  resyncSnapshot,
} from "../src/loop/write-guard";

describe("reformatEcho (preventive ACI echo after format)", () => {
  test("no echo when the auto-format changed nothing", () => {
    const code = "export const x = 1;\n";

    expect(reformatEcho("a.ts", code, code)).toBe("");
  });

  test("no echo when the file is unreadable (current empty)", () => {
    expect(reformatEcho("a.ts", "whatever", "")).toBe("");
  });

  test("short re-read note when format diverged — no CURRENT dump", () => {
    const written = "export const x = 'a'\n"; // single quotes, no semicolon
    const current = 'export const x = "a";\n'; // prettier-normalized
    const out = reformatEcho("a.ts", written, current);

    expect(out).toContain("auto-formatted");
    expect(out).toContain("re-read");
    expect(out).not.toContain('export const x = "a";');
    expect(out).not.toContain("CURRENT content");
  });

  test("large reshaped files also get the short note", () => {
    const written = "x";
    const current = Array.from({ length: 201 }, (_, i) => `line${i}`).join(
      "\n"
    );
    const out = reformatEcho("big.ts", written, current);

    expect(out).toContain("re-read");
    expect(out).not.toContain("line5");
  });
});

describe("appendReformatEcho (dirty write-check still gets format hint)", () => {
  test("concatenates short echo onto write-check feedback when format diverged", () => {
    const feedback =
      "\n\n⚠ CHECK of this file found 1 issue(s) — fix them now (edit this file)";
    const written = "export const x = 'a'\n";
    const current = 'export const x = "a";\n';
    const out = appendReformatEcho(feedback, "a.ts", written, current);

    expect(out.startsWith(feedback)).toBe(true);
    expect(out).toContain("auto-formatted");
    expect(out).not.toContain('export const x = "a";');
  });

  test("leaves feedback unchanged when format did not diverge", () => {
    const feedback = "\n\n⚠ BLAST RADIUS — 1 file broken";
    const code = "export const x = 1;\n";

    expect(appendReformatEcho(feedback, "a.ts", code, code)).toBe(feedback);
  });
});

describe("the hash the model holds after an auto-format", () => {
  test("the reformat note carries the hash of what is now on disk", () => {
    const current = 'export const x = "a";\n';
    const out = reformatEcho("a.ts", "export const x = 'a'\n", current);

    expect(out).toContain(`#${computeFileHash(current)}`);
  });

  test("resyncSnapshot makes the on-disk content the store's head", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tsforge-resync-"));
    const store = new SessionSnapshotStore();

    store.record("a.ts", "export const x = 'a'\n");
    await writeFile(join(dir, "a.ts"), 'export const x = "a";\n');

    resyncSnapshot(store, dir, "a.ts");

    expect(store.head("a.ts")?.hash).toBe(
      computeFileHash('export const x = "a";\n')
    );

    // A file the model never read or hash-edited is not pulled into the store.
    await writeFile(join(dir, "b.ts"), "x\n");
    resyncSnapshot(store, dir, "b.ts");
    expect(store.head("b.ts")).toBeNull();

    await rm(dir, { recursive: true, force: true });
  });
});
