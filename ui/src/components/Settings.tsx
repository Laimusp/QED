/**
 * The settings window (T-385, ui/design/settings.md): thin shell owning the modal <dialog>, live search controller,
 * data loading on open and store wiring. Primitives, sections, sidebar/phone views and theme catalog live under
 * `ui/src/components/settings/`.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { loadAccounts } from '../accounts';
import { loadHelpers } from '../helpers';
import { PHONE_QUERY } from '../lib/mobile';
import { projectName } from '../lib/projects';
import { buildSettingsSearchIndex, searchSettings, type SettingsSearchItem } from '../lib/settings-search';
import { useWinterPrefs } from '../lib/winter';
import { loadProfiles } from '../profiles';
import { loadProviders } from '../providers';
import { getAccess, isDevice, setMe, useAccess } from '../remote/access';
import { remoteRest } from '../remote/api';
import { loadRemote } from '../remote/pc';
import { useCanSettings, usePcBoard } from '../remote/RemoteSection';
import { loadRoles } from '../roles';
import { loadAgyModels, loadCodexModels, loadModels, loadSettings } from '../settings';
import { setSettingsOpen, setSettingsTheme, useStore } from '../store';
import { isVoiceHotkeyCapturing } from '../voice/hotkey';
import { loadVoice, loadVoiceModels } from '../voice/settings';
import { SettingsNavContext, type SettingsJump } from './settingsNav';
import { useMedia } from './useMedia';
import {
  SETTINGS_SCOPES,
  SettingsView,
  outside,
  scopesFor,
  type SettingsScope,
  type SettingsTheme,
} from './settings/primitives';
import { SETTINGS_THEMES } from './settings/themes';
import { ThemeColumn, ThemeList, useJumpHighlight, type ThemeGroup } from './settings/ThemeViews';

export {
  EFFORT_STEPS,
  SETTINGS_SCOPES,
  SettingRow,
  SettingsView,
  agentOrder,
  agentSummaryOrder,
  outside,
  scopesFor,
  type SettingsScope,
  type SettingsSection,
  type SettingsTheme,
} from './settings/primitives';
export { SETTINGS_THEMES } from './settings/themes';
export {
  AgentRow,
  ChatModelRow,
  CodexPickRows,
  CodexRows,
  type AgentRowProps,
  type ChatModelRowProps,
  type CodexPickProps,
  type CodexRowsProps,
} from './settings/AgentsSection';
export { LinkAgentRows, LinkAiRows, type LinkAgentProps, type LinkAiProps } from './settings/LinkAiSection';
export {
  AnswerStyleRow,
  ChatLooseRow,
  ClaudeNotifyRow,
  DraftSyncRow,
  HeaderLimitsRow,
  IDLE_SLEEP_STEPS,
  IdleSleepRow,
  LimitSleepRow,
  LongPasteRow,
  type AnswerStyleRowProps,
  type HeaderLimitsRowProps,
  type IdleSleepRowProps,
  type LimitSleepRowProps,
  type LongPasteRowProps,
} from './settings/ChatsLimitsSection';
export { BoardOnSwitchRow, DOCK_PLACE_STEPS, DockPlaceRow, GraphRow, SoundRow } from './settings/ViewSection';
export { RELEASE_CHAT_PROMPT, ReleaseRows, ServerRows, type ReleaseRowsProps, type ServerRowsProps } from './settings/SystemSection';

const always = () => true;

/** The scope headings of the sidebar: «Для всех проектов», «Этот компьютер» / «Это устройство», «Проект «<имя>»». */
function useScopeTitles(): Record<SettingsScope, string> {
  const device = useAccess(isDevice);
  const prefs = useStore((s) => s.projects);
  const root = useStore((s) => s.repo?.root ?? null);
  return {
    app: 'Для всех проектов',
    local: device ? 'Это устройство' : 'Этот компьютер',
    project: root ? `Проект «${projectName(prefs, root)}»` : 'Проект',
  };
}

function useShownThemes(themes: readonly SettingsTheme[]): SettingsTheme[] {
  const shown = themes.map((t) => (t.useShown ?? always)());
  return themes.filter((_, i) => shown[i]);
}

/** What the window with themes draws from: the store in the app, local state in the showcase. */
export interface ThemesViewProps {
  /** the themes to show, in the order of the column (the hidden ones already left out) */
  themes: readonly SettingsTheme[];
  /** the headings of the column's groups */
  scopeTitles: Readonly<Record<SettingsScope, string>>;
  /** order of scope groups; defaults to `SETTINGS_SCOPES` (paired devices without settings right put `local` first) */
  scopeOrder?: readonly SettingsScope[];
  /** live search catalog; when provided, renders the search box and enables Ctrl+F / `/` / arrows / Enter / Esc */
  searchIndex?: readonly SettingsSearchItem[];
  /** hook for the parent <dialog> `onCancel` to clear an active search query on the first Esc instead of closing */
  clearSearchRef?: MutableRefObject<(() => boolean) | null>;
  /** the open theme; null or not among `themes` — the PC shows the first, the phone its list of themes */
  current: string | null;
  /** the phone's layout: the list of themes, a theme over it with «назад» */
  narrow: boolean;
  onSelect: (id: string | null) => void;
  onClose?: () => void;
}

/** The window itself without the <dialog>: islands sidebar + page on PC, theme list + detail on phone, plus live search. */
export function ThemesView({
  themes,
  scopeTitles,
  scopeOrder = SETTINGS_SCOPES,
  searchIndex,
  clearSearchRef,
  current,
  narrow,
  onSelect,
  onClose,
}: ThemesViewProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [jump, setJump] = useState<SettingsJump | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpSeqRef = useRef(0);

  const searchEnabled = searchIndex !== undefined;
  const results = useMemo(() => (searchEnabled && query.trim() ? searchSettings(searchIndex, query) : []), [searchEnabled, searchIndex, query]);
  const searching = searchEnabled && query.trim().length > 0;

  useEffect(() => {
    setCursor(0);
  }, [query]);

  useEffect(
    () => () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    },
    [],
  );

  const notify = useCallback((message: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(message);
    toastTimerRef.current = setTimeout(() => setToast(null), 2400);
  }, []);

  const clearSearch = useCallback(() => {
    setQuery('');
    setCursor(0);
  }, []);

  useEffect(() => {
    if (!clearSearchRef) return;
    clearSearchRef.current = () => {
      if (!query) return false;
      clearSearch();
      requestAnimationFrame(() => searchRef.current?.focus());
      return true;
    };
    return () => {
      clearSearchRef.current = null;
    };
  }, [clearSearchRef, query, clearSearch]);

  const selectTheme = useCallback(
    (id: string | null) => {
      clearSearch();
      onSelect(id);
    },
    [clearSearch, onSelect],
  );

  const jumpTo = useCallback(
    (item: SettingsSearchItem) => {
      if (item.parentKey && item.reason) notify(item.reason);
      const targetKey = item.parentKey ?? item.key;
      const expand = item.expand;
      clearSearch();
      onSelect(item.themeId);
      setJump({ seq: ++jumpSeqRef.current, rowKey: targetKey, expand });
    },
    [clearSearch, notify, onSelect],
  );

  // Keyboard shortcuts inside the open Settings view: Ctrl/Cmd+F, `/`, arrows, Enter, first Esc clears search
  useEffect(() => {
    if (!searchEnabled) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || isVoiceHotkeyCapturing()) return;
      if (e.key === 'Escape' && query) {
        e.preventDefault();
        e.stopPropagation();
        clearSearch();
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      const target = e.target as HTMLElement | null;
      const inField = !!target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const find = (e.ctrlKey || e.metaKey) && e.code === 'KeyF';
      if (find || (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !inField)) {
        e.preventDefault();
        if (narrow && current) onSelect(null);
        requestAnimationFrame(() => {
          searchRef.current?.focus();
          searchRef.current?.select();
        });
        return;
      }
      if (target !== searchRef.current || !searching || !results.length) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        const picked = results[Math.min(cursor, results.length - 1)];
        if (picked) jumpTo(picked);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = (cursor + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
        setCursor(next);
        requestAnimationFrame(() => {
          pageRef.current?.querySelector<HTMLElement>(`[data-result-index="${next}"]`)?.scrollIntoView({ block: 'nearest' });
        });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [searchEnabled, query, searching, results, cursor, narrow, current, clearSearch, onSelect, jumpTo]);

  useJumpHighlight(pageRef, jump);

  if (!themes.length) return <SettingsView sections={[]} onClose={onClose} />;
  const groups: ThemeGroup[] = scopeOrder
    .map((scope) => ({ scope, title: scopeTitles[scope], themes: themes.filter((t) => t.scope === scope) }))
    .filter((g) => g.themes.length > 0);
  const firstTheme = groups[0]?.themes[0] ?? themes[0];
  const page = themes.find((t) => t.id === current) ?? null;

  const shared = {
    groups,
    pageRef,
    searchEnabled,
    searchRef,
    query,
    searching,
    results,
    cursor,
    onQuery: setQuery,
    onClearSearch: () => {
      clearSearch();
      searchRef.current?.focus();
    },
    onJump: jumpTo,
    onSelect: selectTheme,
    onClose,
  };

  return (
    <SettingsNavContext.Provider value={jump}>
      {narrow ? <ThemeList {...shared} page={page} /> : <ThemeColumn {...shared} page={page ?? firstTheme} />}
      {toast && (
        <div className="set-toast" role="status">
          {toast}
        </div>
      )}
    </SettingsNavContext.Provider>
  );
}

/** The select whose list is open (Chrome draws it over the window, `appearance: base-select`); `:open` is new — older browsers throw. */
function openSelect(root: HTMLElement | null): HTMLSelectElement | null {
  try {
    return root?.querySelector<HTMLSelectElement>('select:open') ?? null;
  } catch {
    return null;
  }
}

export function Settings() {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const swallowClick = useRef(false);
  const clearSearchRef = useRef<(() => boolean) | null>(null);

  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) {
      d.showModal();
      // Keep initial focus on «Закрыть» (ui/design/settings.md) instead of letting showModal autofocus the search input.
      d.querySelector<HTMLButtonElement>('[aria-label="Закрыть настройки"]')?.focus();
    }
  }, []);

  useEffect(() => {
    void loadSettings();
    void loadModels();
    void loadCodexModels();
    void loadAgyModels();
    void loadProfiles();
    void loadProviders();
    void loadRoles();
    void loadHelpers();
    void loadAccounts();
    void loadVoice();
    void loadVoiceModels();
    if (isDevice(getAccess())) {
      void remoteRest
        .me()
        .then((m) => {
          if (m.where === 'device') setMe(m);
        })
        .catch(() => undefined);
    } else {
      void loadRemote();
    }
  }, []);

  const close = () => ref.current?.close();
  return (
    <dialog
      ref={ref}
      className="modal settings"
      aria-label="Настройки"
      onCancel={(e) => {
        if (isVoiceHotkeyCapturing()) {
          e.preventDefault();
          return;
        }
        if (clearSearchRef.current?.()) e.preventDefault();
      }}
      onClose={() => setSettingsOpen(false)}
      onPointerDownCapture={(e) => {
        const open = openSelect(ref.current);
        swallowClick.current = !!open && !open.contains(e.target as Node);
        if (swallowClick.current) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onPointerUpCapture={() => {
        if (swallowClick.current) setTimeout(() => (swallowClick.current = false), 0);
      }}
      onClickCapture={(e) => {
        if (!swallowClick.current) return;
        swallowClick.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
      onMouseDown={(e) => {
        pressedOutside.current = outside(e);
      }}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) close();
        pressedOutside.current = false;
      }}
    >
      <SettingsThemes onClose={close} clearSearchRef={clearSearchRef} />
    </dialog>
  );
}

/** The theme chosen last in this page's life: the PC's window opens on it again. */
let lastTheme: string | null = null;

/** The window's content from the store: builds the live search index, orders scopes by device rights. */
function SettingsThemes({ onClose, clearSearchRef }: { onClose: () => void; clearSearchRef: MutableRefObject<(() => boolean) | null> }) {
  const themes = useShownThemes(SETTINGS_THEMES);
  const scopeTitles = useScopeTitles();
  const narrow = useMedia(PHONE_QUERY);
  const pc = usePcBoard();
  const canSettings = useCanSettings();
  const current = useStore((s) => s.settingsTheme);
  const settings = useStore((s) => s.settings);
  const models = useStore((s) => s.models);
  const codexModels = useStore((s) => s.codexModels);
  const agyModels = useStore((s) => s.agyModels);
  const providers = useStore((s) => s.providers?.providers ?? null);
  const profiles = useStore((s) => s.profiles?.profiles ?? null);
  const roles = useStore((s) => s.roles);
  const helpers = useStore((s) => s.helpers);
  const accounts = useStore((s) => s.accounts);
  const voice = useStore((s) => s.voice);
  const remote = useStore((s) => s.remote);
  const repo = useStore((s) => s.repo);
  const projects = useStore((s) => s.projects);
  const recent = useStore((s) => s.recent);
  const me = useAccess((a) => a.me);
  const winter = useWinterPrefs();

  const shownIds = useMemo(() => new Set(themes.map((t) => t.id)), [themes]);
  const searchIndex = useMemo(
    () =>
      buildSettingsSearchIndex({
        pc,
        canSettings,
        narrow,
        shownThemeIds: shownIds,
        settings,
        models,
        codexModels,
        agyModels,
        providers,
        profiles,
        roles,
        helpers,
        accounts,
        voice,
        remote,
        device: me?.where === 'device' ? me.device : null,
        repoRoot: repo?.root ?? null,
        release: repo?.config.release,
        projects,
        recent,
        winter,
      }),
    [pc, canSettings, narrow, shownIds, settings, models, codexModels, agyModels, providers, profiles, roles, helpers, accounts, voice, remote, me, repo, projects, recent, winter],
  );

  const select = (id: string | null) => {
    if (id) lastTheme = id;
    setSettingsTheme(id);
  };

  return (
    <ThemesView
      themes={themes}
      scopeTitles={scopeTitles}
      scopeOrder={scopesFor(canSettings)}
      searchIndex={searchIndex}
      clearSearchRef={clearSearchRef}
      current={narrow ? current : (current ?? lastTheme)}
      narrow={narrow}
      onSelect={select}
      onClose={onClose}
    />
  );
}
