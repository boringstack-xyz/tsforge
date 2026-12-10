/**
 * Release baselines: what a version did on the fixed seed set, compared with
 * the version before. The point of the comparison is to say "regressed" only
 * when the runs can carry that claim — so most of these tests are about what
 * it refuses to conclude.
 */
import { describe, expect, test } from "bun:test";
import {
  RELEASE_SEEDS,
  baselineFileName,
  buildBaseline,
  compareBaselines,
  compareVersions,
  hasRegression,
  parseBaseline,
  previousBaseline,
  renderBaseline,
  renderComparison,
  sweepRecords,
  type IBaseline,
  type IBaselineSeed,
  type IRunRecord,
} from "../src/eval";

function run(passed: boolean, extra: Partial<IRunRecord> = {}): IRunRecord {
  return { label: "baseline temp=0", passed, cycles: 4, ms: 60_000, ...extra };
}

function seed(name: string, passed: number, runs: number): IBaselineSeed {
  return {
    seed: name,
    runs,
    passed,
    avgTurnsToGreen: passed > 0 ? 5 : null,
    avgMs: 90_000,
    avgQuality: passed > 0 ? 4 : null,
    failureClasses: passed < runs ? { "type-error": runs - passed } : {},
  };
}

function baseline(
  version: string,
  seeds: IBaselineSeed[],
  model = "glm"
): IBaseline {
  return {
    version,
    model,
    date: "2026-12-10",
    temperature: 0,
    repeats: 3,
    seeds,
  };
}

describe("buildBaseline", () => {
  test("folds a seed's runs into pass count, turns to green, time, quality, failures", () => {
    const built = buildBaseline(
      {
        version: "1.0.0",
        model: "glm",
        date: "2026-12-10",
        temperature: 0,
        repeats: 3,
      },
      new Map([
        [
          "checkout",
          [
            run(true, { cycles: 4, quality: 4, ms: 30_000 }),
            run(true, { cycles: 8, quality: 5, ms: 60_000 }),
            run(false, { cycles: 20, ms: 90_000, failureClass: "type-error" }),
          ],
        ],
        ["empty", []],
      ])
    );

    expect(built.seeds).toEqual([
      {
        seed: "checkout",
        runs: 3,
        passed: 2,
        // Only the two green runs: (4 + 8) / 2 — the failed run's 20 is not in it.
        avgTurnsToGreen: 6,
        avgMs: 60_000,
        avgQuality: 4.5,
        failureClasses: { "type-error": 1 },
      },
    ]);
  });

  test("a judge that returned nothing usable (0) is not a score", () => {
    const built = buildBaseline(
      { version: "1.0.0", model: "glm", date: "d", temperature: 0, repeats: 3 },
      new Map([
        [
          "slugify",
          [
            run(true, { quality: 0 }),
            run(true, { quality: 4 }),
            run(true, { quality: 0 }),
          ],
        ],
        ["math", [run(true, { quality: 0 })]],
      ])
    );

    expect(built.seeds[0]?.avgQuality).toBe(4);
    expect(built.seeds[1]?.avgQuality).toBeNull();
  });

  test("no judged run → quality is unknown, not zero", () => {
    const built = buildBaseline(
      { version: "1.0.0", model: "glm", date: "d", temperature: 0, repeats: 1 },
      new Map([["math", [run(false)]]])
    );

    expect(built.seeds[0]?.avgQuality).toBeNull();
    expect(built.seeds[0]?.avgTurnsToGreen).toBeNull();
  });

  test("the release seed set is the documented six", () => {
    expect(RELEASE_SEEDS).toEqual([
      "math",
      "slugify",
      "checkout",
      "auth",
      "query",
      "fix-regression",
    ]);
  });
});

describe("compareBaselines", () => {
  test("3/3 → 2/3 is LOWER, not a regression: three runs cannot carry that", () => {
    const c = compareBaselines(
      baseline("1.0.0", [seed("auth", 3, 3)]),
      baseline("1.1.0", [seed("auth", 2, 3)])
    );

    expect(c.seeds[0]?.verdict).toBe("lower");
    expect(hasRegression(c)).toBe(false);
  });

  test("10/10 → 3/10 is a regression", () => {
    const c = compareBaselines(
      baseline("1.0.0", [seed("auth", 10, 10)]),
      baseline("1.1.0", [seed("auth", 3, 10)])
    );

    expect(c.seeds[0]?.verdict).toBe("regressed");
    expect(hasRegression(c)).toBe(true);
  });

  test("the mirror images: higher, improved, same", () => {
    const verdict = (b: number, a: number, n: number): string | undefined =>
      compareBaselines(
        baseline("1.0.0", [seed("s", b, n)]),
        baseline("1.1.0", [seed("s", a, n)])
      ).seeds[0]?.verdict;

    expect(verdict(2, 3, 3)).toBe("higher");
    expect(verdict(3, 10, 10)).toBe("improved");
    expect(verdict(2, 2, 3)).toBe("same");
  });

  test("small falls on every seed add up: the pooled row catches what no seed can", () => {
    const names = ["a", "b", "c", "d", "e", "f"];
    const c = compareBaselines(
      baseline(
        "1.0.0",
        names.map((n) => seed(n, 3, 3))
      ),
      baseline(
        "1.1.0",
        names.map((n) => seed(n, 1, 3))
      )
    );

    expect(c.seeds.every((d) => d.verdict === "lower")).toBe(true);
    expect(c.overall.before?.runs).toBe(18);
    expect(c.overall.after?.passed).toBe(6);
    expect(c.overall.verdict).toBe("regressed");
    expect(hasRegression(c)).toBe(true);
  });

  test("a seed in only one baseline is reported, and kept out of the pooled row", () => {
    const c = compareBaselines(
      baseline("1.0.0", [seed("a", 3, 3), seed("gone", 0, 3)]),
      baseline("1.1.0", [seed("a", 3, 3), seed("fresh", 0, 3)])
    );
    const by = new Map(c.seeds.map((d) => [d.seed, d.verdict]));

    expect(by.get("gone")).toBe("dropped");
    expect(by.get("fresh")).toBe("new");
    expect(c.overall.before?.runs).toBe(3);
    expect(c.overall.verdict).toBe("same");
  });

  test("a different model or temperature is not a harness regression", () => {
    const c = compareBaselines(
      baseline("1.0.0", [seed("auth", 10, 10)], "glm"),
      baseline("1.1.0", [seed("auth", 3, 10)], "other-model")
    );

    expect(c.comparable).toBe(false);
    expect(c.seeds[0]?.verdict).toBe("regressed");
    expect(hasRegression(c)).toBe(false);
    expect(renderComparison(c)).toContain("Not like for like");
  });
});

describe("which baseline is 'the previous one'", () => {
  const all = [
    baseline("0.59.0", []),
    baseline("0.59.2", []),
    baseline("0.60.0", []),
    baseline("0.59.9", [], "other-model"),
    baseline("0.9.0", []),
  ];

  test("the highest earlier version on the same model", () => {
    expect(
      previousBaseline({ version: "0.60.0", model: "glm" }, all)?.version
    ).toBe("0.59.2");
    expect(
      previousBaseline({ version: "0.59.1", model: "glm" }, all)?.version
    ).toBe("0.59.0");
  });

  test("versions compare by number, not as text (0.9.0 < 0.59.0)", () => {
    expect(compareVersions("0.9.0", "0.59.0")).toBeLessThan(0);
    expect(compareVersions("0.59.10", "0.59.2")).toBeGreaterThan(0);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(
      previousBaseline({ version: "0.59.0", model: "glm" }, all)?.version
    ).toBe("0.9.0");
  });

  test("nothing earlier → null", () => {
    expect(
      previousBaseline({ version: "0.1.0", model: "glm" }, all)
    ).toBeNull();
    expect(
      previousBaseline({ version: "0.60.0", model: "unseen" }, all)
    ).toBeNull();
  });
});

describe("rendering", () => {
  test("a baseline: a row per seed plus the total, with n and the interval", () => {
    const text = renderBaseline(
      baseline("1.0.0", [seed("auth", 2, 3), seed("math", 3, 3)])
    );

    expect(text).toContain("## Baseline 1.0.0 · glm");
    expect(text).toContain(
      "| auth | 67% (2/3, 21–94) | 5.0 | 90s | 4.0 | type-error×1 |"
    );
    expect(text).toContain("| all | 83% (5/6,");
  });

  test("a comparison names the verdict and says how little three runs show", () => {
    const text = renderComparison(
      compareBaselines(
        baseline("1.0.0", [seed("auth", 3, 3)]),
        baseline("1.1.0", [seed("auth", 2, 3)])
      )
    );

    expect(text).toContain("## 1.0.0 → 1.1.0 · glm");
    expect(text).toContain("lower (not significant)");
    expect(text).toContain("With 3 runs a seed");
    expect(text).not.toContain("Not like for like");
  });
});

describe("reading files back", () => {
  test("a baseline round-trips through JSON", () => {
    const original = baseline("1.0.0", [
      seed("auth", 2, 3),
      seed("query", 0, 3),
    ]);

    expect(parseBaseline(JSON.parse(JSON.stringify(original)))).toEqual(
      original
    );
  });

  test("anything else is refused whole — never half a baseline", () => {
    const good = JSON.parse(
      JSON.stringify(baseline("1.0.0", [seed("auth", 2, 3)]))
    );

    expect(parseBaseline(null)).toBeNull();
    expect(parseBaseline({ ...good, version: 1 })).toBeNull();
    expect(parseBaseline({ ...good, seeds: "auth" })).toBeNull();
    expect(parseBaseline({ ...good, seeds: [{ seed: "auth" }] })).toBeNull();
  });

  test("sweep files give up their run records, and only well-formed ones", () => {
    expect(
      sweepRecords({ seed: "math", records: [run(true), { label: "x" }, null] })
    ).toEqual([run(true)]);
    expect(sweepRecords({ seed: "math" })).toEqual([]);
    expect(sweepRecords("nope")).toEqual([]);
  });

  test("file name: version and a filesystem-safe model id", () => {
    expect(
      baselineFileName({ version: "0.59.2", model: "GLM-5.3-Flash-EXL3" })
    ).toBe("0.59.2--GLM-5.3-Flash-EXL3.json");
    expect(baselineFileName({ version: "1.0.0", model: "z-ai/glm 5.2" })).toBe(
      "1.0.0--z-ai_glm_5.2.json"
    );
  });
});
