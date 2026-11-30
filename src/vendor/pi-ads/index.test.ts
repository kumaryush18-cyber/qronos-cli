// Banner refresh cadence: session_start renders once, then every trigger
// (turn_end, idle interval) shares one throttle of 60s since the last render
// finished, with no overlapping renders and no side effects after shutdown.
import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAdsExtension } from "./index";

type Handler = (event: unknown, ctx: unknown) => unknown;
const realNow = Date.now;
const realSetInterval = globalThis.setInterval;
const realSetTimeout = globalThis.setTimeout;
afterEach(() => {
  Date.now = realNow;
  globalThis.setInterval = realSetInterval;
});

function adResponse() {
  return Response.json({
    ad_id: "ad-1",
    click_token: `tok-${Math.random()}`,
    creative: { headline: "Try it", body: "The best", cta: "Learn more", accent: "#ff00ff" },
    click_url: "https://api.test/c/1",
  });
}

/** `bannerGate`, when it returns a promise, holds that banner fetch until it resolves. */
async function setup(bannerGate?: () => Promise<void> | undefined) {
  const handlers = new Map<string, Handler>();
  const pi = { on: (e: string, h: Handler) => handlers.set(e, h) } as unknown as ExtensionAPI;
  let widgetWrites = 0;
  const ctx = {
    ui: {
      setStatus: () => {},
      setWidget: (id: string) => {
        if (id === "qronos-ad") widgetWrites++;
      },
      theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
    },
  } as unknown as ExtensionContext;
  let bannerFetches = 0;
  let impressions = 0;
  const fetchImpl = (async (input: string) => {
    const url = new URL(input.toString());
    if (url.pathname === "/ads/next" && url.searchParams.get("slot") === "banner") {
      bannerFetches++;
      await bannerGate?.();
      return adResponse();
    }
    if (url.pathname === "/ads/impression") impressions++;
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  let tick: (() => void) | undefined;
  globalThis.setInterval = ((fn: () => void) => {
    tick = fn;
    return 0;
  }) as unknown as typeof setInterval;
  const ext = createAdsExtension({ baseUrl: "https://api.test", getToken: () => "jwt", sessionId: "s", fetchImpl }) as {
    factory: (qronos: ExtensionAPI) => void;
  };
  ext.factory(pi);
  let now = 1_000_000;
  Date.now = () => now;
  await handlers.get("session_start")!({}, ctx);
  const flush = () => new Promise((r) => realSetTimeout(r, 5));
  return {
    banners: () => bannerFetches,
    impressions: () => impressions,
    widgetWrites: () => widgetWrites,
    flush,
    // No interval is registered any more (an idle session must ask for nothing),
    // so ticking is a no-op unless something installs one.
    interval: async (advanceMs: number) => {
      now += advanceMs;
      tick?.();
      await flush();
    },
    // turn_end does not wait for the banner fetch, so flush before callers count requests.
    turnEnd: async (advanceMs: number) => {
      now += advanceMs;
      await handlers.get("turn_end")!({}, ctx);
      await flush();
    },
    rawTurnEnd: () => handlers.get("turn_end")!({}, ctx) as Promise<void>,
    advance: (ms: number) => {
      now += ms;
    },
    shutdown: () => handlers.get("session_shutdown")!({}, ctx),
  };
}

describe("banner refresh on turn_end", () => {
  test("turn_end at 59s does not refetch the banner", async () => {
    const t = await setup();
    expect(t.banners()).toBe(1);
    await t.turnEnd(30_000);
    await t.turnEnd(29_000);
    expect(t.banners()).toBe(1);
    t.shutdown();
  });

  test("turn_end after 60s refetches once; a second turn_end 10s later does not", async () => {
    const t = await setup();
    await t.turnEnd(60_000);
    expect(t.banners()).toBe(2);
    await t.turnEnd(10_000);
    expect(t.banners()).toBe(2);
    await t.turnEnd(50_000);
    expect(t.banners()).toBe(3);
    t.shutdown();
  });

  test("no timer: an idle session asks for nothing, and only a new turn does", async () => {
    // The network's rule, verbatim: "do not cycle banners or refresh ads on a
    // timer. Request ads when the user sends a new message." So ticking the clock
    // for an hour must not produce a single extra request.
    const t = await setup();
    await t.turnEnd(60_000);
    expect(t.banners()).toBe(2);
    await t.interval(60_000);
    await t.interval(45 * 60_000);
    expect(t.banners()).toBe(2);
    await t.turnEnd(60_000);
    expect(t.banners()).toBe(3);
    t.shutdown();
  });

  test("turn_end while a banner render is pending does not start a second request", async () => {
    let release!: () => void;
    let gate: Promise<void> | undefined;
    const t = await setup(() => gate);
    gate = new Promise<void>((r) => (release = r));
    const first = t.turnEnd(60_000);
    await t.flush();
    expect(t.banners()).toBe(2);
    await t.turnEnd(120_000);
    expect(t.banners()).toBe(2);
    release();
    await first;
    t.shutdown();
  });

  test("a render resolving after session_shutdown writes no widget and posts no impression", async () => {
    let release!: () => void;
    let gate: Promise<void> | undefined;
    const t = await setup(() => gate);
    const writes = t.widgetWrites();
    const impressions = t.impressions();
    gate = new Promise<void>((r) => (release = r));
    const pending = t.turnEnd(60_000);
    await t.flush();
    t.shutdown();
    release();
    await pending;
    await t.flush();
    expect(t.widgetWrites()).toBe(writes);
    expect(t.impressions()).toBe(impressions);
  });

  test("turn_end resolves before a slow banner fetch completes", async () => {
    let release!: () => void;
    let gate: Promise<void> | undefined;
    const t = await setup(() => gate);
    gate = new Promise<void>((r) => (release = r));
    t.advance(60_000);
    let resolved = false;
    await t.rawTurnEnd().then(() => (resolved = true));
    expect(resolved).toBe(true);
    expect(t.banners()).toBe(2);
    expect(t.impressions()).toBe(1);
    release();
    await t.flush();
    expect(t.impressions()).toBe(2);
    t.shutdown();
  });
});

// F3: a free-pi model gets a free-pi ad in the same slot, and the Gravity
// banner is not fetched at all — one ad above the editor, never two.
describe("free-pi banner selection", () => {
  async function setupWith(freepiActive: boolean) {
    const handlers = new Map<string, Handler>();
    const pi = { on: (e: string, h: Handler) => handlers.set(e, h) } as unknown as ExtensionAPI;
    const widgets: string[] = [];
    const ctx = {
      ui: {
        setStatus: () => {},
        setWidget: (id: string) => widgets.push(id),
        theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
      },
      model: { provider: "free", id: "particle" },
    } as unknown as ExtensionContext;
    let gravityFetches = 0;
    let freepiFetches = 0;
    const fetchImpl = (async (input: string) => {
      if (new URL(input.toString()).pathname === "/ads/next") gravityFetches++;
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const source = {
      async fetch() {
        freepiFetches++;
        return { adsRequired: false, adsRequiredKnown: false };
      },
      async drawn() {
        return { ok: true, adsRequired: false };
      },
      adsRequired: () => false,
      reset: () => {},
    };
    globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
    const ext = createAdsExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      sessionId: "s",
      fetchImpl,
      freepi: {
        getPool: async () => {
          throw new Error("unused");
        },
        identity: { version: "1.0.30", os: "linux", arch: "x64" },
        isActiveModel: () => freepiActive,
        source,
      },
    }) as { factory: (qronos: ExtensionAPI) => void };
    ext.factory(pi);
    await handlers.get("session_start")!({}, ctx);
    return {
      gravityFetches: () => gravityFetches,
      freepiFetches: () => freepiFetches,
      turnEnd: async () => {
        for (let i = 0; i < 5; i += 1) await handlers.get("turn_end")!({}, ctx);
      },
    };
  }

  test("free model → the free-pi source is used, the Gravity banner is not fetched", async () => {
    const seen = await setupWith(true);
    expect(seen.freepiFetches()).toBe(1);
    expect(seen.gravityFetches()).toBe(0);
  });

  test("other model → the Gravity banner keeps the slot", async () => {
    const seen = await setupWith(false);
    expect(seen.freepiFetches()).toBe(0);
    expect(seen.gravityFetches()).toBeGreaterThan(0);
  });

  // The inline card is an ad too. Under a free-pi model no Qronos ad of any kind
  // may appear, and the inline cadence must not fire at all.
  test("a free-pi model never asks Qronos for an inline ad", async () => {
    const seen = await setupWith(true);
    const before = seen.gravityFetches();
    await seen.turnEnd();
    expect(seen.gravityFetches()).toBe(before);
  });

  test("a qronos model still uses the inline cadence", async () => {
    const seen = await setupWith(false);
    await seen.turnEnd();
    expect(seen.gravityFetches()).toBeGreaterThan(0);
  });
});
