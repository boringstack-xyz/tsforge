import type { IChatMessage, ITokenUsage } from "./inference.types";

/**
 * How many tokens the model may still generate before the context window is
 * full.
 *
 * vLLM (and DeepSeek's API) reject a request outright when prompt + max_tokens
 * exceeds the window — it does not matter that the reply would have been short.
 * With a fixed max_tokens sized for whole-file output, a prompt that fits
 * comfortably is refused once it comes within that fixed amount of the limit,
 * and the loop then compacts a context that did not need it. Sizing the cap to
 * the room actually left avoids both.
 */

/** Slack between the estimate and the hard limit (chat-template tokens). */
export const OUTPUT_HEADWAY_TOKENS = 64;

/** Never cap below this. A request that cannot fit even this much is genuinely
 *  out of room: let the server refuse it so overflow recovery compacts. */
export const MIN_OUTPUT_TOKENS = 512;

/** Characters per token for text the server has not counted yet. Deliberately
 *  low (code and JSON tokenize densely): over-counting only trims the cap. */
const CHARS_PER_TOKEN = 3;

/** Characters added to the conversation after the last assistant turn — tool
 *  results and injected notes the last usage report could not have counted. */
export function charsSinceLastReply(messages: readonly IChatMessage[]): number {
  let chars = 0;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];

    if (m === undefined || m.role === "assistant") {
      break;
    }

    chars += m.content.length;
  }

  return chars;
}

/**
 * Tokens left for the reply, or undefined when it cannot be known (no window
 * configured, or no usage reported yet — a first call is never near the limit).
 *
 * After the last call the context held `promptTokens + completionTokens`;
 * everything since is estimated from its length.
 */
export function outputRoom(args: {
  contextWindow: number | undefined;
  lastUsage: ITokenUsage | undefined;
  messages: readonly IChatMessage[];
}): number | undefined {
  const { contextWindow, lastUsage } = args;

  if (
    contextWindow === undefined ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0 ||
    lastUsage === undefined
  ) {
    return undefined;
  }

  const held =
    lastUsage.promptTokens +
    lastUsage.completionTokens +
    Math.ceil(charsSinceLastReply(args.messages) / CHARS_PER_TOKEN);

  return contextWindow - held - OUTPUT_HEADWAY_TOKENS;
}

/** The token cap to send: the configured one, lowered to the room left. */
export function fitOutputTokens(
  configured: number,
  room: number | undefined
): number {
  if (room === undefined || !Number.isFinite(room)) {
    return configured;
  }

  return Math.min(configured, Math.max(Math.floor(room), MIN_OUTPUT_TOKENS));
}
