// The free models as the published CLI knows them: neutral ids only.
//
// When the server proxies the free models (it says so with `freeProxy` on
// `/client-version`), the client never names the partner and never calls it. It
// asks `standard-1…4`, and the gateway maps that to a real model on its side.
//
// A user who picked `particle` under an older build keeps working: the alias map
// below translates a saved id instead of forgetting the choice.

import type { FreepiCatalogModel } from "./freepi-models";
import { FREEPI_CONTEXT_WINDOW, FREEPI_MAX_TOKENS } from "./freepi-models";

/** Where the gateway serves the free models. */
export const FREE_PROXY_PATH = "/api/cli/free";

/** The catalogue the user sees in `/model`. No partner name anywhere. */
export const FREE_PROXY_MODELS: readonly FreepiCatalogModel[] = [
  { id: "standard-1", name: "Standard 1 · fastest", contextWindow: FREEPI_CONTEXT_WINDOW, maxTokens: FREEPI_MAX_TOKENS },
  { id: "standard-2", name: "Standard 2 · quick", contextWindow: FREEPI_CONTEXT_WINDOW, maxTokens: FREEPI_MAX_TOKENS },
  { id: "standard-3", name: "Standard 3 · long context", contextWindow: FREEPI_CONTEXT_WINDOW, maxTokens: FREEPI_MAX_TOKENS },
  { id: "standard-4", name: "Standard 4 · balanced", contextWindow: FREEPI_CONTEXT_WINDOW, maxTokens: FREEPI_MAX_TOKENS },
];

/** The real ids this build used before the proxy, so a saved choice still works. */
const LEGACY_IDS: Record<string, string> = {
  particle: "standard-1",
  "deepseek-v4-flash": "standard-2",
  "deepseek-v4.1-flash": "standard-3",
  "glm-5.3-flash": "standard-4",
};

/** The neutral id for anything a saved session or an old picker may hold. */
export function toProxyModelId(id: unknown): string | undefined {
  if (typeof id !== "string") return undefined;
  const wanted = id.trim().toLowerCase();
  if (!wanted) return undefined;
  if (FREE_PROXY_MODELS.some((model) => model.id === wanted)) return wanted;
  return LEGACY_IDS[wanted];
}

/** The base URL an OpenAI-compatible adapter needs to reach the gateway. */
export function freeProxyBaseUrl(serverBaseUrl: string): string {
  return `${serverBaseUrl.replace(/\/+$/, "")}${FREE_PROXY_PATH}`;
}

/**
 * A stable id for this machine.
 *
 * The upstream objects when one account appears from two places at once, so the
 * gateway needs a way to tell machines apart. This id is random once and kept;
 * it never describes the hardware, so it is not a fingerprint.
 */
export function makeDeviceId(random: () => number = Math.random): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "";
  for (let index = 0; index < 20; index += 1) {
    id += alphabet[Math.floor(random() * alphabet.length) % alphabet.length];
  }
  return id;
}

/** True when a stored id looks usable. */
export function isDeviceId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9]{20}$/.test(value);
}
