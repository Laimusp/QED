/**
 * Live search index & matcher for the redesigned Settings window (T-385, ui/design/settings.md).
 *
 * Pure module (no DOM or React): indexes static settings, live store entities (providers, profiles, roles, devices,
 * projects, games, active values), synonyms, old section names, and conditional dependencies — respecting device
 * permissions (`pc`, `canSettings`, `narrow`) and correcting EN→RU keyboard layout mistakes.
 */
import {
  ACCOUNT_AUTH_METHODS_BY_AGENT,
  AGENT_KINDS,
  CORE_SKILLS,
  LAUNCH_AGENT_SETTINGS,
  OPTIONAL_SKILLS,
  hasRequiredSticky,
  effectiveKeys,
  formatVoiceHotkey,
  type AccountsResponse,
  type AgentKind,
  type AgyModelsResponse,
  type CodexModelsResponse,
  type DeviceInfo,
  type HelperId,
  type HelperInfo,
  type ModelProfile,
  type ModelsResponse,
  type ProjectPrefs,
  type Provider,
  type ReleaseConfig,
  type RemoteStatus,
  type RolesResponse,
  type SettingsResponse,
  type VoiceStatus,
} from '@shared/api';
import {
  ACCOUNT_AUTH_METHOD_LABEL,
  AGENT_LABEL,
  ANSWER_STYLE_LABEL,
  BUILTIN_SKILL_HINT,
  BUILTIN_SKILL_LABEL,
  HELPER_LABEL,
  LAUNCH_AGENT_LABEL,
  NETWORK_MODE_LABEL,
  NETWORK_SCOPE_LABEL,
  VOICE_ENGINE_LABEL,
  proxyLabel,
  releaseSummary,
} from '@shared/labels';
import { DEVICE_PERMISSION_LABEL } from '@shared/remote-labels';
import { mainAgentOf } from './agent';
import { agyModelName } from './agy';
import { codexModelLabel, codexModelOf } from './codex';
import { MAC } from './appwindow';
import { pickName } from './modelchoice';
import { projectKey, projectName } from './projects';
import { WINTER_ITEMS, WINTER_SCENES, type WinterPrefs } from './winter';
import { chatPick, linkAgentShown, linkPick } from '../settings';

/** Target collapsible section to auto-expand when jumping to a search result. */
export type SettingsExpandTarget =
  | { kind: 'agent-summary'; id: AgentKind | 'link' }
  | { kind: 'provider'; id: string; part?: 'keys' | 'models' | 'extra' }
  | { kind: 'account-agent'; id: AgentKind; rules?: boolean }
  | { kind: 'limits' }
  | { kind: 'role-context' }
  | { kind: 'review-agent'; id: HelperId }
  | { kind: 'device-rights'; id: string }
  | { kind: 'addr-details' }
  | { kind: 'winter' };

export interface SettingsSearchItem {
  /** Target `data-row` attribute value on the rendered row. */
  key: string;
  /** Target theme id in `SETTINGS_THEMES`. */
  themeId: string;
  /** Human-readable result title. */
  label: string;
  /** Breadcrumb shown as muted subtext (`Раздел › Контекст`). */
  where: string;
  /** Optional parent entity name (provider, device, agent) for nested sub-settings. */
  context?: string;
  /** Shown when a parent toggle/select hides this setting; jumping NEVER flips the parent. */
  reason?: string;
  /** Governing row key to highlight when `reason` is set. */
  parentKey?: string;
  /** Optional collapsible region to open upon jump. */
  expand?: SettingsExpandTarget;
  /** High-rank search text: label, hints, live values, synonyms, entity names. */
  direct: string;
  /** Section/theme names (new and old) for section-level matches. */
  section: string;
  /** Demote destructive action unless directly matched by label prefix. */
  demoteUnlessDirect?: boolean;
}

export interface SettingsSearchContext {
  pc: boolean;
  canSettings: boolean;
  narrow: boolean;
  shownThemeIds: ReadonlySet<string>;
  settings: SettingsResponse | null;
  models: ModelsResponse | null;
  codexModels: CodexModelsResponse | null;
  agyModels: AgyModelsResponse | null;
  providers: readonly Provider[] | null;
  profiles: readonly ModelProfile[] | null;
  roles: RolesResponse | null;
  helpers: readonly HelperInfo[] | null;
  accounts?: AccountsResponse | null;
  voice: VoiceStatus | null;
  remote: RemoteStatus | null;
  device: DeviceInfo | null;
  repoRoot: string | null;
  release: ReleaseConfig | undefined;
  projects: ProjectPrefs;
  recent: readonly string[];
  winter: WinterPrefs;
}

export const THEME_TITLES: Record<string, string> = {
  agents: 'Агенты и модели',
  providers: 'Провайдеры и профили',
  accounts: 'Аккаунты',
  chats: 'Чаты и лимиты',
  roles: 'Роли и субагенты',
  review: 'Ревью',
  skills: 'Навыки и инструменты',
  voice: 'Голосовой ввод',
  discord: 'Статус в Discord',
  devices: 'Устройства',
  system: 'Права и папки',
  network: 'Сервер и сеть',
  view: 'Внешний вид и звук',
  device: 'Это устройство',
  release: 'Выкладка',
};

const OLD_THEME_TITLES: Record<string, string> = {
  agents: 'Сессии Названия и связи',
  providers: 'Модели Провайдеры Профили',
  accounts: 'Аккаунты Вход Авторизация Мультиаккаунт Переключение',
  chats: 'Сессии',
  roles: 'Роли агентов Сессии',
  review: 'Второе мнение Другие модели',
  skills: 'Встроенные скиллы Сессии',
  voice: 'Голосовой ввод',
  discord: 'Статус в Discord',
  devices: 'Устройства Телефон и другие устройства Доступ с других устройств',
  system: 'Сессии Сервер и сеть',
  network: 'Сервер и сеть Сеть',
  view: 'Внешний вид Вид и звук Раскладка',
  device: 'Устройства Это устройство',
  release: 'Выкладка Задачи и выкладка Проект',
};

const EN_RU: Record<string, string> = {
  '`': 'е',
  '~': 'е',
  q: 'й',
  w: 'ц',
  e: 'у',
  r: 'к',
  t: 'е',
  y: 'н',
  u: 'г',
  i: 'ш',
  o: 'щ',
  p: 'з',
  '[': 'х',
  ']': 'ъ',
  a: 'ф',
  s: 'ы',
  d: 'в',
  f: 'а',
  g: 'п',
  h: 'р',
  j: 'о',
  k: 'л',
  l: 'д',
  ';': 'ж',
  "'": 'э',
  z: 'я',
  x: 'ч',
  c: 'с',
  v: 'м',
  b: 'и',
  n: 'т',
  m: 'ь',
  ',': 'б',
  '.': 'ю',
  '/': '.',
};

/** Converts Latin QWERTY characters typed in the wrong layout into Russian ЙЦУКЕН. */
export function flipLayout(str: string): string {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]!.toLowerCase();
    out += EN_RU[ch] ?? ch;
  }
  return out;
}

/** Lowercase + ё→е normalization for search matching. */
export function normSearch(str: string | null | undefined): string {
  return String(str ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е');
}

function breadcrumb(themeId: string, label: string, context?: string): string {
  const title = THEME_TITLES[themeId] ?? '';
  const normLabel = normSearch(label);
  const parts: string[] = [];
  for (const part of [title, context]) {
    if (!part) continue;
    if (normLabel.includes(normSearch(part))) continue;
    if (!parts.includes(part)) parts.push(part);
  }
  return parts.join(' › ');
}

interface RawEntry {
  key: string;
  themeId: string;
  label: string;
  context?: string;
  hint?: string;
  syn?: string;
  sectionExtra?: string;
  reason?: string;
  parentKey?: string;
  expand?: SettingsExpandTarget;
  demoteUnlessDirect?: boolean;
}

function makeItem(e: RawEntry): SettingsSearchItem {
  const where = breadcrumb(e.themeId, e.label, e.context);
  const direct = normSearch([e.label, e.hint, e.syn, e.context].filter(Boolean).join(' '));
  const section = normSearch([THEME_TITLES[e.themeId], OLD_THEME_TITLES[e.themeId], e.sectionExtra].filter(Boolean).join(' '));
  return {
    key: e.key,
    themeId: e.themeId,
    label: e.label,
    where,
    ...(e.context ? { context: e.context } : {}),
    ...(e.reason ? { reason: e.reason } : {}),
    ...(e.parentKey ? { parentKey: e.parentKey } : {}),
    ...(e.expand ? { expand: e.expand } : {}),
    direct,
    section,
    ...(e.demoteUnlessDirect ? { demoteUnlessDirect: true } : {}),
  };
}

function knownProjectNames(repoRoot: string | null, prefs: ProjectPrefs, recent: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of [repoRoot, ...prefs.pinned, ...recent]) {
    if (!root) continue;
    const k = projectKey(root);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(projectName(prefs, root));
  }
  return out;
}

/**
 * Builds the live searchable catalog for the current device, permissions, viewport and store state.
 * Locked host themes (`scope === 'app'` when `!canSettings`) and PC-only items on devices are omitted.
 */
export function buildSettingsSearchIndex(ctx: SettingsSearchContext): SettingsSearchItem[] {
  const items: SettingsSearchItem[] = [];
  const push = (e: RawEntry) => items.push(makeItem(e));
  const hasApp = (id: string) => ctx.canSettings && ctx.shownThemeIds.has(id);
  const s = ctx.settings?.settings;
  const mainAgent = mainAgentOf(ctx.settings);
  const allAgentsText = AGENT_KINDS.map((a) => AGENT_LABEL[a]).join(' ');

  // ---------- 1. Агенты и модели ----------
  if (hasApp('agents')) {
    const claudePick = ctx.settings ? chatPick(ctx.settings) : null;
    const claudeModelShown = pickName(claudePick, ctx.models?.models ?? [], ctx.profiles ?? undefined, ctx.providers ?? undefined);
    const codexProf = s?.codex_profile ? ctx.profiles?.find((p) => p.id === s.codex_profile) : undefined;
    const codexEntry = s?.codex_model ? codexModelOf(s.codex_model, ctx.codexModels?.models ?? [], s.codex_provider ?? null) : undefined;
    const codexModelShown = codexProf?.name ?? (codexEntry ? codexModelLabel(codexEntry) : s?.codex_model ?? 'Как решит Codex');
    const agyProf = s?.agy_profile ? ctx.profiles?.find((p) => p.id === s.agy_profile) : undefined;
    const agyModelShown = agyProf?.name ?? agyModelName(s?.agy_model ?? null, ctx.agyModels?.models ?? []);
    const linkAgent = ctx.settings ? linkAgentShown(ctx.settings) : mainAgent;
    const linkModelShown =
      linkAgent === 'claude' && ctx.settings
        ? pickName(linkPick(ctx.settings), ctx.models?.models ?? [], ctx.profiles ?? undefined, ctx.providers ?? undefined)
        : linkAgent === 'codex'
          ? (s?.link_codex_model ?? 'Как решит Codex')
          : agyModelName(s?.link_agy_model ?? null, ctx.agyModels?.models ?? []);

    push({
      key: 'mainAgent',
      themeId: 'agents',
      label: 'Основной агент',
      syn: `${allAgentsText} сессия сессии по умолчанию agy claude codex`,
    });
    for (const launchKey of LAUNCH_AGENT_SETTINGS) {
      const choice = s?.[launchKey];
      push({
        key: launchKey,
        themeId: 'agents',
        label: LAUNCH_AGENT_LABEL[launchKey],
        syn: `агент запуск задачи ${choice ? AGENT_LABEL[choice] : AGENT_LABEL[mainAgent]} ${allAgentsText}`,
      });
    }

    const agentSummaries: ReadonlyArray<{ id: AgentKind; title: string; model: string; syn: string }> = [
      { id: 'claude', title: 'Claude Code', model: claudeModelShown, syn: 'claude антропик opus sonnet haiku профиль' },
      { id: 'codex', title: 'Codex', model: codexModelShown, syn: 'codex openai gpt кодекс профиль' },
      { id: 'antigravity', title: 'Antigravity', model: agyModelShown, syn: 'antigravity agy gemini антигравити профиль' },
    ];
    for (const a of agentSummaries) {
      const expand: SettingsExpandTarget = { kind: 'agent-summary', id: a.id };
      push({
        key: `${a.id}Model`,
        themeId: 'agents',
        label: `Модель ${a.title}`,
        syn: `${a.model} ${a.syn} модель`,
        sectionExtra: 'Модели и глубина размышлений',
        expand,
      });
      push({
        key: `${a.id}Effort`,
        themeId: 'agents',
        label: `Глубина размышлений ${a.title}`,
        syn: `${a.syn} effort thinking размышления уровень глубина низкая средняя высокая максимальная`,
        sectionExtra: 'Модели и глубина размышлений',
        expand,
      });
    }

    const linkExpand: SettingsExpandTarget = { kind: 'agent-summary', id: 'link' };
    push({
      key: 'linkAgent',
      themeId: 'agents',
      label: 'Агент для названий и связей',
      syn: `кто называет задачи связи граф автоназвание фоновый поиск ${AGENT_LABEL[linkAgent]} ${allAgentsText}`,
      sectionExtra: 'Названия и связи задач Модели и глубина размышлений',
      expand: linkExpand,
    });
    push({
      key: 'linkModel',
      themeId: 'agents',
      label: 'Модель для названий и связей',
      syn: `названия связи ${linkModelShown} модель`,
      sectionExtra: 'Названия и связи задач Модели и глубина размышлений',
      expand: linkExpand,
    });
    push({
      key: 'linkEffort',
      themeId: 'agents',
      label: 'Глубина размышлений для названий и связей',
      syn: 'названия связи effort thinking размышления уровень глубина',
      sectionExtra: 'Названия и связи задач Модели и глубина размышлений',
      expand: linkExpand,
    });
  }

  // ---------- 2. Провайдеры и профили ----------
  if (hasApp('providers')) {
    for (const p of ctx.providers ?? []) {
      const expand: SettingsExpandTarget = { kind: 'provider', id: p.id };
      const expandKeys: SettingsExpandTarget = { kind: 'provider', id: p.id, part: 'keys' };
      const expandModels: SettingsExpandTarget = { kind: 'provider', id: p.id, part: 'models' };
      const expandExtra: SettingsExpandTarget = { kind: 'provider', id: p.id, part: 'extra' };
      const modelWords = p.models.map((m) => `${m.name} ${m.id}`).join(' ');
      const keyLabels = effectiveKeys(p).map((k) => k.label).join(' ');
      push({
        key: `provider:${p.id}`,
        themeId: 'providers',
        label: p.name,
        hint: p.base_url,
        syn: `провайдер API ${modelWords} ${keyLabels}`,
        sectionExtra: 'Провайдеры',
        expand,
      });
      push({
        key: `provider:${p.id}:key`,
        themeId: 'providers',
        label: 'Ключи и ротация',
        context: p.name,
        syn: `${p.name} ключ API токен пул токенов ротация до ошибки по сессиям каждый запрос failover round-robin добавить списком ${keyLabels}`,
        sectionExtra: 'Провайдеры',
        expand: expandKeys,
      });
      for (const m of p.models) {
        push({
          key: `provider:${p.id}:model:${m.id}`,
          themeId: 'providers',
          label: m.name,
          context: p.name,
          hint: m.id,
          syn: `${p.name} модель модели цены поставщики`,
          sectionExtra: 'Провайдеры',
          expand: expandModels,
        });
      }
      if (!hasRequiredSticky(p)) {
        push({
          key: `provider:${p.id}:sticky`,
          themeId: 'providers',
          label: 'Держать сессию у одного поставщика',
          context: p.name,
          syn: `${p.name} один поставщик на сессию закрепить sticky дополнительно`,
          sectionExtra: 'Провайдеры',
          expand: expandExtra,
        });
      }
      push({
        key: `provider:${p.id}:strict`,
        themeId: 'providers',
        label: 'Строгий режим',
        context: p.name,
        hint: 'Для сервисов, которые отвергают незнакомые поля',
        syn: `${p.name} strict дополнительно`,
        sectionExtra: 'Провайдеры',
        expand: expandExtra,
      });
      push({
        key: `provider:${p.id}:proxy`,
        themeId: 'providers',
        label: 'Требовать прокси',
        context: p.name,
        syn: `${p.name} proxy socks5 прокси дополнительно`,
        sectionExtra: 'Провайдеры',
        expand: expandExtra,
      });
      push({
        key: `provider:${p.id}:extra`,
        themeId: 'providers',
        label: 'Свои параметры запроса',
        context: p.name,
        syn: `${p.name} json тело заголовки body headers дополнительно`,
        sectionExtra: 'Провайдеры',
        expand: expandExtra,
      });
      push({
        key: `provider:${p.id}:currency`,
        themeId: 'providers',
        label: 'Валюта цен',
        context: p.name,
        syn: `${p.name} доллары рубли юани usd rub cny валюта дополнительно`,
        sectionExtra: 'Провайдеры',
        expand: expandExtra,
      });
      push({
        key: `provider:${p.id}:delete`,
        themeId: 'providers',
        label: 'Удалить провайдера',
        context: p.name,
        syn: `${p.name} удалить удаление дополнительно`,
        sectionExtra: 'Провайдеры',
        expand: expandExtra,
        demoteUnlessDirect: true,
      });
    }
    push({
      key: 'newProvider',
      themeId: 'providers',
      label: 'Новый провайдер',
      syn: 'добавить подключить API провайдер пояснить нейронке настроить с нейросетью',
      sectionExtra: 'Провайдеры',
    });
    for (const prof of ctx.profiles ?? []) {
      push({
        key: `profile:${prof.id}`,
        themeId: 'providers',
        label: prof.name,
        syn: `профиль свои инструкции промпт ${prof.model} ${prof.agent ? AGENT_LABEL[prof.agent] : 'Claude Code'}`,
        sectionExtra: 'Профили',
      });
    }
    push({
      key: 'newProfile',
      themeId: 'providers',
      label: 'Новый профиль',
      syn: 'добавить профиль промпт свои инструкции файл',
      sectionExtra: 'Профили',
    });
    if (s?.agy_bridge_family !== undefined) {
      push({
        key: 'agyBridgeFamily',
        themeId: 'providers',
        label: 'Семейство моделей Antigravity',
        hint: 'Для подключения сторонних моделей',
        syn: `мост agy ${s.agy_bridge_family ?? ''}`,
      });
    }
  }

  // ---------- 2b. Аккаунты (T-418) ----------
  if (hasApp('accounts')) {
    const extraByAgent: Record<AgentKind, string> = {
      claude: 'claude code anthropic подписка console setup-token sso почта ключ api инкогнито',
      codex: 'codex openai chatgpt код устройства device code ключ api организация инкогнито',
      antigravity: 'antigravity agy google gemini ключ api adc google cloud no-browser инкогнито',
    };
    for (const agent of AGENT_KINDS) {
      const group = ctx.accounts?.agents[agent];
      const methodWords = ACCOUNT_AUTH_METHODS_BY_AGENT[agent].map((m) => ACCOUNT_AUTH_METHOD_LABEL[m]).join(' ');
      const acctWords = (group?.accounts ?? []).map((a) => `${a.label} ${a.email ?? ''} ${a.plan ?? ''}`).join(' ');
      push({
        key: `acct:${agent}`,
        themeId: 'accounts',
        label: `Аккаунты ${AGENT_LABEL[agent]}`,
        syn: `аккаунт аккаунты вход авторизация добавить сменить переключить квота ${extraByAgent[agent]} ${methodWords} ${acctWords}`,
        expand: { kind: 'account-agent', id: agent },
      });
      push({
        key: `acct:${agent}:auto`,
        themeId: 'accounts',
        label: `Автопереключение при лимите · ${AGENT_LABEL[agent]}`,
        context: AGENT_LABEL[agent],
        syn: `автосмена автопереключение при лимите новые запуски квота ${AGENT_LABEL[agent]} ${extraByAgent[agent]}`,
        expand: { kind: 'account-agent', id: agent, rules: true },
      });
      for (const acc of group?.accounts ?? []) {
        push({
          key: `acct:${agent}:${acc.id}`,
          themeId: 'accounts',
          label: acc.label,
          context: AGENT_LABEL[agent],
          hint: acc.email || acc.key_hint || acc.project_id,
          syn: `${AGENT_LABEL[agent]} аккаунт ${acc.plan ?? ''} ${ACCOUNT_AUTH_METHOD_LABEL[acc.auth_method]}`,
          expand: { kind: 'account-agent', id: agent },
        });
      }
    }
  }

  // ---------- 3. Чаты и лимиты ----------
  if (hasApp('chats')) {
    const styles = Object.values(ANSWER_STYLE_LABEL).join(' ');
    push({
      key: 'answerStyle',
      themeId: 'chats',
      label: 'Стиль ответов',
      syn: `${styles} кратко ответы формат`,
    });
    push({
      key: 'newChatScope',
      themeId: 'chats',
      label: 'Новый чат по Ctrl+Q и «+»',
      syn: 'горячая клавиша в проекте без проекта чат',
    });
    push({
      key: 'draftSync',
      themeId: 'chats',
      label: 'Черновик на всех устройствах',
      syn: 'синхронизация телефон черновики',
    });
    push({
      key: 'agentNotify',
      themeId: 'chats',
      label: 'Сообщения агента на телефон',
      syn: 'уведомления push notify телефон',
    });
    push({
      key: 'longPasteFile',
      themeId: 'chats',
      label: 'Длинная вставка файлом',
      hint: 'Длинный текст из буфера становится [Файл 1] и карточкой TXT',
      syn: 'вставка длинный текст файл заглушка txt буфер paste',
    });
    const longPasteOn = s?.long_paste_file !== false;
    push({
      key: 'longPasteThreshold',
      themeId: 'chats',
      label: 'Порог длины',
      hint: 'Вставка длиннее этого числа символов превращается в файл',
      syn: 'порог символов 1024 длинная вставка файл txt',
      ...(longPasteOn ? {} : { parentKey: 'longPasteFile', reason: 'Включите длинную вставку файлом' }),
    });
    push({
      key: 'longPasteMode',
      themeId: 'chats',
      label: 'Отправлять агенту',
      syn: 'режим отправки файлом текстом промпт заглушка длинная вставка',
      ...(longPasteOn ? {} : { parentKey: 'longPasteFile', reason: 'Включите длинную вставку файлом' }),
    });
    push({
      key: 'limitsMode',
      themeId: 'chats',
      label: 'Лимиты в шапке',
      syn: 'квота проценты по сессии один агент',
    });
    const limitsFixed = s?.limits_dynamic === false;
    push({
      key: 'limitsAgent',
      themeId: 'chats',
      label: 'Агент в шапке',
      syn: `${allAgentsText} лимиты квота`,
      ...(limitsFixed ? {} : { parentKey: 'limitsMode', reason: 'Выберите «Один агент»' }),
    });
    push({
      key: 'limitsOpen',
      themeId: 'chats',
      label: 'Агенты и периоды',
      syn: `агенты и окна в лимитах окна квота скрыть закрепить булавка 5 часов неделя 7 дней ${allAgentsText}`,
      expand: { kind: 'limits' },
    });
    push({
      key: 'limitSleep',
      themeId: 'chats',
      label: 'Сон у лимита',
      hint: 'После сброса лимита сессия продолжит работу',
      syn: 'квота пауза автопродолжение 99',
    });
    push({
      key: 'idleSleep',
      themeId: 'chats',
      label: 'Сон при простое',
      hint: 'Только для сессий без работы и расписания',
      syn: 'простой память озу усыпление',
    });
    const idleOn = s?.idle_sleep !== false;
    push({
      key: 'idleHoursIdx',
      themeId: 'chats',
      label: 'Время бездействия',
      syn: 'простой таймаут часы 1 ч 2 ч 4 ч 6 ч 12 ч 24 ч',
      ...(idleOn ? {} : { parentKey: 'idleSleep', reason: 'Включите сон при простое' }),
    });
  }

  // ---------- 4. Роли и субагенты ----------
  if (hasApp('roles')) {
    if (s?.board_subagents !== undefined) {
      push({
        key: 'boardSubagents',
        themeId: 'roles',
        label: 'Субагенты через доску QED',
        hint: 'Для каждого субагента откроется свой чат',
        syn: 'приоритет живые чаты делегирование субагенты',
      });
    }
    if (s?.subagent_delivery !== undefined) {
      push({
        key: 'subagentDelivery',
        themeId: 'roles',
        label: 'Не блокировать чат при ожидании субагентов',
        hint: 'Antigravity и Codex отвечают сразу, итоги субагентов приходят скрытым событием',
        syn: 'доставка субагентов события пробуждение ожидание wait_agent codex antigravity',
      });
    }
    if (s?.subagent_max_per_parent !== undefined) {
      push({
        key: 'subagentMaxPerParent',
        themeId: 'roles',
        label: 'Лимит субагентов на чат',
        hint: 'Одновременно работающих субагентов у одной сессии',
        syn: 'лимит субагентов одновременно максимум параллельно ограничение число количество чат сессия',
      });
    }
    for (const r of ctx.roles?.roles ?? []) {
      push({
        key: `role:${r.id}`,
        themeId: 'roles',
        label: r.name,
        syn: `роль роли ${r.preset ? 'готовые' : 'свои'} ${AGENT_LABEL[r.agent]} ${r.model ?? ''} ${r.when}`,
        sectionExtra: r.preset ? 'Готовые роли' : 'Свои роли',
      });
    }
    push({
      key: 'ownRoles',
      themeId: 'roles',
      label: 'Свои роли',
      syn: 'добавить своя роль новая роль шаблон безопасность sql',
      sectionExtra: 'Свои роли',
    });
    push({
      key: 'roleContextOpen',
      themeId: 'roles',
      label: 'Контекст сессии',
      syn: 'роли в сессии контекст список предпросмотр',
      expand: { kind: 'role-context' },
    });
    push({
      key: 'roleLog',
      themeId: 'roles',
      label: 'Журнал вызовов',
      syn: 'история лог вызовы ролей',
    });
  }

  // ---------- 5. Ревью ----------
  if (hasApp('review')) {
    for (const h of ctx.helpers ?? []) {
      const name = h.id === 'claude' ? 'Claude Code' : HELPER_LABEL[h.id];
      const extraName = h.id === 'codex' ? 'GPT OpenAI' : h.id === 'antigravity' ? 'Gemini Google' : 'Claude Code Anthropic';
      const expand: SettingsExpandTarget = { kind: 'review-agent', id: h.id };
      push({
        key: `rev:${h.id}`,
        themeId: 'review',
        label: name,
        syn: `ревью второе мнение проверка правок подключение вход review ${extraName} ${h.model ?? ''}`,
      });
      if (h.state !== 'missing') {
        push({
          key: `rev:${h.id}:model`,
          themeId: 'review',
          label: `Модель ${name}`,
          context: 'Ревью',
          syn: `модель ${extraName} ${h.model ?? ''} ревью второе мнение`,
          expand,
        });
        if (h.effort !== undefined) {
          push({
            key: `rev:${h.id}:effort`,
            themeId: 'review',
            label: `Глубина размышлений ${name}`,
            context: 'Ревью',
            syn: `effort thinking размышления ${extraName} ревью второе мнение`,
            expand,
          });
        }
      }
    }
  }

  // ---------- 6. Навыки и инструменты ----------
  if (hasApp('skills')) {
    for (const name of OPTIONAL_SKILLS) {
      push({
        key: `skill:${name}`,
        themeId: 'skills',
        label: BUILTIN_SKILL_LABEL[name],
        hint: BUILTIN_SKILL_HINT[name],
        syn: `/${name} ${name} навыки скиллы skill дополнительные`,
        sectionExtra: 'Дополнительные навыки',
      });
    }
    for (const name of CORE_SKILLS) {
      push({
        key: `skill:${name}`,
        themeId: 'skills',
        label: BUILTIN_SKILL_LABEL[name],
        hint: BUILTIN_SKILL_HINT[name],
        syn: `/${name} ${name} навыки скиллы skill базовые всегда включены`,
        sectionExtra: 'Всегда включены',
      });
    }
    if (s?.blocked_mcps !== undefined) {
      push({
        key: 'blockedMcps',
        themeId: 'skills',
        label: 'Отключённые серверы MCP',
        hint: 'Имена через запятую. Пустое поле включит все серверы',
        syn: `мцп mcp инструменты плагины отключить ${s.blocked_mcps.join(' ')}`,
      });
    }
  }

  // ---------- 7. Голосовой ввод ----------
  if (hasApp('voice') && ctx.voice) {
    const v = ctx.voice;
    const eng = v.engine ?? 'openrouter';
    const needEngine = (id: 'openrouter' | 'openai' | 'codex' | 'local', name: string) =>
      eng === id ? {} : { parentKey: 'voiceEngine', reason: `Выберите «${name}»` };

    push({
      key: 'voiceEngine',
      themeId: 'voice',
      label: 'Распознавание речи',
      syn: `распознаёт микрофон речь диктовка аудио голос ${Object.values(VOICE_ENGINE_LABEL).join(' ')}`,
    });
    push({
      key: 'voiceRouterKey',
      themeId: 'voice',
      label: 'Ключ OpenRouter',
      context: eng === 'openrouter' ? 'OpenRouter' : undefined,
      syn: 'openrouter API ключ голос',
      ...needEngine('openrouter', 'OpenRouter'),
    });
    push({
      key: 'voiceModel',
      themeId: 'voice',
      label: 'Модель распознавания',
      context: eng === 'openrouter' ? 'OpenRouter' : undefined,
      syn: `openrouter модель голос ${v.model ?? v.default_model}`,
      ...needEngine('openrouter', 'OpenRouter'),
    });
    for (const [key, label] of [['voiceLocalModel', 'Модель на ПК'], ['voiceDevice', 'Видеокарта'], ['voiceIdle', 'Выгрузка']]) {
      push({ key, themeId: 'voice', label, syn: 'локально на ПК GGUF GigaAM Верба диктовка простой', ...needEngine('local', 'Локально на ПК') });
    }
    if (v.openai) {
      const spCond = needEngine('openai', 'OpenAI и совместимые');
      const spCtx = eng === 'openai' ? 'OpenAI и совместимые' : undefined;
      push({
        key: 'voicePreset',
        themeId: 'voice',
        label: 'Примеры сервисов распознавания',
        context: spCtx,
        syn: 'OpenAI Groq Whisper на этом ПК локальный сервер',
        ...spCond,
      });
      push({
        key: 'voiceOpenAiUrl',
        themeId: 'voice',
        label: 'Адрес распознавания',
        context: spCtx,
        syn: `OpenAI Groq Whisper HTTP ${v.openai.url}`,
        ...spCond,
      });
      push({
        key: 'voiceOpenAiModel',
        themeId: 'voice',
        label: 'Модель сервиса распознавания',
        context: spCtx,
        syn: `OpenAI Groq Whisper ${v.openai.model}`,
        ...spCond,
      });
      push({
        key: 'voiceServiceKey',
        themeId: 'voice',
        label: 'Ключ сервиса',
        context: spCtx,
        syn: 'OpenAI Groq Whisper API ключ',
        ...spCond,
      });
    }
    const cxCond = needEngine('codex', 'ChatGPT через Codex');
    const cxCtx = eng === 'codex' ? 'ChatGPT через Codex' : undefined;
    push({
      key: 'voiceLogin',
      themeId: 'voice',
      label: 'Вход Codex',
      context: cxCtx,
      syn: 'ChatGPT Codex вход голос',
      ...cxCond,
    });
    push({
      key: 'voiceChunking',
      themeId: 'voice',
      label: 'Распознавать по частям',
      syn: 'чанки диктовка по частям локально OpenRouter OpenAI Codex ChatGPT',
    });
    const chunkCond = v.chunking?.enabled ? {} : { parentKey: 'voiceChunking', reason: 'Включите распознавание по частям' };
    push({
      key: 'voiceChunkSec',
      themeId: 'voice',
      label: 'Длина части, с',
      syn: `чанки интервал секунды диктовка ${v.chunking?.seconds ?? ''}`,
      ...chunkCond,
    });
    push({
      key: 'voicePauseSplit',
      themeId: 'voice',
      label: 'Разделять на паузах',
      syn: 'паузы чанки строго по времени диктовка',
      ...chunkCond,
    });
    push({
      key: 'voiceArchive',
      themeId: 'voice',
      label: 'Сохранять записи диктовки',
      syn: 'архив аудио wav jsonl манифест метрики качество речи дообучение датасет голос',
    });
    const archiveStatsCond =
      v.archive?.enabled || (v.archive?.count ?? 0) > 0
        ? {}
        : { parentKey: 'voiceArchive', reason: 'Включите сохранение записей диктовки' };
    const archiveLimitCond = v.archive?.enabled
      ? {}
      : { parentKey: 'voiceArchive', reason: 'Включите сохранение записей диктовки' };
    push({
      key: 'voiceArchiveStats',
      themeId: 'voice',
      label: 'Архив записей',
      syn: 'очистить удалить объём счётчик место диск аудио wav jsonl диктовка',
      ...archiveStatsCond,
    });
    push({
      key: 'voiceArchiveLimit',
      themeId: 'voice',
      label: 'Ограничение объёма, МБ',
      syn: `лимит объём архив записей диск мегабайты мб ${v.archive?.max_mb ?? ''}`,
      ...archiveLimitCond,
    });
    push({
      key: 'voiceHotkey',
      themeId: 'voice',
      label: 'Клавиши записи',
      syn: `горячая клавиша хоткей микрофон диктовка сочетание ${v.hotkey ? formatVoiceHotkey(v.hotkey, MAC) : 'выключено'}`,
    });
  }

  // ---------- 8. Статус в Discord ----------
  if (hasApp('discord')) {
    const on = s?.discord_presence === true;
    const discCond = on ? {} : { parentKey: 'discordOn', reason: 'Включите показ статуса' };
    const knownProj = knownProjectNames(ctx.repoRoot, ctx.projects, ctx.recent);
    push({
      key: 'discordOn',
      themeId: 'discord',
      label: 'Показывать статус работы',
      syn: 'отображать статус в discord дискорд rpc rich presence активность',
    });
    push({
      key: 'discordAppId',
      themeId: 'discord',
      label: 'ID приложения',
      syn: `discord application id идентификатор дискорд ${s?.discord_app_id ?? ''}`,
      ...discCond,
    });
    push({
      key: 'discordIcon',
      themeId: 'discord',
      label: 'Значок',
      syn: 'значок в discord иконка скачать дискорд',
      ...(on ? (s?.discord_app_id ? {} : { parentKey: 'discordAppId', reason: 'Укажите ID приложения' }) : discCond),
    });
    push({
      key: 'discordProjects',
      themeId: 'discord',
      label: 'Показывать названия проектов',
      syn: `белый список проекты discord дискорд ${knownProj.join(' ')} ${(s?.discord_project_whitelist ?? []).join(' ')}`,
      ...discCond,
    });
    push({
      key: 'discordGamesExtra',
      themeId: 'discord',
      label: 'Скрывать статус в играх',
      syn: `свои игры exe список discord дискорд ${(s?.discord_games_extra ?? []).join(' ')}`,
      ...discCond,
    });
    push({
      key: 'discordGamesIgnore',
      themeId: 'discord',
      label: 'Не считать играми',
      syn: `исключения игр exe discord дискорд ${(s?.discord_games_ignore ?? []).join(' ')}`,
      ...discCond,
    });
  }

  // ---------- 9. Устройства (только ПК) ----------
  if (ctx.pc && hasApp('devices')) {
    push({
      key: 'pair',
      themeId: 'devices',
      label: 'Привязать устройство',
      hint: ctx.remote?.domain ?? ctx.remote?.url ?? undefined,
      syn: 'привязать телефон смартфон код qr iphone android удалённый доступ',
    });
    for (const d of ctx.remote?.devices ?? []) {
      const expand: SettingsExpandTarget = { kind: 'device-rights', id: d.id };
      push({
        key: `device:${d.id}`,
        themeId: 'devices',
        label: d.name,
        syn: 'устройство отозвать отвязать телефон ноутбук mac macbook',
      });
      push({
        key: `deviceRights:${d.id}`,
        themeId: 'devices',
        label: `Права · ${d.name}`,
        syn: `${d.name} права доступ доска файлы команды настройки`,
        expand,
      });
      for (const perm of ['board', 'files', 'commands', 'settings'] as const) {
        push({
          key: `deviceRight:${d.id}:${perm}`,
          themeId: 'devices',
          label: DEVICE_PERMISSION_LABEL[perm],
          context: d.name,
          syn: `${d.name} права ${DEVICE_PERMISSION_LABEL[perm]}`,
          expand,
        });
      }
      if (d.agent || d.permissions?.files || d.permissions?.commands) {
        push({
          key: `deviceAgent:${d.id}`,
          themeId: 'devices',
          label: 'Мини-агент',
          context: d.name,
          syn: `${d.name} агент macos windows файлы команды`,
        });
      }
    }
    if (ctx.remote?.configured) {
      const addrExpand: SettingsExpandTarget = { kind: 'addr-details' };
      push({
        key: 'addrDetailsOpen',
        themeId: 'devices',
        label: 'Адрес и сертификат',
        syn: `домен dns канал ssh vps https ${ctx.remote.domain ?? ''} ${ctx.remote.zone ?? ''}`,
        expand: addrExpand,
      });
      push({
        key: 'addrChecks',
        themeId: 'devices',
        label: 'Канал SSH и проверки DNS',
        context: 'Адрес и сертификат',
        syn: 'vps ssh dns caa cloudflare namesilo записи проверить',
        expand: addrExpand,
      });
      push({
        key: 'addrCert',
        themeId: 'devices',
        label: 'Сертификат HTTPS',
        context: 'Адрес и сертификат',
        syn: 'сертификат lets encrypt tls продление cloudflare namesilo',
        expand: addrExpand,
      });
    }
  }

  // ---------- 10. Права и папки ----------
  if (hasApp('system')) {
    if (s?.agent_permissions !== undefined) {
      push({
        key: 'fullAccess',
        themeId: 'system',
        label: 'Полный доступ агентов',
        hint: 'Могут менять файлы и запускать команды без подтверждения',
        syn: 'права разрешения безопасность danger bypass',
      });
    }
    if (s?.protect_home_root !== undefined) {
      push({
        key: 'protectHome',
        themeId: 'system',
        label: 'Защита корня домашней папки',
        hint: 'Также защищает системные папки от записи',
        syn: 'защита корень домашняя папка мусор homeguard ~',
      });
    }
    if (s?.git_trust_directories !== undefined) {
      push({
        key: 'gitTrust',
        themeId: 'system',
        label: 'Доверять папкам других владельцев',
        hint: 'Для всех программ, которые используют git',
        syn: 'git гит доверие safe.directory владелец',
        sectionExtra: 'Git',
      });
    }
    if (s?.git_skip_hooks !== undefined) {
      push({
        key: 'gitSkipHooks',
        themeId: 'system',
        label: 'Пропускать проверки перед коммитом',
        hint: 'Только для коммитов QED',
        syn: 'пропускать проверки git гит hooks хуки коммит',
        sectionExtra: 'Git',
      });
    }
    if (s?.projects_dir !== undefined) {
      push({
        key: 'projectsDir',
        themeId: 'system',
        label: 'Папка проектов',
        syn: `путь папки каталог projects ${s.projects_dir ?? ''} ${ctx.settings?.effective_projects_dir ?? ''}`,
      });
    }
    if (s?.artifacts_dir !== undefined) {
      push({
        key: 'artifactsDir',
        themeId: 'system',
        label: 'Папка отчётов и черновиков',
        syn: `путь папки каталог reports scratch отчёты черновики ${s.artifacts_dir ?? ''} ${ctx.settings?.effective_artifacts_dir ?? ''}`,
      });
    }
    if (s?.time_zone !== undefined) {
      push({
        key: 'timeZone',
        themeId: 'system',
        label: 'Часовой пояс задач',
        syn: `время город таймзона расписание IANA ${s.time_zone ?? ''} ${ctx.settings?.system_time_zone ?? ''}`,
      });
    }
  }

  // ---------- 11. Сервер и сеть ----------
  if (hasApp('network')) {
    if (ctx.voice) {
      const split = ctx.voice.network_scope === 'split';
      const proxyStr = ctx.voice.proxy ? proxyLabel(ctx.voice.proxy) : '';
      push({
        key: 'netScope',
        themeId: 'network',
        label: 'Маршрут прокси',
        syn: `маршрут ${Object.values(NETWORK_SCOPE_LABEL).join(' ')} прокси proxy vpn`,
      });
      push({
        key: 'netMode',
        themeId: 'network',
        label: 'Подключение к сети',
        syn: `подключение сервисы и провайдеры ${Object.values(NETWORK_MODE_LABEL).join(' ')} proxy маршрут прокси`,
      });
      for (const a of AGENT_KINDS) {
        push({
          key: `net:${a}`,
          themeId: 'network',
          label: `${AGENT_LABEL[a]} — маршрут сети`,
          syn: `${AGENT_LABEL[a]} напрямую через прокси proxy маршрут`,
          ...(split ? {} : { parentKey: 'netScope', reason: 'Выберите раздельный маршрут' }),
        });
      }
      push({
        key: 'proxy',
        themeId: 'network',
        label: 'Адрес прокси',
        syn: `прокси proxy http https socks4 socks5 vpn ${proxyStr}`,
      });
    }
    if (s?.updates_enabled !== undefined) {
      push({
        key: 'updatesOn',
        themeId: 'network',
        label: 'Проверять обновления на GitHub',
        syn: 'обновление версия гитхаб автообновление',
      });
    }
    if (s?.update_source !== undefined) {
      push({
        key: 'updateSource',
        themeId: 'network',
        label: 'Источник обновлений',
        syn: `github гитхаб обновления репозиторий ${s.update_source ?? ''}`,
      });
    }
    if (s?.auto_restart !== undefined) {
      push({
        key: 'autoRestart',
        themeId: 'network',
        label: 'Автоперезапуск сервера после выкладки',
        hint: 'В окно простоя, когда нет идущих ходов, слияний и диктовки; сессии сохраняются',
        syn: 'автоперезапуск перезапуск перезагрузка сервер сборка выкладка простой',
      });
    }
    if (ctx.pc) {
      push({
        key: 'shutdown',
        themeId: 'network',
        label: 'Выключить сервер QED',
        hint: 'Закроет все сессии',
        syn: 'выключить остановить выход сервер',
        demoteUnlessDirect: true,
      });
    }
  }

  // ---------- 12. Внешний вид и звук (локально) ----------
  if (ctx.shownThemeIds.has('view')) {
    if (!ctx.narrow) {
      push({
        key: 'dockPlace',
        themeId: 'view',
        label: 'Панель терминала',
        syn: 'снизу справа только вкладка док раскладка терминал',
      });
      push({
        key: 'boardOnSwitch',
        themeId: 'view',
        label: 'Открывать доску при смене проекта',
        syn: 'смена проекта ведёт на доску переключение проекта доска',
      });
    }
    push({
      key: 'graphVisible',
      themeId: 'view',
      label: 'Вкладка «Граф»',
      syn: 'граф связи скрыть вкладка',
    });
    push({
      key: 'soundWait',
      themeId: 'view',
      label: 'Звук, когда сессия ждёт',
      syn: 'звук сигнал уведомление тихо колокольчик',
    });
    push({
      key: 'winterOn',
      themeId: 'view',
      label: 'Зимний режим',
      syn: 'зима ёлка новый год тема оформление',
    });
    const winterExpand: SettingsExpandTarget = { kind: 'winter' };
    const winterCond = ctx.winter.enabled ? { expand: winterExpand } : { parentKey: 'winterOn', reason: 'Включите зимний режим' };
    for (const item of WINTER_ITEMS) {
      push({
        key: `winter:${item.key}`,
        themeId: 'view',
        label: item.title,
        context: 'Зимний режим',
        syn: `зима украшение ${item.short}`,
        ...winterCond,
      });
    }
    const woodOn = ctx.winter.enabled && (ctx.winter.mask & 16) !== 0;
    const sceneCond = !ctx.winter.enabled
      ? { parentKey: 'winterOn', reason: 'Включите зимний режим' }
      : woodOn
        ? { expand: winterExpand }
        : { parentKey: 'winter:wood', reason: 'Включите зимний пейзаж', expand: winterExpand };
    push({
      key: 'winterScene',
      themeId: 'view',
      label: 'Зимний пейзаж — выбор сцены',
      context: 'Зимний режим',
      syn: WINTER_SCENES.map((sc) => sc.title).join(' ') + ' пейзаж фон сцена',
      ...sceneCond,
    });
    push({
      key: 'winterAnim',
      themeId: 'view',
      label: 'Анимация',
      context: 'Зимний режим',
      syn: 'зима движение снег анимация',
      ...winterCond,
    });
  }

  // ---------- 12b. Это устройство (только на привязанном устройстве) ----------
  if (!ctx.pc && ctx.shownThemeIds.has('device')) {
    push({
      key: 'thisDevice',
      themeId: 'device',
      label: ctx.device?.name ?? 'Это устройство',
      syn: 'это устройство имя привязка',
    });
    push({
      key: 'devicePush',
      themeId: 'device',
      label: 'Уведомления, когда сессия ждёт',
      syn: 'уведомления push пуш телефон оповещения',
    });
    if (ctx.device && (ctx.device.agent || ctx.device.permissions?.files || ctx.device.permissions?.commands)) {
      push({
        key: 'selfAgent',
        themeId: 'device',
        label: 'Мини-агент',
        syn: 'мини-агент macos windows файлы команды связь',
      });
    }
    push({
      key: 'unpairDevice',
      themeId: 'device',
      label: 'Отвязать устройство',
      syn: 'отвязать выйти отключить устройство',
    });
  }

  // ---------- 13. Выкладка (открытый проект) ----------
  if (ctx.repoRoot && ctx.shownThemeIds.has('release')) {
    const sum = ctx.release ? releaseSummary(ctx.release) : '';
    push({
      key: 'release',
      themeId: 'release',
      label: 'Выкладка после «Готово»',
      hint: sum,
      syn: 'выкладка деплой deploy релиз release публикация прод слияние config.yaml',
    });
  }

  return items;
}

function startsWord(text: string, word: string): boolean {
  return text.startsWith(word) || text.includes(` ${word}`);
}

/**
 * Matches and ranks settings items against `query`.
 * Falls back to EN→RU keyboard layout conversion when no direct match is found.
 */
export function searchSettings(items: readonly SettingsSearchItem[], query: string): SettingsSearchItem[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const lookup = (q: string): SettingsSearchItem[] => {
    const phrase = normSearch(q).trim();
    if (!phrase) return [];
    const words = [...new Set(phrase.split(/\s+/).filter(Boolean))];
    if (!words.length) return [];

    const hits: Array<{ item: SettingsSearchItem; rank: number; score: number; index: number }> = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      const label = normSearch(item.label);
      const themeTitle = normSearch(THEME_TITLES[item.themeId] ?? '');
      const oldTitles = normSearch(OLD_THEME_TITLES[item.themeId] ?? '');
      const topic = (themeTitle && themeTitle.startsWith(phrase)) || oldTitles === phrase;
      let score = topic ? 20 : 0;
      let rank = 0;

      for (const w of words) {
        if (startsWord(label, w)) {
          rank = 3;
          score += 10;
        } else if (startsWord(item.direct, w)) {
          rank = Math.max(rank, 2);
          score += 6;
        } else if (startsWord(item.section, w)) {
          rank = Math.max(rank, 1);
          score += 4;
        } else if (item.direct.includes(w) || item.section.includes(w)) {
          score += 1;
        } else {
          score = 0;
          break;
        }
      }
      if (!score) continue;
      if (label.startsWith(phrase)) score += 4;
      if (item.context && !words.some((w) => normSearch(item.context!).includes(w))) score -= 3;
      if (item.demoteUnlessDirect && !label.startsWith(phrase)) score -= 12;
      hits.push({ item, rank: topic ? 3 : rank, score, index });
    }
    if (!hits.length) return [];
    const maxRank = hits.reduce((m, h) => (h.rank > m ? h.rank : m), 0);
    const floor = Math.min(2, maxRank);
    return hits
      .filter((h) => h.rank >= floor)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((h) => h.item);
  };

  const direct = lookup(trimmed);
  if (direct.length) return direct;
  if (/[a-z[\];',.`~]/i.test(trimmed)) return lookup(flipLayout(trimmed));
  return [];
}
