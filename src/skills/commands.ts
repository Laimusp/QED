/**
 * skills module — register CLI commands (SPEC §«Команды CLI» "skills"):
 * install [--uninstall] [--dry-run] [--json]
 * remote vps|status — the access from other devices by the domain and the channel PC → VPS (T-034, remote.ts);
 * Implementation is imported lazily inside the action (CLAUDE.md: keep `qed hook …` startup fast).
 */
import type { Command } from 'commander';

function registerRemote(program: Command): void {
  const remote = program
    .command('remote')
    .description('доступ к доске с устройств. Свой сервер и сертификат — в qed serve --help');

  remote
    .command('vps <server>')
    .description('настроить VPS (имя из ~/.ssh/config или root@адрес, вход root) и канал ПК до него: учётка только для пересылки, маршрут nginx по имени сайта в канал ПК, ключ канала, настройки для QED.exe')
    .option('--domain <domain>', 'адрес доски для других устройств — свой домен (qed.<домен>); без флага — адрес прошлой настройки')
    .option('--zone <zone>', 'зона адреса — домен, купленный у регистратора; без флага — зона прошлой настройки')
    .option('--https-listen <port>', 'порт доступа по адресу (127.0.0.1 на VPS и на ПК), по умолчанию 42443')
    .option('--manual-dns', 'ставить записи A и TXT вручную, без ключа регистратора')
    .option('--no-manual-dns', 'вернуть автоматическую настройку через регистратора')
    .option('--acme-url <адрес>', 'каталог центра сертификации ACME по HTTPS')
    .option('--udp', 'явно включить Hysteria2 для канала SSH (нужны udp.yaml и hysteria.exe)')
    .option('--no-udp', 'подключаться к VPS напрямую')
    .option('--dry-run', 'пробный прогон: только проверить VPS (sshd, порты, nginx), ничего не менять')
    .option('--json', 'итог в JSON')
    .action(async (server: string, opts: { domain?: string; zone?: string; httpsListen?: string; manualDns?: boolean; acmeUrl?: string; udp?: boolean; dryRun?: boolean; json?: boolean }) => {
      const m = await import('./remote.js');
      const r = await m.remoteVps(
        { alias: server, domain: opts.domain, zone: opts.zone, httpsListen: opts.httpsListen, manualDns: opts.manualDns, acmeUrl: opts.acmeUrl, udp: opts.udp, dryRun: !!opts.dryRun },
        m.defaultDeps(!!opts.json),
      );
      if (opts.json) console.log(JSON.stringify(r, null, 2));
    });

  remote
    .command('status')
    .description('что с доступом: VPS, состояние канала и что он несёт, адрес для других устройств')
    .option('--vps', 'спросить и VPS: маршрут nginx, кто слушает порты канала (одно соединение SSH)')
    .option('--json', 'итог в JSON')
    .action(async (opts: { vps?: boolean; json?: boolean }) => {
      const m = await import('./remote.js');
      const r = await m.remoteStatus(m.defaultDeps(!!opts.json), { vps: !!opts.vps });
      if (opts.json) console.log(JSON.stringify(r, null, 2));
    });

}

export function register(program: Command): void {
  registerRemote(program);
  program
    .command('install')
    .description(
      'обработчики событий Claude Code в settings.json, навыки QED в ~/.claude/skills, программа QED.exe (сервер без окна терминала, значок у часов; её собирает встроенный в Windows csc.exe) и ярлык QED.lnk на рабочем столе (можно запускать повторно)',
    )
    .option('--uninstall', 'убрать обработчики, навыки, ярлык, QED.exe и её автозапуск при входе в Windows')
    .option('--dry-run', 'пробный прогон: показать изменения, ничего не записывать')
    .option('--json', 'вывод в JSON')
    .action(async (opts: { uninstall?: boolean; dryRun?: boolean; json?: boolean }) => {
      const m = await import('./install.js');
      const result = m.runInstall({ uninstall: !!opts.uninstall, dryRun: !!opts.dryRun });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else for (const line of m.describeResult(result)) console.log(line);
    });
}
