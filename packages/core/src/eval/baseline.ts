import type {
  BaselineVerdict,
  IBaseline,
  IBaselineComparison,
  IBaselineSeed,
  IBaselineSeedDelta,
  IRunRecord,
} from "./eval.types";
import { isRecord } from "../lib/guards";
import { twoProportionZ, wilsonInterval } from "./report";
import { summarize } from "./score";

/**
 * Release baselines: what each harness version did on a FIXED seed set.
 *
 * The sweep answers "does feature X help?" for one seed at a time. Nothing
 * answered "is this release better or worse than the last one?" — a prompt
 * rewrite, a tool deferral and a loop change all shipped on the strength of
 * unit tests and a single hand-run. A baseline is one small JSON per version
 * (pass rate, turns to green, wall-clock, quality per seed), kept in the repo,
 * and compared against the previous one.
 *
 * The comparison is honest about its size: three runs a seed cannot show a
 * small change, so a lower pass rate is only called a regression when it
 * clears the same 95% bar the sweep report uses — otherwise it is "lower",
 * which means "look, but this happens by chance".
 */

/** |z| above this is significant at 95% (two-sided). */
const Z95 = 1.96;

/** The seeds a release is measured on: two warm-ups a strong model one-shots,
 *  three multi-file builds with room to fail, and one brownfield fix. */
export const RELEASE_SEEDS: readonly string[] = [
  "math",
  "slugify",
  "checkout",
  "auth",
  "query",
  "fix-regression",
];

function summarizeSeed(seed: string, records: IRunRecord[]): IBaselineSeed {
  // One row per seed: the release run has a single variant, but fold any
  // labels together rather than silently keeping the first.
  const [summary] = summarize(records.map((r) => ({ ...r, label: seed })));
  // The judge scores 1–5. A recorded 0 is "the judge gave nothing usable"
  // (seen live: a model judging itself returned prose), not a verdict — count
  // it as unscored, or a broken judge reads as the worst possible quality.
  const scores = records
    .map((r) => r.quality)
    .filter((q): q is number => q !== undefined && q > 0);

  return {
    seed,
    runs: summary?.runs ?? 0,
    passed: summary?.passed ?? 0,
    avgTurnsToGreen: summary?.avgTurnsToGreen ?? null,
    avgMs: summary?.avgMs ?? 0,
    avgQuality:
      scores.length > 0
        ? scores.reduce((n, q) => n + q, 0) / scores.length
        : null,
    failureClasses: summary?.failureClasses ?? {},
  };
}

/** Fold a release run's records (per seed) into a baseline. */
export function buildBaseline(
  meta: Omit<IBaseline, "seeds">,
  recordsBySeed: ReadonlyMap<string, IRunRecord[]>
): IBaseline {
  return {
    ...meta,
    seeds: [...recordsBySeed]
      .filter(([, records]) => records.length > 0)
      .map(([seed, records]) => summarizeSeed(seed, records)),
  };
}

function verdictOf(
  before: IBaselineSeed,
  after: IBaselineSeed,
  z: number
): BaselineVerdict {
  const delta = after.passed / after.runs - before.passed / before.runs;

  if (delta === 0) {
    return "same";
  }

  if (delta < 0) {
    return z < -Z95 ? "regressed" : "lower";
  }

  return z > Z95 ? "improved" : "higher";
}

function delta(
  seed: string,
  before: IBaselineSeed | undefined,
  after: IBaselineSeed | undefined
): IBaselineSeedDelta {
  if (before === undefined || after === undefined) {
    return {
      seed,
      verdict: before === undefined ? "new" : "dropped",
      before: before ?? null,
      after: after ?? null,
      z: 0,
    };
  }

  const z = twoProportionZ(
    after.passed,
    after.runs,
    before.passed,
    before.runs
  );

  return { seed, verdict: verdictOf(before, after, z), before, after, z };
}

function pooled(seeds: readonly IBaselineSeed[]): IBaselineSeed {
  const runs = seeds.reduce((n, s) => n + s.runs, 0);
  const green = seeds.filter((s) => s.avgTurnsToGreen !== null);
  const scored = seeds.filter((s) => s.avgQuality !== null);
  const mean = (
    rows: readonly IBaselineSeed[],
    pick: (s: IBaselineSeed) => number
  ): number | null =>
    rows.length === 0
      ? null
      : rows.reduce((n, s) => n + pick(s), 0) / rows.length;

  return {
    seed: "all",
    runs,
    passed: seeds.reduce((n, s) => n + s.passed, 0),
    avgTurnsToGreen: mean(green, (s) => s.avgTurnsToGreen ?? 0),
    avgMs: mean(seeds, (s) => s.avgMs) ?? 0,
    avgQuality: mean(scored, (s) => s.avgQuality ?? 0),
    failureClasses: {},
  };
}

/** Compare a new baseline to the one before it, seed by seed. */
export function compareBaselines(
  before: IBaseline,
  after: IBaseline
): IBaselineComparison {
  const prior = new Map(before.seeds.map((s) => [s.seed, s]));
  const next = new Map(after.seeds.map((s) => [s.seed, s]));
  const names = [...new Set([...prior.keys(), ...next.keys()])];
  const common = names.filter((n) => prior.has(n) && next.has(n));

  return {
    before,
    after,
    seeds: names.map((n) => delta(n, prior.get(n), next.get(n))),
    overall: delta(
      "all",
      pooled(before.seeds.filter((s) => common.includes(s.seed))),
      pooled(after.seeds.filter((s) => common.includes(s.seed)))
    ),
    comparable:
      before.model === after.model && before.temperature === after.temperature,
  };
}

/** True when the comparison shows a significant fall in pass rate anywhere. */
export function hasRegression(comparison: IBaselineComparison): boolean {
  return (
    comparison.comparable &&
    [comparison.overall, ...comparison.seeds].some(
      (d) => d.verdict === "regressed"
    )
  );
}

function pct(seed: IBaselineSeed | null): string {
  if (seed === null || seed.runs === 0) {
    return "—";
  }

  const [lo, hi] = wilsonInterval(seed.passed, seed.runs);

  return `${String(Math.round((seed.passed / seed.runs) * 100))}% (${String(seed.passed)}/${String(seed.runs)}, ${String(Math.round(lo * 100))}–${String(Math.round(hi * 100))})`;
}

function num(value: number | null | undefined, digits = 1): string {
  return value === null || value === undefined ? "—" : value.toFixed(digits);
}

function secs(seed: IBaselineSeed | null): string {
  return seed === null ? "—" : `${String(Math.round(seed.avgMs / 1000))}s`;
}

function failures(seed: IBaselineSeed | null): string {
  const entries = Object.entries(seed?.failureClasses ?? {});

  return entries.length === 0
    ? ""
    : entries
        .sort(([, a], [, b]) => b - a)
        .map(([cls, n]) => `${cls}×${String(n)}`)
        .join(", ");
}

/** A baseline on its own (the first one, with nothing to compare to). */
export function renderBaseline(baseline: IBaseline): string {
  const rows = [...baseline.seeds, pooled(baseline.seeds)].map(
    (s) =>
      `| ${s.seed} | ${pct(s)} | ${num(s.avgTurnsToGreen)} | ${secs(s)} | ${num(s.avgQuality)} | ${failures(s)} |`
  );

  return [
    `## Baseline ${baseline.version} · ${baseline.model}`,
    "",
    `${String(baseline.repeats)} runs per seed at temperature ${String(baseline.temperature)} · ${baseline.date}`,
    "",
    "| Seed | Pass (n, 95% CI) | Turns to green | Time | Quality | Failures |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

const VERDICT_TEXT: Record<BaselineVerdict, string> = {
  regressed: "REGRESSED",
  lower: "lower (not significant)",
  same: "same",
  higher: "higher (not significant)",
  improved: "improved",
  new: "new seed",
  dropped: "not run",
};

/** Two baselines side by side, with a verdict per seed. */
export function renderComparison(comparison: IBaselineComparison): string {
  const { before, after } = comparison;
  const rows = [...comparison.seeds, comparison.overall].map(
    (d) =>
      `| ${d.seed} | ${pct(d.before)} | ${pct(d.after)} | ${num(d.before?.avgTurnsToGreen)} → ${num(d.after?.avgTurnsToGreen)} | ${secs(d.before)} → ${secs(d.after)} | ${num(d.before?.avgQuality)} → ${num(d.after?.avgQuality)} | ${VERDICT_TEXT[d.verdict]} |`
  );
  const caveat = comparison.comparable
    ? []
    : [
        "",
        `> Not like for like: ${before.model} at temperature ${String(before.temperature)} vs ${after.model} at ${String(after.temperature)}. The differences below are not the harness changing.`,
      ];

  return [
    `## ${before.version} → ${after.version} · ${after.model}`,
    ...caveat,
    "",
    `| Seed | Pass ${before.version} | Pass ${after.version} | Turns to green | Time | Quality | Verdict |`,
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `Verdicts compare pass rates at 95% confidence. With ${String(after.repeats)} runs a seed, only a large change can be called significant; "lower" and "higher" are within chance.`,
  ].join("\n");
}

/** Order two versions (`0.59.2` vs `0.60.0`); non-numeric parts compare as 0. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string): number[] =>
    v.split(".").map((p) => {
      const n = Number.parseInt(p, 10);

      return Number.isNaN(n) ? 0 : n;
    });
  const [x, y] = [parts(a), parts(b)];

  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);

    if (diff !== 0) {
      return diff;
    }
  }

  return 0;
}

/**
 * The baseline to compare `current` against: the highest earlier version on
 * the same model — or, when re-running a version, that version's earlier run.
 */
export function previousBaseline(
  current: Pick<IBaseline, "version" | "model">,
  all: readonly IBaseline[]
): IBaseline | null {
  const earlier = all
    .filter(
      (b) =>
        b.model === current.model &&
        compareVersions(b.version, current.version) < 0
    )
    .sort((a, b) => {
      const byVersion = compareVersions(b.version, a.version);

      return byVersion === 0 ? b.date.localeCompare(a.date) : byVersion;
    });

  return earlier[0] ?? null;
}

function isSeedRow(value: unknown): value is IBaselineSeed {
  return (
    isRecord(value) &&
    typeof value.seed === "string" &&
    typeof value.runs === "number" &&
    typeof value.passed === "number" &&
    typeof value.avgMs === "number" &&
    (value.avgTurnsToGreen === null ||
      typeof value.avgTurnsToGreen === "number") &&
    (value.avgQuality === null || typeof value.avgQuality === "number") &&
    isRecord(value.failureClasses)
  );
}

/** A baseline read back from disk, or null when the JSON is not one (a file
 *  from another tool, a truncated write): skipped, never half-trusted. */
export function parseBaseline(value: unknown): IBaseline | null {
  if (
    !isRecord(value) ||
    typeof value.version !== "string" ||
    typeof value.model !== "string" ||
    typeof value.date !== "string" ||
    typeof value.temperature !== "number" ||
    typeof value.repeats !== "number" ||
    !Array.isArray(value.seeds)
  ) {
    return null;
  }

  const seeds = value.seeds.filter(isSeedRow);

  if (seeds.length !== value.seeds.length) {
    return null;
  }

  return {
    version: value.version,
    model: value.model,
    date: value.date,
    temperature: value.temperature,
    repeats: value.repeats,
    seeds,
  };
}

function isRunRecord(value: unknown): value is IRunRecord {
  return (
    isRecord(value) &&
    typeof value.label === "string" &&
    typeof value.passed === "boolean" &&
    typeof value.cycles === "number" &&
    typeof value.ms === "number"
  );
}

/** The run records of a saved sweep file (`evals/runs/sweep-<seed>-*.json`). */
export function sweepRecords(value: unknown): IRunRecord[] {
  return isRecord(value) && Array.isArray(value.records)
    ? value.records.filter(isRunRecord)
    : [];
}

/** File name a baseline is stored under: `0.59.2--GLM-5.3-Flash-EXL3.json`. */
export function baselineFileName(
  baseline: Pick<IBaseline, "version" | "model">
): string {
  return `${baseline.version}--${baseline.model.replace(/[^A-Za-z0-9._-]+/gu, "_")}.json`;
}
