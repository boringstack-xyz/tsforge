import type { ISpec } from "../spec";
import type { IProvider } from "../inference";
import { validate, type ErrorParser } from "../validate";
import { runTask } from "./run";
import { RUN_STATUS, SPEC_STATUS } from "./loop.constants";
import type { IRunResult, ISpecResult, Reporter } from "./loop.types";

export interface IRunSpecOptions {
  parse?: ErrorParser;
  onEvent?: Reporter;
  temperature?: number;
  enableThinking?: boolean;
  thinkingTokenBudget?: number;
  /** Skip the post-green agent review after each task — see
   *  `IRunOptions.suppressReview`. For callers that do not use its findings,
   *  such as eval sweeps. */
  suppressReview?: boolean;
}

/**
 * Run a spec's tasks in listed order. Each task goes through the implement
 * loop; the first task that doesn't reach `done` blocks the spec. When all
 * tasks pass, the whole-spec `verify` gate must also pass.
 *
 * (Dependency ordering via `needs:` is a later slice — v1 is file order.)
 */
export async function runSpec(
  spec: ISpec,
  cwd: string,
  provider: IProvider,
  opts: IRunSpecOptions = {}
): Promise<ISpecResult> {
  const { parse, onEvent, temperature, enableThinking, thinkingTokenBudget } =
    opts;
  const suppressReview = opts.suppressReview === true;
  const report: Reporter = onEvent ?? (() => undefined);
  const results: IRunResult[] = [];

  for (const task of spec.tasks) {
    const result = await runTask(task, cwd, provider, {
      parse,
      onEvent,
      temperature,
      enableThinking,
      thinkingTokenBudget,
      suppressReview,
    });

    results.push(result);

    if (result.status !== RUN_STATUS.done) {
      report({
        kind: "stuck",
        task: task.id,
        message: `spec "${spec.id}" blocked at task ${task.id}`,
      });

      return { status: SPEC_STATUS.blocked, results };
    }
  }

  // Whole-spec gate: every task is green, now the spec's own verify must pass.
  if (spec.verify.length > 0) {
    report({
      kind: "start",
      task: "verify",
      message: `whole-spec verify: ${spec.verify}`,
    });

    const verified = await validate(
      { id: "verify", accept: spec.verify, files: [] },
      cwd,
      parse
    );

    report({
      kind: "validated",
      task: "verify",
      passed: verified.passed,
      errors: verified.errors.length,
      message: verified.passed
        ? "whole-spec verify: GREEN"
        : `whole-spec verify: red (${verified.errors.length} error(s))`,
    });

    if (!verified.passed) {
      const repaired = await repairVerify(spec, cwd, provider, {
        parse,
        onEvent,
        temperature,
        enableThinking,
        thinkingTokenBudget,
        suppressReview,
      });

      results.push(repaired);

      if (repaired.status !== RUN_STATUS.done) {
        return { status: SPEC_STATUS.blocked, results };
      }
    }
  }

  report({ kind: "done", task: spec.id, message: `spec "${spec.id}": done` });

  return { status: SPEC_STATUS.done, results };
}

/** Task id of the repair pass, so its events and result are recognisable. */
export const VERIFY_REPAIR_TASK = "verify-repair";

/**
 * One repair pass when every task is green but the whole-spec `verify` is red.
 *
 * The two can disagree: a task's `accept` runs what the spec author listed,
 * `verify` runs everything — including test files the model itself added
 * beside the sources it wrote. A failure there was never shown to the model,
 * and the spec used to be blocked on it outright. Here the model gets the
 * failing `verify` as an ordinary gate, over the union of the tasks' editable
 * and read-only files, and the spec is done when that gate is green.
 */
async function repairVerify(
  spec: ISpec,
  cwd: string,
  provider: IProvider,
  opts: Parameters<typeof runTask>[3]
): Promise<IRunResult> {
  const files = [...new Set(spec.tasks.flatMap((t) => t.files))];
  const context = [...new Set(spec.tasks.flatMap((t) => t.context ?? []))];

  return runTask(
    {
      id: VERIFY_REPAIR_TASK,
      accept: spec.verify,
      files,
      ...(context.length > 0 ? { context } : {}),
      intent:
        "Every task passed its own check, but the whole-spec check still " +
        "fails. Fix what it reports — it also runs tests you added yourself. " +
        "Do not change the behaviour the tasks already established.",
    },
    cwd,
    provider,
    opts
  );
}
