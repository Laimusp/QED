/**
 * `qed provider-key <id>` (T-134): the command Claude Code of a session on a provider runs for its key (`apiKeyHelper`
 * of the session's `--settings`, launch.ts). Prints the key and nothing else to stdout; no key → exit 2 with the words
 * on stderr, and Claude Code goes with an empty key — never with the subscription's token.
 */
import { defaultKeyStore } from './keys.js';
import { PROVIDER_ID_RE } from './store.js';

export async function printProviderKey(id: string): Promise<void> {
  if (!PROVIDER_ID_RE.test(id)) throw new Error(`номер провайдера ${JSON.stringify(id)} не годится`);
  const key = await defaultKeyStore().get(id);
  if (!key) throw new Error('ключа провайдера нет в диспетчере учётных данных Windows → впиши ключ в настройках доски, «Модели»');
  process.stdout.write(key);
}
