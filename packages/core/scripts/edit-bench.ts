// Controlled edit-tool benchmark: plant one single-token bug in a real source
// file, ask the model to fix that line, compare with the original. Runs every
// task once per `editTools` mode so the modes are compared on identical tasks.
// The logic lives in src/eval/edit-bench.ts; this only wires args → run → print.
//
// Run:  bun run eval:edit-bench -- [--files <glob>] [--per-file N] [--max N]
//                                  [--seed N] [--modes replace,lines,both]
//   Uses the active model in ~/.tsforge/models.json.
import { readFile } from "node:fs/promises";
import { providerConfig } from "../src/cli/model-setup";
import {
  planTasks,
  renderSummary,
  runEditTask,
  summarize,
  tallyRejections,
  type IEditBenchResult,
} from "../src/eval/edit-bench";
import { OpenAICompatibleProvider, type EditTools } from "../src/inference";
import { resolveActiveModel } from "../src/models-config";

const DEFAULT_GLOB = "packages/core/src/lib/**/*.ts";
const DEFAULT_MODES: readonly EditTools[] = ["replace", "lines", "both"];

function flag(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);

  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
}

function modes(): EditTools[] {
  const wanted = flag("modes", DEFAULT_MODES.join(",")).split(",");

  return DEFAULT_MODES.filter((m) => wanted.includes(m));
}

const { entry, name } = await resolveActiveModel();
const provider = new OpenAICompatibleProvider(providerConfig(entry));
const files = [...new Bun.Glob(flag("files", DEFAULT_GLOB)).scanSync(".")]
  .filter((f) => !f.endsWith(".d.ts") && !f.endsWith(".test.ts"))
  .sort();
const sources = await Promise.all(
  files.map(async (file) => ({ file, content: await readFile(file, "utf8") }))
);
const plan = planTasks(
  sources,
  Number(flag("per-file", "1")),
  Number(flag("seed", "1"))
).slice(0, Number(flag("max", "20")));
const results: IEditBenchResult[] = [];

console.log(
  `edit-bench: ${String(plan.length)} task(s) from ${String(files.length)} file(s), model ${name}`
);

for (const mode of modes()) {
  for (const task of plan) {
    const result = await runEditTask({ provider, ...task, mode });

    results.push(result);
    console.log(
      `${result.passed ? "PASS" : "FAIL"} ${mode.padEnd(7)} ${task.file}:${String(task.mutation.line)} ` +
        `(${task.mutation.kind}) turns=${String(result.turns)} rejected=${String(result.rejected)}` +
        (result.rejections.length > 0
          ? ` [${result.rejections.join(", ")}]`
          : "")
    );
  }
}

console.log(`\n${renderSummary(summarize(results))}`);

for (const mode of modes()) {
  const tally = tallyRejections(results.filter((r) => r.mode === mode));

  if (tally.length > 0) {
    console.log(
      `\nrejections (${mode}): ${tally.map(([tag, n]) => `${tag} ×${String(n)}`).join(", ")}`
    );
  }
}
