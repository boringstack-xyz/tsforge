import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { flags } from "../config/flags";

const OSC8_START = "\x1b]8;;";
const OSC8_END = "\x1b\\";

/**
 * `path.ts:12`. The path may not contain whitespace OR an escape byte: with a
 * bare `\S+` a path that followed a colour code swallowed the code into the
 * match, so the link's URL carried an escape sequence — which ends the link
 * marker early and prints the rest of it as text.
 */
const ESC_CHAR = String.fromCharCode(27);
// First alternative consumes a whole colour code so the path alternative can
// never start in the middle of one (`[38;2;82;82;91msrc/a.ts` is all
// non-space, and would otherwise be taken as the path).
const FILE_LINE = new RegExp(
  `${ESC_CHAR}\\[[0-9;]*m|([^\\s${ESC_CHAR}]+\\.(?:ts|tsx)):(\\d+)`,
  "gu"
);

/** Wrap `text` in an OSC 8 hyperlink pointing at `url`. */
export function osc8Link(text: string, url: string): string {
  return `${OSC8_START}${url}${OSC8_END}${text}${OSC8_START}${OSC8_END}`;
}

function fileLineUrl(file: string, line: string, cwd: string): string {
  const abs = resolve(cwd, file);

  return `${pathToFileURL(abs).href}:${line}`;
}

/** Wrap every `path.ts:12` in `text` in an OSC 8 `file://` link. Pure — the
 *  flag check lives in {@link linkifyFileLine}. */
export function linkFileLines(text: string, cwd: string): string {
  return text.replace(
    FILE_LINE,
    (match, file: string | undefined, line: string | undefined) => {
      if (file === undefined || line === undefined) {
        return match;
      }

      return osc8Link(match, fileLineUrl(file, line, cwd));
    }
  );
}

/** Replace `path.ts:12` segments with OSC 8 file:// links when enabled. */
export function linkifyFileLine(text: string, cwd: string): string {
  if (!flags.osc8Links()) {
    return text;
  }

  return linkFileLines(text, cwd);
}

/** Linkify file:line segments in a transcript/tool line. */
export function linkifyTranscriptLine(text: string, cwd: string): string {
  if (!flags.osc8Links()) {
    return text;
  }

  return linkifyFileLine(text, cwd);
}
