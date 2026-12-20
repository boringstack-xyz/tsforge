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

/** An invoke ends at its own closing tag — or at the end of the calls block,
 *  which the model sometimes writes without closing the invoke first. */
const INVOKE = new RegExp(
  `${OPEN}invoke\\s+name="([^"]+)"\\s*>([\\s\\S]*?)${CLOSE}(?:invoke|(?:function_)?calls)\\s*>`,
  "gu"
);
/**
 * One parameter: its opening tag, then its value up to the next closing marker
 * of ANY kind. The model does not always write `</｜DSML｜ parameter>`:
 * it closes one parameter with a tag that already names the next
 * (`</｜DSML｜ parameter name="startLine" …>`), and ends the last with a bare
 * `</｜DSML｜>`. So a tag with a leading slash also opens a parameter, and the
 * value stops at the next `</｜DSML｜` without consuming it.
 */
const PARAMETER = new RegExp(
  `</?${BAR}DSML${BAR}\\s*parameter\\s+name="([^"]+)"(?:\\s+string="(true|false)")?\\s*>([\\s\\S]*?)(?=</${BAR}DSML${BAR})`,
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

const CALLS_CLOSED = new RegExp(`${CLOSE}(?:function_)?calls\\s*>`, "u");

/** Longest closing tag, so a tag split across two chunks is still seen. */
const CLOSING_TAG_CHARS = 32;

/**
 * Where a leaked call block's closing tag ends in `content`, looking only at
 * the last `added` characters (plus enough before them to catch a tag split
 * across chunks); -1 when there is none.
 *
 * That tag is where the turn ends. The server did not recognise the call, so
 * it does not stop the model there, and the model — having "called a tool" —
 * writes the same block again, and again, until the repetition guard ends the
 * run as degenerated. Stopping the stream there turns a dead run into an
 * ordinary tool call. The tag is rarely the END of a chunk (the server packs
 * several tokens into one), so the caller cuts the content at the offset
 * returned here.
 */
export function leakedDsmlCallsEnd(content: string, added: number): number {
  if (!content.includes("DSML")) {
    return -1;
  }

  const from = Math.max(0, content.length - added - CLOSING_TAG_CHARS);
  const match = CALLS_CLOSED.exec(content.slice(from));

  return match === null ? -1 : from + match.index + match[0].length;
}
