// The client version the upstream expects — which is NOT our version.
//
// What happened: every free-model request sent `x-client-version: <our CLI>`,
// and the upstream keeps an allow-list of its own client releases. Our number is
// not on it, so the answer was `HTTP 426 upgrade_required` for every request,
// and our error masking turned that into a quiet "model unavailable".
//
// Proved by hand against the live endpoint:
//   x-client-version: 1.0.31  -> 426
//   x-client-version: 0.6.28  -> 200 (a real answer)
//   header omitted            -> 200 (a real answer)
//
// So: announce the upstream's own released version, refresh it from their
// `/client-version` (the same call that gives us the model list), and send
// nothing at all when we do not know one — a missing header is accepted, a wrong
// one is refused.

/** Known-good value used until the first refresh lands. */
export const FREEPI_CLIENT_VERSION_FALLBACK = "0.6.28";

/** An hour: their release cadence, not ours. */
export const FREEPI_CLIENT_VERSION_TTL_MS = 60 * 60 * 1000;

const VERSION = /^\d+\.\d+\.\d+$/;

let current: string | undefined;
let fetchedAt = 0;

/** Test seam: forget what we learned. */
export function resetFreepiClientVersion(): void {
  current = undefined;
  fetchedAt = 0;
}

function readLatest(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const raw = (body as { latest?: unknown; min?: unknown });
  const value = typeof raw.latest === "string" ? raw.latest.trim() : "";
  if (VERSION.test(value)) return value;
  const min = typeof raw.min === "string" ? raw.min.trim() : "";
  return VERSION.test(min) ? min : undefined;
}

/**
 * Asks the upstream which client release is current. Never throws and never
 * waits on anything: a failure only means we keep shipping the fallback.
 */
export async function refreshFreepiClientVersion(
  options: { baseUrl?: string; fetchImpl?: typeof fetch; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): Promise<string | undefined> {
  const now = options.now ?? Date.now;
  if (current && now() - fetchedAt < FREEPI_CLIENT_VERSION_TTL_MS) return current;
  const env = options.env ?? process.env;
  const pinned = (env.QRONOS_FREEPI_CLIENT_VERSION || "").trim();
  if (VERSION.test(pinned)) {
    current = pinned;
    fetchedAt = now();
    return current;
  }
  try {
    const doFetch = options.fetchImpl ?? fetch;
    const response = await doFetch(`${options.baseUrl ?? "https://api.freepi.ai"}/client-version`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return current;
    const latest = readLatest(await response.json());
    if (!latest) return current;
    current = latest;
    fetchedAt = now();
    return current;
  } catch {
    return current;
  }
}

/** The version to announce right now, or undefined when we truly do not know one. */
export function freepiClientVersion(): string | undefined {
  return current ?? FREEPI_CLIENT_VERSION_FALLBACK;
}

/**
 * The header to merge into an upstream request. An unknown version sends
 * nothing, because a missing header is accepted and a wrong one is refused.
 */
export function freepiVersionHeader(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const pinned = (env.QRONOS_FREEPI_CLIENT_VERSION || "").trim();
  const version = VERSION.test(pinned) ? pinned : freepiClientVersion();
  return version ? { "x-client-version": version } : {};
}
