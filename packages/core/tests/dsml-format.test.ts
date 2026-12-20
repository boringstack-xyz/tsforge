/**
 * DeepSeek tool calls that arrive as DSML text in `content` are recovered —
 * the model did call a tool, so it should not lose the turn.
 */
import { describe, expect, test } from "bun:test";
import {
  leakedDsmlCallsEnd,
  salvageDsmlCalls,
} from "../src/inference/dsml-format";
import { streamResponse } from "../src/inference/stream";
import { salvageToolCalls } from "../src/inference/wire";

const B = "\uff5c";
const KNOWN = new Set(["read", "edit", "create", "run"]);

/** As recorded from a local DeepSeek-V4.1-Flash server. */
const READ = [
  `<${B}DSML${B} calls>`,
  `<${B}DSML${B} invoke name="read">`,
  `<${B}DSML${B} parameter name="file" string="true">coupons.ts</${B}DSML${B} parameter>`,
  `</${B}DSML${B} invoke>`,
  `</${B}DSML${B} calls>`,
].join("\n");

describe("salvageDsmlCalls", () => {
  test("a recorded read call", () => {
    expect(salvageDsmlCalls(READ, KNOWN)).toEqual([
      { name: "read", arguments: { file: "coupons.ts" } },
    ]);
  });

  test("string=false is JSON; string=true stays text even when it looks like JSON", () => {
    const content = [
      `Diagnosis: the test is locked.`,
      ``,
      `<${B}DSML${B} calls>`,
      `<${B}DSML${B} invoke name="edit">`,
      `<${B}DSML${B} parameter name="file" string="true">rate-limit.ts</${B}DSML${B} parameter>`,
      `<${B}DSML${B} parameter name="edits" string="false">[{"oldString": "a", "newString": "b\\nc"}]</${B}DSML${B} parameter>`,
      `</${B}DSML${B} invoke>`,
      `<${B}DSML${B} invoke name="create">`,
      `<${B}DSML${B} parameter name="file" string="true">data.json</${B}DSML${B} parameter>`,
      `<${B}DSML${B} parameter name="content" string="true">{"a": 1}`,
      `</${B}DSML${B} parameter>`,
      `</${B}DSML${B} invoke>`,
      `</${B}DSML${B} calls>`,
    ].join("\n");

    expect(salvageDsmlCalls(content, KNOWN)).toEqual([
      {
        name: "edit",
        arguments: {
          file: "rate-limit.ts",
          edits: [{ oldString: "a", newString: "b\nc" }],
        },
      },
      {
        name: "create",
        arguments: { file: "data.json", content: '{"a": 1}\n' },
      },
    ]);
  });

  test("an ASCII bar is accepted", () => {
    expect(
      salvageDsmlCalls(
        `<|DSML|invoke name="run"><|DSML|parameter name="command" string="true">ls</|DSML|parameter></|DSML|invoke>`,
        KNOWN
      )
    ).toEqual([{ name: "run", arguments: { command: "ls" } }]);
  });

  test("an unknown tool, or an invoke that was cut off, yields nothing", () => {
    expect(
      salvageDsmlCalls(READ.replace('name="read"', 'name="launch"'), KNOWN)
    ).toEqual([]);
    expect(
      salvageDsmlCalls(
        `<${B}DSML${B} invoke name="create">\n<${B}DSML${B} parameter name="file" string="true">a.ts</${B}DSML${B} parameter>\n<${B}DSML${B} parameter name="content" string="true">half a fi`,
        KNOWN
      )
    ).toEqual([]);
  });

  // Seen live: the model closed the block but skipped `</invoke>`.
  test("an invoke closed only by the end of the calls block is still a call", () => {
    const content = [
      `<${B}DSML${B} calls>`,
      `<${B}DSML${B} invoke name="run">`,
      `<${B}DSML${B} parameter name="command" string="true">bun test</${B}DSML${B} parameter>`,
      `</${B}DSML${B} calls>`,
    ].join("\n");

    expect(salvageDsmlCalls(content, KNOWN)).toEqual([
      { name: "run", arguments: { command: "bun test" } },
    ]);
  });

  // Recorded: the closing tag of one parameter doubles as the opening of the
  // next, and the last one is closed by a bare `</｜DSML｜>`. Parsed strictly,
  // these calls were recovered with NO arguments, rejected, and repeated until
  // the run was stopped.
  test("a closing tag that carries the next parameter is read as both", () => {
    const content = [
      `<${B}DSML${B} calls>`,
      `<${B}DSML${B} invoke name="read">`,
      `<${B}DSML${B} parameter name="file" string="true">patch.ts</${B}DSML${B} parameter name="startLine" string="false">137</${B}DSML${B} parameter name="endLine" string="false">215</${B}DSML${B}>`,
      `</${B}DSML${B} calls>`,
    ].join("\n");

    expect(salvageDsmlCalls(content, KNOWN)).toEqual([
      {
        name: "read",
        arguments: { file: "patch.ts", startLine: 137, endLine: 215 },
      },
    ]);
  });

  test("a parameter closed by a bare closing marker keeps its value", () => {
    const content = [
      `<${B}DSML${B} calls>`,
      `<${B}DSML${B} invoke name="run">`,
      `<${B}DSML${B} parameter name="command" string="true">sed -n '137,215p' patch.ts</${B}DSML${B}>`,
      `</${B}DSML${B} calls>`,
    ].join("\n");

    expect(salvageDsmlCalls(content, KNOWN)).toEqual([
      { name: "run", arguments: { command: "sed -n '137,215p' patch.ts" } },
    ]);
  });

  test("prose that only mentions DSML yields nothing", () => {
    expect(
      salvageDsmlCalls("DeepSeek uses DSML for tool calls.", KNOWN)
    ).toEqual([]);
  });
});

test("the response salvage picks DSML calls up", () => {
  expect(salvageToolCalls(READ)).toEqual([
    { name: "read", arguments: { file: "coupons.ts" } },
  ]);
});

describe("a leaked call block ends the turn", () => {
  const delta = (text: string): string =>
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n`;

  function sse(chunks: string[]): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();

        for (const c of chunks) {
          controller.enqueue(enc.encode(c));
        }

        controller.close();
      },
    });

    return new Response(stream, { status: 200 });
  }

  test("leakedDsmlCallsEnd finds where the closing tag ends, within the new text", () => {
    expect(leakedDsmlCallsEnd(READ, READ.length)).toBe(READ.length);
    expect(leakedDsmlCallsEnd(`${READ}\nmore`, 5)).toBe(READ.length);
    expect(leakedDsmlCallsEnd(READ.slice(0, -8), 20)).toBe(-1);
    expect(leakedDsmlCallsEnd("plain prose about DSML calls>", 29)).toBe(-1);
  });

  // Seen live: the server did not recognise the call, so it never stopped the
  // model — which wrote the same block again and again until the repetition
  // guard killed the run as "degenerated". Four of four `query` runs ended so.
  test("the stream stops at the first closed block: one call, not a repetition loop", async () => {
    const res = await streamResponse(
      sse([
        delta("Let me read it.\n\n"),
        ...READ.split("\n").map((line) => delta(`${line}\n`)),
        // What the model went on to write, were it not stopped.
        ...Array.from({ length: 40 }, () => delta(`${READ}\n`)),
      ]),
      () => undefined
    );

    expect(res.toolCalls).toEqual([
      { name: "read", arguments: { file: "coupons.ts" } },
    ]);
    expect(res.degenerated).toBeUndefined();
    expect(res.content.split("invoke name=").length - 1).toBe(1);
  });

  // The server packs several tokens into one chunk, so the closing tag often
  // arrives with the start of the NEXT block already attached to it.
  test("the stop still fires when the closing tag is not the end of the chunk", async () => {
    const res = await streamResponse(
      sse([
        delta(
          `${READ}\n\n<${B}DSML${B} calls>\n<${B}DSML${B} invoke name="read">`
        ),
        ...Array.from({ length: 40 }, () => delta(`${READ}\n`)),
      ]),
      () => undefined
    );

    expect(res.toolCalls).toEqual([
      { name: "read", arguments: { file: "coupons.ts" } },
    ]);
    expect(res.degenerated).toBeUndefined();
    // Nothing after the FIRST closing tag is kept — not the second block
    // that had already started in the same chunk.
    expect(res.content.endsWith(`</${B}DSML${B} calls>`)).toBe(true);
    expect(res.content.split("invoke name=").length - 1).toBe(1);
  });
});
