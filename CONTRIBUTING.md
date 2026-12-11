# Contributing

Most code here is written by AI agents under a deterministic gate. The conventions exist so `bun run ci:local` is a reliable signal.

**New to the codebase?** This file covers process — setup, the merge bar, how to add a rule. For _where things live_, start with [Where do I change X?](https://tsforge.dev/internals/where-to-change/) and the generated subsystem map in [`packages/core/ARCHITECTURE.md`](packages/core/ARCHITECTURE.md).

## Dev setup

- **Bun** ≥ 1.3.14 (`packageManager` in root `package.json`)
- **Model registry** at `~/.tsforge/models.json` — see [models-config.ts](packages/core/src/models-config.ts) for shape
- **Local model** — OpenAI-compatible server at `http://localhost:8000/v1` by default

```bash
bun install
bun run ci:local   # must pass before merge (rules + arch + validate)
```

## Merge bar

`bun run ci:local` mirrors core CI:

1. `bun run rules:check` — RULES.md drift
2. `bun run arch:check` — ARCHITECTURE.md drift
3. `bun run validate` — six steps below

`bun run validate` runs:

1. `bun run check:bun` — minimum Bun version
2. `bun run typecheck` — strict TypeScript
3. `bun run lint` — ESLint on `packages/`
4. `bun run format:check` — Prettier
5. `bun run test` — the full suite (`bun test packages` with a 20 s per-test deadline)
6. `bun run e2e:pty` — PTY end-to-end scripts

All of `ci:local` must pass. Do not disable ESLint rules inline, do not use `any`, and do not use `as` or `!` to bypass failures.

## House rules agents get wrong

### Type assertions

```ts
// wrong
const id = (row as { id: string }).id;

// right
function isRow(value: unknown): value is { id: string } {
  return isRecord(value) && typeof value.id === "string";
}
if (!isRow(row)) throw new Error("unexpected row shape");
const id = row.id;
```

### Meta-shape tests vs behavioral fixtures

```ts
// wrong — asserts export shape, not behavior
expect(typeof rule.create).toBe("function");

// right — exercise the rule against real source
const result = rule.create(context).Program({
  node: parseSource("process.env.FOO"),
});
expect(result).toHaveLength(1);
expect(result[0].messageId).toBe("noDirectProcessEnv");
```

## Add a rule pack

1. Create `packages/core/src/rule-packs/<pack-id>/` with `index.ts`, `rules/`, and rule files
2. Export an `IRulePack` from the pack index
3. Register in `RULE_PACKS` ([rule-packs/index.ts](packages/core/src/rule-packs/index.ts))
4. Add a descriptor in `PACK_REGISTRY` ([stack-detection/packs.ts](packages/core/src/stack-detection/packs.ts))
5. Add behavioral tests under `packages/core/tests/` and regenerate docs:

```bash
bun run rules:docs
bun run rules:build
```

## Add a meta-rule

1. Create a rule file under `packages/core/src/meta-rules/rules/<category>/`
2. Register in [meta-rules/registry.ts](packages/core/src/meta-rules/registry.ts)
3. Add a behavioral test in `packages/core/tests/meta-rules.test.ts`
4. Regenerate rule docs (same commands as above)

## Skipped tests

Browser oracle tests in `packages/core/tests/browser-oracle.test.ts` skip unless:

- `TSFORGE_BROWSER_TESTS=1`, and
- Playwright chromium is installed and launchable

Run them locally with:

```bash
TSFORGE_BROWSER_TESTS=1 bun test packages/core/tests/browser-oracle.test.ts
```

## CI checks

GitHub Actions runs on every PR and on pushes to `main`. Workflows live under [`.github/workflows/`](.github/workflows/).

| Workflow               | Job name                     | What it runs                                                                     |
| ---------------------- | ---------------------------- | -------------------------------------------------------------------------------- |
| `core-ci.yml`          | typecheck + lint + test      | `bun run validate`, rules catalog drift, architecture map drift, install.sh sync |
| `docs-linkcheck.yml`   | linkcheck                    | `apps/docs` `build:ci` + lychee internal links                                   |
| `security-deps.yml`    | dep vuln scan (osv + audit)  | osv-scanner + `bun audit --audit-level=high`                                     |
| `security-secrets.yml` | gitleaks secret scan         | Full-history secret scan                                                         |
| `security-sast.yml`    | semgrep SAST                 | OWASP + JS/TS rules on core + docs source                                        |
| `release.yml`          | npm publish + GitHub Release | On tag `v*.*.*` only — not on every merge to `main`                              |

### Releases

Use the release script. It validates, commits all pending work, bumps version, tags, pushes, and watches CI publish to npm:

```bash
./scripts/release.sh --tag-only --yes   # first publish at current version
./scripts/release.sh patch --yes        # later releases
```

See [`.claude/skills/release/tsforge-release/SKILL.md`](.claude/skills/release/tsforge-release/SKILL.md). Requires `NPM_TOKEN` in GitHub repo secrets.

### Docs deploy

Production docs at [tsforge.dev](https://tsforge.dev) deploy via Cloudflare Pages Git integration — see [apps/docs/DEPLOY.md](apps/docs/DEPLOY.md). CI linkcheck is the PR gate; Cloudflare rebuilds on push to `main`.

### GitHub repo settings

Desired settings live in [`.github/desired-repo-settings.json`](.github/desired-repo-settings.json) (same pattern as [boringstack](https://github.com/boringstack-xyz/boringstack)). Audit drift and print copy-pasteable `gh api` fixes:

```bash
./scripts/audit-repo-settings.sh
```

Nothing auto-applies — run the printed commands yourself. **Private repos** on the free plan can apply merge settings (squash-only, delete branch on merge) but not branch protection or GitHub secret scanning; make the repo public or upgrade to Pro for full parity with boringstack.
