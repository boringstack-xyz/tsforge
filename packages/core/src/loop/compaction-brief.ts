import { TOOL_NAME } from "../agent/agent.constants";
import type { IChatMessage } from "../inference";

/**
 * What a compaction summary carries besides the model's prose.
 *
 * Two things a summarizer cannot be trusted with:
 *
 *  - The PREVIOUS summary. It used to ride into the next compaction as one more
 *    user message, clipped to the per-message cap like any other — so the
 *    second compaction silently threw away most of the first. It is now lifted
 *    out and handed to the summarizer whole, as its own block to update.
 *  - The list of files touched. A model asked to remember forty paths drops
 *    some; the tool calls already say exactly which files were read and which
 *    were changed, so the list is built from them and appended verbatim.
 */

/** First line of the summary message a compaction leaves behind. */
export const SUMMARY_MARKER = "[Summary of the earlier conversation]";

/** Heads the model-free file list at the end of a summary message. */
export const FILES_MARKER = "[Files touched before this point]";

const CHANGED_PREFIX = "Changed: ";
const READ_PREFIX = "Read: ";

/** Paths kept per list. The newest win: they are the ones still in play. */
export const MAX_LISTED_FILES = 60;

const CHANGING_TOOLS: ReadonlySet<string> = new Set<string>([
  TOOL_NAME.edit,
  TOOL_NAME.editLines,
  TOOL_NAME.create,
  TOOL_NAME.deleteFile,
  TOOL_NAME.moveFile,
  TOOL_NAME.renameSymbol,
  TOOL_NAME.organizeImports,
]);

export interface IFileOperations {
  /** Created, edited, moved or deleted — oldest first, each path once. */
  readonly changed: readonly string[];
  /** Read and never changed — oldest first, each path once. */
  readonly read: readonly string[];
}

export interface IPriorSummary {
  /** The previous compaction's prose, without marker or file list. */
  readonly previous?: string;
  /** The previous compaction's file list. */
  readonly files: IFileOperations;
  /** Everything in the older region that is not the previous summary. */
  readonly rest: readonly IChatMessage[];
}

const NO_FILES: IFileOperations = { changed: [], read: [] };

/** `xs` with later duplicates dropped, then cut to the newest `max`. */
function newestUnique(xs: readonly string[], max: number): string[] {
  const seen = new Set<string>();

  // Walk newest-first so a path touched again counts at its LATEST position.
  for (const x of [...xs].reverse()) {
    seen.add(x);
  }

  return [...seen].slice(0, max).reverse();
}

function fileArgument(args: Readonly<Record<string, unknown>>): string | null {
  const value = args.file ?? args.path;

  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The files the tool calls in `messages` read and changed. */
export function fileOperations(
  messages: readonly IChatMessage[]
): IFileOperations {
  const changed: string[] = [];
  const read: string[] = [];

  for (const m of messages) {
    for (const tc of m.toolCalls ?? []) {
      const file = fileArgument(tc.arguments);

      if (file === null) {
        continue;
      }

      if (CHANGING_TOOLS.has(tc.name)) {
        changed.push(file);
      } else if (tc.name === TOOL_NAME.read) {
        read.push(file);
      }
    }
  }

  return normalizeFileOperations({ changed, read });
}

/** Dedupe, cap, and keep a changed file out of the read list. */
function normalizeFileOperations(ops: IFileOperations): IFileOperations {
  const changed = newestUnique(ops.changed, MAX_LISTED_FILES);
  const everChanged = new Set(ops.changed);

  return {
    changed,
    read: newestUnique(
      ops.read.filter((f) => !everChanged.has(f)),
      MAX_LISTED_FILES
    ),
  };
}

/** `earlier` then `later`, as one list. */
export function mergeFileOperations(
  earlier: IFileOperations,
  later: IFileOperations
): IFileOperations {
  return normalizeFileOperations({
    changed: [...earlier.changed, ...later.changed],
    read: [...earlier.read, ...later.read],
  });
}

function listLine(prefix: string, files: readonly string[]): string[] {
  return files.length === 0 ? [] : [`${prefix}${files.join(", ")}`];
}

/** The summary message body: marker, prose, then the file list (if any). */
export function composeSummary(brief: string, files: IFileOperations): string {
  const lines = [
    ...listLine(CHANGED_PREFIX, files.changed),
    ...listLine(READ_PREFIX, files.read),
  ];
  const tail = lines.length === 0 ? [] : ["", FILES_MARKER, ...lines];

  return [SUMMARY_MARKER, brief.trim(), ...tail].join("\n");
}

function parseList(lines: readonly string[], prefix: string): string[] {
  const line = lines.find((l) => l.startsWith(prefix));

  return line === undefined
    ? []
    : line
        .slice(prefix.length)
        .split(", ")
        .filter((f) => f.length > 0);
}

/** Undo {@link composeSummary}: the prose and the file list it carried. */
function parseSummary(content: string): {
  previous: string;
  files: IFileOperations;
} {
  const body = content.slice(SUMMARY_MARKER.length).replace(/^\n/, "");
  const at = body.lastIndexOf(`\n${FILES_MARKER}\n`);

  if (at === -1) {
    return { previous: body.trim(), files: NO_FILES };
  }

  const lines = body.slice(at + FILES_MARKER.length + 2).split("\n");

  return {
    previous: body.slice(0, at).trim(),
    files: {
      changed: parseList(lines, CHANGED_PREFIX),
      read: parseList(lines, READ_PREFIX),
    },
  };
}

/** Lift the previous compaction's summary out of the region being summarized.
 *  The LAST one wins — there is normally exactly one, at the very start. */
export function splitPriorSummary(
  older: readonly IChatMessage[]
): IPriorSummary {
  const isSummary = (m: IChatMessage): boolean =>
    m.role === "user" && m.content.startsWith(SUMMARY_MARKER);
  const last = [...older].reverse().find(isSummary);

  if (last === undefined) {
    return { files: NO_FILES, rest: older };
  }

  return {
    ...parseSummary(last.content),
    rest: older.filter((m) => !isSummary(m)),
  };
}
