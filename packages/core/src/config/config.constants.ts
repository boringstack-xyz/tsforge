/** The "flag on" sentinel + the env var names the harness recognizes. */
export const FLAG_ON = "1";

export const ENV_FLAG = {
  noLspTools: "TSFORGE_NO_LSP_TOOLS",
  tdd: "TSFORGE_TDD",
  webTools: "TSFORGE_WEB",
  // Chrome research bridge: drive the user's real, logged-in Chrome through the
  // tsforge extension (read + navigate only). Opt-in; port + private-host escape.
  browser: "TSFORGE_BROWSER",
  browserPort: "TSFORGE_BROWSER_PORT",
  browserAllowPrivate: "TSFORGE_BROWSER_ALLOW_PRIVATE",
  // Per-send turn cap override for interactive sessions (0 = unlimited).
  maxTurns: "TSFORGE_MAX_TURNS",
  // Optional Stack Exchange API key: 300 → 10,000 requests/day.
  stackExchangeKey: "TSFORGE_STACKEXCHANGE_KEY",
  noScriptTool: "TSFORGE_NO_SCRIPT",
  noPlanThinking: "TSFORGE_NO_PLAN_THINKING",
  noDeferTools: "TSFORGE_NO_DEFER_TOOLS",
  noWarmPrompt: "TSFORGE_NO_WARM_PROMPT",
  noRuleLessons: "TSFORGE_NO_RULE_LESSONS",
  noGitTool: "TSFORGE_NO_GIT_TOOL",
  noGithub: "TSFORGE_NO_GITHUB",
  // Linear integration kill-switch, and the escape hatch that re-exposes the raw
  // `mcp__linear__*` tools alongside the curated verbs (off by default).
  noLinear: "TSFORGE_NO_LINEAR",
  linearRaw: "TSFORGE_LINEAR_RAW",
  // Notion + Sentry integrations: same kill-switch + raw-passthrough pair as Linear.
  noNotion: "TSFORGE_NO_NOTION",
  notionRaw: "TSFORGE_NOTION_RAW",
  noSentry: "TSFORGE_NO_SENTRY",
  sentryRaw: "TSFORGE_SENTRY_RAW",
  // Twenty CRM: an MCP integration like Linear (kill-switch + raw passthrough).
  noTwenty: "TSFORGE_NO_TWENTY",
  twentyRaw: "TSFORGE_TWENTY_RAW",
  // Chatwoot support inbox: a REST integration (no MCP) — instance, token, account.
  noChatwoot: "TSFORGE_NO_CHATWOOT",
  chatwootUrl: "TSFORGE_CHATWOOT_URL",
  chatwootToken: "TSFORGE_CHATWOOT_TOKEN",
  chatwootAccountId: "TSFORGE_CHATWOOT_ACCOUNT_ID",
  // Post-work agent review (auto after a task goes green). On by default; eval
  // sweeps and cost-sensitive headless runs set this to skip the review phase.
  noReview: "TSFORGE_NO_REVIEW",
  basicInput: "TSFORGE_BASIC_INPUT",
  noDelegation: "TSFORGE_NO_DELEGATION",
  expertRescue: "TSFORGE_EXPERT_RESCUE",
  noNearGreenCheckpoint: "TSFORGE_NO_NEAR_GREEN_CHECKPOINT",
  noE2eAcceptance: "TSFORGE_NO_E2E_ACCEPTANCE",
  noNearGreenRotation: "TSFORGE_NO_NEAR_GREEN_ROTATION",
  /** Kill-switch for OSC 8 terminal hyperlinks in gate rows and transcript lines. */
  noOsc8: "TSFORGE_NO_OSC8",
} as const;
