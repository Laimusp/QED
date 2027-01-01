/**
 * Settings sections for system policies, folders, MCP, updates, subagent limits, server shutdown and project release
 * (ui/design/settings.md).
 */
import { useEffect, useRef, useState } from 'react';
import { SUBAGENT_MAX_PER_PARENT_MAX, SUBAGENT_MAX_PER_PARENT_MIN, type ReleaseConfig } from '@shared/api';
import { releaseSummary } from '@shared/labels';
import { openChat } from '../../actions';
import { useCanSettings, usePcBoard } from '../../remote/RemoteSection';
import { OLD_SERVER, setSubagentMaxPerParent } from '../../settings';
import { liveToClose, stopQuestion, stopServer } from '../../shutdown';
import { setSettingsOpen, useStore } from '../../store';
import { RoleCallLog, RolesContextPreview } from '../RolesSettings';
import { PreferenceSwitch, PreferenceText, SettingRow, StorageDirInput, saveError, sentence } from './primitives';

export interface ServerRowsProps {
  phase: 'idle' | 'asking' | 'stopping';
  refused: string | null;
  onStop: () => void;
}

export function ServerRows({ phase, refused, onStop }: ServerRowsProps) {
  const hint = refused ? <span className="set-err">Не выключен: {refused}</span> : 'Закроет все сессии';
  return (
    <SettingRow label="Сервер QED" rowKey="shutdown" hint={hint}>
      <button className="btn danger framed" disabled={phase !== 'idle'} onClick={onStop}>
        {phase === 'stopping' ? 'Выключаю…' : 'Выключить'}
      </button>
    </SettingRow>
  );
}

export function ServerQed() {
  const [phase, setPhase] = useState<ServerRowsProps['phase']>('idle');
  const [refused, setRefused] = useState<string | null>(null);
  const running = useRef(false);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const stop = async () => {
    if (running.current) return;
    running.current = true;
    setPhase('asking');
    setRefused(null);
    try {
      const question = stopQuestion(await liveToClose());
      if (!shown.current || (question && !window.confirm(question))) return;
      setPhase('stopping');
      setRefused(await stopServer());
    } finally {
      running.current = false;
      setPhase('idle');
    }
  };
  return <ServerRows phase={phase} refused={refused} onStop={() => void stop()} />;
}

export const RELEASE_CHAT_PROMPT = '/qed-release';

export interface ReleaseRowsProps {
  release: ReleaseConfig | undefined;
  onChange: () => void;
}

export function ReleaseRows({ release, onChange }: ReleaseRowsProps) {
  const hint = release ? (
    sentence(releaseSummary(release))
  ) : (
    <span className="set-err">{OLD_SERVER}</span>
  );
  return (
    <SettingRow label="Выкладка после «Готово»" rowKey="release" hint={hint}>
      <button className="btn" aria-label="Изменить способ выкладки" disabled={!release} onClick={onChange}>
        Изменить
      </button>
    </SettingRow>
  );
}

export function ProjectRelease() {
  const release = useStore((s) => s.repo?.config.release);
  return (
    <ReleaseRows
      release={release}
      onChange={() => {
        setSettingsOpen(false);
        void openChat(RELEASE_CHAT_PROMPT);
      }}
    />
  );
}

export const useProjectShown = () => useStore((s) => s.repo !== null);

export function useAgyBridgeShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.agy_bridge_family !== undefined);
  return can && has;
}

export function AgyBridgeFamilyRow() {
  return (
    <PreferenceText
      field="agy_bridge_family"
      rowKey="agyBridgeFamily"
      label="Семейство моделей Antigravity"
      hint="Для подключения сторонних моделей"
      placeholder="По умолчанию"
    />
  );
}

export function useBoardSubagentsShown(): boolean {
  const can = useCanSettings();
  const has = useStore(
    (s) =>
      s.settings?.settings.board_subagents !== undefined ||
      s.settings?.settings.subagent_delivery !== undefined ||
      s.settings?.settings.subagent_max_per_parent !== undefined,
  );
  return can && has;
}

function SubagentMaxPerParentRow() {
  const saved = useStore((s) => s.settings?.settings.subagent_max_per_parent);
  const settingsError = useStore((s) => s.settingsError);
  const refused = saveError(useStore((s) => s.settingsSaveError), ['subagent_max_per_parent']);
  const [draft, setDraft] = useState<string | null>(null);
  if (typeof saved !== 'number') return null;
  const shown = draft ?? String(saved);
  const parsed = /^\d+$/.test(shown.trim()) ? Number(shown.trim()) : NaN;
  const invalid =
    draft !== null &&
    (!Number.isInteger(parsed) || parsed < SUBAGENT_MAX_PER_PARENT_MIN || parsed > SUBAGENT_MAX_PER_PARENT_MAX);
  const rangeErr = invalid
    ? `Укажи целое число от ${SUBAGENT_MAX_PER_PARENT_MIN} до ${SUBAGENT_MAX_PER_PARENT_MAX}`
    : null;
  const error = rangeErr ?? settingsError ?? refused;
  const canSave = !settingsError && draft !== null && !invalid && parsed !== saved;
  return (
    <SettingRow
      label="Лимит субагентов на чат"
      rowKey="subagentMaxPerParent"
      hint={error ? <span className="set-err">{error}</span> : 'Одновременно работающих субагентов у одной сессии'}
    >
      <form
        className="set-num"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSave) return;
          setSubagentMaxPerParent(parsed);
          setDraft(null);
        }}
      >
        <input
          type="number"
          inputMode="numeric"
          min={SUBAGENT_MAX_PER_PARENT_MIN}
          max={SUBAGENT_MAX_PER_PARENT_MAX}
          step={1}
          aria-label="Лимит субагентов на чат"
          className="input"
          disabled={Boolean(settingsError)}
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && draft !== null) {
              e.stopPropagation();
              setDraft(null);
            }
          }}
        />
        <button className="btn" type="submit" disabled={!canSave}>
          Сохранить
        </button>
      </form>
    </SettingRow>
  );
}

export function BoardSubagentsRow() {
  return (
    <>
      <PreferenceSwitch
        field="board_subagents"
        rowKey="boardSubagents"
        label="Субагенты через доску QED"
        hint="Для каждого субагента откроется свой чат"
        rowToggle
      />
      <PreferenceSwitch
        field="subagent_delivery"
        rowKey="subagentDelivery"
        label="Не блокировать чат при ожидании субагентов"
        hint="Antigravity и Codex отвечают сразу, итоги субагентов приходят скрытым событием"
        rowToggle
      />
      <SubagentMaxPerParentRow />
    </>
  );
}

export function RoleSessionInfo() {
  return (
    <>
      <RolesContextPreview />
      <RoleCallLog />
    </>
  );
}

export function useBlockedMcpsShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.blocked_mcps !== undefined);
  return can && has;
}

export function BlockedMcpsRow() {
  return (
    <PreferenceText
      field="blocked_mcps"
      rowKey="blockedMcps"
      label="Отключённые серверы MCP"
      placeholder="browser, analytics"
      hint="Имена через запятую. Пустое поле включит все серверы"
    />
  );
}

export function useAgentPermsShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.agent_permissions !== undefined || s.settings?.settings.protect_home_root !== undefined);
  return can && has;
}

export function AgentPermissionsRows() {
  return (
    <>
      <PreferenceSwitch
        field="agent_permissions"
        rowKey="fullAccess"
        label="Полный доступ агентов"
        hint="Могут менять файлы и запускать команды без подтверждения"
      />
      <PreferenceSwitch
        field="protect_home_root"
        rowKey="protectHome"
        label="Защита корня домашней папки"
        hint="Также защищает системные папки от записи"
      />
    </>
  );
}

export function useGitPolicyShown(): boolean {
  const can = useCanSettings();
  const has = useStore((s) => s.settings?.settings.git_trust_directories !== undefined || s.settings?.settings.git_skip_hooks !== undefined);
  return can && has;
}

export function GitPolicyRows() {
  return (
    <>
      <PreferenceSwitch
        field="git_trust_directories"
        rowKey="gitTrust"
        label="Доверять папкам других владельцев"
        hint="Для всех программ, которые используют git"
      />
      <PreferenceSwitch
        field="git_skip_hooks"
        rowKey="gitSkipHooks"
        label="Пропускать проверки перед коммитом"
        hint="Только для коммитов QED"
      />
    </>
  );
}

export function useStorageAndTimeShown(): boolean {
  const can = useCanSettings();
  const has = useStore(
    (s) =>
      s.settings?.settings.projects_dir !== undefined ||
      s.settings?.settings.artifacts_dir !== undefined ||
      s.settings?.settings.time_zone !== undefined,
  );
  return can && has;
}

export function StorageAndTimeRows() {
  return (
    <>
      <StorageDirInput field="projects_dir" rowKey="projectsDir" effectiveField="effective_projects_dir" label="Папка проектов" defaultHint="Автовыбор" />
      <StorageDirInput field="artifacts_dir" rowKey="artifactsDir" effectiveField="effective_artifacts_dir" label="Папка отчётов и черновиков" defaultHint="По умолчанию" />
      <PreferenceText
        field="time_zone"
        rowKey="timeZone"
        label="Часовой пояс задач"
        hint="Пустое поле оставит время компьютера"
        placeholder="Asia/Tokyo"
      />
    </>
  );
}

export function useUpdatesShown(): boolean {
  const can = useCanSettings();
  const has = useStore(
    (s) =>
      s.settings?.settings.updates_enabled !== undefined ||
      s.settings?.settings.update_source !== undefined ||
      s.settings?.settings.auto_restart !== undefined,
  );
  return can && has;
}

export function UpdatesRows() {
  return (
    <>
      <PreferenceSwitch field="updates_enabled" rowKey="updatesOn" label="Проверять обновления на GitHub" rowToggle />
      <PreferenceText
        field="update_source"
        rowKey="updateSource"
        label="Источник обновлений"
        hint="Оставьте пустым для источника установленной версии"
        placeholder="владелец/проект"
      />
      <PreferenceSwitch
        field="auto_restart"
        rowKey="autoRestart"
        label="Автоперезапуск сервера после выкладки"
        hint="В окно простоя, когда нет идущих ходов, слияний и диктовки; сессии сохраняются"
        rowToggle
      />
    </>
  );
}

export const useDeviceShown = () => !usePcBoard();
