import { describe, expect, test } from "bun:test";

import { fetchFreepiAd, sendFreepiImpression } from "../src/freepi-ads";
import { proxyAdHeaders } from "../src/freepi-ads";

const proxy = { baseUrl: "https://api.qronos.me/api/cli/free", jwt: "jwt-abc", deviceId: "abcdefghij0123456789" };

/** A fetch that records the one call and answers with a fixed body. */
function recorder(answer: { status: number; body?: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const text = answer.body === undefined ? "" : JSON.stringify(answer.body);
    return new Response(text, { status: answer.status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("proxy mode asks our gateway, not the partner", () => {
  test("the ad request goes to our domain with our key and this machine's id", async () => {
    const { calls, fetchImpl } = recorder({
      status: 200,
      body: { ad_id: "ad-1", click_token: "tok-1", headline: "A short line", click_url: "https://example.com/x" },
    });
    const result = await fetchFreepiAd({ proxy, identity: { version: "1.0.34" } as never, fetchImpl }, "banner", "how do I sort a list");
    expect(result.ad?.line).toBe("A short line");
    const call = calls[0]!;
    expect(call.url.startsWith("https://api.qronos.me/api/cli/free/ads/next?")).toBe(true);
    expect(call.url).toContain("slot=banner");
    const headers = call.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer jwt-abc");
    expect(headers["x-device-id"]).toBe("abcdefghij0123456789");
    // No partner header: the gateway holds the token and sets those itself.
    expect(headers["x-session-id"]).toBeUndefined();
    expect(headers["x-client-version"]).toBeUndefined();
  });

  test("no conversation and no ad still costs nothing and names no partner", async () => {
    const { calls, fetchImpl } = recorder({ status: 204 });
    const result = await fetchFreepiAd({ proxy, identity: { version: "1.0.34" } as never, fetchImpl }, "inline");
    expect(result.ad).toBeUndefined();
    expect(result.note).toBe("204 no ad");
    expect(calls[0]!.url).not.toContain("freepi");
  });

  test("an impression is posted to our domain, and only when the ad was drawn", async () => {
    const skipped = recorder({ status: 200 });
    const nothing = await sendFreepiImpression(
      { proxy, identity: { version: "1.0.34" } as never, fetchImpl: skipped.fetchImpl },
      { adId: "ad-1", clickToken: "tok-1" },
      { impFired: false },
    );
    expect(nothing.skipped).toBe(true);
    expect(skipped.calls).toHaveLength(0);

    const { calls, fetchImpl } = recorder({ status: 200, body: { ok: true } });
    const counted = await sendFreepiImpression(
      { proxy, identity: { version: "1.0.34" } as never, fetchImpl },
      { adId: "ad-1", clickToken: "tok-1" },
      { impFired: true },
    );
    expect(counted.ok).toBe(true);
    expect(calls[0]!.url).toBe("https://api.qronos.me/api/cli/free/ads/impression");
    expect(String(calls[0]!.init.body)).toContain("\"imp_fired\":true");
  });

  test("a failing gateway is no ad, never a crash", async () => {
    const fetchImpl = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    const result = await fetchFreepiAd({ proxy, identity: { version: "1.0.34" } as never, fetchImpl }, "banner");
    expect(result.ad).toBeUndefined();
    expect(result.note).toBe("http 503");
  });

  test("the headers carry nothing but our key and the device id", () => {
    const headers = proxyAdHeaders(proxy);
    expect(Object.keys(headers).sort()).toEqual(["Accept", "Authorization", "x-device-id"]);
  });
});
