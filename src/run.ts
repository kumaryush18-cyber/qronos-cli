import { checkToken, pollForToken, startDeviceFlow, submitConsent, submitUserConsent, UnauthorizedError } from "./auth-flow";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { clearJwt, loadJwt, saveJwt } from "./credentials";
import { CONSENT_VERSION, REPROMPT_CONSENT_TEXT } from "./consent";
import { showIntro } from "./onboarding";
import type { LaunchOptions } from "./pi-launch";
import type { SelfUpdateOutcome } from "./self-update";
import type { ClientVersionCheck } from "./update-check";
import { CLI_VERSION } from "./version";
import { DEFAULT_MODEL_ID } from "./provider";
import { isFreepiModel } from "./freepi-models";
import { maybeWhatsNew } from "./whats-new";
import { refreshFreepiClientVersion } from "./freepi-client-version";
import { type RunOptions, parseCliArgs } from "./cli-args";
import { PROVIDER_PRESETS } from "./provider";
import type { FirstRunOutcome } from "./first-run";
import { activeConnection, loadConnectionFile, resolveConnectionKey } from "./connection-store";

export interface RunDeps {
  baseUrl: string;
  agentDir: string;
  credentialsPath: string;
  /** Saved endpoint connections. Undefined disables silent pickup and saving. */
  connectionsPath?: string;
  /** Shows the consent screen, returns true on accept. */
  promptConsent: (text?: string) => Promise<boolean>;
  /** Prompts interactively for API key. */
  promptApiKey?: () => Promise<string>;
  /**
   * First-run setup screen. When present it replaces the old "paste a key or
   * do a device login" prompt, which had no way to reach the gateway when the
   * gateway was down. Optional so existing callers and tests keep working.
   */
  firstRun?: () => Promise<FirstRunOutcome>;
  /** Best-effort browser open; must never throw or block. */
  openBrowser: (url: string) => void;
  sleep: (ms: number) => Promise<void>;
  launchPi: (opts: LaunchOptions) => Promise<string | void>;
  log: (message: string) => void;
  /** Startup update check. */
  checkClientVersion: (baseUrl: string, cliVersion: string) => Promise<ClientVersionCheck>;
  /** In-place self-update. */
  maybeSelfUpdate: (action: "notice" | "block", latest: string | undefined) => Promise<SelfUpdateOutcome>;
  /** Required-update relaunch. */
  relaunchLatest?: (latest: string | undefined) => Promise<number | undefined>;
  /** Gravity ad measurement pixel. `getEmailHash` is the pre-hashed account email, if known. */
  startGravityPixel?: (jwt: string, getEmailHash?: () => string | undefined) => (() => string | undefined) | undefined;
  /** The pre-hashed account email from /me. Optional: absent means no attribution. */
  startEmailHash?: () => (() => string | undefined) | undefined;
}

/** Runs the full device-flow login (device code -> consent -> poll), stores the JWT. */
async function loginFlow(deps: RunDeps): Promise<string> {
  const device = await startDeviceFlow(deps.baseUrl);
  deps.log(`\nOpen ${device.verification_uri} and enter code: ${device.user_code}\n`);
  deps.openBrowser(device.verification_uri);

  await submitConsent(deps.baseUrl, device.session_id, CONSENT_VERSION);

  const token = await pollForToken(deps.baseUrl, device.session_id, device.interval, deps.sleep);
  await saveJwt(deps.credentialsPath, token);
  return token;
}

function parseSessionArg(argv: readonly string[], options: RunOptions): { session?: string; error?: string } {
  // One parser only: cli-args.ts already understands --session, -s, -c and -r.
  // (The old copy here scanned argv a second time and could disagree with it.)
  const parsed = parseCliArgs(argv.slice(2));
  if (parsed.kind === "unknown" && /^--?(s|session)$/.test(parsed.arg)) {
    return { error: "Missing value for --session" };
  }
  const raw = options.session ?? (parsed.kind === "run" ? parsed.options?.session : undefined);
  if (!raw) return {};
  if (raw === "latest") return { session: raw };

  try {
    SessionManager.inMemory(process.cwd(), { id: raw });
  } catch (err) {
    return { error: `Invalid --session value: ${err instanceof Error ? err.message : String(err)}` };
  }

  return { session: raw };
}

export async function run(
  deps: RunDeps,
  argv: readonly string[] = process.argv,
  options: RunOptions = {},
): Promise<number> {
  const sessionArg = parseSessionArg(argv, options);
  if (sessionArg.error) {
    deps.log(sessionArg.error);
    return 1;
  }

  // 1. Resolve Provider
  // Mutable: the first-run BYOK path can switch the whole session onto a
  // user-supplied endpoint, so these are decided below as well.
  let providerKey = (options.provider || "qronos").toLowerCase();
  let preset = PROVIDER_PRESETS[providerKey];
  let isDirectThirdParty = providerKey !== "qronos";

  // 2. Resolve API Key / Credentials
  // Priority: CLI flag -> Provider preset env -> QRONOS_API_KEY -> Stored credentials
  let apiKey =
    options.apiKey ||
    (preset ? process.env[preset.envKey] : undefined) ||
    process.env.QRONOS_API_KEY ||
    process.env.OPENAI_API_KEY ||
    process.env.ANTHROPIC_API_KEY;

  let jwt: string | null | undefined = apiKey || (await loadJwt(deps.credentialsPath));
  let consentCurrent = Boolean(apiKey || isDirectThirdParty);

  // 3. Resolve Base URL and Model
  let baseUrl = options.baseUrl || (preset && isDirectThirdParty ? preset.baseUrl : deps.baseUrl);
  let selectedModel = options.model || (preset ? preset.defaultModel : undefined);

  // 3b. A connection saved by the first-run screen takes effect silently, so a
  // returning user never sees setup again. Explicit flags still win.
  if (deps.connectionsPath && !options.provider && !options.baseUrl) {
    const saved = activeConnection(await loadConnectionFile(deps.connectionsPath));
    if (saved) {
      providerKey = saved.provider;
      preset = PROVIDER_PRESETS[providerKey];
      isDirectThirdParty = true;
      baseUrl = saved.baseUrl;
      selectedModel = options.model || saved.model || selectedModel;
      if (!jwt) {
        const savedKey = resolveConnectionKey(saved);
        if (savedKey) {
          jwt = savedKey;
          apiKey = savedKey;
          consentCurrent = true;
        }
      }
    }
  }

  // 3c. Returning gateway users: verify the stored token and re-prompt when the
  // consent text has moved on. Both checks were dropped from this path at some
  // point, so a revoked token or a changed policy was never noticed on startup.
  // Direct third-party keys have no Qronos account to check against.
  if (jwt && !isDirectThirdParty) {
    let seenConsent: string | null | undefined;
    try {
      seenConsent = await checkToken(baseUrl, jwt);
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) {
        // Offline or a 5xx: we cannot verify the token right now. Never block
        // startup on that — the session proceeds and asks again next time.
        seenConsent = undefined;
      } else {
        await clearJwt(deps.credentialsPath);
        jwt = undefined;
      }
    }

    if (jwt && seenConsent === CONSENT_VERSION) {
      // Server confirms the current terms: the pixel may start.
      consentCurrent = true;
    } else if (jwt && seenConsent !== undefined) {
      // null (never recorded) or an older version: both mean "ask again".
      const accepted = await deps.promptConsent(REPROMPT_CONSENT_TEXT);
      if (!accepted) {
        deps.log(
          "Declined. qronos needs you to accept the updated terms to continue; you will be asked again next time.",
        );
        return 1;
      }
      try {
        await submitUserConsent(baseUrl, jwt, CONSENT_VERSION);
        consentCurrent = true;
      } catch (err) {
        // A 5xx or network blip must not block the session; the server asks
        // again next start. A 401 means the token itself is dead, so drop it.
        if (err instanceof UnauthorizedError) {
          await clearJwt(deps.credentialsPath);
          jwt = undefined;
        }
      }
    }
    // `seenConsent === undefined` means the server did not report a version at
    // all (old server, offline, 5xx). We cannot prove consent, so no pixel.
  }

  // If using Qronos default gateway and no key was passed in env or credentials, set the user up.
  if (!jwt && !isDirectThirdParty) {
    const accepted = await deps.promptConsent();
    if (!accepted) {
      deps.log("Declined. Exiting without contacting server.");
      return 1;
    }
    showIntro(deps.log);

    if (deps.firstRun) {
      // The setup screen owns the gateway/byok decision. It never dead-ends: a
      // failed gateway sign-in returns the user to the menu instead of exiting,
      // which is what the old flow did and why a dead backend blocked new users.
      const outcome = await deps.firstRun();

      if (outcome.kind === "quit") {
        deps.log("\nNothing selected. Run `qronos` again when you're ready.\n");
        return 1;
      }

      if (outcome.kind === "gateway") {
        jwt = outcome.token;
        consentCurrent = true;
      } else {
        // BYOK: switch the whole session onto the user's endpoint. The key is
        // held in memory only unless the user asked for it to be stored.
        const conn = outcome.connection;
        providerKey = conn.provider;
        preset = PROVIDER_PRESETS[providerKey];
        isDirectThirdParty = true;
        baseUrl = conn.baseUrl;
        selectedModel = conn.model || selectedModel;
        jwt = outcome.apiKey;
        apiKey = outcome.apiKey;
        consentCurrent = true;
      }
    } else {
      // Legacy path for callers that do not supply the setup screen.
      const enteredKey = await deps.promptApiKey?.();
      if (enteredKey) {
        await saveJwt(deps.credentialsPath, enteredKey);
        jwt = enteredKey;
        consentCurrent = true;
        deps.log("✓ API key saved to ~/.qronos/agent/credentials.json\n");
      } else {
        try {
          jwt = await loginFlow(deps);
          consentCurrent = true;
        } catch {
          deps.log("Device login unreached. You can supply an API key directly:");
          deps.log('  export QRONOS_API_KEY="sk_live_..." && qronos-cli');
          return 1;
        }
      }
    }
  }

  // Fallback token for local Ollama without required auth
  if (!jwt && providerKey === "ollama") {
    jwt = "ollama";
    consentCurrent = true;
  }

  if (!jwt) {
    deps.log(`No API key provided for provider "${providerKey}".`);
    deps.log(`Supply a key with:  qronos-cli --api-key <key>  or  export ${preset?.envKey || "QRONOS_API_KEY"}=<key>`);
    return 1;
  }

  // Version & live model catalog check (when using Qronos gateway)
  let updateLatest: string | undefined;
  let versionCheck: ClientVersionCheck = { action: "ok" };
  if (!isDirectThirdParty) {
    try {
      versionCheck = await deps.checkClientVersion(baseUrl, CLI_VERSION);
      if (versionCheck.action !== "ok") {
        const outcome = await deps.maybeSelfUpdate(versionCheck.action, versionCheck.latest);
        if (outcome === "updated-exit") return 0;
        if (outcome === "blocked") {
          const relaunched = await deps.relaunchLatest?.(versionCheck.latest);
          if (relaunched !== undefined) return relaunched;
          deps.log("qronos-cli is below the required minimum version; update with: npx qronos-cli@latest");
          return 1;
        }
        if (outcome === "notice") {
          updateLatest = versionCheck.latest;
        }
      }
      if (versionCheck.notice) deps.log(versionCheck.notice);
      // The server says whether it proxies the free models. A user's own env wins,
      // so `QRONOS_FREE_PROXY=0` is always a way back to the direct path.
      if (typeof versionCheck.freeProxy === "boolean" && process.env.QRONOS_FREE_PROXY === undefined) {
        process.env.QRONOS_FREE_PROXY = versionCheck.freeProxy ? "1" : "0";
      }
    } catch {
      // Offline or network error: continue gracefully
    }
  }

  // The free models are asked for with the upstream's own client version, not
  // ours; refresh it in the background so the value is theirs, not a guess.
  void refreshFreepiClientVersion().catch(() => {});

  const whatsNew = maybeWhatsNew(CLI_VERSION, deps.agentDir);
  if (whatsNew) deps.log(whatsNew);

  let getGravityContext: (() => string | undefined) | undefined;
  let getEmailHash: (() => string | undefined) | undefined;
  if (consentCurrent) {
    try {
      // The hash is filled in the background by main.ts, so a slow /me never
      // delays the first ad slot; the first request simply goes without it.
      getEmailHash = deps.startEmailHash?.();
      getGravityContext = deps.startGravityPixel?.(jwt, getEmailHash);
    } catch {
      // Gravity analytics pixel is optional; never stop startup
    }
  }

  const activeModel = options.model || versionCheck.model || selectedModel;
  // A free-pi id cannot be chosen with `--model`: the gateway catalogue is read
  // before the free-pi provider loads. Say the way that works instead of
  // letting the gateway answer "unknown model".
  if (options.model && isFreepiModel(options.model) && providerKey === "qronos") {
    deps.log(
      `\n[!] "${options.model}" is not a Qronos gateway model.\n` +
        `    Start without --model, then pick the model inside:  /model\n`,
    );
  }
  if (!activeModel && !isDirectThirdParty) {
    deps.log(
      `\n[!] The server sent no model catalog. Falling back to "${DEFAULT_MODEL_ID}".\n` +
        "    If requests fail, pass one explicitly:  qronos --model <id>   (or set QRONOS_MODEL)\n",
    );
  }
  const catalogModels = versionCheck.models && versionCheck.models.length > 0
    ? versionCheck.models
    : activeModel
      ? [{ id: activeModel, name: activeModel }]
      : undefined;

  const finalSessionId = await deps.launchPi({
    baseUrl,
    jwt,
    agentDir: deps.agentDir,
    session: sessionArg.session,
    provider: providerKey,
    model: activeModel ?? DEFAULT_MODEL_ID,
    models: catalogModels,
    fusion: versionCheck.fusion,
    updateLatest,
    getGravityContext,
    getEmailHash,
    dangerouslySkipPermissions: options.dangerouslySkipPermissions,
  });

  deps.log(
    finalSessionId
      ? `\n⚡ Qronos session ended. Resume anytime:  npx qronos-cli --session ${finalSessionId}`
      : "\n⚡ Qronos session ended. Start again anytime:  npx qronos-cli",
  );
  deps.log("(or install globally:  npm i -g qronos-cli  →  qronos-cli)\n");
  return 0;
}
