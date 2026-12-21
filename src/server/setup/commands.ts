import type { Command } from 'commander';

export function register(program: Command): void {
  program.command('setup')
    .description('настроить QED для всех проектов на этом компьютере')
    .option('--agent <имя>', 'основной агент (claude, codex, antigravity)')
    .option('--permissions <режим>', 'права агентов (safe — ограниченные, full — полный доступ без запросов)')
    .option('--style <стиль>', 'стиль ответов (default, sut, adhd)')
    .option('--time-zone <пояс>', 'часовой пояс задач (system — как на компьютере, либо имя IANA, например Asia/Tokyo)')
    .option('--mode <режим>', 'доступ с устройств (local, reverse-proxy, byo-tls). Для VPS используй qed remote vps')
    .option('--public-url <адрес>', 'адрес доски с https:// без пути')
    .option('--host <IP>', 'адрес входа с устройств (по умолчанию 127.0.0.1)')
    .option('--listen <порт>', 'порт входа с устройств (по умолчанию 42443)')
    .option('--cert <путь>', 'полный путь к сертификату PEM для своего HTTPS')
    .option('--key <путь>', 'полный путь к закрытому ключу PEM для своего HTTPS')
    .option('--network <режим>', 'подключение к сервисам (direct, prefer-proxy, strict-proxy)')
    .option('--proxy <адрес>', 'адрес прокси с протоколом и портом без пароля. Пароль задай в настройках доски')
    .option('--notifications <режим>', 'сообщения агента на привязанные устройства (on, off)')
    .option('--yes', 'сохранить без вопросов, неуказанные настройки оставить как есть')
    .option('--dry-run', 'показать выбор без вопросов и записи')
    .option('--json', 'итог в JSON (вместе с --yes или --dry-run)')
    .action(async (options: import('./setup.js').SetupOptions) => {
      const { runSetup } = await import('./setup.js');
      await runSetup(options);
    });
}
