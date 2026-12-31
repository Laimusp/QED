# Спецификация QED: мультиаккаунт сред

Часть [спецификации QED](../../SPEC.md).

## Мультиаккаунт сред (T-418)

QED управляет несколькими официальными учётными записями для Claude Code, Codex и Antigravity через `AccountManager` (`src/server/accounts/`).
Метаданные без секретов хранятся в `~/.qed/accounts.json`; секреты — только в системном хранилище ключей ОС (Windows Credential Manager / macOS Keychain, для Linux и тестов — файл `~/.qed/account-secrets.json` с правами `0600`).

- **Хранение и изоляция:**
  - Claude Code: системный аккаунт использует `~/.claude`, дополнительные — изолированные каталоги `~/.qed/accounts/claude/<id>/` через `CLAUDE_CONFIG_DIR` с синхронизацией настроек, хуков, навыков, стилей и пользовательских MCP без совместных файлов учётных данных и истории; для `setup_token` передаётся `CLAUDE_CODE_OAUTH_TOKEN`, для `anthropic_api_key` — `apiKeyHelper: "qed account-key <id>"` без открытых ключей на диске.
  - Codex: системный аккаунт использует `~/.codex`, дополнительные — `~/.qed/accounts/codex/<id>/` через `CODEX_HOME` и обязательный аргумент `-c cli_auth_credentials_store="file"`.
  - Antigravity: Google OAuth-записи хранятся в слотах системного хранилища `qed:account:antigravity:<id>`. Перед переключением или запуском `agyAuthLock` выполняет синхронизацию `gemini:antigravity` обратно в слот владельца строго по `sub`/`email`, после чего подставляет целевой аккаунт. Команда `agy logout` не вызывается никогда (она аннулирует refresh-токен в Google); во время входа нового Google-аккаунта прежняя запись страхуется в `qed:account:antigravity:__backup__` и гарантированно восстанавливается при отмене, сбое или перезапуске сервера.
- **Привязка к сессиям и лимитам:** каждая новая сессия фиксирует `SessionInfo.account_id` / `SessionFile.account_id`; продолжение разговора, пробуждение после простоя и дочерние субагенты той же среды наследуют привязанный аккаунт и не переключаются посреди беседы.
  Лимиты и `LimitSleepGate` ведутся раздельно по паре `(agent, account_id)`.
  Индексатор статистики (`stats.sqlite`) сканирует системные и все изолированные каталоги аккаунтов Claude Code и Codex.
  Переключение активного аккаунта сбрасывает кэш моделей среды и не обрывает открытые чаты.
- **Необязательная автосмена:** политика `auto_switch` выключена по умолчанию для каждой среды; при включении новые запуски (когда активный аккаунт исчерпал лимит или спит) автоматически выбирают следующий доступный резервный аккаунт.
- **Защита секретов:** `readonly-policy.ts` запрещает агентам чтение `.credentials.json`, `.claude.json`, `account-secrets.json` и всего дерева `~/.qed/accounts/**`.
- **HTTP/WS API:** `/api/accounts` (`GET`), `/api/accounts/:agent/active` (`POST`), `/api/accounts/:agent/policy` (`PATCH`), `/api/accounts/:agent/import-local` (`POST`), `/api/accounts/:agent/login` (`POST`/`DELETE`), `/api/accounts/:agent/login/{submit,resolve,commit}` (`POST`), `/api/accounts/:agent/:id` (`PATCH`/`DELETE`), `/api/accounts/:agent/:id/refresh` (`POST`) и WS-события `accounts`, `account-login`. Все изменяющие маршруты закрыты правом «Настройки» (`canSettings`) на привязанных устройствах.
