// ABOUTME: Reads the Kiro credential pi itself persists in ~/.pi/agent/auth.json.
// ABOUTME: This is the credential pi hands the provider at runtime, so the footer
// ABOUTME: can resolve usage even when no kiro-cli/IDE credential exists locally.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { KiroCredentials } from "./oauth.js";
import { getPiAgentDir } from "./usage-tracking.js";

/** Refresh a little early so a near-expiry token doesn't slip through. */
const EXPIRY_BUFFER_MS = 2 * 60 * 1000;

/**
 * Read pi's own persisted Kiro credential. Returns undefined when the file is
 * missing, unparseable, lacks a usable kiro entry, or the access token has
 * expired. Never logs file contents because auth.json holds many providers'
 * secrets.
 */
export function getPiHostKiroCredentials(agentDir = getPiAgentDir()): KiroCredentials | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf-8"));
  } catch {
    return undefined;
  }

  // Only what the file itself says: a `kiro` entry or credential field inherited from a polluted
  // Object.prototype is not a stored sign-in, and must never become the token memory or usage calls send.
  const kiro = ownRecord(ownRecord(raw)?.kiro);
  if (!kiro || typeof kiro.access !== "string" || !kiro.access) return undefined;

  if (typeof kiro.expires === "number" && Number.isFinite(kiro.expires)) {
    if (Date.now() >= kiro.expires - EXPIRY_BUFFER_MS) return undefined;
  }

  return kiro as unknown as KiroCredentials;
}

/** A JSON object as a null-prototype copy of its OWN members, so no read of it can reach Object.prototype. */
function ownRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.assign(Object.create(null), value) as Record<string, unknown>;
}
