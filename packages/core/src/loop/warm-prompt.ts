import { flags } from "../config/flags";
import { isPrivateHost } from "../lib/net/ssrf";

/** Hostname suffixes that only resolve on a local network. */
const LOCAL_SUFFIX = /\.(?:lan|local|localdomain|home|internal)$/iu;

/**
 * Whether the model endpoint is one we may send an unprompted warm-up request
 * to: a server on this machine or this network. A remote API bills the same
 * request, so it is never warmed. TSFORGE_NO_WARM_PROMPT=1 turns it off.
 */
export function shouldWarmPrompt(baseUrl: string | undefined): boolean {
  if (!flags.warmPrompt() || baseUrl === undefined) {
    return false;
  }

  let host: string;

  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return false;
  }

  // isPrivateHost matches by prefix (right for blocking, where a false
  // positive is safe); here a false positive bills someone, so only a literal
  // address counts.
  const literal = /^[0-9.]+$/u.test(host) || host.includes(":");

  return (
    host === "localhost" ||
    (literal && isPrivateHost(host)) ||
    LOCAL_SUFFIX.test(host)
  );
}
