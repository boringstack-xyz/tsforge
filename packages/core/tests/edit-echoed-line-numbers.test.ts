/**
 * `read` shows every line as `N:text`. A model that pastes those lines back as
 * an edit's `oldString` used to fail every time — the numbers are not in the
 * file. The matcher now drops them, but only as a last resort and only when
 * they are unmistakably line numbers.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdits, stripEchoedLineNumbers } from "../src/files/edit";
import { parseHashlineEdit } from "../src/files/hashline";
import { computeFileHash } from "../src/files/hashline-format";
import { doHashlineEdit } from "../src/loop/tools/edit-hashline";

describe("stripEchoedLineNumbers", () => {
  test("drops a consecutive run of N: prefixes", () => {
    expect(stripEchoedLineNumbers("7:const a = 1;\n8:\n9:  return a;")).toBe(
      "const a = 1;\n\n  return a;"
    );
  });

  test("accepts the N| spelling and a trailing newline", () => {
    expect(stripEchoedLineNumbers("12|a\n13|b\n")).toBe("a\nb\n");
  });

  test("leaves text alone when the numbers do not count up by one", () => {
    expect(stripEchoedLineNumbers("200: ok,\n404: missing,")).toBeNull();
    expect(stripEchoedLineNumbers("const a = 1;\n2:b")).toBeNull();
    expect(stripEchoedLineNumbers("plain text")).toBeNull();
  });
});

describe("edit with pasted read output", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsforge-echo-"));
    await writeFile(
      join(dir, "a.ts"),
      "export function f() {\n  const a = 1;\n  return a;\n}\n"
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("numbered oldString and newString both apply clean", async () => {
    const r = await applyEdits(dir, "a.ts", [
      {
        oldString: "2:  const a = 1;\n3:  return a;",
        newString: "2:  const a = 2;\n3:  return a;",
      },
    ]);

    expect(r.ok).toBe(true);
    expect(await readFile(join(dir, "a.ts"), "utf8")).toBe(
      "export function f() {\n  const a = 2;\n  return a;\n}\n"
    );
  });

  test("a numbered oldString with a plain newString keeps the newString as written", async () => {
    const r = await applyEdits(dir, "a.ts", [
      { oldString: "2:  const a = 1;", newString: "  const a = 3;" },
    ]);

    expect(r.ok).toBe(true);
    expect(await readFile(join(dir, "a.ts"), "utf8")).toContain(
      "  const a = 3;\n"
    );
  });

  test("text that really starts with a number still matches exactly", async () => {
    await writeFile(join(dir, "m.ts"), "const m = {\n  200: 'ok',\n};\n");

    const r = await applyEdits(dir, "m.ts", [
      { oldString: "  200: 'ok',", newString: "  201: 'created'," },
    ]);

    expect(r.ok).toBe(true);
    expect(await readFile(join(dir, "m.ts"), "utf8")).toContain(
      "201: 'created'"
    );
  });
});

describe("edit_lines payload with echoed line numbers", () => {
  test("a replace payload numbered from its own start line is un-numbered", () => {
    const parsed = parseHashlineEdit(
      "¶a.ts#1A2B3C4D\nreplace 5..6:\n+5:  const a = 1;\n+6:  return a;"
    );

    expect(parsed.errors).toEqual([]);
    expect(parsed.ops[0]?.lines).toEqual(["  const a = 1;", "  return a;"]);
  });

  test("numbers that do not start at the op's line are content, and stay", () => {
    const parsed = parseHashlineEdit(
      "¶a.ts#1A2B3C4D\nreplace 5..6:\n+200: 'ok',\n+201: 'made',"
    );

    expect(parsed.ops[0]?.lines).toEqual(["200: 'ok',", "201: 'made',"]);
  });

  test("an insert payload is never un-numbered", () => {
    const parsed = parseHashlineEdit(
      "¶a.ts#1A2B3C4D\ninsert before 5:\n+5: 'five',"
    );

    expect(parsed.ops[0]?.lines).toEqual(["5: 'five',"]);
  });
});

describe("a stale-hash rejection shows the current lines", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsforge-stale-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("the reply carries the live hash and the rows around the anchor, so the edit can be resent", async () => {
    const content = Array.from(
      { length: 40 },
      (_, i) => `const v${String(i + 1)} = ${String(i + 1)};`
    ).join("\n");

    await writeFile(join(dir, "a.ts"), content);

    const out = await doHashlineEdit(
      {
        file: "a.ts",
        hash: "DEADBEEF",
        input: "replace 20..20:\n+const v20 = 0;",
      },
      {
        cwd: dir,
        files: ["**/*"],
        task: "t",
        report: () => undefined,
        tsService: null,
      }
    );

    expect(out).toContain("REJECTED");
    expect(out).toContain(`#${computeFileHash(content)}`);
    expect(out).toContain("20:const v20 = 20;");
    expect(out).toContain("17:const v17 = 17;");
    expect(out).toContain("23:const v23 = 23;");
    // A window, not the file.
    expect(out).not.toContain("1:const v1 = 1;");
    expect(out).not.toContain("40:const v40 = 40;");
  });
});

describe("edit_lines payload written on the op's own line", () => {
  // Seen live (DeepSeek-V4.1-Flash, edit benchmark): `replace 308..308: +text`.
  // The text after the colon was dropped, the op became "replace with nothing",
  // the line was deleted, and the syntax guard reverted the edit.
  test("replace N..M: +text carries the text as its payload", () => {
    const parsed = parseHashlineEdit(
      "¶a.ts#1A2B3C4D\nreplace 5..5: +  if (res.exitCode !== 0) {"
    );

    expect(parsed.errors).toEqual([]);
    expect(parsed.ops[0]?.lines).toEqual(["  if (res.exitCode !== 0) {"]);
  });

  test("an inline payload without the + keeps its own leading spaces", () => {
    const parsed = parseHashlineEdit("¶a.ts#1A2B3C4D\nreplace 5:   return 1;");

    expect(parsed.ops[0]?.lines).toEqual(["  return 1;"]);
  });

  test("an inline payload is followed by ordinary + lines", () => {
    const parsed = parseHashlineEdit(
      "¶a.ts#1A2B3C4D\ninsert after 3: +const a = 1;\n+const b = 2;"
    );

    expect(parsed.ops[0]?.lines).toEqual(["const a = 1;", "const b = 2;"]);
  });

  test("a header with nothing after the colon has no payload", () => {
    const parsed = parseHashlineEdit("¶a.ts#1A2B3C4D\nreplace 5..6:\n+x");

    expect(parsed.ops[0]?.lines).toEqual(["x"]);
  });
});
