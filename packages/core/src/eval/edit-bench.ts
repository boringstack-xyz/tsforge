import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import type { IGate } from "../gate/gate-runner";
import type { EditTools, IProvider } from "../inference";
import { runTask } from "../loop";
import { META_RULES } from "../meta-rules";
import type { IValidateResult } from "../validate";

/**
 * A controlled benchmark for the EDIT TOOLS themselves.
 *
 * Sweep runs measure a whole build, so an edit tool's own success rate is
 * buried under task difficulty, gate noise and model variance. Here each task
 * is one mechanical change with one right answer: a real source file gets a
 * single small bug planted in it, the model is shown the exact line as it is
 * and as it should be, and the result is compared with the original file.
 * Nothing about the task needs judgement — so a failure is the edit mechanism
 * failing (wrong anchor, wrong line, mangled whitespace), which is the thing
 * being measured.
 *
 * Run the same tasks with `editTools` set to `replace`, `lines` and `both` to
 * decide, per model, which tool it should be offered.
 */

export type MutationKind =
  "comparison" | "logical" | "boolean" | "off-by-one" | "arithmetic";

export interface IMutation {
  readonly kind: MutationKind;
  /** 1-based line the change is on. */
  readonly line: number;
  /** The line as it is in the correct file, and as it is in the broken one. */
  readonly before: string;
  readonly after: string;
  /** The whole broken file. */
  readonly mutated: string;
}

const SWAPS: ReadonlyMap<ts.SyntaxKind, { kind: MutationKind; text: string }> =
  new Map([
    [ts.SyntaxKind.LessThanToken, { kind: "comparison", text: "<=" }],
    [ts.SyntaxKind.LessThanEqualsToken, { kind: "comparison", text: "<" }],
    [ts.SyntaxKind.GreaterThanToken, { kind: "comparison", text: ">=" }],
    [ts.SyntaxKind.GreaterThanEqualsToken, { kind: "comparison", text: ">" }],
    [
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      { kind: "comparison", text: "!==" },
    ],
    [
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
      { kind: "comparison", text: "===" },
    ],
    [ts.SyntaxKind.AmpersandAmpersandToken, { kind: "logical", text: "||" }],
    [ts.SyntaxKind.BarBarToken, { kind: "logical", text: "&&" }],
    [ts.SyntaxKind.PlusToken, { kind: "arithmetic", text: "-" }],
    [ts.SyntaxKind.MinusToken, { kind: "arithmetic", text: "+" }],
  ]);

interface ISite {
  readonly kind: MutationKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Largest literal the off-by-one mutation touches: beyond this a number is
 *  an id or a constant, not a bound. */
const MAX_BOUND_LITERAL = 100;

function siteOf(node: ts.Node, source: ts.SourceFile): ISite | null {
  if (ts.isBinaryExpression(node)) {
    const swap = SWAPS.get(node.operatorToken.kind);

    return swap === undefined
      ? null
      : {
          kind: swap.kind,
          start: node.operatorToken.getStart(source),
          end: node.operatorToken.getEnd(),
          text: swap.text,
        };
  }

  if (
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword
  ) {
    return {
      kind: "boolean",
      start: node.getStart(source),
      end: node.getEnd(),
      text: node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true",
    };
  }

  if (ts.isNumericLiteral(node) && /^\d+$/.test(node.text)) {
    const value = Number(node.text);

    return value > MAX_BOUND_LITERAL
      ? null
      : {
          kind: "off-by-one",
          start: node.getStart(source),
          end: node.getEnd(),
          text: String(value + 1),
        };
  }

  return null;
}

/** Every place in `content` a single-token bug can be planted, in file order. */
function sites(file: string, content: string): ISite[] {
  const source = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    true
  );
  const found: ISite[] = [];

  const visit = (node: ts.Node): void => {
    // Types and imports are not behaviour: a "bug" there is not a fix task.
    if (
      ts.isTypeNode(node) ||
      ts.isImportDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)
    ) {
      return;
    }

    const site = siteOf(node, source);

    if (site !== null) {
      found.push(site);
    }

    ts.forEachChild(node, visit);
  };

  visit(source);

  return found;
}

/** A deterministic 0..1 sequence (mulberry32) — the same seed always picks the
 *  same mutations, so two runs compare like with like. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;

  return () => {
    a = (a + 0x6d2b79f5) >>> 0;

    let t = a;

    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lineAt(content: string, offset: number): number {
  return content.slice(0, offset).split("\n").length;
}

/**
 * Up to `count` single-token mutations of `content`, each on a different line,
 * chosen by `random`. A line that would read the same before and after is
 * skipped, as is a line that is not unique in the file — the task has to be
 * answerable from the snippet alone.
 */
export function mutate(
  file: string,
  content: string,
  count: number,
  random: () => number
): IMutation[] {
  const lines = content.split("\n");
  const pool = sites(file, content);
  const out: IMutation[] = [];
  const usedLines = new Set<number>();

  while (out.length < count && pool.length > 0) {
    const [site] = pool.splice(Math.floor(random() * pool.length), 1);

    if (site === undefined) {
      break;
    }

    const line = lineAt(content, site.start);
    const before = lines[line - 1] ?? "";
    const mutated = `${content.slice(0, site.start)}${site.text}${content.slice(site.end)}`;
    const after = mutated.split("\n")[line - 1] ?? "";

    if (
      usedLines.has(line) ||
      before === after ||
      lines.filter((l) => l === before).length !== 1
    ) {
      continue;
    }

    usedLines.add(line);
    out.push({ kind: site.kind, line, before, after, mutated });
  }

  return out;
}

/** The task as the model reads it: where the bug is and the exact fix. */
export function taskPrompt(file: string, mutation: IMutation): string {
  return [
    `There is a bug on one line of ${file}. Fix exactly that line and change nothing else.`,
    "",
    "The line as it is now:",
    mutation.after,
    "",
    "The line as it should be:",
    mutation.before,
  ].join("\n");
}

/** Text as compared: trailing whitespace and runs of blank lines do not count
 *  as differences — a formatter touching them is not an edit failure. */
export function normalizeForCompare(text: string): string {
  return text
    .replace(/[ \t\r]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function sameContent(actual: string, expected: string): boolean {
  return normalizeForCompare(actual) === normalizeForCompare(expected);
}

export interface IEditBenchResult {
  readonly file: string;
  readonly kind: MutationKind;
  readonly mode: EditTools;
  /** The file ended up identical to the original. */
  readonly passed: boolean;
  /** Model turns used. */
  readonly turns: number;
  /** Edit calls the harness rejected (not found, stale hash, parse error…). */
  readonly rejected: number;
  /** Why each was rejected — the tool's reject tag, e.g. `edit_lines:stale-anchor`. */
  readonly rejections: readonly string[];
  /** Replacements `edit` applied, and `edit_lines` calls attempted. */
  readonly editCalls: number;
  readonly editLinesCalls: number;
}

/**
 * The benchmark's gate: green exactly when the file matches the original.
 *
 * It replaces the command gate ENTIRELY. The default gate also runs the lint
 * packs and meta-rules, and a scratch directory holding one source file fails
 * those for reasons unrelated to the edit (no test sibling, no tsconfig) — so
 * the run stayed red after a correct fix and the model spent its remaining
 * turns "fixing" things, which the result then charged to the edit tool.
 */
function fixedGate(target: string, original: string): IGate {
  return {
    async run(): Promise<IValidateResult> {
      const now = await readFile(target, "utf8").catch(() => "");

      if (sameContent(now, original)) {
        return { passed: true, errors: [], output: "the line is fixed" };
      }

      const message =
        "The file is not right yet: the line is not fixed, or something else changed.";

      return {
        passed: false,
        errors: [{ key: "edit-bench:mismatch", message }],
        output: message,
      };
    },
  };
}

/**
 * Project config for the scratch workspace: every structural meta-rule off.
 * The loop checks those at settle whatever gate it is given, and a directory
 * holding one source file breaks several by construction (a logic file with no
 * test beside it) — which is not the edit under test.
 */
const BENCH_CONFIG = JSON.stringify({
  rules: Object.fromEntries(META_RULES.map((rule) => [rule.id, "off"])),
});

const REJECT_PREFIX = "tool_rejected:";

/** `edit_lines:stale-anchor` out of `tool_rejected:edit_lines:stale-anchor (…)`. */
export function rejectionTag(message: string): string {
  const tag = message.startsWith(REJECT_PREFIX)
    ? message.slice(REJECT_PREFIX.length)
    : message;
  const end = tag.indexOf(" ");

  return end === -1 ? tag : tag.slice(0, end);
}

/** Plain code-point order: the same on every machine, unlike localeCompare. */
function codePointOrder(a: string, b: string): number {
  if (a === b) {
    return 0;
  }

  return a < b ? -1 : 1;
}

/** How often each rejection reason occurred, most frequent first; ties in
 *  code-point order. */
export function tallyRejections(
  results: readonly IEditBenchResult[]
): [string, number][] {
  const counts = new Map<string, number>();

  for (const tag of results.flatMap((r) => r.rejections)) {
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }

  return [...counts].sort((a, b) =>
    a[1] === b[1] ? codePointOrder(a[0], b[0]) : b[1] - a[1]
  );
}

/** Turns one task may take: a correct edit needs two (read, edit). */
export const EDIT_BENCH_MAX_TURNS = 6;

/**
 * Run one mutation through the real loop, in a scratch directory holding only
 * the broken file, offering the edit tool(s) `mode` selects.
 *
 * The gate is the comparison with the original, which is held in memory — it
 * is never on disk for the model to read.
 */
export async function runEditTask(args: {
  provider: IProvider;
  file: string;
  original: string;
  mutation: IMutation;
  mode: EditTools;
}): Promise<IEditBenchResult> {
  const { provider, file, original, mutation, mode } = args;
  const root = await mkdtemp(join(tmpdir(), "tsforge-edit-bench-"));
  const work = join(root, "work");
  const target = join(work, file);
  const rejections: string[] = [];
  let editCalls = 0;
  let editLinesCalls = 0;

  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, mutation.mutated);
    await writeFile(join(work, "tsforge.config.json"), BENCH_CONFIG);

    // `editTools` is read off the provider per turn, so the same provider can
    // be measured under each mode without rebuilding it.
    const scoped: IProvider = {
      editTools: mode,
      complete: async (messages, opts) => provider.complete(messages, opts),
    };
    const result = await runTask(
      {
        id: "edit-bench",
        intent: taskPrompt(file, mutation),
        // Only the pre-flight "is it already green?" check runs this; every
        // gate cycle after that uses `fixedGate`. It must fail, or the run
        // ends before the model is asked anything.
        accept: "false",
        files: [file],
      },
      work,
      scoped,
      {
        maxTurns: EDIT_BENCH_MAX_TURNS,
        gate: fixedGate(target, original),
        onEvent: (event) => {
          if (event.message.startsWith("tool_rejected:edit")) {
            rejections.push(rejectionTag(event.message));
          } else if (
            event.kind === "tool" &&
            event.message.startsWith("edit_lines ")
          ) {
            editLinesCalls += 1;
          } else if (
            event.kind === "edit" &&
            event.message.startsWith("edit ")
          ) {
            editCalls += 1;
          }
        },
      }
    );
    const after = await readFile(target, "utf8").catch(() => "");

    return {
      file,
      kind: mutation.kind,
      mode,
      passed: sameContent(after, original),
      turns: result.cycles,
      rejected: rejections.length,
      rejections,
      editCalls,
      editLinesCalls,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export interface IEditBenchSummary {
  readonly mode: EditTools;
  readonly tasks: number;
  readonly passed: number;
  readonly passRate: number;
  readonly meanTurns: number;
  readonly rejected: number;
}

/** Results folded per mode, in the order the modes first appear. */
export function summarize(
  results: readonly IEditBenchResult[]
): IEditBenchSummary[] {
  const byMode = new Map<EditTools, IEditBenchResult[]>();

  for (const r of results) {
    byMode.set(r.mode, [...(byMode.get(r.mode) ?? []), r]);
  }

  return [...byMode].map(([mode, rs]) => {
    const passed = rs.filter((r) => r.passed).length;

    return {
      mode,
      tasks: rs.length,
      passed,
      passRate: passed / rs.length,
      meanTurns: rs.reduce((n, r) => n + r.turns, 0) / rs.length,
      rejected: rs.reduce((n, r) => n + r.rejected, 0),
    };
  });
}

export interface IEditBenchTask {
  readonly file: string;
  readonly original: string;
  readonly mutation: IMutation;
}

/** Up to `perFile` tasks from each source, all drawn from ONE seeded sequence
 *  so the whole plan is reproducible from the seed. */
export function planTasks(
  sources: readonly { file: string; content: string }[],
  perFile: number,
  seed: number
): IEditBenchTask[] {
  const random = seededRandom(seed);

  return sources.flatMap(({ file, content }) =>
    mutate(file, content, perFile, random).map((mutation) => ({
      file,
      original: content,
      mutation,
    }))
  );
}

const PERCENT = 100;

/** The per-mode table, as markdown. */
export function renderSummary(summaries: readonly IEditBenchSummary[]): string {
  const rows = summaries.map(
    (s) =>
      `| ${s.mode} | ${String(s.passed)}/${String(s.tasks)} | ` +
      `${(s.passRate * PERCENT).toFixed(1)}% | ${s.meanTurns.toFixed(2)} | ` +
      `${String(s.rejected)} |`
  );

  return [
    "| editTools | passed | pass rate | mean turns | rejected edit calls |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}
