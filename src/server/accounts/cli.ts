/**
 * Hidden CLI helper `qed account-key <id>` (T-418): prints the Anthropic API key of a saved Claude Code API-key
 * account from the OS Keyring (`apiKeyHelper` in `--settings`). Mirrors `qed provider-key <id>` so the API key
 * never rides in environment variables seen by Bash, hooks, or MCP servers.
 */
import { ACCOUNT_ID_RE } from '../../shared/api.js';
import { claudeSecretTarget, defaultAccountVault } from './keyring.js';

export async function printAccountKey(id: string): Promise<void> {
  if (!ACCOUNT_ID_RE.test(id)) return;
  const key = await defaultAccountVault().get(claudeSecretTarget(id, 'api_key'));
  if (key) process.stdout.write(key);
}
