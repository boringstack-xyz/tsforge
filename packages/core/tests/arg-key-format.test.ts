/**
 * GLM's tool-call markup, when the model server fails to parse it.
 *
 * The fixture is three replies recorded from a live server (TensorFold serving
 * GLM-5.3-Flash) during one eval run: two where the whole call was left in the
 * reply text with no structured call, one where the call's first argument
 * swallowed the markup. Each used to cost the model a turn, or a file.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { salvageToolCalls } from "../src/inference";
import { streamResponse } from "../src/inference/stream";
import { parseResponse } from "../src/inference/wire";
import {
  repairArgKeyBleed,
  salvageArgKeyCalls,
} from "../src/inference/arg-key-format";
import { isRecord } from "../src/lib/guards";

const raw: unknown = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "glm-tool-calls.json"), "utf8")
);

function text(key: string): string {
  const value = isRecord(raw) ? raw[key] : undefined;

  return typeof value === "string" ? value : "";
}

function bleedArgs(): Record<string, unknown>[] {
  const value = isRecord(raw) ? raw.bleedArgs : undefined;

  return Array.isArray(value) ? value.filter(isRecord) : [];
}

const TOOLS = new Set(["read", "create", "edit", "run"]);

describe("a call left in the reply text", () => {
  test("the recorded `read`: one call, its file", () => {
    expect(text("leakedRead")).toContain("<tool_call>read<arg_key>");
    expect(salvageToolCalls(text("leakedRead"))).toEqual([
      { name: "read", arguments: { file: "parser.test.ts" } },
    ]);
  });

  test("the recorded `create`: the whole file body survives, verbatim", () => {
    const [call] = salvageToolCalls(text("leakedCreate"));
    const content = call?.arguments.content;

    expect(call?.name).toBe("create");
    expect(call?.arguments.file).toBe("lexer.ts");
    expect(typeof content).toBe("string");
    // 5 KB of TypeScript, starting and ending where the model wrote it.
    expect(
      String(content).startsWith(
        "/**\n * Tokenizer for the mini query language."
      )
    ).toBe(true);
    expect(String(content).trimEnd().endsWith("}")).toBe(true);
    expect(String(content).length).toBeGreaterThan(4000);
    expect(String(content)).not.toContain("<arg_");
  });

  test("structured arguments are parsed; text arguments never are", () => {
    const content =
      "<tool_call>edit<arg_key>file</arg_key><arg_value>a.ts</arg_value>" +
      '<arg_key>edits</arg_key><arg_value>[{"oldString":"x","newString":"y"}]</arg_value></tool_call>' +
      "<tool_call>create<arg_key>file</arg_key><arg_value>data.json</arg_value>" +
      '<arg_key>content</arg_key><arg_value>{"a":1}</arg_value></tool_call>';

    expect(salvageArgKeyCalls(content, TOOLS)).toEqual([
      {
        name: "edit",
        arguments: {
          file: "a.ts",
          edits: [{ oldString: "x", newString: "y" }],
        },
      },
      // A JSON FILE is still a string: it is the file's content.
      { name: "create", arguments: { file: "data.json", content: '{"a":1}' } },
    ]);
  });

  test("a value that only looks like JSON stays the string it is", () => {
    const content =
      "<tool_call>run<arg_key>command</arg_key><arg_value>[ -f a.ts ] && echo yes</arg_value></tool_call>" +
      "<tool_call>read<arg_key>file</arg_key><arg_value>[slug].ts</arg_value></tool_call>";

    expect(salvageArgKeyCalls(content, TOOLS)).toEqual([
      { name: "run", arguments: { command: "[ -f a.ts ] && echo yes" } },
      { name: "read", arguments: { file: "[slug].ts" } },
    ]);
  });

  test("a quoted value keeps its quotes — it is text, not a JSON string", () => {
    expect(
      salvageArgKeyCalls(
        '<tool_call>read<arg_key>file</arg_key><arg_value>"exact phrase"</arg_value></tool_call>',
        TOOLS
      )
    ).toEqual([{ name: "read", arguments: { file: '"exact phrase"' } }]);
  });

  test("only tools the harness offers; prose about the tags is not a call", () => {
    expect(
      salvageArgKeyCalls(
        "<tool_call>launch_missiles<arg_key>x</arg_key><arg_value>1</arg_value></tool_call>",
        TOOLS
      )
    ).toEqual([]);
    expect(
      salvageArgKeyCalls("GLM wraps calls in <arg_key> tags.", TOOLS)
    ).toEqual([]);
  });

  test("a call cut off before its closing tag still counts", () => {
    expect(
      salvageArgKeyCalls(
        "<tool_call>read<arg_key>file</arg_key><arg_value>a.ts</arg_value>",
        TOOLS
      )
    ).toEqual([{ name: "read", arguments: { file: "a.ts" } }]);
  });
});

describe("an argument that swallowed the markup", () => {
  test("the recorded calls: `file` is cut back to the file, `edits` untouched", () => {
    const [first, second] = bleedArgs();

    expect(first?.file).toBe("file</arg_key><arg_value>lexer.ts");

    const a = repairArgKeyBleed(first ?? {});
    const b = repairArgKeyBleed(second ?? {});

    expect(a.file).toBe("lexer.ts");
    expect(b.file).toBe("parser.ts");
    expect(a.edits).toEqual(first?.edits);
  });

  test("clean arguments come back as the same object", () => {
    const args = { file: "a.ts", content: "const x = '<arg_value>';" };

    expect(repairArgKeyBleed(args)).toBe(args);
  });
});

// ── through the real response paths ──────────────────────────────────────

function sse(deltas: readonly unknown[], finish: string): Response {
  const lines = [
    ...deltas.map((delta) => ({ choices: [{ index: 0, delta }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`);
  const enc = new TextEncoder();

  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const line of [...lines, "data: [DONE]\n\n"]) {
          controller.enqueue(enc.encode(line));
        }

        controller.close();
      },
    }),
    { status: 200 }
  );
}

describe("a streamed reply", () => {
  test("the leaked call is run, not lost: finish `stop`, no structured call", async () => {
    // Fed in pieces, as it arrives.
    const leaked = text("leakedRead");
    const half = Math.floor(leaked.length / 2);
    const res = await streamResponse(
      sse(
        [{ content: leaked.slice(0, half) }, { content: leaked.slice(half) }],
        "stop"
      ),
      () => {}
    );

    expect(res.toolCalls).toEqual([
      { name: "read", arguments: { file: "parser.test.ts" } },
    ]);
    expect(res.salvaged).toBe(1);
  });

  test("a structured call with a bled argument is repaired before it runs", async () => {
    const [first] = bleedArgs();
    const res = await streamResponse(
      sse(
        [
          {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "edit", arguments: JSON.stringify(first) },
              },
            ],
          },
        ],
        "tool_calls"
      ),
      () => {}
    );

    expect(res.toolCalls[0]?.name).toBe("edit");
    expect(res.toolCalls[0]?.arguments.file).toBe("lexer.ts");
    expect(res.toolCalls[0]?.arguments.edits).toEqual(first?.edits);
  });
});

describe("a non-streamed reply", () => {
  test("the same two repairs apply", () => {
    const [first] = bleedArgs();
    const bled = parseResponse({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "edit", arguments: JSON.stringify(first) },
              },
            ],
          },
        },
      ],
    });
    const leaked = parseResponse({
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: text("leakedRead") },
        },
      ],
    });

    expect(bled.toolCalls[0]?.arguments.file).toBe("lexer.ts");
    expect(leaked.toolCalls).toEqual([
      { name: "read", arguments: { file: "parser.test.ts" } },
    ]);
  });
});
