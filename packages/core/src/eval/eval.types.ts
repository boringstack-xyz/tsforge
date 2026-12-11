import type { FailureClass } from "./failure-class";

export interface IJudgeInput {
  goal: string;
  criteria: string;
  code: string;
}

/** A quality score (1–5 per dimension) from an LLM reviewer — what the gate can't see. */
export interface IJudgeScore {
  overall: number;
  correctness: number;
  design: number;
  readability: number;
  notes: string;
  /** False when the judge produced NO usable score (unparseable / errored). The
   *  caller must treat this as "no signal" — never as a real 0/5 critique to act
   *  on, or it feeds the generator a nonsense "improve this" instruction. */
  scored: boolean;
  /**
   * WHY there is or isn't a score, because the two callers need opposite things
   * from the same answer.
   *
   * `qualityRepair` drives an improvement loop: it must act only on a real
   * verdict, since "a reviewer scored you 1/5: judge response unusable" is a
   * critique nothing can be done about, and live the model spiralled on exactly
   * that. The self-harness acceptance guard is the mirror image: it is SKIPPED
   * when a side has no score, so "no signal" there is a free pass — and the
   * judge's prompt contains candidate code, which can ask the model for prose
   * or an out-of-range number and switch the guard off from inside the artifact
   * being guarded.
   *
   * So: `unusable`, `oversized`, `incomplete` and `empty` are all the
   * candidate's doing and the guard FLOORS every one of them, while the improvement loop ignores them.
   * `unreachable` is infrastructure, attributable to nobody, and both ignore it
   * — it is the only outcome that leaves quality unmeasured.
   */
  outcome:
    | "scored"
    | "unusable"
    | "oversized"
    | "incomplete"
    | "empty"
    | "unreachable";
}

export interface IRunRecord {
  /** Variant label (e.g. "temp=0"). */
  label: string;
  passed: boolean;
  cycles: number;
  ms: number;
  /** LLM-judge quality score (1–5), when available. */
  quality?: number;
  /** Lines of code in the solution's task files (non-blank, non-comment), measured
   *  post-hoc on a green run. The concision signal the gate is blind to; omitted
   *  for a failed run (there's no shipped solution to measure). */
  loc?: number;
  /** Structured reason a failed run failed (from classifyRun); omitted/`none`
   *  for a passing run. The substrate for turning failures into interventions. */
  failureClass?: FailureClass;
  /** Fraction of the starting gate errors this run resolved, in [0, 1]. Exactly
   *  1 only for a pass; a failed run is capped just below, so "clean gate but
   *  still failed" can never tie with a genuine pass. The graded signal the pass
   *  bit hides — a failed run that clears 49 of 50 errors scores 0.89 rather
   *  than being indistinguishable from one that cleared none. Shrunk toward
   *  zero so clearing one lint is not worth what clearing fifty errors is.
   *
   *  Every COMPLETED run has one, including a run with no gate readings at all
   *  (which scores 0). It is absent only for an ERRORED run, which never reached
   *  scoring — and absence must be skipped, not read as zero, or an outage
   *  enters the graded figure as measured failure. */
  progress?: number;
  /** Share of the run's prompt tokens the server served from its prefix cache,
   *  in [0,1]. Absent when the endpoint never reported it — skip it rather than
   *  reading it as 0, the same way `progress` absence is skipped.
   *
   *  Here so a variant comparison can see cost alongside outcome: reasoning
   *  replay and longer prompts can lift `progress` while destroying cache reuse,
   *  and that trade should be visible in the sweep rather than turning up later
   *  as unexplained wall-clock. */
  cacheHitRate?: number;
}

/** Aggregated metrics for a variant across its runs. */
export interface IVariantSummary {
  label: string;
  runs: number;
  passed: number;
  passRate: number;
  avgCycles: number;
  /** Average turns to reach green, over PASSED runs only (null if none passed).
   *  The headline loop-efficiency signal — lower means the harness fixes things
   *  in fewer rounds. Distinct from avgCycles, which dilutes with failed runs. */
  avgTurnsToGreen: number | null;
  avgMs: number;
  /** Average quality across runs that were scored (0 if none). */
  avgQuality: number;
  /** Average LOC across runs that recorded it — i.e. green runs (0 if none). The
   *  lower-is-better concision metric, compared per task across variants. */
  avgLoc: number;
  /** Mean prefix-cache hit rate over the runs whose endpoint reported one, or
   *  null when none did. Null rather than 0 so a variant measured against a
   *  server that doesn't publish the figure isn't reported as running cold. */
  avgCacheHitRate: number | null;
  /** Count of failed runs by failure class (e.g. {"type-error": 2}); empty when
   *  no run carried a class. Lets a sweep show WHY a variant failed, not just how
   *  often. */
  failureClasses: Record<string, number>;
}

/** One seed's outcome in a release baseline. */
export interface IBaselineSeed {
  seed: string;
  runs: number;
  passed: number;
  /** Mean turns over PASSED runs; null when none passed. */
  avgTurnsToGreen: number | null;
  /** Mean wall-clock per run, ms. */
  avgMs: number;
  /** Mean judge score over scored runs; null when none was scored. */
  avgQuality: number | null;
  /** Failed runs by failure class. */
  failureClasses: Record<string, number>;
}

/** What one harness version did on the fixed seed set, on one model. */
export interface IBaseline {
  /** Harness version (package.json). */
  version: string;
  /** Model id the runs were driven with. */
  model: string;
  /** ISO date the runs finished. */
  date: string;
  temperature: number;
  /** Runs per seed. */
  repeats: number;
  seeds: IBaselineSeed[];
}

/** How a seed moved between two baselines. */
export type BaselineVerdict =
  /** Pass rate fell, and the fall clears the 95% significance bar. */
  | "regressed"
  /** Pass rate fell, but within what this many runs produce by chance. */
  | "lower"
  | "same"
  | "higher"
  /** Pass rate rose, significantly. */
  | "improved"
  /** The seed is in only one of the two baselines. */
  | "new"
  | "dropped";

export interface IBaselineSeedDelta {
  seed: string;
  verdict: BaselineVerdict;
  before: IBaselineSeed | null;
  after: IBaselineSeed | null;
  /** z-statistic of the pass-rate change (0 when not comparable). */
  z: number;
}

export interface IBaselineComparison {
  before: IBaseline;
  after: IBaseline;
  seeds: IBaselineSeedDelta[];
  /** All seeds common to both, pooled. */
  overall: IBaselineSeedDelta;
  /** False when the two were not measured the same way (model, temperature):
   *  the deltas are then shown but must not be read as the harness changing. */
  comparable: boolean;
}
