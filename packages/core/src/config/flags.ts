import { FLAG_ON, ENV_FLAG } from "./config.constants";
import { DEFAULT_BRIDGE_PORT } from "../chrome-bridge/chrome-bridge.constants";

/**
 * The ONLY module that reads `process.env` for runtime flags. Read LIVE (on each
 * call, not at import) so per-run/test env changes take effect. (Scripts read
 * their own env directly — they're operational entry points, not library code.)
 */
function isOn(name: string): boolean {
  return process.env[name] === FLAG_ON;
}

/** On unless explicitly switched off with `=0` — for defaults that are ON. */
function notOff(name: string): boolean {
  return process.env[name] !== "0";
}

export const flags = {
  /** Withhold the LSP nav tool set even on existing-code runs (A/B control). */
  noLspTools: (): boolean => isOn(ENV_FLAG.noLspTools),
  /** TDD-first mode: appends test-first guidance to the build prompt AND elevates
   *  the `test-sibling-required` meta-rule to an ERROR — so a logic file the agent
   *  TOUCHES without a test fails the gate (the harness obsesses over tests, not
   *  just suggests them). Quality + strictness out of the box, so DEFAULT ON; set
   *  TSFORGE_TDD=0 to opt out. The error is scoped to changed files (see the rule),
   *  so it never blocks on a repo's pre-existing untested code. */
  tdd: (): boolean => process.env.TSFORGE_TDD !== "0",
  /** Free, local web access (web_fetch + web_search) — opt-in (default OFF) so
   *  eval sweeps stay deterministic and offline. No key, no paid service:
   *  web_fetch extracts locally; web_search uses DuckDuckGo (or a self-hosted
   *  SearXNG via TSFORGE_SEARXNG_URL). */
  webTools: (): boolean => isOn(ENV_FLAG.webTools),
  /** Chrome research bridge — opt-in (default OFF). Starts the localhost bridge
   *  the tsforge extension connects to and advertises the browser_* tools. */
  browser: (): boolean => isOn(ENV_FLAG.browser),
  /** Bridge port (1024–65535); anything else falls back to the default. */
  browserPort: (): number => {
    const n = Number(process.env[ENV_FLAG.browserPort]);

    return Number.isInteger(n) && n >= 1024 && n <= 65_535
      ? n
      : DEFAULT_BRIDGE_PORT;
  },
  /** Let the browser tools open private / loopback hosts (intranet research).
   *  Off by default so injected page text can't aim the logged-in browser at a
   *  router, an internal service, or the bridge itself. */
  browserAllowPrivate: (): boolean => isOn(ENV_FLAG.browserAllowPrivate),
  /** Stack Exchange API key (optional; raises the daily quota). "" when unset. */
  stackExchangeKey: (): string =>
    process.env[ENV_FLAG.stackExchangeKey]?.trim() ?? "",
  /** Per-send turn cap override: a positive integer caps every send, `0` means
   *  unlimited; unset/invalid → undefined (the session picks its default). */
  maxTurns: (): number | undefined => {
    const raw = process.env[ENV_FLAG.maxTurns];
    const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);

    if (!Number.isInteger(n) || n < 0) {
      return undefined;
    }

    return n === 0 ? Number.POSITIVE_INFINITY : n;
  },
  /** Programmatic Tool Calling: advertise the `script` tool. ON by default — it
   *  measurably speeds up read-dependent multi-file work (codemods) and is a no-op
   *  on simple tasks; withhold with TSFORGE_NO_SCRIPT (the A/B / kill switch). It
   *  makes no network calls, so default-on keeps eval sweeps deterministic. */
  scriptTool: (): boolean => !isOn(ENV_FLAG.noScriptTool),
  /** Think while PLANNING (plan mode / greenfield discovery). ON by default:
   *  a plan is the one place where deliberating first pays for itself — every
   *  later turn executes it. Set TSFORGE_NO_PLAN_THINKING=1 for a model whose
   *  template has no thinking toggle or that plans worse with it. */
  planThinking: (): boolean => !isOn(ENV_FLAG.noPlanThinking),
  /** Hold the research-only tools (the Hacker News / Stack Exchange readers)
   *  and their guidance back until the session first searches the web. ON by
   *  default: most sessions write code and never research, and those tools
   *  cost every request about 1.5k tokens. TSFORGE_NO_DEFER_TOOLS=1 offers them from the
   *  first turn, as before. */
  deferResearchTools: (): boolean => !isOn(ENV_FLAG.noDeferTools),
  /** Advertise a large MCP server (Linear: 89 tools, ~35k tokens) as one-line
   *  stubs until the session first uses it, then load its full schemas. ON by
   *  default; the same TSFORGE_NO_DEFER_TOOLS=1 sends every schema in full
   *  from the first turn. */
  deferMcpTools: (): boolean => !isOn(ENV_FLAG.noDeferTools),
  /** At REPL boot, have a LOCAL model server read the tools + system prompt
   *  while the user is still typing, so the first reply does not wait on it
   *  (see Session.warmPrompt). Never sent to a remote API. ON by default;
   *  TSFORGE_NO_WARM_PROMPT=1 turns it off. */
  warmPrompt: (): boolean => !isOn(ENV_FLAG.noWarmPrompt),
  /** Tell a build session which gate rules past sessions tripped most (read
   *  from `~/.tsforge/rule-lessons.json`). ON by default; set
   *  TSFORGE_NO_RULE_LESSONS=1 to keep the prompt identical across machines
   *  (A/B runs) or if the block does not help your model. */
  ruleLessons: (): boolean => !isOn(ENV_FLAG.noRuleLessons),
  /** Withhold the read-only `git_context` tool on existing-code runs (default ON;
   *  set to "1" to force off, e.g. for eval sweeps or non-git workspaces). */
  noGitTool: (): boolean => isOn(ENV_FLAG.noGitTool),
  /** Kill-switch for the whole `github` capability (the git_write / github_read /
   *  github_write tools). The capability is otherwise auto-detected (on iff the
   *  `gh` CLI is installed AND authenticated); set TSFORGE_NO_GITHUB=1 to force it
   *  off (A/B control, or to keep a run purely local). */
  noGithub: (): boolean => isOn(ENV_FLAG.noGithub),
  /** Kill-switch for the `linear` capability (the linear_read / linear_write /
   *  linear_start verbs). The capability is otherwise on iff a `linear` MCP server
   *  is configured AND connected; set TSFORGE_NO_LINEAR=1 to force it off. */
  noLinear: (): boolean => isOn(ENV_FLAG.noLinear),
  /** Offer the Linear MCP server's FULL toolset (`mcp__linear__*`: projects,
   *  milestones, labels, documents, every issue field…) alongside the curated
   *  verbs. ON by default — hiding it left the agent unable to do most of
   *  Linear. TSFORGE_LINEAR_RAW=0 hides it for a smaller tool list. */
  linearRaw: (): boolean => notOff(ENV_FLAG.linearRaw),
  /** Kill-switch for the `notion` capability (notion_read / notion_write); on iff a
   *  `notion` MCP server is configured + connected. */
  noNotion: (): boolean => isOn(ENV_FLAG.noNotion),
  /** Offer the full `mcp__notion__*` toolset alongside the curated verbs. ON
   *  by default; TSFORGE_NOTION_RAW=0 hides it. */
  notionRaw: (): boolean => notOff(ENV_FLAG.notionRaw),
  /** Kill-switch for the `twenty` capability (twenty_read / twenty_write); on iff a
   *  `twenty` MCP server is configured + connected. */
  noTwenty: (): boolean => isOn(ENV_FLAG.noTwenty),
  /** Offer the full `mcp__twenty__*` toolset alongside the curated verbs. ON
   *  by default; TSFORGE_TWENTY_RAW=0 hides it. */
  twentyRaw: (): boolean => notOff(ENV_FLAG.twentyRaw),
  /** Kill-switch for the `chatwoot` capability (chatwoot_read / chatwoot_write). */
  noChatwoot: (): boolean => isOn(ENV_FLAG.noChatwoot),
  /** Chatwoot instance URL, e.g. https://support.example.com. "" when unset. */
  chatwootUrl: (): string => process.env[ENV_FLAG.chatwootUrl]?.trim() ?? "",
  /** Chatwoot user access token (Profile settings → Access token). "" when unset. */
  chatwootToken: (): string =>
    process.env[ENV_FLAG.chatwootToken]?.trim() ?? "",
  /** Chatwoot account id (the number in /app/accounts/<id>/…); undefined when unset. */
  chatwootAccountId: (): number | undefined => {
    const n = Number(process.env[ENV_FLAG.chatwootAccountId]);

    return Number.isInteger(n) && n > 0 ? n : undefined;
  },
  /** Kill-switch for the `sentry` capability (sentry_read / sentry_write); on iff a
   *  `sentry` MCP server is configured + connected. */
  noSentry: (): boolean => isOn(ENV_FLAG.noSentry),
  /** Offer the full `mcp__sentry__*` toolset alongside the curated verbs. ON
   *  by default; TSFORGE_SENTRY_RAW=0 hides it. */
  sentryRaw: (): boolean => notOff(ENV_FLAG.sentryRaw),
  /** Kill-switch for the post-work agent review phase (auto review after a task
   *  goes green). On by default; set TSFORGE_NO_REVIEW=1 to skip it — used by eval
   *  sweeps (determinism/cost) and any run that doesn't want the extra pass. */
  noReview: (): boolean => isOn(ENV_FLAG.noReview),
  /** Fall back to basic readline input (no multiline editor) in interactive mode.
   *  Default OFF — the editor is on. Set to "1" to disable the editor. */
  basicInput: (): boolean => isOn(ENV_FLAG.basicInput),
  /** Withhold model-driven delegation (the `spawn_agent` tool + specialists).
   *  Default OFF — delegation is on. Set to "1" for the A/B control arm (measure
   *  the harness WITHOUT subagents) or to force a pure single-stream run. */
  noDelegation: (): boolean => isOn(ENV_FLAG.noDelegation),
  /** Enable the EXPERT HANDOFF: when a build stalls after the full steering ladder,
   *  hand the blocking file to the configured `capabilities.expert` model. Opt-in
   *  (default OFF) because it makes a live, paid, non-deterministic API call — so
   *  unit tests and eval sweeps that drive a run to a stall never hit it unless they
   *  explicitly ask. Real autonomous builders (the headless web builder, interactive
   *  sessions) turn it on. Without it, a stall parks with all work kept, as before. */
  expertRescue: (): boolean => isOn(ENV_FLAG.expertRescue),
  /** WS-B near-green checkpoint/rollback: when the build reaches a near-green low (1..N
   *  errors) snapshot the scope files, and if the next gate SPRAYS past it (curr >
   *  checkpoint + M) revert to that best instead of letting the model build on the
   *  regression. DEFAULT ON — it's the fix for the near-green oscillation that thrashes real
   *  builds (Phase 0a), and it's deterministic (no network), so every build should get it
   *  without knowing a flag exists. Kill-switch TSFORGE_NO_NEAR_GREEN_CHECKPOINT=1 disables
   *  it (A/B control / escape hatch). Thresholds N=2, M=3 from Phase 0a. */
  nearGreenCheckpoint: (): boolean => !isOn(ENV_FLAG.noNearGreenCheckpoint),
  /** WS-B near-green ROTATION steer (#77): when the build sits at a near-green count but the
   *  SPECIFIC error set rotates for several cycles (the model fixes one error and the fix spawns
   *  another — e.g. extracts a component → its siblings/tests are now missing), inject a
   *  completion-only steer ("finish the files that already have errors; don't create new
   *  files/modules unless the same edit adds their siblings + tests"). This is the last-mile gap
   *  that made green non-deterministic (build17 parked on it; build16 crossed by luck). Count-only
   *  WS-B can't see it (the count never sprays). DEFAULT ON, deterministic (no network); kill with
   *  TSFORGE_NO_NEAR_GREEN_ROTATION=1. Generic — keyed only on rule/file, no stack knowledge. */
  nearGreenRotation: (): boolean => !isOn(ENV_FLAG.noNearGreenRotation),
  /** OSC 8 file:line hyperlinks in the TUI (gate rail + transcript). Off when
   *  TSFORGE_NO_OSC8=1 or stdout is not a TTY. */
  osc8Links: (): boolean => !isOn(ENV_FLAG.noOsc8) && process.stdout.isTTY,
};
