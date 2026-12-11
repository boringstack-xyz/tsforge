import type { IToolCall } from "./inference.types";

/**
 * GLM's native tool-call markup, and what goes wrong with it.
 *
 * GLM writes a call as
 *
 *   <tool_call>NAME<arg_key>K</arg_key><arg_value>V</arg_value>…</tool_call>
 *
 * and the model server is meant to turn that into structured `tool_calls`.
 * Recorded from a live server (TensorFold serving GLM-5.3-Flash), 3 of 81
 * replies came back wrong, in two ways:
 *
 *  1. LEAKED: the whole call is left in `content`, `tool_calls` is empty and
 *     the reply finishes with `stop`. The loop saw a turn with no tool call —
 *     a `create` carrying a whole file was silently dropped.
 *  2. BLED: the call is structured, but its first key swallowed the markup:
 *     `"file": "file</arg_key><arg_value>lexer.ts"`. The tool ran against a
 *     file literally named that, and the model spent a turn noticing.
 *
 * Neither is the model's mistake, so neither should cost it a turn.
 */

const CALL =
  /<tool_call>\s*([A-Za-z0-9_-]+)\s*((?:<arg_key>[\s\S]*?<\/arg_key>\s*<arg_value>[\s\S]*?<\/arg_value>\s*)*)(?:<\/tool_call>|$)/gu;
const PAIR =
  /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gu;

/** Arguments that carry text verbatim — a file body or an anchor may itself be
 *  JSON, and must stay a string. */
const VERBATIM_KEYS: ReadonlySet<string> = new Set([
  "content",
  "oldString",
  "newString",
  "command",
]);

/** A structured argument (`edits`, `items`, a flag, a count) arrives as JSON
 *  text; anything else, and anything that does not parse, is the string. */
function valueOf(key: string, raw: string): unknown {
  if (VERBATIM_KEYS.has(key)) {
    return raw;
  }

  const text = raw.trim();

  if (!/^(?:[[{]|-?\d|true$|false$|null$)/u.test(text)) {
    return raw;
  }

  try {
    const parsed: unknown = JSON.parse(text);

    return parsed;
  } catch {
    return raw;
  }
}

/**
 * Tool calls left in `content` in GLM's markup. Only `known` tool names are
 * accepted, so prose that merely mentions the tags cannot become a call.
 */
export function salvageArgKeyCalls(
  content: string,
  known: ReadonlySet<string>
): IToolCall[] {
  if (!content.includes("<tool_call>")) {
    return [];
  }

  const calls: IToolCall[] = [];

  for (const match of content.matchAll(CALL)) {
    const name = match[1] ?? "";

    if (!known.has(name)) {
      continue;
    }

    const args: Record<string, unknown> = {};

    for (const pair of (match[2] ?? "").matchAll(PAIR)) {
      const key = (pair[1] ?? "").trim();

      if (key.length > 0) {
        args[key] = valueOf(key, pair[2] ?? "");
      }
    }

    calls.push({ name, arguments: args });
  }

  return calls;
}

const BLEED = /^[\s\S]*<\/arg_key>\s*<arg_value>/u;

/**
 * Undo the BLED form: a string argument that begins with its own key and the
 * markup that should have separated them (`file</arg_key><arg_value>lexer.ts`)
 * is cut back to the value. Arguments without the markup are returned as they
 * are (the same object when nothing changed).
 */
export function repairArgKeyBleed(
  args: Record<string, unknown>
): Record<string, unknown> {
  let repaired: Record<string, unknown> | null = null;

  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string" || !BLEED.test(value)) {
      continue;
    }

    repaired ??= { ...args };
    repaired[key] = value.replace(BLEED, "").replace(/<\/arg_value>\s*$/u, "");
  }

  return repaired ?? args;
}
