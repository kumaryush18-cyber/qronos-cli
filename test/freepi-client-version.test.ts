import { afterEach, describe, expect, it } from "bun:test";

import {
  FREEPI_CLIENT_VERSION_FALLBACK,
  FREEPI_CLIENT_VERSION_TTL_MS,
  freepiClientVersion,
  freepiVersionHeader,
  refreshFreepiClientVersion,
  resetFreepiClientVersion,
} from "../src/freepi-client-version";
import { FREEPI_UPGRADE_MESSAGE, maskFreepiError } from "../src/freepi-errors";

const reply = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

afterEach(() => resetFreepiClientVersion());

describe("the version we announce upstream", () => {
  it("starts from a value that is known to be accepted", () => {
    resetFreepiClientVersion();
    expect(freepiClientVersion()).toBe(FREEPI_CLIENT_VERSION_FALLBACK);
    expect(freepiVersionHeader({}).valueOf()).toEqual({ "x-client-version": FREEPI_CLIENT_VERSION_FALLBACK });
  });

  it("is never our own CLI version", () => {
    resetFreepiClientVersion();
    const value = freepiVersionHeader({})["x-client-version"]!;
    expect(value).toMatch(/^\d+\.\d+\.\d+$/);
    expect(value).not.toBe("1.0.31");
  });

  it("takes the upstream's latest release", async () => {
    resetFreepiClientVersion();
    const version = await refreshFreepiClientVersion({ fetchImpl: reply({ min: "0.6.28", latest: "0.6.31" }) });
    expect(version).toBe("0.6.31");
    expect(freepiVersionHeader({})["x-client-version"]).toBe("0.6.31");
  });

  it("falls back to the minimum when latest is missing", async () => {
    resetFreepiClientVersion();
    expect(await refreshFreepiClientVersion({ fetchImpl: reply({ min: "0.6.29" }) })).toBe("0.6.29");
  });

  it("ignores a shape it cannot use and keeps the old value", async () => {
    resetFreepiClientVersion();
    await refreshFreepiClientVersion({ fetchImpl: reply({ latest: "0.6.31" }) });
    expect(await refreshFreepiClientVersion({ fetchImpl: reply({ latest: "banana" }, 200), now: () => Date.now() + FREEPI_CLIENT_VERSION_TTL_MS + 1 })).toBe("0.6.31");
  });

  it("survives a network failure", async () => {
    resetFreepiClientVersion();
    const failing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await refreshFreepiClientVersion({ fetchImpl: failing })).toBeUndefined();
    // The fallback still ships, so the request is not refused for a missing header.
    expect(freepiVersionHeader({})["x-client-version"]).toBe(FREEPI_CLIENT_VERSION_FALLBACK);
  });

  it("does not ask again inside the hour", async () => {
    resetFreepiClientVersion();
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ latest: "0.6.31" }), { status: 200 });
    }) as unknown as typeof fetch;
    await refreshFreepiClientVersion({ fetchImpl: counting });
    await refreshFreepiClientVersion({ fetchImpl: counting });
    expect(calls).toBe(1);
  });

  it("lets the owner pin a version without a release", () => {
    resetFreepiClientVersion();
    expect(freepiVersionHeader({ QRONOS_FREEPI_CLIENT_VERSION: "0.6.28" })["x-client-version"]).toBe("0.6.28");
  });

  it("ignores a pinned value that is not a version", () => {
    resetFreepiClientVersion();
    expect(freepiVersionHeader({ QRONOS_FREEPI_CLIENT_VERSION: "latest" })["x-client-version"]).toBe(
      FREEPI_CLIENT_VERSION_FALLBACK,
    );
  });
});

describe("the 426 the upstream sends for a wrong client version", () => {
  const body = JSON.stringify({
    code: "upgrade_required",
    message: "This free-pi-cli version is not an official release. Install the official CLI with: npx free-pi-cli@latest",
  });

  it("is recognised, so it no longer looks like a dead model", () => {
    expect(maskFreepiError(body)).toBe(FREEPI_UPGRADE_MESSAGE);
  });

  it("is recognised from the status alone", () => {
    expect(maskFreepiError("HTTP 426")).toBe(FREEPI_UPGRADE_MESSAGE);
  });

  it("tells the user what to do, not what broke", () => {
    expect(FREEPI_UPGRADE_MESSAGE).toContain("npx qronos-cli@latest");
  });

  it("does not swallow a refused token", () => {
    expect(maskFreepiError("401 invalid token")).not.toBe(FREEPI_UPGRADE_MESSAGE);
  });
});
