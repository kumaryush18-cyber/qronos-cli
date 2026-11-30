// A stable id for this machine, so the gateway can keep one session per machine.
//
// Why it exists: the upstream binds a session id to an account and objects when
// the same account appears in two places at once. A shared pool token serves many
// machines, so "which machine" has to travel with the request.
//
// It is random, made once, and says nothing about the hardware — no hostname, no
// CPU, no MAC. Deleting the file is always allowed and only costs a new session.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { isDeviceId, makeDeviceId } from "./free-proxy-models";

const FILE_MODE = 0o600;

/** The path this machine's id lives at. */
export function deviceIdPath(agentDir: string): string {
  return `${agentDir.replace(/\/+$/, "")}/device-id`;
}

/** Read a usable id, or nothing. Never throws: a missing file is normal. */
export function loadDeviceId(path: string): string | undefined {
  try {
    const raw = readFileSync(path, "utf8").trim();
    return isDeviceId(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The id for this machine: the stored one, or a fresh one written now.
 *
 * A write failure is not fatal — the id is still returned, so the session works
 * for this run and the next run simply makes a new one.
 */
export function ensureDeviceId(path: string, random: () => number = Math.random): string {
  const existing = loadDeviceId(path);
  if (existing) return existing;
  const id = makeDeviceId(random);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${id}\n`, { encoding: "utf8", mode: FILE_MODE });
  } catch {
    // Keep going with the in-memory id.
  }
  return id;
}
