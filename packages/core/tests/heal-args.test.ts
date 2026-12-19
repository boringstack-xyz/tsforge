/**
 * Tool-call arguments that are complete but not valid JSON are repaired when
 * the repair has only one reading; anything cut short is left alone.
 */
import { describe, expect, test } from "bun:test";
import { healArgsJson } from "../src/inference/heal-args";
import { parseArgsOrNull } from "../src/inference/wire";

describe("healArgsJson", () => {
  test("escapes raw newlines and tabs inside strings, not between tokens", () => {
    const raw = '{\n  "file": "a.ts",\n  "content": "line 1\nline\t2\n"\n}';
    const healed = healArgsJson(raw);

    expect(healed).not.toBeNull();
    expect(JSON.parse(healed ?? "")).toEqual({
      file: "a.ts",
      content: "line 1\nline\t2\n",
    });
  });

  test("leaves already-escaped sequences and escaped quotes alone", () => {
    const raw = '{"content":"say \\"hi\\"\\n"}';

    expect(healArgsJson(raw)).toBe(raw);
  });

  test("drops what follows the closed object", () => {
    expect(healArgsJson('{"a":{"b":[1,2]}}}')).toBe('{"a":{"b":[1,2]}}');
    expect(healArgsJson('{"a":1}\n</tool_call>')).toBe('{"a":1}');
  });

  test("a value that never closes is not healed", () => {
    expect(healArgsJson('{"file":"a.ts","content":"half a fi')).toBeNull();
    expect(healArgsJson('{"file":"a.ts","edits":[{"a":1}')).toBeNull();
  });
});

describe("parseArgsOrNull", () => {
  test("a complete call with raw newlines in its content is accepted", () => {
    expect(
      parseArgsOrNull(
        '{"file":"a.ts","content":"export const a = 1;\nexport const b = 2;\n"}'
      )
    ).toEqual({
      file: "a.ts",
      content: "export const a = 1;\nexport const b = 2;\n",
    });
  });

  test("a call with one brace too many is accepted", () => {
    expect(parseArgsOrNull('{"command":"ls"}}')).toEqual({ command: "ls" });
  });

  test("a truncated call is still reported as a failure", () => {
    expect(parseArgsOrNull('{"file":"a.ts","content":"half a fi')).toBeNull();
  });

  test("valid JSON is parsed exactly as before", () => {
    expect(parseArgsOrNull('{"a":"x\\ny"}')).toEqual({ a: "x\ny" });
  });
});
