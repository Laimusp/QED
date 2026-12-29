/** QED icon set v2 — 20-grid, stroke 1.75, round caps/joins, currentColor. One file per icon. */
export { Svg, Dot, type IconProps } from './Icon';
export { IcBoard } from './board';
export { IcGraph } from './graph';
export { IcSearch } from './search';
export { IcPlus } from './plus';
export { IcTerminal } from './terminal';
export { IcExpand } from './expand';
export { IcCollapse } from './collapse';
export { IcClose } from './close';
export { IcPlay } from './play';
export { IcPause } from './pause';
export { IcCheck } from './check';
export { IcAccept } from './accept';
export { IcDrop } from './drop';
export { IcFolder } from './folder';
export { IcFolderOpen } from './folder-open';
export { IcFolders } from './folders';
export { IcGroups } from './groups';
export { IcChevronDown } from './chevron-down';
export { IcChevronUp } from './chevron-up';
export { IcChevronRight } from './chevron-right';
export { IcChevronLeft } from './chevron-left';
export { IcArrowLeft } from './arrow-left';
export { IcArrowUp } from './arrow-up';
export { IcArrowRight } from './arrow-right';
export { IcArrowDown } from './arrow-down';
export { IcLink } from './link';
export { IcWarning } from './warning';
export { IcInfo } from './info';
export { IcNoticeOk } from './notice-ok';
export { IcNoticeInfo } from './notice-info';
export { IcNoticeWarn } from './notice-warn';
export { IcNoticeError } from './notice-error';
export { IcRetry } from './retry';
export { IcHistory } from './history';
export { IcClock } from './clock';
export { IcSoundOn } from './sound-on';
export { IcSoundOff } from './sound-off';
export { IcKebab } from './kebab';
export { IcMore } from './more';
export { IcSplit } from './split';
export { IcRepo } from './repo';
export { IcRecord } from './record';
export { IcStale } from './stale';
export { IcMergePending } from './merge-pending';
export { IcSettings } from './settings';
export { IcSwap } from './swap';
export { IcEdit } from './edit';
export { IcKeyboard } from './keyboard';
export { IcEnter } from './enter';
export { IcBackspace } from './backspace';
export { IcTab } from './tab';
export { IcTabBack } from './tab-back';
export { IcChevronsUp } from './chevrons-up';
export { IcChevronsDown } from './chevrons-down';
export { IcCopy } from './copy';
export { IcOrder } from './order';
export { IcChat } from './chat';
export { IcStop } from './stop';
export { IcMic } from './mic';
export { IcFile } from './file';
export { IcGlobe } from './globe';
export { IcList } from './list';
export { IcPlug } from './plug';
export { IcTool } from './tool';
export { IcGauge } from './gauge';
export { IcStats } from './stats';
export { IcImage } from './image';
export { IcAttach } from './attach';
export { IcVideo } from './video';
export { IcTable } from './table';
export { IcMusic } from './music';
export { IcDownload } from './download';
export { IcReview } from './review';
export { IcTrash } from './trash';
export { IcPin } from './pin';
export { IcGrip } from './grip';
export { IcSpinner } from './spinner';
export { IcUpdate } from './update';
export { IcMinus } from './minus';
export { IcDatabase } from './database';
export { IcArchive } from './archive';
export { IcSlides } from './slides';
export { IcModels } from './models';
export { IcRoles } from './roles';
export { IcBroadcast } from './broadcast';
export { IcDevices } from './devices';
export { IcShield } from './shield';
export { IcPalette } from './palette';
export { IcRelease } from './release';
export { IcStateRunning } from './state-running';
export { IcStateWaiting } from './state-waiting';
export { IcStateBackground } from './state-background';
export { IcStateNeedsInput } from './state-needs-input';
export { IcStateIdle } from './state-idle';
export { IcStateCrashed } from './state-crashed';
export { IcStateStarting } from './state-starting';
export { IcStateMerge } from './state-merge';
export { IcStateRelease } from './state-release';
export { IcStateDone } from './state-done';
export { IcState, type SessionGlyphState } from './state';
export {
  IcAntigravity,
  IcClaude,
  IcCodex,
  IcHarness,
  HARNESS_KINDS,
  HARNESS_NAMES,
  type HarnessIconProps,
  type HarnessKind,
} from './harness';

/** Names in sheet order (used by the showcase). */
export const ICON_NAMES = ['Board', 'Graph', 'Search', 'Plus', 'Terminal', 'Expand', 'Collapse', 'Close', 'Play', 'Pause', 'Check', 'Accept', 'Drop', 'Folder', 'FolderOpen', 'Folders', 'ChevronDown', 'ChevronUp', 'ChevronRight', 'ChevronLeft', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Link', 'Warning', 'Info', 'NoticeOk', 'NoticeInfo', 'NoticeWarn', 'NoticeError', 'Retry', 'History', 'Clock', 'SoundOn', 'SoundOff', 'Kebab', 'More', 'Split', 'Repo', 'Record', 'Stale', 'MergePending', 'Settings', 'Swap', 'Edit', 'Keyboard', 'Enter', 'Backspace', 'Tab', 'TabBack', 'ChevronsUp', 'ChevronsDown', 'Copy', 'Chat', 'Stop', 'Mic', 'File', 'Globe', 'List', 'Plug', 'Tool', 'Gauge', 'Stats', 'Image', 'Attach', 'Video', 'Table', 'Music', 'Download', 'Review', 'Trash', 'Pin', 'Grip', 'Groups', 'Update', 'Minus', 'Database', 'Archive', 'Slides', 'Models', 'Roles', 'Broadcast', 'Devices', 'Shield', 'Palette', 'Release'] as const;
export const STATE_NAMES = ['StateRunning', 'StateWaiting', 'StateBackground', 'StateNeedsInput', 'StateMerge', 'StateRelease', 'StateDone', 'StateIdle', 'StateCrashed', 'StateStarting'] as const;
