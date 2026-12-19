import type {
  EditTools,
  IChatMessage,
  ICompleteOptions,
  IModelResponse,
  IProvider,
  IOpenAICompatibleConfig,
} from "./inference.types";
import { ModelRequestError, isRetryableStreamDrop } from "./inference.types";
import { PROVIDER_LIMITS } from "./inference.constants";
import { fetchWithRetry, isTransientNetworkError } from "./transport";
import { parseResponse } from "./wire";
import { streamResponse } from "./stream";
import {
  buildRequestBody,
  buildRequestHeaders,
  chatCompletionsUrl,
  latchesThinking,
} from "./request";

export { salvageToolCalls, salvageFusedToolName } from "./wire";

/** A finite, non-negative number, or the fallback — for timing knobs that flow
 *  into AbortSignal.timeout() (throws a RangeError outside [0, MAX_SAFE_INTEGER]).
 *  Undefined/NaN/Infinity/negative all degrade to the fallback. */
function finiteNonNegative(
  value: number | undefined,
  fallback: number
): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

/** Final statuses that mean "this endpoint is down", not "this request is
 *  wrong": worth trying the next endpoint for. */
const FAILOVER_HTTP: ReadonlySet<number> = new Set([502, 503, 529]);

/** Extra attempts for a stream that died before saying anything. */
const STREAM_DROP_RETRIES = 2;

/**
 * Talks to any OpenAI-compatible `/chat/completions` endpoint — which Ollama,
 * vLLM, and llama.cpp all expose for a local Qwen3.6. Supports streaming: pass
 * `onToken` to receive reasoning + content tokens as they arrive. The wire
 * mapping lives in ./wire, the SSE assembly in ./stream, and connection retry in
 * ./transport — this class just orchestrates one request.
 */
export class OpenAICompatibleProvider implements IProvider {
  /** DeepSeek 400s when thinking is toggled mid-conversation: a thinking-ENABLED
   *  request rejects a history whose earlier assistant turns have no
   *  `reasoning_content`. The harness runs interactive turns thinking-OFF (fast
   *  streaming) and flips thinking ON for gate-repair — on DeepSeek that mixed
   *  history is rejected. So for DeepSeek we LATCH the session's first thinking
   *  mode and reuse it for every later turn (never flip). Other providers keep
   *  per-turn control. `pinned` records whether the latch has been set. */
  /** Index into `[baseUrl, ...fallbackBaseUrls]` of the endpoint that last
   *  answered — tried first on the next request. */
  private endpoint = 0;
  private thinkingPinned = false;
  private pinnedThinking: boolean | undefined;

  /** Optional fields THIS endpoint has already rejected as unsupported.
   *
   *  Retrying per call fixes the call but keeps sending a request the server
   *  will refuse — measured on a live box: ~300 rejections an hour, every one
   *  a wasted round trip, and every one an error in the server's own metrics
   *  pointing at a bug that was already handled. Learning it once takes that
   *  to a single rejection per endpoint. */
  private readonly unsupported = new Set<keyof ICompleteOptions>();

  constructor(private cfg: IOpenAICompatibleConfig) {}

  /** For DeepSeek, force every turn to the session's first thinking mode (see
   *  `thinkingPinned`); a no-op for other providers. */
  private withPinnedThinking(opts: ICompleteOptions): ICompleteOptions {
    if (!latchesThinking(this.cfg)) {
      return opts;
    }

    if (!this.thinkingPinned) {
      this.pinnedThinking = opts.enableThinking;
      this.thinkingPinned = true;
    }

    return { ...opts, enableThinking: this.pinnedThinking };
  }

  /** Hot-swap the endpoint/model/key (used by `/model` to switch live): the
   *  running session keeps this provider reference and picks up the new config on
   *  its next request — no restart. */
  reconfigure(cfg: IOpenAICompatibleConfig): void {
    this.cfg = cfg;
    this.endpoint = 0;
    // What one endpoint refuses says nothing about the next one.
    this.unsupported.clear();
    // …and neither does its thinking latch: a /model switch from DeepSeek used
    // to carry the old session's pinned thinking mode to the new endpoint.
    this.thinkingPinned = false;
    this.pinnedThinking = undefined;
  }

  /** The active model's plan-thinking setting (undefined = on). */
  get planThinking(): boolean | undefined {
    return this.cfg.planThinking;
  }

  /** The active model's ordinary-turn thinking setting (undefined = none). */
  get thinking(): boolean | undefined {
    return this.cfg.thinking;
  }

  /** The active model's edit-tool setting (undefined = both). */
  get editTools(): EditTools | undefined {
    return this.cfg.editTools;
  }

  /** The current config — read by the CLI for the model/endpoint status line. */
  get config(): IOpenAICompatibleConfig {
    return this.cfg;
  }

  async complete(
    messages: IChatMessage[],
    opts: ICompleteOptions = {}
  ): Promise<IModelResponse> {
    // Count tokens already forwarded to the caller's onToken: the unsupported-
    // field retry below RE-SENDS the whole request with the SAME sink, so if
    // the first attempt had already streamed output, the retry would emit
    // every token twice (duplicated answer in the transcript). In every
    // observed shape the rejection is an HTTP 400 or the FIRST SSE event —
    // zero tokens forwarded — so gating the retry on that loses nothing real
    // while making duplication impossible.
    let forwarded = 0;
    const counted: ICompleteOptions =
      opts.onToken === undefined
        ? opts
        : {
            ...opts,
            onToken: (text, channel) => {
              forwarded += 1;
              opts.onToken?.(text, channel);
            },
          };
    const known = this.withoutKnownUnsupported(counted);

    try {
      return await this.sendRidingOutDrops(messages, known);
    } catch (err) {
      // An endpoint that rejects ONE optional field would otherwise fail every
      // call for the life of the process. vLLM's V2 model runner does exactly
      // this with `thinking_token_budget`, which the scratch path sets by
      // default — so every from-scratch build 400s, and (before this) each
      // failure looked like the model simply saying nothing.
      const offending = forwarded === 0 ? unsupportedField(known, err) : null;

      if (offending === null) {
        throw err;
      }

      // Remember, so the next call never asks for it again.
      this.unsupported.add(offending);

      return await this.send(messages, this.withoutKnownUnsupported(known));
    }
  }

  /**
   * `send`, again, when the stream died having produced nothing worth keeping.
   *
   * The connect retry covers failures BEFORE the body is read. This covers the
   * ones just after: a socket reset a second into the stream used to end the
   * turn although the model had not said anything yet. Retried only when the
   * partial is disposable (see {@link isDisposablePartial}) — real content or
   * a tool call goes to the caller, which salvages it — and never for a
   * timeout or the caller's own abort, which the loop handles itself.
   */
  private async sendRidingOutDrops(
    messages: IChatMessage[],
    opts: ICompleteOptions
  ): Promise<IModelResponse> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.send(messages, opts);
      } catch (err) {
        if (
          attempt >= STREAM_DROP_RETRIES ||
          opts.signal?.aborted === true ||
          !isRetryableStreamDrop(err)
        ) {
          throw err;
        }
      }
    }
  }

  private withoutKnownUnsupported(opts: ICompleteOptions): ICompleteOptions {
    if (this.unsupported.size === 0) {
      return opts;
    }

    // Cleared to undefined rather than filtered out: every one of these is an
    // optional field, and the request builder already treats undefined as
    // "don't send". Walking the KNOWN field list keeps this typed — filtering
    // `Object.entries` would hand back plain strings.
    const next: ICompleteOptions = { ...opts };

    for (const { option } of OPTIONAL_FIELDS) {
      if (this.unsupported.has(option)) {
        next[option] = undefined;
      }
    }

    return next;
  }

  /**
   * POST to the endpoint that last answered, failing over through
   * `fallbackBaseUrls` when it cannot be reached. With no fallbacks this is
   * exactly one `fetchWithRetry` on `baseUrl`, as before.
   *
   * Each endpoint first gets only the QUICK retry budget: a long
   * `connectRetryMs` (set so an unattended build rides out a server restart)
   * would otherwise be spent in full on a dead box before the live one was
   * tried. If every endpoint is down, the long budget is then spent waiting
   * for the current one to come back.
   */
  private async fetchFromAnyEndpoint(
    doFetch: typeof fetch,
    headers: Record<string, string>,
    body: string,
    signal: AbortSignal | undefined
  ): Promise<Response> {
    const urls = [this.cfg.baseUrl, ...(this.cfg.fallbackBaseUrls ?? [])];
    // Guard the timing knobs the same way request.ts guards its numeric params:
    // a NaN/Infinity/negative value reaches AbortSignal.timeout() downstream and
    // throws a RangeError, killing the request. Fall back to the default instead.
    const timeoutMs = finiteNonNegative(
      this.cfg.timeoutMs,
      PROVIDER_LIMITS.requestTimeoutMs
    );
    const budget = finiteNonNegative(
      this.cfg.connectRetryMs,
      PROVIDER_LIMITS.connectRetryMs
    );
    const post = async (index: number, retryMs: number): Promise<Response> =>
      fetchWithRetry(
        doFetch,
        chatCompletionsUrl(urls[index] ?? this.cfg.baseUrl),
        headers,
        body,
        timeoutMs,
        signal,
        retryMs
      );

    if (urls.length === 1) {
      return post(0, budget);
    }

    const quick = Math.min(budget, PROVIDER_LIMITS.connectRetryMs);
    let firstError: unknown;
    let firstDown: Response | undefined;

    for (let k = 0; k < urls.length; k += 1) {
      const index = (this.endpoint + k) % urls.length;

      try {
        const res = await post(index, quick);

        if (!FAILOVER_HTTP.has(res.status)) {
          this.endpoint = index;

          return res;
        }

        firstDown ??= res;
      } catch (err) {
        if (signal?.aborted === true || !isTransientNetworkError(err)) {
          throw err;
        }

        firstError ??= err;
      }
    }

    if (budget > quick) {
      return post(this.endpoint, budget);
    }

    if (firstDown !== undefined) {
      return firstDown;
    }

    throw firstError;
  }

  private async send(
    messages: IChatMessage[],
    opts: ICompleteOptions
  ): Promise<IModelResponse> {
    const effectiveOpts = this.withPinnedThinking(opts);
    const doFetch = this.cfg.fetch ?? fetch;
    const streaming = effectiveOpts.onToken !== undefined;
    const headers = buildRequestHeaders(this.cfg);
    const body = JSON.stringify(
      buildRequestBody(this.cfg, messages, effectiveOpts, streaming)
    );

    // Retry transient CONNECTION blips (socket close / unable-to-connect) — the
    // connect happens before any stream starts, so retrying is safe for both
    // streaming and non-streaming. Essential for a long-running CLI; also stops
    // a network hiccup from wrecking an eval run.
    const res = await this.fetchFromAnyEndpoint(
      doFetch,
      headers,
      body,
      effectiveOpts.signal
    );

    if (!res.ok) {
      throw new ModelRequestError(res.status, await responseDetail(res));
    }

    if (effectiveOpts.onToken !== undefined) {
      return streamResponse(
        res,
        effectiveOpts.onToken,
        effectiveOpts.ttsrManager
      );
    }

    const data: unknown = await res.json();

    return parseResponse(data);
  }
}

/** Optional request fields, paired with the option that produces them, so a
 *  "not supported" rejection can be answered by dropping just that one. */
const OPTIONAL_FIELDS: readonly {
  wire: string;
  option: keyof ICompleteOptions;
}[] = [
  { wire: "thinking_token_budget", option: "thinkingTokenBudget" },
  { wire: "response_format", option: "responseFormat" },
  { wire: "reasoning_effort", option: "reasoningEffort" },
];

/**
 * The same options minus one field the server just said it does not support,
 * or null when this error is not that.
 *
 * Deliberately narrow: only a 4xx that NAMES a field we sent, and only fields
 * that are optimisations rather than instructions. Retrying blind would hide
 * real request errors; dropping `messages` or `tools` would silently change
 * what was asked.
 */
function unsupportedField(
  opts: ICompleteOptions,
  err: unknown
): keyof ICompleteOptions | null {
  if (!(err instanceof ModelRequestError) || !err.isPermanent) {
    return null;
  }

  const detail = err.detail.toLowerCase();
  const offending = OPTIONAL_FIELDS.find(
    (f) =>
      opts[f.option] !== undefined &&
      detail.includes(f.wire) &&
      (detail.includes("not supported") ||
        detail.includes("unsupported") ||
        detail.includes("not yet supported") ||
        detail.includes("unrecognized") ||
        detail.includes("unknown"))
  );

  return offending?.option ?? null;
}

async function responseDetail(res: Response): Promise<string> {
  try {
    return (await res.text()).trim().slice(0, 1000);
  } catch {
    return "";
  }
}
