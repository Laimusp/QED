/**
 * Theme catalog for the settings window (T-385, ui/design/settings.md), in sidebar order.
 * On a paired device, PC «Устройства» gives way to local «Это устройство», with no duplicate «Сеть» theme.
 */
import {
  IcBroadcast,
  IcChat,
  IcDevices,
  IcGlobe,
  IcMic,
  IcModels,
  IcPalette,
  IcRelease,
  IcReview,
  IcRoles,
  IcShield,
  IcTerminal,
  IcTool,
} from '../../icons2';
import { DeviceAccess, PcAccess, usePcBoard } from '../../remote/RemoteSection';
import { AccountsSettings } from '../AccountsSettings';
import { DiscordSettings } from '../DiscordSettings';
import { IcAccount } from '../HarnessBrandIcon';
import { OtherModels, useOtherModelsShown } from '../Helpers';
import { ProfilesSettings } from '../ProfilesSettings';
import { ProvidersSettings } from '../ProvidersSettings';
import { OwnRoles, PresetRoles } from '../RolesSettings';
import { CoreSkillsRows, OptionalSkillsRows } from '../SkillsSettings';
import { ArchiveRows, ChunkingRows, HotkeyRow, ProxyRow, VoiceRecognitionRows, useVoiceShown } from '../VoiceSettings';
import { WinterAppearance } from '../Winter';
import { AgentLaunchRows } from './AgentsSection';
import { AgentModelSummaries } from './AgentSummaries';
import { ChatRows, HeaderLimitsSetting, LongPasteSetting, SleepRows } from './ChatsLimitsSection';
import {
  AgentPermissionsRows,
  AgyBridgeFamilyRow,
  BlockedMcpsRow,
  BoardSubagentsRow,
  GitPolicyRows,
  ProjectRelease,
  RoleSessionInfo,
  ServerQed,
  StorageAndTimeRows,
  UpdatesRows,
  useAgentPermsShown,
  useAgyBridgeShown,
  useBlockedMcpsShown,
  useBoardSubagentsShown,
  useDeviceShown,
  useGitPolicyShown,
  useProjectShown,
  useStorageAndTimeShown,
  useUpdatesShown,
} from './SystemSection';
import { ViewSettings } from './ViewSection';
import type { SettingsTheme } from './primitives';

export const SETTINGS_THEMES: SettingsTheme[] = [
  {
    id: 'agents',
    title: 'Агенты и модели',
    scope: 'app',
    icon: IcTerminal,
    sections: [
      { id: 'launch', Body: AgentLaunchRows },
      { id: 'models', title: 'Модели и глубина размышлений', Body: AgentModelSummaries },
    ],
  },
  {
    id: 'providers',
    title: 'Провайдеры и профили',
    scope: 'app',
    icon: IcModels,
    sections: [
      { id: 'providers', title: 'Провайдеры', Body: ProvidersSettings, bare: true },
      { id: 'profiles', title: 'Профили', Body: ProfilesSettings },
      { id: 'agy-bridge', Body: AgyBridgeFamilyRow, useShown: useAgyBridgeShown },
    ],
  },
  {
    id: 'accounts',
    title: 'Аккаунты',
    scope: 'app',
    icon: IcAccount,
    sections: [{ id: 'accounts', Body: AccountsSettings, bare: true }],
  },
  {
    id: 'chats',
    title: 'Чаты и лимиты',
    scope: 'app',
    icon: IcChat,
    sections: [
      { id: 'chats', Body: ChatRows },
      { id: 'long-paste', Body: LongPasteSetting },
      { id: 'limits', Body: HeaderLimitsSetting },
      { id: 'sleep', Body: SleepRows },
    ],
  },
  {
    id: 'roles',
    title: 'Роли и субагенты',
    scope: 'app',
    icon: IcRoles,
    sections: [
      { id: 'subagents', Body: BoardSubagentsRow, useShown: useBoardSubagentsShown },
      { id: 'presets', title: 'Готовые роли', Body: PresetRoles },
      { id: 'own', title: 'Свои роли', Body: OwnRoles },
      { id: 'session-roles', Body: RoleSessionInfo },
    ],
  },
  {
    id: 'review',
    title: 'Ревью',
    scope: 'app',
    icon: IcReview,
    sections: [{ id: 'helpers', Body: OtherModels, bare: true }],
    useShown: useOtherModelsShown,
  },
  {
    id: 'skills',
    title: 'Навыки и инструменты',
    scope: 'app',
    icon: IcTool,
    sections: [
      { id: 'optional', title: 'Дополнительные навыки', Body: OptionalSkillsRows },
      { id: 'core', title: 'Всегда включены', Body: CoreSkillsRows },
      { id: 'mcp', Body: BlockedMcpsRow, useShown: useBlockedMcpsShown },
    ],
  },
  {
    id: 'voice',
    title: 'Голосовой ввод',
    scope: 'app',
    icon: IcMic,
    sections: [
      { id: 'recognition', Body: VoiceRecognitionRows, bare: true },
      { id: 'chunking', Body: ChunkingRows },
      { id: 'archive', Body: ArchiveRows },
      { id: 'hotkey', Body: HotkeyRow },
    ],
    useShown: useVoiceShown,
  },
  {
    id: 'discord',
    title: 'Статус в Discord',
    scope: 'app',
    icon: IcBroadcast,
    sections: [{ id: 'discord', Body: DiscordSettings, bare: true }],
  },
  {
    id: 'devices',
    title: 'Устройства',
    scope: 'app',
    icon: IcDevices,
    sections: [{ id: 'devices', Body: PcAccess, bare: true }],
    useShown: usePcBoard,
  },
  {
    id: 'system',
    title: 'Права и папки',
    scope: 'app',
    icon: IcShield,
    sections: [
      { id: 'perms', Body: AgentPermissionsRows, useShown: useAgentPermsShown },
      { id: 'git', title: 'Git', Body: GitPolicyRows, useShown: useGitPolicyShown },
      { id: 'dirs', Body: StorageAndTimeRows, useShown: useStorageAndTimeShown },
    ],
  },
  {
    id: 'network',
    title: 'Сервер и сеть',
    scope: 'app',
    icon: IcGlobe,
    sections: [
      { id: 'proxy', Body: ProxyRow, useShown: useVoiceShown },
      { id: 'updates', Body: UpdatesRows, useShown: useUpdatesShown },
      { id: 'server', Body: ServerQed, useShown: usePcBoard },
    ],
  },
  {
    id: 'view',
    title: 'Внешний вид и звук',
    scope: 'local',
    icon: IcPalette,
    sections: [
      { id: 'view', Body: ViewSettings },
      { id: 'winter', Body: WinterAppearance },
    ],
  },
  {
    id: 'device',
    title: 'Это устройство',
    scope: 'local',
    icon: IcDevices,
    sections: [{ id: 'device', Body: DeviceAccess }],
    useShown: useDeviceShown,
  },
  {
    id: 'release',
    title: 'Выкладка',
    scope: 'project',
    icon: IcRelease,
    sections: [{ id: 'project', Body: ProjectRelease }],
    useShown: useProjectShown,
  },
];
