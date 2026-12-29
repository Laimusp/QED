/**
 * `qed provider-key <id>` (T-134, T-417): standalone CLI fallback command for a session without a running board server.
 * Prints the first enabled key of provider `<id>`'s pool (falling back to the legacy `<id>` slot) and nothing else.
 *
 * `qed bridge-token <id>` (T-417): opaque local bridge token command for Claude Code (`apiKeyHelper`) and Codex
 * (`auth.command`) talking to QED's local proxy — never exposes real provider API keys to child processes.
 */
import { effectiveKeys, keyStoreSlot } from '../../shared/api.js';
import { settingsPath } from '../../shared/settings.js';
import { printBridgeToken } from './bridge-token.js';
import { defaultKeyStore } from './keys.js';
import { PROVIDER_ID_RE, readProviders } from './store.js';

export { printBridgeToken };

export async function printProviderKey(id: string, env: NodeJS.ProcessEnv = process.env, store = defaultKeyStore(env)): Promise<void> {
  if (!PROVIDER_ID_RE.test(id)) throw new Error(`номер провайдера ${JSON.stringify(id)} не годится`);
  const provider = readProviders(settingsPath(env)).find((p) => p.id === id);
  let key: string | null = null;
  if (provider) {
    const enabled = effectiveKeys(provider).filter((k) => k.enabled);
    for (const k of enabled) {
      key = await store.get(keyStoreSlot(id, k));
      if (key) break;
    }
  } else {
    key = await store.get(id);
  }
  if (!key) throw new Error('ключа провайдера нет в диспетчере учётных данных Windows → впиши ключ в настройках доски, «Провайдеры и профили»');
  process.stdout.write(key);
}
