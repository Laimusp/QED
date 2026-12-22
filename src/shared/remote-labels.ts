import type { DevicePermissions, RemoteStatus } from './api.js';

export const REMOTE_MODE_LABEL: Record<NonNullable<RemoteStatus['mode']>, string> = {
  local: 'Только на этом ПК',
  'reverse-proxy': 'Через свой сервер HTTPS',
  'byo-tls': 'Свой сертификат HTTPS',
  'vps-ssh': 'Канал SSH до VPS',
};

export const DEVICE_PERMISSION_LABEL: Record<keyof DevicePermissions, string> = {
  board: 'Доска',
  files: 'Приём файлов',
  commands: 'Выполнение команд',
  settings: 'Настройки',
};

export const BOARD_ONLY: Readonly<DevicePermissions> = Object.freeze({ board: true, files: false, commands: false, settings: false });
