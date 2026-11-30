import { describe, expect, test } from "bun:test";

import { createFreepiProviderExtension, proxyHeaders } from "../src/freepi-provider";

/** The shape the thread hands to `registerProvider`, narrowed to what we check. */
interface Registration {
  name: string;
  baseUrl: string;
  apiKey: string;
  models: Array<{ id: string; name: string; baseUrl: string }>;
}

async function registerProxyMode(): Promise<Registration> {
  let captured: Registration | undefined;
  const qronos = {
    registerProvider: (_name: string, config: Registration) => {
      captured = config;
    },
  };
  const extension = createFreepiProviderExtension({
    proxy: { serverBaseUrl: "https://api.qronos.me", jwt: "jwt-123", deviceId: "abcdefghij0123456789" },
  });
  await (extension as { factory: (q: unknown) => Promise<void> }).factory(qronos);
  if (!captured) throw new Error("the proxy provider registered nothing");
  return captured;
}

describe("proxy mode registration", () => {
  test("points at our gateway, never at the partner", async () => {
    const registered = await registerProxyMode();
    expect(registered.baseUrl).toBe("https://api.qronos.me/api/cli/free");
    for (const model of registered.models) {
      expect(model.baseUrl).toBe("https://api.qronos.me/api/cli/free");
    }
  });

  test("names no partner anywhere in what it registers", async () => {
    const registered = await registerProxyMode();
    const text = JSON.stringify(registered).toLowerCase();
    expect(text).not.toContain("freepi");
    expect(text).not.toContain("particle");
    expect(text).not.toContain("deepseek");
    expect(text).not.toContain("glm");
  });

  test("offers exactly the four neutral models", async () => {
    const registered = await registerProxyMode();
    expect(registered.models.map((model) => model.id)).toEqual([
      "standard-1",
      "standard-2",
      "standard-3",
      "standard-4",
    ]);
  });

  test("registers even with no access to a pool, because the gateway holds the tokens", async () => {
    const registered = await registerProxyMode();
    expect(registered.models).toHaveLength(4);
  });
});

describe("the headers a proxied request carries", () => {
  test("a device id and this machine's real OS", () => {
    const headers = proxyHeaders("abcdefghij0123456789");
    expect(headers["x-device-id"]).toBe("abcdefghij0123456789");
    expect(["macos", "windows", "linux", "other"]).toContain(headers["x-client-os"]!);
  });

  test("no partner session header and no partner version header", () => {
    const headers = proxyHeaders("abcdefghij0123456789");
    expect(headers["x-session-id"]).toBeUndefined();
    expect(headers["x-client-version"]).toBeUndefined();
  });
});
