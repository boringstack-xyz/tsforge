import type { IToolCall } from "./inference.types";

/**
 * DeepSeek's native tool-call markup, left in the reply as text.
 *
 * DeepSeek writes a call as
 *
 *   <｜DSML｜ calls>
 *   <｜DSML｜ invoke name="read">
 *   <｜DSML｜ parameter name="file" string="true">coupons.ts</｜DSML｜ parameter>
 *   </｜DSML｜ invoke>
 *   </｜DSML｜ calls>
 *
 * and the model server is meant to turn that into structured `tool_calls`.
 * Sometimes it does not: the markup arrives in `content` and `tool_calls` is
 * empty. Recorded on a local DeepSeek-V4.1-Flash server, 7 of 24 build runs
 * had at least one such reply — each a turn in which the model did call a
 * tool and the loop saw none, so it was told "you called no tool" and had to
 * do it again.
 *
 * `string="true"` marks a value that is the text itself; `string="false"`
 * marks JSON (a list of edits, a number, a flag).
 */

/** The bar is U+FF5C in what the model emits; an ASCII `|` is accepted too. */
const BAR = "[｜|]";
const OPEN = `<${BAR}DSML${BAR}\\s*`;
const CLOSE = `</${BAR}DSML${BAR}\\s*`;

const INVOKE = new RegExp(
  `${OPEN}invoke\\s+name="([^"]+)"\\s*>([\\s\\S]*?)${CLOSE}invoke\\s*>`,
  "gu"
);
const PARAMETER = new RegExp(
  `${OPEN}parameter\\s+name="([^"]+)"(?:\\s+string="(true|false)")?\\s*>([\\s\\S]*?)${CLOSE}parameter\\s*>`,
  "gu"
);

/** A `string="false"` value is JSON; if it does not parse it is kept as text
 *  rather than dropped, so the tool's own argument repair can still see it. */
function valueOf(raw: string, isString: boolean): unknown {
  if (isString) {
    return raw;
  }

  try {
    const parsed: unknown = JSON.parse(raw);

    return parsed;
  } catch {
    return raw;
  }
}

/**
 * The tool calls written as DSML markup in `content`, for KNOWN tools only —
 * prose that merely mentions the markup, or a call to a tool that does not
 * exist, yields nothing. Only an invoke block that was CLOSED counts: an
 * unclosed one was cut off mid-generation and its arguments are incomplete.
 */
export function salvageDsmlCalls(
  content: string,
  knownTools: ReadonlySet<string>
): IToolCall[] {
  if (!content.includes("DSML")) {
    return [];
  }

  const calls: IToolCall[] = [];

  for (const invoke of content.matchAll(INVOKE)) {
    const [, name = "", body = ""] = invoke;

    if (!knownTools.has(name)) {
      continue;
    }

    const args: Record<string, unknown> = {};

    for (const parameter of body.matchAll(PARAMETER)) {
      const [, key = "", kind, raw = ""] = parameter;

      args[key] = valueOf(raw, kind !== "false");
    }

    calls.push({ name, arguments: args });
  }

  return calls;
}

const CALLS_CLOSED = new RegExp(`${CLOSE}(?:function_)?calls\\s*>\\s*$`, "u");

/** How much of the tail to look at: the closing tag is short. */
const TAIL_CHARS = 48;

/**
 * True when `content` ends with the closing tag of a leaked call block.
 *
 * That tag is where the turn ends. The server did not recognise the call, so
 * it does not stop the model there, and the model — having "called a tool" —
 * writes the same block again, and again, until the repetition guard ends the
 * run as degenerated. Stopping the stream at the first closed block turns a
 * dead run into an ordinary tool call.
 */
export function closesLeakedDsmlCalls(content: string): boolean {
  return (
    content.includes("DSML") && CALLS_CLOSED.test(content.slice(-TAIL_CHARS))
  );
}
