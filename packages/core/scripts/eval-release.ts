// Release baseline: run the fixed seed set on the active model, record what this
// version did, and compare it with the previous version's record.
// Run:  bun run eval:release
//   TSFORGE_RELEASE_SEEDS=math,slugify   override the seed set
//   TSFORGE_REPEATS=3                    runs per seed (default 3)
//   TSFORGE_RELEASE_STRICT=1             exit 1 on a significant regression
//   TSFORGE_RELEASE_VERSION=0.60.0-rc    label to record under (default: package.json)
// The runs themselves are the sweep's (scripts/sweep.ts); the folding,
// comparison and rendering live in src/eval/baseline.ts.
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  RELEASE_SEEDS,
  baselineFileName,
  buildBaseline,
  compareBaselines,
  hasRegression,
  parseBaseline,
  previousBaseline,
  renderBaseline,
  renderComparison,
  sweepRecords,
  type IBaseline,
  type IRunRecord,
} from "../src/eval";
import { isRecord } from "../src/lib/guards";
import { resolveActiveModel } from "../src/models-config";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const runsDir = join(repoRoot, "evals", "runs");
const baselinesDir = join(repoRoot, "evals", "baselines");
const seeds = (process.env.TSFORGE_RELEASE_SEEDS ?? RELEASE_SEEDS.join(","))
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);
const repeats = Number(process.env.TSFORGE_REPEATS ?? "3");
const TEMPERATURE = 0;

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await Bun.file(path).text());
  } catch {
    return null;
  }
}

async function version(): Promise<string> {
  const label = process.env.TSFORGE_RELEASE_VERSION;

  if (label !== undefined && label.length > 0) {
    return label;
  }

  const pkg = await readJson(join(repoRoot, "package.json"));

  return isRecord(pkg) && typeof pkg.version === "string"
    ? pkg.version
    : "0.0.0";
}

/** The sweep file each seed wrote during THIS run (newest since `since`). */
async function collect(since: number): Promise<Map<string, IRunRecord[]>> {
  const out = new Map<string, IRunRecord[]>();
  const files = (await readdir(runsDir)).filter((f) => f.endsWith(".json"));

  for (const seed of seeds) {
    const mine = files.filter((f) => f.startsWith(`sweep-${seed}-`)).sort();
    const newest = mine.at(-1);

    if (newest === undefined) {
      continue;
    }

    const path = join(runsDir, newest);

    if ((await stat(path)).mtimeMs >= since) {
      out.set(seed, sweepRecords(await readJson(path)));
    }
  }

  return out;
}

async function loadBaselines(): Promise<IBaseline[]> {
  await mkdir(baselinesDir, { recursive: true });

  const all: IBaseline[] = [];

  for (const file of await readdir(baselinesDir)) {
    const parsed = parseBaseline(await readJson(join(baselinesDir, file)));

    if (parsed !== null) {
      all.push(parsed);
    }
  }

  return all;
}

const started = Date.now();
const sweep = Bun.spawn(["bun", join(import.meta.dir, "sweep.ts")], {
  cwd: repoRoot,
  env: {
    ...process.env,
    TSFORGE_SEED: seeds.join(","),
    TSFORGE_TEMPS: String(TEMPERATURE),
    TSFORGE_REPEATS: String(repeats),
    TSFORGE_FEATURE_VARIANTS: "",
    // The post-task review grades the diff against the enclosing repo's HEAD
    // — for a run directory inside this repo that is noise, and it took 19 of
    // the 20 minutes of a passing run. The baseline measures the build.
    TSFORGE_NO_REVIEW: "1",
  },
  stdout: "pipe",
  stderr: "pipe",
});

// Forward the sweep's progress (one line per run) as it happens.
await Promise.all([
  sweep.stdout.pipeTo(
    new WritableStream({
      write(chunk) {
        process.stdout.write(chunk);
      },
    })
  ),
  sweep.stderr.pipeTo(
    new WritableStream({
      write(chunk) {
        process.stderr.write(chunk);
      },
    })
  ),
]);
await sweep.exited;

const recordsBySeed = await collect(started);

if (recordsBySeed.size === 0) {
  process.stderr.write(
    "eval:release: the sweep produced no results — nothing recorded.\n"
  );
  process.exit(1);
}

const { entry } = await resolveActiveModel();
const baseline = buildBaseline(
  {
    version: await version(),
    model: entry.model,
    date: new Date().toISOString().slice(0, 10),
    temperature: TEMPERATURE,
    repeats,
  },
  recordsBySeed
);
const previous = previousBaseline(baseline, await loadBaselines());
const outPath = join(baselinesDir, baselineFileName(baseline));

await Bun.write(outPath, `${JSON.stringify(baseline, null, 2)}\n`);
process.stdout.write(`\n${renderBaseline(baseline)}\n`);

if (previous === null) {
  process.stdout.write(
    "\nNo earlier baseline for this model: this one is the reference.\n"
  );
} else {
  const comparison = compareBaselines(previous, baseline);

  process.stdout.write(`\n${renderComparison(comparison)}\n`);

  if (hasRegression(comparison) && process.env.TSFORGE_RELEASE_STRICT === "1") {
    process.stdout.write(`\nsaved ${outPath}\n`);
    process.exit(1);
  }
}

process.stdout.write(`\nsaved ${outPath}\n`);
