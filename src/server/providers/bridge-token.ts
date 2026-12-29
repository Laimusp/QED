/**
 * Opaque local bridge tokens for QED's local LLM proxy (T-417, D-2026-12-02-T303).
 *
 * Real provider API keys stay strictly inside the QED server process (`TokenPoolManager`). Claude Code (`apiKeyHelper`)
 * and Codex (`auth.command`) call `qed bridge-token <providerId>` which derives a deterministic per-provider local token
 * (`qed-br-<48 hex>`) from `<QED_HOME>/bridge-secret` (mode 0600, blocked by `readonly-policy.ts`).
 *
 * Benefits:
 * - Zero real API keys ever enter Claude Code, Codex, or Antigravity processes or subprocesses.
 * - Survives QED server restarts so open chats keep working seamlessly.
 * - Pure Node.js read (~1 ms) instead of spawning PowerShell + `Add-Type` (~0.5–1 s) per session start.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { qedHome } from '../../shared/settings.js';
import { writeFileAtomic } from '../../shared/store.js';
import { PROVIDER_ID_RE } from './store.js';

export const BRIDGE_TOKEN_PREFIX = 'qed-br-';
export const BRIDGE_SECRET_FILE = 'bridge-secret';

const SECRET_RE = /^[0-9a-f]{64}$/;

/** Path to the local bridge secret file beside `settings.json` (`<QED_HOME>/bridge-secret`). */
export function bridgeSecretPath(settingsFileOrHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (settingsFileOrHome) {
    const base = path.basename(settingsFileOrHome).toLowerCase();
    const dir = base.endsWith('.json') ? path.dirname(settingsFileOrHome) : settingsFileOrHome;
    return path.join(dir, BRIDGE_SECRET_FILE);
  }
  return path.join(qedHome(env), BRIDGE_SECRET_FILE);
}

/** Reads `<QED_HOME>/bridge-secret` or atomically creates a fresh 32-byte random hex secret (mode 0600). */
export function loadOrCreateBridgeSecret(settingsFileOrHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = bridgeSecretPath(settingsFileOrHome, env);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (SECRET_RE.test(existing)) return existing;
  } catch {
    // missing — create below
  }
  const secret = randomBytes(32).toString('hex');
  try {
    writeFileAtomic(file, secret + '\n');
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Windows ACLs already scope user profile
    }
    // Re-read in case another process won the race at the exact same millisecond
    const after = fs.readFileSync(file, 'utf8').trim();
    if (SECRET_RE.test(after)) return after;
  } catch {
    // fall through to in-memory secret if disk is read-only
  }
  return secret;
}

/** Reads `<QED_HOME>/bridge-secret` without creating it; null when absent or malformed. */
export function readBridgeSecret(settingsFileOrHome?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const file = bridgeSecretPath(settingsFileOrHome, env);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    return SECRET_RE.test(existing) ? existing : null;
  } catch {
    return null;
  }
}

/** Derives the opaque local bridge token for `providerId`. */
export function deriveBridgeToken(secret: string, providerId: string): string {
  const digest = createHash('sha256').update(`qed-bridge-v1:${secret}:${providerId}`, 'utf8').digest('hex').slice(0, 48);
  return `${BRIDGE_TOKEN_PREFIX}${digest}`;
}

/** Constant-time string comparison (SHA-256 normalized so lengths never leak timing). */
export function secretEquals(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(actual, 'utf8').digest();
  return timingSafeEqual(a, b) && expected.length === actual.length;
}

/** True iff `token` matches the local bridge token for `providerId` under `settingsFileOrHome`. */
export function isValidBridgeToken(token: string, providerId: string, settingsFileOrHome?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!token.startsWith(BRIDGE_TOKEN_PREFIX)) return false;
  const secret = readBridgeSecret(settingsFileOrHome, env);
  if (!secret) return false;
  return secretEquals(deriveBridgeToken(secret, providerId), token);
}

/** `qed bridge-token <id>`: prints the opaque local bridge token to stdout and nothing else. */
export async function printBridgeToken(id: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!PROVIDER_ID_RE.test(id)) throw new Error(`номер провайдера ${JSON.stringify(id)} не годится`);
  const secret = loadOrCreateBridgeSecret(undefined, env);
  process.stdout.write(deriveBridgeToken(secret, id));
}
