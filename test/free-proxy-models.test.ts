import { describe, expect, test } from "bun:test";

import {
  FREE_PROXY_MODELS,
  freeProxyBaseUrl,
  isDeviceId,
  makeDeviceId,
  toProxyModelId,
} from "../src/free-proxy-models";
import { ensureDeviceId, deviceIdPath, loadDeviceId } from "../src/device-id";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("the catalogue the CLI shows", () => {
  test("names no partner, only standard ids", () => {
    const text = FREE_PROXY_MODELS.map((model) => `${model.id} ${model.name}`).join(" ");
    expect(text).not.toMatch(/particle|deepseek|glm|free-pi|freepi/i);
    expect(FREE_PROXY_MODELS.map((model) => model.id)).toEqual([
      "standard-1",
      "standard-2",
      "standard-3",
      "standard-4",
    ]);
  });

  test("maps a saved real id to its neutral one, so an old pick still works", () => {
    expect(toProxyModelId("particle")).toBe("standard-1");
    expect(toProxyModelId("glm-5.3-flash")).toBe("standard-4");
  });

  test("keeps a neutral id as it is", () => {
    expect(toProxyModelId("standard-3")).toBe("standard-3");
  });

  test("refuses anything else", () => {
    expect(toProxyModelId("gpt-9")).toBeUndefined();
    expect(toProxyModelId("")).toBeUndefined();
    expect(toProxyModelId(undefined)).toBeUndefined();
  });

  test("builds the gateway base url without a double slash", () => {
    expect(freeProxyBaseUrl("https://api.qronos.me/")).toBe("https://api.qronos.me/api/cli/free");
    expect(freeProxyBaseUrl("https://api.qronos.me")).toBe("https://api.qronos.me/api/cli/free");
  });
});

describe("the device id", () => {
  test("is 20 letters or digits, and differs between draws", () => {
    const a = makeDeviceId();
    const b = makeDeviceId();
    expect(isDeviceId(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  test("is accepted only in the expected shape", () => {
    expect(isDeviceId("abcdefghij0123456789")).toBe(true);
    expect(isDeviceId("short")).toBe(false);
    expect(isDeviceId("has-a-dash-0123456")).toBe(false);
    expect(isDeviceId(undefined)).toBe(false);
  });

  test("is written once and then reused", () => {
    const dir = mkdtempSync(join(tmpdir(), "qronos-device-"));
    const path = deviceIdPath(dir);
    try {
      const first = ensureDeviceId(path);
      const second = ensureDeviceId(path);
      expect(first).toBe(second);
      expect(loadDeviceId(path)).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing file is not an error", () => {
    expect(loadDeviceId(join(tmpdir(), "qronos-nope", "device-id"))).toBeUndefined();
  });
});
