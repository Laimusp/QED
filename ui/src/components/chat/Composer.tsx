/**
 * The field at the bottom (ui/design/chat.md): one card — the text (grows to eight lines), under it a row: the model and
 * its mode (a menu: the model, «Сжать разговор»), the agents, «Стоп» while Claude works, and «Отправить», in the
 * accent only when there is something to send. A mouse: Enter sends, Shift+Enter — a new line; a finger: Enter is a new
 * line, the button sends. While Claude's question or plan waits, the field answers it: own words for the question shown
 * (then the next one), or what to change in the plan — no message goes to Claude then. The session takes no messages —
 * one line why, and the way on (the terminal; a session over — open anew, close). Ctrl+V of a picture (T-064) puts its
 * thumbnail above the text; it goes with the next message, and a message may be pictures only. «Стоп» goes once: until
 * its outcome is known it turns into a spinner, and a message Claude Code put back (Esc before Claude answered, T-079)
 * comes back into the field, before anything typed since. The microphone (T-105) at «Отправить» turns the field into a
 * bar with the wave while it records; its words come into the field (■) or go at once (↑).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { CHAT_ATTACHMENTS_MAX, DEFAULT_LONG_PASTE_THRESHOLD, chatFileKind, formatVoiceHotkey, isIdleAsleep, matchesVoiceHotkey, profileAgent, providerModelProfiles, type ChatAgent, type ChatFile, type ChatItem, type ChatUploadFile, type DraftPaste, type ModelProfile, type SessionPermission, type SlashCommand } from '@shared/api';
import { PERMISSION_MODE_LABEL, SESSION_STATE_LABEL, endReasonLabel, modelLabel, toolLabel } from '@shared/labels';
import { sessionLabelFromState } from '../../chat/actions';
import {
  addLongPaste,
  handleTokenKeyDown,
  mergePutBackWithPastes,
  pruneOrphanPastes,
  reconcileTextEdit,
  removePasteById,
  snapSelection,
  type SelectionDir,
} from '../../chat/pastes';
import { modelPicks, usePickShown } from '../../chat/picks';
import { chatPromptOf, isEmptyChatForProfileDraft, isStartedChatForProfileDraft, profileDrafts } from '../../chat/profileDraft';
import { isStashKey, stashPreview, stashes, type StashedCaret } from '../../chat/stash';
import { drafts } from '../../chat/store';
import type { ChatModel } from '../../chat/types';
import {
  clearComposerSession,
  clearVoiceSendAsk,
  decideVoiceAsk,
  deleteLastSent,
  getLastSent,
  getShotDrafts,
  getVoiceSendAsk,
  mergePutBackText,
  notifyComposerDraft,
  setLastSent,
  setShotDrafts,
  subscribeComposerDraft,
  type VoiceAskContext,
} from '../../chat/voiceSend';
import { IcArrowLeft, IcArrowUp, IcCheck, IcChevronDown, IcChevronRight, IcClose, IcEdit, IcRetry, IcSpinner, IcStateNeedsInput, IcStop, IcTerminal } from '../../icons2';
import { MAC, macEscape } from '../../lib/appwindow';
import type { ChatDropTarget } from '../../lib/chatdrop';
import { canReadClipboard } from '../../lib/pictures';
import { catalogFacts, isProviderModelId, moneyHint, sessionMoney, sessionProfile } from '../../lib/providers';
import { loadProfiles } from '../../profiles';
import { loadProviders } from '../../providers';
import { loadAgyModels, loadCodexModels, loadModels, noAnswerStyle, noLongPaste } from '../../settings';
import { addToast, useStore } from '../../store';
import { sessionLabel } from '../../chat/actions';
import { AttachButton, AttachInput, AttachMenuItems, Shots, isFileShot, newFileShot, newShot, pastedAttachments, toBase64, useChatAttach, type Shot } from '../Shots';
import { PasteCards } from './PasteCards';
import { AgentsMenu, agentsWords } from './Agents';
import { CodexMenu, codexChipName } from './CodexMenu';
import { AgyMenu, agyChipName } from './AgyMenu';
import { FileViewer } from './Files';
import { ownStep } from './ask';
import { useAgentProgram, useAgentWho, useAsk, useChatEnv } from './env';
import { chatBlank, chipName, enterSends, isCurrentModel, profileSwitchable, profileWords } from './feed';
import { EscPair, rewindMenuHint, rewindOpen } from './rewind';
import { RewindMenu } from './RewindMenu';
import { chosen, matchCommands, slashQuery } from './slash';
import { SlashList, useSlashCommands } from './SlashList';
import { StyleSwitch } from './StyleSwitch';
import { useNow } from './useNow';
import { MicButton, VoiceBar, VoiceWhy, useChatVoice } from './Voice';
import { joinWords } from '../../voice/audio';
import { voiceSourceTitle } from '../../voice/chatSession';
import { chatVoiceHotkeyAction, isExternalEditableTarget, isVoiceHotkeyCapturing } from '../../voice/hotkey';
import { loadVoice } from '../../voice/settings';

/** A label of labels.ts at the start of a line: «сессия закончилась» → «Сессия закончилась». */
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/**
 * What was typed and not sent lives in `drafts` (chat/drafts.ts) by session: switching tabs or views does not lose it,
 * and with «Черновик на всех устройствах» on (T-148) the other boards show the same text. Picture drafts and last-sent
 * file references live in `chat/voiceSend.ts` so background ↑ delivery shares them outside React (T-343).
 */
export { clearComposerSession };
const sameWords = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/** The field's lines: 24 px each, up to eight, then it scrolls inside (+ 12 above and 4 under the text). */
const LINE = 24;
const MAX_LINES = 8;

/** A menu of the composer closes on a press outside it and on Esc (Back on a phone sends Esc to every `.menu`). */
function useDismiss(open: boolean, wrap: RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, wrap, close]);
}

type Page = 'main' | 'model';

/**
 * The model and «Сжать разговор» — each goes to Claude Code as its own command (`/model …`, `/compact`). No depth of
 * thinking here: the board's sessions run with CLAUDE_CODE_EFFORT_LEVEL, which wins over `/effort`
 * (https://code.claude.com/docs/en/env-vars) — the command would change nothing in the session and would write the choice into
 * the owner's global ~/.claude/settings.json (checked on 2.1.310). The depth lives in the board's settings (ui/design/settings.md §«Глубина размышлений»).
 * Model profiles (T-081) come first, then the models of the providers (T-141) — a group under each provider's name, each
 * model a profile without instructions of its own — and a faint dashed line under them: a profile is set only at launch —
 * choosing one (or a plain model while on one) goes on with the conversation in a new Claude Code, and only while Claude
 * waits for the person — or while a new chat's Claude Code starts and nothing was sent to it (T-152): the person picks the
 * model right away, the chip names it at once, the new launch goes in the background (`chat/picks.ts`). In a chat with
 * no word yet a plain model goes by a new launch too: `/model` would save it as Claude Code's default (2.1.316).
 */
function CommandMenu({ model, onClose, onRewind }: { model: ChatModel; onClose: () => void; onRewind: (() => void) | null }) {
  const { actions, phone, touch } = useChatEnv();
  /** the phone has no room in its strip for «Обычный · Суть · СДВГ» (T-223): the row is here; a server from before the styles — none */
  const styles = useStore((s) => phone && !!s.settings && !noAnswerStyle(s.settings));
  const list = useStore((s) => s.models);
  const listError = useStore((s) => s.modelsError);
  const own = useStore((s) => s.profiles);
  /** the providers (T-134): a provider's profile names its model and the provider under its name */
  const providers = useStore((s) => s.providers)?.providers;
  const [page, setPage] = useState<Page>('main');
  useEffect(() => {
    // the list lives in the store (the settings read it too); a board that never opened the settings asks now
    if (!list) void loadModels();
  }, [list]);
  // another board may have added or removed one: asked on each open, the kept list shows meanwhile
  useEffect(() => {
    void loadProfiles();
    void loadProviders();
  }, []);
  const options = list?.models ?? [];
  const profiles = (own?.profiles ?? []).filter((p) => profileAgent(p) === 'claude');
  /** the models of the providers, each a choice by itself (T-141) */
  const autos = providerModelProfiles(providers ?? []);
  const sid = model.session.session_id;
  // what the chip names: a pick on its way counts as made (T-152)
  const shown = usePickShown(sid, model.session.profile, model.model);
  const onProfile = shown.profile;
  const sent = model.local.length > 0;
  const send = (cmd: string, plain?: string) => {
    onClose();
    void actions.send(cmd).then((ok) => {
      if (ok && plain) modelPicks.plain(sid, plain, model.model);
    });
  };
  const toProfile = (id: string | null, plain?: string) => {
    onClose();
    void modelPicks.pick(sid, { profile: id, ...(plain ? { model: plain } : {}) }, (p) => actions.profile(p.profile, p.model), model.model);
  };
  const name = chipName(onProfile, [...profiles, ...autos], shown.model, options);
  if (page === 'model') {
    const latest = options.filter((m) => !(m.resolved !== '' && m.value === m.resolved));
    const older = options.filter((m) => m.resolved !== '' && m.value === m.resolved);
    const free = profileSwitchable(model.session.state, !model.session.task, sent);
    // nothing said yet (T-152): a plain model goes by a new launch too — `/model` would become Claude Code's default
    const launch = free && chatBlank(model.session.task, model.items, sent);
    const row = (m: (typeof options)[number]) => {
      // on a profile the model is the profile's: no plain row is the current one, and leaving it restarts Claude Code
      const cur = !onProfile && isCurrentModel(m, shown.model);
      const off = !!onProfile && !free;
      return (
        <button
          key={m.value}
          type="button"
          role="menuitem"
          className={`item cm-pick${cur ? ' current' : ''}`}
          disabled={off}
          onClick={() => (cur ? onClose() : onProfile || launch ? toProfile(null, m.value) : send(`/model ${m.value}`, m.value))}
        >
          <span className="main">
            <span>{m.value === 'default' ? modelLabel(m.value, options) : m.name}</span>
          </span>
          {cur && <IcCheck size={16} className="check" />}
        </button>
      );
    };
    const profileRow = (p: ModelProfile, sub = profileWords(p, options, providers)) => {
      const cur = onProfile === p.id;
      const off = !cur && !free;
      return (
        <button
          key={`p:${p.id}`}
          type="button"
          role="menuitem"
          className={`item cm-pick${cur ? ' current' : ''}`}
          disabled={off}
          onClick={() => (cur ? onClose() : toProfile(p.id))}
        >
          <span className="main">
            <span>{p.name}</span>
            {sub && <span className="sub">{sub}</span>}
          </span>
          {cur && <IcCheck size={16} className="check" />}
        </button>
      );
    };
    /** a provider's model: its window and prices under its name, the provider — the group's label */
    const providerRows = (providers ?? []).flatMap((pr) => {
      const rows = autos.filter((a) => a.provider === pr.id);
      if (!rows.length) return [];
      return [
        <div key={`g:${pr.id}`} className="menu-label">
          {pr.name}
        </div>,
        ...rows.map((a) => {
          const m = pr.models.find((x) => x.id === a.model);
          return profileRow(a, m ? catalogFacts(m, pr.currency) : '');
        }),
      ];
    });
    return (
      <div className="menu cmp-menu" role="menu" aria-label="Модель">
        <button type="button" className="item cm-back" onClick={() => setPage('main')}>
          <IcArrowLeft size={16} />
          <span className="main">
            <span>Модель</span>
          </span>
        </button>
        <div className="cm-scroll">
          {(profiles.length > 0 || providerRows.length > 0) && (
            <>
              {!free && <div className="cm-note">Сменить профиль или модель провайдера можно, когда Claude ждёт тебя: Claude Code перезапустится с этим же разговором</div>}
              {profiles.map((p) => profileRow(p))}
              {providerRows}
              <div className="cm-own-sep" role="separator" />
            </>
          )}
          {!list && !listError && <div className="cm-note">Спрашиваю список у Claude Code…</div>}
          {listError && <div className="cm-note err">{listError}</div>}
          {latest.map(row)}
          {older.length > 0 && <div className="menu-label">Прежние версии</div>}
          {older.map(row)}
        </div>
      </div>
    );
  }
  return (
    <div className="menu cmp-menu" role="menu" aria-label="Модель и разговор">
      <button type="button" role="menuitem" className="item" onClick={() => setPage('model')}>
        <span className="main">
          <span>Модель</span>
          <span className="sub">{name || 'как выбрал Claude Code'}</span>
        </span>
        <IcChevronRight size={16} />
      </button>
      {styles && (
        <div className="cm-style">
          <span className="cm-style-label">Стиль ответов</span>
          <StyleSwitch session={model.session} onPick={(s) => actions.style(s)} />
        </div>
      )}
      <div className="sep" />
      <button type="button" role="menuitem" className="item" onClick={() => send('/compact')}>
        <span className="main">
          <span>Сжать разговор</span>
          <span className="sub">Claude перескажет его коротко и продолжит с пересказа</span>
        </span>
      </button>
      {onRewind && (
        <button
          type="button"
          role="menuitem"
          className="item"
          onClick={() => {
            onClose();
            onRewind();
          }}
        >
          <span className="main">
            <span>Откатить разговор</span>
            <span className="sub">{rewindMenuHint(touch)}</span>
          </span>
          <IcChevronRight size={16} />
        </button>
      )}
    </div>
  );
}

/**
 * Claude Code asks a permission and the chat's hook holds it (T-095): what for, «Разрешить» / «Запретить» right here.
 * The same question stands in Claude Code's window in the terminal — the first answer counts, from either; one given
 * there takes this block away too (the server sees it in the journal).
 */
function PermissionAsk({ p, canTerminal = true }: { p: SessionPermission; canTerminal?: boolean }) {
  const { actions } = useChatEnv();
  const who = useAgentWho();
  const [busy, setBusy] = useState(false);
  const decide = (allow: boolean) => {
    if (busy) return;
    setBusy(true);
    void actions.permit(p.ask, allow).finally(() => setBusy(false));
  };
  const what = toolLabel(p.tool);
  // the call in full goes below (Claude's words on it, the whole command, the file and its text): the line keeps only
  // what kind of call it is — on a phone a long command would stand there twice
  const detail = p.detail?.trim() ? p.detail : '';
  return (
    <div className="cmp-block attention perm" role="group" aria-label={`${who} просит разрешения`}>
      <IcStateNeedsInput className="st-warn" />
      <div className="cmp-why">
        <span className="cmp-why-main">{p.agent !== undefined ? `Агент${p.agent ? ` «${p.agent}»` : ''} просит разрешения` : `${who} просит разрешения`}</span>
        <span className="cmp-why-sub">
          {what}
          {!detail && p.title && <span className="cmp-perm-title">{p.title}</span>}
        </span>
      </div>
      {detail && <pre className="cmp-perm-detail">{detail}</pre>}
      <div className="cmp-perm-actions">
        <button type="button" className="btn primary sm" disabled={busy} onClick={() => decide(true)}>
          <IcCheck size={16} />
          Разрешить
        </button>
        <button type="button" className="btn sm" disabled={busy} onClick={() => decide(false)}>
          <IcClose size={16} />
          Запретить
        </button>
        {canTerminal && (
          <button type="button" className="linklike dim cmp-perm-term" onClick={() => actions.openTerminal()}>
            ответить в терминале
          </button>
        )}
      </div>
    </div>
  );
}

/** Claude Code (or Codex, T-229) shows a window of its own in the terminal (a question, a permission, a choice): the answer is there. */
function NeedsInput() {
  const { actions } = useChatEnv();
  const program = useAgentProgram();
  return (
    <div className="cmp-block attention">
      <IcStateNeedsInput className="st-warn" />
      <div className="cmp-why">
        <span className="cmp-why-main">{cap(SESSION_STATE_LABEL.needs_input)} в терминале</span>
        <span className="cmp-why-sub">{program} открыл там своё окно — вопрос, разрешение или выбор</span>
      </div>
      <button type="button" className="btn primary sm" onClick={() => actions.openTerminal()}>
        <IcTerminal size={16} />
        Открыть терминал
      </button>
    </div>
  );
}

/** «exit 1», «(exit 1)» go: the code is said by «код N» already (as the dock's line of a terminal does). */
function endWhy(reason: string | undefined): string {
  const base = (reason ?? '').replace(/ \(exit \d+\)$/, '');
  return !base || /^exit( \d+)?$/.test(base) ? '' : endReasonLabel(base);
}

/**
 * The session is over: in the place of the field — what happened («Процесс упал, код 1» and why) and what next: go on
 * with the conversation (a chat's, T-060; a task's last one, T-075) or close the tab. A crash has the bar of `--err`.
 */
function Ended({ model, inLayer, onLayerBack }: { model: ChatModel; inLayer?: boolean; onLayerBack?: () => void }) {
  const { actions } = useChatEnv();
  const s = model.session;
  const crashed = s.state === 'crashed';
  const why = endWhy(s.end_reason);
  return (
    <div className={`cmp-block end${crashed ? ' crashed' : ''}`}>
      <div className="cmp-why">
        <span className="cmp-why-main">
          {cap(crashed ? SESSION_STATE_LABEL.crashed : SESSION_STATE_LABEL.ended)}
          {s.exit_code != null && `, код ${s.exit_code}`}
        </span>
        {why && <span className="cmp-why-sub">{why}</span>}
      </div>
      <div className="cmp-end-actions">
        {inLayer ? (
          onLayerBack && (
            <button type="button" className="btn ghost sm" onClick={onLayerBack}>
              <IcArrowLeft size={16} />
              Назад к чату
            </button>
          )
        ) : (
          <>
            {/* the conversation goes on where it stopped (`claude --resume`): a chat's (T-060), a task's last one (T-075) */}
            <button type="button" className="btn primary sm" onClick={() => actions.restart()}>
              <IcRetry size={16} />
              Продолжить
            </button>
            <button type="button" className="btn ghost sm" onClick={() => actions.closeTab()}>
              Закрыть
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Keyed by the session in ChatView: another session starts with its own draft. `onSent` — the feed goes to its bottom;
 * `field` — the text, which the cards focus («Доработать», own words of a question); `onWords` — the field holds words
 * or not (the cards' buttons take them), `send` — sends them as Enter does (those buttons).
 */
export function Composer({
  model,
  agents,
  onOpenAgent,
  onSent,
  field,
  onWords,
  send,
  stash,
  dropTarget,
  openModelPicker,
  rewindAt = null,
  onRewindAt,
  voiceHotkeyActive = false,
  inLayer = false,
  onLayerBack,
}: {
  model: ChatModel;
  agents: readonly ChatAgent[];
  onOpenAgent: (id: string) => void;
  onSent: () => void;
  field: RefObject<HTMLTextAreaElement | null>;
  onWords: (has: boolean) => void;
  send: RefObject<(() => void) | null>;
  /** Ctrl+S pressed anywhere in the chat (T-285): toggles stash and focuses the field */
  stash?: RefObject<(() => void) | null>;
  /** OS file drag-and-drop bridge from ChatView (T-322): shares photo intake, remaining slots and availability */
  dropTarget?: RefObject<ChatDropTarget | null>;
  /** opens the Antigravity model picker directly on its model page (T-363) */
  openModelPicker?: RefObject<(() => void) | null>;
  /** a rewind chosen in the feed by the right button (T-212): its confirmation opens over the field */
  rewindAt?: ChatItem | null;
  onRewindAt?: (item: ChatItem | null) => void;
  /** this chat view is currently on screen and uncovered: eligible for the voice recording hotkey (T-346) */
  voiceHotkeyActive?: boolean;
  /** inside a `<LiveAgentLayer>` (T-274) */
  inLayer?: boolean;
  onLayerBack?: () => void;
}) {
  const { actions, touch, agent } = useChatEnv();
  const answering = useAsk();
  const sid = model.session.session_id;
  /** a session on Codex (T-229): its own menu and names; Claude Code's profiles and providers are not its */
  const codex = agent === 'codex';
  const who = useAgentWho();
  const program = useAgentProgram();
  const codexModels = useStore((s) => s.codexModels);
  useEffect(() => {
    // the chip names the model by Codex's name: a board that never opened the settings asks once
    if (codex && !codexModels) void loadCodexModels();
  }, [codex, codexModels]);
  /** a session on Antigravity (T-251): its own menu of agy's models and levels */
  const agy = agent === 'antigravity';
  const agyModels = useStore((s) => s.agyModels);
  useEffect(() => {
    // the chip names the family by agy's name: a board that never opened the settings asks once
    if (agy && !agyModels) void loadAgyModels();
  }, [agy, agyModels]);
  const [text, setText] = useState(() => drafts.text(sid));
  const textNow = useRef(text);
  textNow.current = text;
  const [pastes, setPastes] = useState<DraftPaste[]>(() => drafts.pastes(sid));
  const pastesNow = useRef(pastes);
  pastesNow.current = pastes;
  /** Recently unlinked paste entries so Ctrl+Z in the textarea restores their file cards (T-406). */
  const undoPoolRef = useRef<DraftPaste[]>([]);
  const prevSelRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const skipNextAutoConvertRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    undoPoolRef.current = [];
  }, [sid]);
  // the text and paste attachments of another board (T-148, T-406) and background voice updates (T-343)
  const expectedPromptNow = useRef<string | null>(null);
  const [shots, setShots] = useState<Shot[]>(() => getShotDrafts(sid));
  /** the pictures as of the last change: two pastes before a render see each other */
  const shotsNow = useRef(shots);
  useEffect(() => {
    const syncText = (v: string) => {
      if (textNow.current !== v) {
        textNow.current = v;
        setText(v);
      }
    };
    const syncPastes = (next: DraftPaste[]) => {
      if (pastesNow.current !== next && !(pastesNow.current.length === 0 && next.length === 0)) {
        pastesNow.current = next;
        setPastes(next);
      }
    };
    const syncShots = (next: Shot[]) => {
      if (shotsNow.current !== next && !(shotsNow.current.length === 0 && next.length === 0)) {
        shotsNow.current = next;
        setShots(next);
      }
    };
    syncText(drafts.text(sid));
    syncPastes(drafts.pastes(sid));
    syncShots(getShotDrafts(sid));
    const offRemote = drafts.listen(sid, (v, remotePastes) => {
      profileDrafts.remoteDraft(sid, v, expectedPromptNow.current);
      syncText(v);
      syncPastes(remotePastes);
    });
    const offLocal = subscribeComposerDraft(sid, () => {
      syncText(drafts.text(sid));
      syncPastes(drafts.pastes(sid));
      syncShots(getShotDrafts(sid));
    });
    return () => {
      offRemote();
      offLocal();
    };
  }, [sid]);
  /** draft parked by Ctrl+S (T-285, ui/design/chat-stash.md): returns automatically after the next message is sent */
  const subscribeStash = useCallback((fn: () => void) => stashes.subscribe(sid, fn), [sid]);
  const stashed = useSyncExternalStore(subscribeStash, () => stashes.peek(sid), () => stashes.peek(sid));
  /** why an attached file did not go in ('' — nothing to say) */
  const [shotWhy, setShotWhy] = useState('');
  /** pre-send preview of an attached non-image file in the built-in viewer (T-405) */
  const [previewFileIdx, setPreviewFileIdx] = useState<number | null>(null);
  const fileShots = useMemo(() => shots.filter(isFileShot), [shots]);
  const previewFiles = useMemo<ChatFile[]>(
    () => fileShots.map((s) => ({ path: s.url, name: s.file.name, size: s.file.size, kind: chatFileKind(s.file.name) })),
    [fileShots],
  );
  useEffect(() => {
    if (previewFileIdx !== null && previewFiles.length === 0) setPreviewFileIdx(null);
  }, [previewFileIdx, previewFiles.length]);
  const [menu, setMenu] = useState<'none' | 'photo' | 'commands' | 'agents'>('none');
  const [agyMenuPage, setAgyMenuPage] = useState<'main' | 'model'>('main');
  const tools = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  /** the text at which Esc (or a press outside) put the «/» list away: it comes back once the text changes (T-078) */
  const [slashOff, setSlashOff] = useState<string | null>(null);
  /** the row of the «/» list Enter takes */
  const [pick, setPick] = useState(0);
  /** the rewind of the conversation is open over the field (T-078): Esc Esc on the empty field, or the menu */
  const [rewinding, setRewinding] = useState(false);
  const escPair = useRef(new EscPair()).current;
  const models = useStore((s) => s.models)?.models;
  /** Board settings for automatic long-paste TXT conversion (T-406); off on older servers (`noLongPaste`). */
  const boardSettings = useStore((s) => s.settings);
  const longPasteEnabled = !!boardSettings && !noLongPaste(boardSettings) && boardSettings.settings.long_paste_file === true;
  const longPasteThreshold =
    boardSettings && !noLongPaste(boardSettings) ? boardSettings.settings.long_paste_threshold : DEFAULT_LONG_PASTE_THRESHOLD;
  /** the model profiles (T-081): the chip names the session's one */
  const profiles = useStore((s) => s.profiles)?.profiles;
  /** a session on a provider's profile (T-134) or model (T-141): its money at the prices of the provider's model, counted here */
  const providers = useStore((s) => s.providers)?.providers;
  const profile = sessionProfile(model.session.profile, profiles, providers);
  /** what the chip names: the model picked in the menu while its new launch goes (T-152) */
  const chip = usePickShown(sid, model.session.profile, model.model);
  const wsConnected = useStore((s) => s.conn === 'open');
  const draftsSynced = useSyncExternalStore(drafts.subscribeSync, drafts.syncVersion, drafts.syncVersion);
  const effectiveProfileId = codex || agy ? (model.session.profile ?? null) : (chip.profile ?? null);
  const effectiveProfile = effectiveProfileId ? (profiles?.find((p) => p.id === effectiveProfileId && profileAgent(p) === agent) ?? null) : null;
  expectedPromptNow.current = chatPromptOf(effectiveProfile);
  useEffect(() => {
    if (effectiveProfileId && !profiles) void loadProfiles();
  }, [effectiveProfileId, profiles]);
  const needProviders = !providers && (!!profile?.provider || isProviderModelId(model.session.profile));
  useEffect(() => {
    if (needProviders) void loadProviders();
  }, [needProviders]);
  const money = sessionMoney(model.usage, profile, providers);
  /** the voice input's settings: null — not read yet or an older server (no microphone then) */
  const voiceSet = useStore((s) => s.voice);
  useEffect(() => {
    if (!voiceSet) void loadVoice();
  }, []);
  const close = useRef(() => {
    setMenu('none');
    setAgyMenuPage('main');
  }).current;

  const state = model.session.state;
  const idleAsleep = !inLayer && isIdleAsleep(model.session);
  const over = (state === 'ended' || state === 'crashed') && !idleAsleep;
  useEffect(() => {
    if (over) deleteLastSent(sid);
  }, [over, sid]);
  const running = state === 'running';
  /** messages waiting in startup / handoff queue of Antigravity can also be cancelled with Esc / Stop */
  const canStop = running || (agy && model.local.some((m) => !m.failed));
  /** the field on screen: an ended session and «нужен твой ответ» have their lines in its place */
  const shown = !over && state !== 'needs_input';
  const pending = answering.pending;
  const question = pending?.kind === 'question' ? pending.item.questions[Math.min(answering.draft.step, pending.item.questions.length - 1)] : undefined;

  const rememberRemoved = (removed: readonly DraftPaste[]) => {
    if (!removed.length) return;
    const pool = undoPoolRef.current.filter((p) => !removed.some((r) => r.token === p.token));
    pool.push(...removed);
    if (pool.length > 16) pool.splice(0, pool.length - 16);
    undoPoolRef.current = pool;
  };
  const forgetRestored = (restored: readonly DraftPaste[]) => {
    if (!restored.length) return;
    const tokens = new Set(restored.map((p) => p.token));
    undoPoolRef.current = undoPoolRef.current.filter((p) => !tokens.has(p.token));
  };
  const applyDraft = (v: string, nextPastes?: readonly DraftPaste[]) => {
    const resolvedPastes =
      nextPastes !== undefined ? pruneOrphanPastes(v, nextPastes).kept : pruneOrphanPastes(v, pastesNow.current).kept;
    textNow.current = v;
    pastesNow.current = resolvedPastes;
    setText(v);
    setPastes(resolvedPastes);
    drafts.edit(sid, v, resolvedPastes);
    if (shotWhy) setShotWhy('');
  };
  const edit = (v: string, nextPastes?: readonly DraftPaste[]) => {
    profileDrafts.userEdited(sid);
    applyDraft(v, nextPastes);
  };
  const emptyChat = isEmptyChatForProfileDraft({
    session: model.session,
    journal: model.journal,
    more: model.more,
    items: model.items,
    localCount: model.local.length,
    inLayer,
  });
  const startedChat = isStartedChatForProfileDraft({
    session: model.session,
    journal: model.journal,
    more: model.more,
    items: model.items,
    localCount: model.local.length,
    inLayer,
  });
  // T-321: pre-fill/clear profile instructions in an empty chat without auto-sending or overwriting manual/synced edits
  useEffect(() => {
    const action = profileDrafts.reconcile({
      sessionId: sid,
      emptyChat,
      startedChat,
      profileId: effectiveProfileId,
      profile: effectiveProfile,
      profilesLoaded: profiles !== undefined,
      draftsReady: !wsConnected || drafts.synced,
      hasRemoteDraft: drafts.hasRemote(sid),
      currentText: textNow.current,
    });
    if (action.kind === 'set') applyDraft(action.text);
  }, [sid, emptyChat, startedChat, effectiveProfileId, effectiveProfile?.prompt, effectiveProfile?.prompt_mode, profiles !== undefined, wsConnected, draftsSynced]);
  const editShots = (next: Shot[]) => {
    shotsNow.current = next;
    setShots(next);
    setShotDrafts(sid, next);
  };
  const attach = useChatAttach({
    shotsNow,
    onShots: editShots,
    onWhy: setShotWhy,
    onMenuClose: () => setMenu((m) => (m === 'photo' ? 'none' : m)),
  });
  const attachHasMenu = touch;
  const attachCanClipboard = touch && canReadClipboard();
  useDismiss(menu !== 'none' && !attach.readingClipboard, tools, close);
  const dropShot = (id: string) => {
    const gone = shotsNow.current.find((s) => s.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    editShots(shotsNow.current.filter((s) => s.id !== id));
    setShotWhy('');
  };
  const dropPaste = (id: string) => {
    const el = field.current;
    const res = removePasteById(textNow.current, pastesNow.current, id, el?.selectionStart, el?.selectionEnd);
    if (res.removed) rememberRemoved([res.removed]);
    if (res.caret) setCaretAfterCommit(res.caret, false);
    edit(res.text, res.pastes);
  };
  const can = model.canSend || !!pending;
  // an answer to a question or the plan is words only: the pictures and paste attachments wait for the next message
  const ready = can && (text.trim() !== '' || (!pending && (shots.length > 0 || pastes.length > 0))) && !(pending && answering.busy);
  /** Applied synchronously in useLayoutEffect right after React commits restored text so fast typing never races rAF. */
  const pendingCaret = useRef<{ start: number; end: number; focus: boolean } | null>(null);
  const setCaretAfterCommit = (caret: StashedCaret, focus = false) => {
    pendingCaret.current = { start: caret.start, end: caret.end, focus };
  };
  const focusAt = (value: string, caret?: StashedCaret) => {
    if (touch) return;
    pendingCaret.current = { ...(caret ?? { start: value.length, end: value.length }), focus: true };
  };
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (!caret) return;
    pendingCaret.current = null;
    const el = field.current;
    if (!el) return;
    if (caret.focus && !touch) el.focus();
    if (document.activeElement !== el) return;
    const len = el.value.length;
    const start = Math.min(caret.start, len);
    const end = Math.min(Math.max(caret.end, start), len);
    el.setSelectionRange(start, end);
    prevSelRef.current = { start, end };
  });
  const currentCaret = (): StashedCaret | undefined => {
    const el = field.current;
    return el ? { start: el.selectionStart, end: el.selectionEnd } : undefined;
  };
  /** Ctrl+S with content: parks text, pasted TXT files (and pictures when not answering a question/plan) and clears the field (T-285, T-406). */
  const stashNow = () => {
    const curShots = pending ? [] : shotsNow.current;
    const curPastes = pending ? [] : pastesNow.current;
    if (!stashes.push(sid, { text: textNow.current, shots: curShots, pastes: curPastes, caret: currentCaret() })) return;
    edit('', []);
    if (curShots.length) editShots([]);
    setShotWhy('');
    if (!touch) field.current?.focus();
  };
  /** Pops the stashed draft back into an empty field (after a send, or on Ctrl+S in an empty field). */
  const restoreStash = (focus = true) => {
    if (!mounted.current) {
      if (drafts.text(sid).trim() !== '' || (!pending && (getShotDrafts(sid).length > 0 || drafts.pastes(sid).length > 0))) return;
      const back = stashes.pop(sid);
      if (!back) return;
      if (back.text || back.pastes?.length) {
        profileDrafts.userEdited(sid);
        drafts.edit(sid, back.text, back.pastes ?? []);
      }
      if (back.shots.length) setShotDrafts(sid, [...back.shots, ...getShotDrafts(sid)]);
      notifyComposerDraft(sid);
      return;
    }
    if (textNow.current.trim() !== '' || (!pending && (shotsNow.current.length > 0 || pastesNow.current.length > 0))) return;
    const back = stashes.pop(sid);
    if (!back) return;
    if (focus) focusAt(back.text, back.caret);
    edit(back.text, back.pastes ?? []);
    if (back.shots.length) editShots([...back.shots, ...shotsNow.current]);
  };
  const toggleStash = () => {
    if (textNow.current.trim() !== '' || (!pending && (shotsNow.current.length > 0 || pastesNow.current.length > 0))) stashNow();
    else restoreStash(true);
  };
  /** Clicking the stashed strip restores it and parks anything currently typed so nothing is lost. */
  const clickStash = () => {
    if (!can) return;
    const curShots = pending ? [] : shotsNow.current;
    const curPastes = pending ? [] : pastesNow.current;
    const back = stashes.swap(sid, { text: textNow.current, shots: curShots, pastes: curPastes, caret: currentCaret() });
    if (!back) return;
    focusAt(back.text, back.caret);
    edit(back.text, back.pastes ?? []);
    if (pending) {
      if (back.shots.length) editShots([...back.shots, ...shotsNow.current]);
    } else {
      editShots([...back.shots]);
    }
  };
  const dropStash = () => {
    stashes.drop(sid);
    if (!touch) field.current?.focus();
  };
  const startLabel = useStore((s) => sessionLabelFromState(s, sid));
  const repoRoot = useStore((s) => (model.session.loose ? null : (s.repo?.root ?? null)));
  const parentSessionId = model.session.parent_session ?? null;
  const startAsk: VoiceAskContext | null = pending
    ? pending.kind === 'plan'
      ? { kind: 'plan', ask: pending.ask }
      : { kind: 'question', ask: pending.ask, questions: pending.item.questions.map((q) => q.question) }
    : null;
  const currentAskRef = useRef<VoiceAskContext | null>(startAsk);
  currentAskRef.current = startAsk;
  // Chat dictation lives above session/view/project switches (`voice/chatSession.ts`, T-422): words go into this field
  // when shown, or into its draft (■) / background send (↑) when away. Another chat's active mic returns to it.
  const chatVoiceHook = useChatVoice({
    sessionId: sid,
    repoRoot,
    parentSessionId,
    label: startLabel,
    startAsk,
    currentAskRef,
    onWords: (words, then) => {
      const next = joinWords(textNow.current, words);
      edit(next);
      if (then === 'send') {
        const savedAsk = getVoiceSendAsk(sid);
        clearVoiceSendAsk(sid);
        const captured = savedAsk === undefined ? null : savedAsk;
        const decision = decideVoiceAsk(captured, currentAskRef.current, true);
        if (decision.mode === 'draft') {
          addToast('info', `${sessionLabel(sid, startLabel)}: ${decision.reason}`);
          return;
        }
        void submit(next);
      } else if (!touch) {
        requestAnimationFrame(() => {
          const el = field.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        });
      }
    },
  });
  const { voice, liveElsewhere, liveSource, livePhase, jumpToLive, stopLive, cancelLive } = chatVoiceHook;
  const liveElsewhereTitle = useStore((s) => (liveElsewhere && liveSource ? voiceSourceTitle(s, liveSource) : ''));
  const recording = voice.phase.kind !== 'idle';
  /** Configured voice recording shortcut for open chat (T-346); null when disabled or on an older server. */
  const voiceHotkey = voiceSet?.hotkey ?? null;
  const voiceHotkeyLabel = !touch && voiceHotkey ? formatVoiceHotkey(voiceHotkey, MAC) : null;
  const effectiveHotkeyPhase = liveElsewhere ? livePhase : voice.phase.kind;
  const voiceHotkeyCtx = useRef({
    active: false,
    shown: false,
    can: false,
    voiceEnabled: false,
    hotkey: null as string | null,
    phase: effectiveHotkeyPhase,
    liveElsewhere: false,
    menu,
    rewinding: false,
    start: voice.start,
    stop: voice.stop,
    cancel: voice.cancel,
    stopLive,
    cancelLive,
  });
  voiceHotkeyCtx.current = {
    active: voiceHotkeyActive,
    shown,
    can,
    voiceEnabled: !!voiceSet,
    hotkey: voiceHotkey,
    phase: effectiveHotkeyPhase,
    liveElsewhere,
    menu,
    rewinding: rewinding || !!rewindAt,
    start: voice.start,
    stop: voice.stop,
    cancel: voice.cancel,
    stopLive,
    cancelLive,
  };
  useEffect(() => {
    if (!voiceHotkeyActive || !voiceHotkey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const cur = voiceHotkeyCtx.current;
      if (
        !matchesVoiceHotkey(
          {
            key: e.key,
            code: e.code,
            ctrlKey: e.ctrlKey,
            shiftKey: e.shiftKey,
            altKey: e.altKey,
            metaKey: e.metaKey,
            isComposing: e.isComposing,
            keyCode: e.keyCode,
          },
          cur.hotkey,
        )
      ) {
        return;
      }
      const hasOtherMenu = cur.menu !== 'none' || [...document.querySelectorAll('.menu')].some((m) => !m.contains(card.current));
      const action = chatVoiceHotkeyAction({
        active: cur.active,
        shown: cur.shown,
        can: cur.can,
        voiceEnabled: cur.voiceEnabled,
        phase: cur.phase,
        capturing: isVoiceHotkeyCapturing(),
        dialogOpen: !!document.querySelector('dialog[open]'),
        inTerminal: e.target instanceof Element && !!e.target.closest('.xterm'),
        inExternalInput: isExternalEditableTarget(e.target, card.current),
        hasOtherMenu,
        rewinding: cur.rewinding,
      });
      if (action === 'ignore') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (action === 'start') cur.start();
      else if (action === 'stop') (cur.liveElsewhere ? cur.stopLive('field') : cur.stop('field'));
      else if (action === 'cancel') (cur.liveElsewhere ? cur.cancelLive() : cur.cancel());
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [voiceHotkeyActive, voiceHotkey]);
  useEffect(() => {
    if (menu === 'photo' && (!can || pending || recording)) setMenu('none');
  }, [menu, can, pending, recording]);
  // the field gives way (the session ended, Claude Code opened its own window): the recording stops and its words wait
  // in the draft — the microphone never stays on without its bar
  useEffect(() => {
    if (!shown && voice.phase.kind === 'recording') voice.stop('field');
    else if (!shown && voice.phase.kind === 'starting') voice.cancel();
  }, [shown, voice.phase.kind]);
  // the field's height follows its text — and is measured anew when it comes back after a recording
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, LINE * MAX_LINES + 16)}px`;
  }, [text, recording]);
  // «/» and a word: Claude Code's commands over the field (T-078) — not while a question or the plan waits for words
  const query = shown && can && !pending && menu === 'none' && !rewinding && !rewindAt && !recording ? slashQuery(text) : null;
  const slashOpen = query !== null && text !== slashOff;
  const slash = useSlashCommands(sid, actions.commands, slashOpen, agent);
  const rows = useMemo(() => (query !== null && slash.list ? matchCommands(slash.list, query) : []), [query, slash.list]);
  const at = Math.max(0, Math.min(pick, rows.length - 1));
  const cur: SlashCommand | undefined = slashOpen ? rows[at] : undefined;
  useEffect(() => setPick(0), [query]);
  useDismiss(slashOpen, card, useRef(() => setSlashOff(textNow.current)).current);
  // the rewind (T-078): while Claude waits for the person — not while it works, starts, or a question or the plan waits
  const canRewind = rewindOpen({ state, canSend: model.canSend, pending: !!pending, stopping: model.stopping });
  const rewindAtNow = useRef(onRewindAt);
  rewindAtNow.current = onRewindAt;
  const closeRewind = useRef(() => {
    setRewinding(false);
    rewindAtNow.current?.(null);
  }).current;
  /** the rewind went: the person's message's text (and recovered paste files, T-406) into the field, before anything typed */
  const rewound = (back: string, backPastes?: DraftPaste[]) => {
    closeRewind();
    if (!back && !backPastes?.length) return;
    const merged = mergePutBackWithPastes(back, backPastes ?? [], textNow.current, pastesNow.current);
    edit(merged.text, merged.pastes);
    if (!touch) field.current?.focus();
  };
  /** not taken: the words and paste attachments come back without losing edits made meanwhile; the pictures — before new ones */
  const putBack = (t: string, back: readonly Shot[] = [], backPastes: readonly DraftPaste[] = []) => {
    if (!mounted.current) {
      if (t || backPastes.length) {
        const curPastes = drafts.pastes(sid);
        const merged = backPastes.length || curPastes.length
          ? mergePutBackWithPastes(t, backPastes, drafts.text(sid), curPastes)
          : { text: mergePutBackText(t, drafts.text(sid)), pastes: [] as DraftPaste[] };
        profileDrafts.userEdited(sid);
        drafts.edit(sid, merged.text, merged.pastes);
      }
      if (back.length) setShotDrafts(sid, [...back, ...getShotDrafts(sid)]);
      notifyComposerDraft(sid);
      return;
    }
    if (t || backPastes.length) {
      const merged = backPastes.length || pastesNow.current.length
        ? mergePutBackWithPastes(t, backPastes, textNow.current, pastesNow.current)
        : { text: mergePutBackText(t, textNow.current), pastes: [] as DraftPaste[] };
      edit(merged.text, merged.pastes);
    }
    if (back.length) editShots([...back, ...shotsNow.current]);
  };
  /** `over` — the text to send instead of the field's state (the words of the voice input, set in the same moment) */
  const submit = async (over?: string) => {
    const now = over ?? text;
    const curPastes = pastesNow.current;
    if (!(can && (now.trim() !== '' || (!pending && (shots.length > 0 || curPastes.length > 0))) && !(pending && answering.busy))) return;
    const t = now.trim();
    const sentPastes = pending ? [] : pruneOrphanPastes(t, curPastes).kept;
    edit('', []);
    // a question waits: own words answer the question shown — then the next one without an answer, or the answer goes
    if (pending?.kind === 'question' && question) {
      const qs = pending.item.questions;
      const { draft, answers } = ownStep(qs, answering.draft, qs.indexOf(question), t);
      answering.setDraft(() => draft);
      if (answers) {
        if (await answering.run(actions.answer(pending.ask, answers))) restoreStash(true);
        else answering.focusField();
      }
      return;
    }
    // the plan waits: these words send it back to planning
    if (pending?.kind === 'plan') {
      if (await answering.run(actions.rejectPlan(pending.ask, t))) restoreStash(true);
      else putBack(t);
      return;
    }
    onSent();
    const sent = shotsNow.current;
    if (sent.length) editShots([]);
    setShotWhy('');
    const imageShots = sent.filter((s) => !isFileShot(s));
    const attachedFileShots = sent.filter(isFileShot);
    let pictures: string[] = [];
    let uploadFiles: ChatUploadFile[] = [];
    try {
      pictures = await Promise.all(imageShots.map((s) => toBase64(s.file)));
      uploadFiles = await Promise.all(
        attachedFileShots.map(async (s) => ({
          name: s.file.name,
          ...(s.file.type ? { mime: s.file.type } : {}),
          data: await toBase64(s.file),
        })),
      );
    } catch {
      putBack(t, sent, sentPastes);
      setShotWhy('Файл не прочитался — прикрепи его ещё раз');
      return;
    }
    const pasteInputs = sentPastes.map((p) => ({ token: p.token, name: p.name, text: p.text }));
    if (!(await actions.send(t, pictures, uploadFiles, pasteInputs))) {
      putBack(t, sent, sentPastes);
      return;
    }
    profileDrafts.markStarted(sid);
    setLastSent(sid, {
      text: t,
      files: sent.map((s) => s.file),
      ...(attachedFileShots.length ? { shots: sent.map((s) => ({ file: s.file, kind: isFileShot(s) ? 'file' : 'image' })) } : {}),
      ...(sentPastes.length ? { pastes: sentPastes } : {}),
    });
    for (const s of sent) if (s.url) URL.revokeObjectURL(s.url);
    restoreStash(true);
  };
  /** A command chosen in the «/» list goes as it is, without the pictures (they wait for the next message). */
  const sendLine = async (t: string) => {
    edit('');
    onSent();
    if (!(await actions.send(t))) {
      putBack(t);
      return;
    }
    restoreStash(true);
  };
  /** A row of the «/» list: it goes at once, or its name waits in the field for the rest (`chosen`). */
  const choose = (c: SlashCommand, how: 'enter' | 'tab') => {
    const r = chosen(c, how);
    if (r.send) void sendLine(r.text);
    else {
      edit(r.text);
      field.current?.focus();
    }
  };
  // «Стоп» before Claude answered: Claude Code put the message back into its input, and it left the chat — the field
  // takes it back, before anything typed since; its pictures and pasted TXT attachments — from what this field sent
  const returned = model.returned;
  useEffect(() => {
    if (!returned) return;
    actions.takeReturned(returned.id);
    const mine = getLastSent(sid);
    const own = mine && sameWords(mine.text, returned.text) ? mine : undefined;
    const back = own?.text ?? returned.text;
    const backPastes = own?.pastes ?? [];
    if (back || backPastes.length) {
      const merged = mergePutBackWithPastes(back, backPastes, textNow.current, pastesNow.current);
      edit(merged.text, merged.pastes);
    }
    if (own && (returned.images || returned.files) && (own.shots?.length || own.files.length)) {
      const restored = own.shots?.length
        ? own.shots.map((s) => (s.kind === 'file' ? newFileShot(s.file) : newShot(s.file)))
        : own.files.map(newShot);
      editShots([...restored, ...shotsNow.current]);
    }
    if (own) deleteLastSent(sid);
    if (!touch) field.current?.focus();
    // once per message put back: the text and attachments of this render are the ones it goes before
  }, [returned?.id]);
  // the cards see whether the field holds words (a flip, not every key) and their buttons send them as Enter does
  const has = shown && text.trim() !== '';
  useEffect(() => {
    onWords(has);
    return () => onWords(false);
  }, [has, onWords]);
  useLayoutEffect(() => {
    send.current = shown ? () => void submit() : null;
    if (stash) stash.current = shown && can && !recording && menu === 'none' && !rewinding && !rewindAt ? toggleStash : null;
    if (openModelPicker) {
      openModelPicker.current =
        shown && agy && !recording
          ? () => {
              setAgyMenuPage('model');
              setMenu('commands');
            }
          : null;
    }
    if (dropTarget) {
      const canAccept = shown && can && !pending && !recording;
      const blockedReason = over
        ? state === 'crashed'
          ? 'Процесс упал — сначала нажми «Продолжить»'
          : 'Сессия закончилась — сначала нажми «Продолжить»'
        : state === 'needs_input'
          ? model.session.permission
            ? 'Сначала ответь на запрос разрешения внизу'
            : 'Сначала ответь на запрос в терминале'
          : pending?.kind === 'question'
            ? 'Сначала ответь на вопрос — файлы приложишь к следующему сообщению'
            : pending?.kind === 'plan'
              ? 'Сначала ответь на план — файлы приложишь к следующему сообщению'
              : recording
                ? 'Идёт запись голоса — останови её, чтобы прикрепить файлы'
                : !can
                  ? state === 'starting'
                    ? `${program} запускается…`
                    : 'Сессия сейчас не принимает сообщения'
                  : '';
      dropTarget.current = {
        canAccept,
        blockedReason,
        remaining: Math.max(0, CHAT_ATTACHMENTS_MAX - shotsNow.current.length),
        accept: async (files, fallbackWhy) => {
          const res = await attach.addFiles(files, fallbackWhy);
          if (res.added > 0 && !touch) field.current?.focus();
          return res;
        },
        refuse: (why) => {
          setShotWhy(why);
        },
      };
    }
    return () => {
      send.current = null;
      if (stash) stash.current = null;
      if (dropTarget) dropTarget.current = null;
      if (openModelPicker) openModelPicker.current = null;
    };
  });
  if (over) return <Ended model={model} inLayer={inLayer} onLayerBack={onLayerBack} />;
  if (state === 'needs_input') return model.session.permission ? <PermissionAsk key={model.session.permission.ask} p={model.session.permission} canTerminal={!inLayer || (!codex && !agy)} /> : <NeedsInput />;
  const picked = chip.profile === model.session.profile ? profile : sessionProfile(chip.profile, profiles, providers);
  const name = codex ? codexChipName(model, codexModels?.models ?? [], profiles) : agy ? agyChipName(model, agyModels?.models ?? [], profiles) : chipName(chip.profile, picked ? [picked] : profiles, chip.model, models);
  const mode = model.mode ? PERMISSION_MODE_LABEL[model.mode] ?? model.mode : '';
  const words = agents.length ? agentsWords(agents) : null;
  const placeholder = question
    ? `Свой ответ: ${question.header || question.question}`
    : pending?.kind === 'plan'
      ? 'Что изменить в плане'
      : idleAsleep
        ? 'Напиши сообщение, чтобы разбудить и продолжить'
        : can
          ? `Сообщение для ${who}`
          : state === 'starting'
            ? `${program} запускается…`
            : 'Сессия сейчас не принимает сообщения';
  const sendTitle = question ? 'Ответить своими словами' : pending?.kind === 'plan' ? 'Отправить план на доработку' : 'Отправить';
  /** a press on the card's free room (around the text, between the chips) puts the caret in the text, as in a field;
   *  the default is held so the text does not lose the focus on the way (no blur, a phone's keyboard stays) */
  const toText = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!can || e.button !== 0 || (e.target as HTMLElement).closest('button, textarea, a, input, .menu')) return;
    e.preventDefault();
    field.current?.focus();
  };

  const hasFieldContent = text.trim() !== '' || (!pending && (shots.length > 0 || pastes.length > 0));
  const stashInfo = stashed ? stashPreview(stashed, hasFieldContent) : null;

  return (
    <div
      className={`cmp${can ? '' : ' off'}`}
      onMouseDown={toText}
      onKeyDown={(e) => {
        const n = e.nativeEvent;
        if (!isStashKey({ key: e.key, code: e.code, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, isComposing: n.isComposing, keyCode: n.keyCode })) return;
        // always cancel Chrome's «Save Page As» dialog inside the composer
        e.preventDefault();
        if (e.repeat || !can || recording || menu !== 'none' || rewinding || rewindAt) return;
        toggleStash();
      }}
      ref={card}
    >
      {(rewinding || rewindAt) && <RewindMenu key={rewindAt?.id ?? ''} items={model.items} start={rewindAt} available={canRewind} onClose={closeRewind} onDone={rewound} />}
      {slashOpen && <SlashList rows={rows} pick={at} loading={slash.list === null && !slash.note} note={slash.note} onHover={setPick} onChoose={(c) => choose(c, 'enter')} />}
      {idleAsleep && (
        <div className="cmp-sleep" role="status">
          <span className="cmp-sleep-text">Спит после простоя{text && ' · отправь сообщение, чтобы продолжить'}</span>
          <button type="button" className="btn sm ghost" onClick={() => actions.restart()}>
            <IcRetry size={14} /> Разбудить
          </button>
        </div>
      )}
      {!recording && stashInfo && (
        <div className="cmp-stash" role="region" aria-label="Отложенный текст">
          <button
            type="button"
            className="cmp-stash-main"
            disabled={!can}
            title={stashInfo.title}
            onPointerDown={(e) => e.preventDefault()}
            onClick={clickStash}
          >
            <IcEdit size={16} />
            <span className="cmp-stash-k">{stashInfo.label}</span>
            <span className="cmp-stash-text">{stashInfo.preview}</span>
            {!touch && !hasFieldContent && <span className="cmp-stash-key">Ctrl+S</span>}
          </button>
          <button
            type="button"
            className="cmp-stash-x"
            title="Убрать отложенный текст"
            aria-label="Убрать отложенный текст"
            onPointerDown={(e) => e.preventDefault()}
            onClick={dropStash}
          >
            <IcClose size={14} />
          </button>
        </div>
      )}
      <AttachInput inputRef={attach.inputRef} photoInputRef={attach.photoInputRef} onChange={attach.onInputChange} />
      {(shots.length > 0 || !!shotWhy) && (
        <Shots
          shots={shots}
          why={shotWhy}
          onDrop={dropShot}
          onPreviewFile={(shot, list) => {
            const idx = list.indexOf(shot);
            if (idx >= 0) setPreviewFileIdx(idx);
          }}
          touch={touch}
        />
      )}
      {!pending && pastes.length > 0 && <PasteCards pastes={pastes} onDrop={dropPaste} touch={touch} />}
      {previewFileIdx !== null &&
        previewFiles.length > 0 &&
        createPortal(
          <FileViewer
            files={previewFiles}
            index={Math.min(previewFileIdx, previewFiles.length - 1)}
            onIndex={setPreviewFileIdx}
            onClose={() => setPreviewFileIdx(null)}
            local
          />,
          document.body,
        )}
      <VoiceWhy v={voice} />
      {recording ? (
        <VoiceBar v={voice} touch={touch} hotkey={voiceHotkeyLabel} />
      ) : (
        <>
          <textarea
            ref={field}
            className="cmp-field"
            rows={1}
            value={text}
            disabled={!can}
            placeholder={placeholder}
            aria-label={placeholder}
            enterKeyHint={touch ? 'enter' : 'send'}
            // the page starts with the field ready on a computer; a phone's keyboard opens on a tap only
            autoFocus={!touch}
            onChange={(e) => {
              const el = e.currentTarget;
              const nextVal = el.value;
              const inputType = (e.nativeEvent as InputEvent | undefined)?.inputType;
              const skipAuto = skipNextAutoConvertRef.current;
              skipNextAutoConvertRef.current = false;
              const rec = reconcileTextEdit(
                textNow.current,
                nextVal,
                pastesNow.current,
                undoPoolRef.current,
                el.selectionStart,
                {
                  longPasteEnabled: longPasteEnabled && !pending && !skipAuto,
                  threshold: longPasteThreshold,
                  inputType,
                },
              );
              if (rec.removed.length) rememberRemoved(rec.removed);
              if (rec.restored.length) forgetRestored(rec.restored);
              if (rec.caret !== undefined) {
                setCaretAfterCommit({ start: rec.caret, end: rec.caret }, false);
              } else {
                prevSelRef.current = { start: el.selectionStart, end: el.selectionEnd };
              }
              edit(rec.text, rec.pastes);
              if (rec.why) setShotWhy(rec.why);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              if (pastesNow.current.length > 0) {
                const dir = (el.selectionDirection ?? 'none') as SelectionDir;
                const snapped = snapSelection(
                  el.value,
                  pastesNow.current,
                  el.selectionStart,
                  el.selectionEnd,
                  dir,
                  prevSelRef.current.start,
                  prevSelRef.current.end,
                );
                if (snapped.changed) {
                  el.setSelectionRange(snapped.start, snapped.end, snapped.direction);
                  prevSelRef.current = { start: snapped.start, end: snapped.end };
                  return;
                }
              }
              prevSelRef.current = { start: el.selectionStart, end: el.selectionEnd };
            }}
            onPaste={(e) => {
              const files = pastedAttachments(e.clipboardData);
              if (files.length) {
                e.preventDefault();
                void attach.addFiles(files);
                return;
              }
              if (longPasteEnabled && !pending) {
                const plain = e.clipboardData.getData('text/plain');
                if (plain.length > longPasteThreshold) {
                  const el = e.currentTarget;
                  const res = addLongPaste(textNow.current, el.selectionStart, el.selectionEnd, pastesNow.current, plain);
                  if (res.ok) {
                    e.preventDefault();
                    rememberRemoved(res.removed);
                    setCaretAfterCommit({ start: res.caret, end: res.caret }, false);
                    edit(res.text, res.pastes);
                    return;
                  }
                  setShotWhy(res.why);
                  skipNextAutoConvertRef.current = true;
                }
              }
            }}
            onKeyDown={(e) => {
              const n = e.nativeEvent;
              // Indivisible `[Файл N]` navigation and deletion (T-406): arrows jump over whole token, Backspace/Delete remove it whole
              if (!(n.isComposing || n.keyCode === 229) && pastesNow.current.length > 0) {
                const el = e.currentTarget;
                const act = handleTokenKeyDown(
                  el.value,
                  pastesNow.current,
                  el.selectionStart,
                  el.selectionEnd,
                  (el.selectionDirection ?? 'none') as SelectionDir,
                  e.key,
                  { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey },
                );
                if (act) {
                  e.preventDefault();
                  if (act.kind === 'move') {
                    el.setSelectionRange(act.start, act.end, act.direction);
                    prevSelRef.current = { start: act.start, end: act.end };
                  } else {
                    rememberRemoved(act.removed);
                    setCaretAfterCommit({ start: act.caret, end: act.caret }, false);
                    edit(act.text, act.pastes);
                  }
                  return;
                }
              }
              // the «/» list (T-078): ↑/↓ — the row, Enter — run it, Tab — its name into the field (Esc — useDismiss)
              if (slashOpen && !(n.isComposing || n.keyCode === 229) && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && rows.length) {
                  e.preventDefault();
                  setPick((at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
                  return;
                }
                if (cur && (e.key === 'Enter' || e.key === 'Tab')) {
                  e.preventDefault();
                  choose(cur, e.key === 'Tab' ? 'tab' : 'enter');
                  return;
                }
              }
              if (enterSends({ key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, isComposing: n.isComposing || n.keyCode === 229 }, touch)) {
                e.preventDefault();
                void submit();
                return;
              }
              // Ctrl+Enter is a new line, as in the terminal (the browser itself does nothing on it)
              if (e.key === 'Enter' && (e.ctrlKey || e.altKey) && !touch) {
                e.preventDefault();
                document.execCommand('insertText', false, '\n');
                return;
              }
              // Esc stops the turn (or cancels queued startup messages), unless an inner/overlay menu is open (ignoring an ancestor `.chat-layer` containing this composer)
              if (e.key === 'Escape' && (n.isComposing || n.keyCode === 229)) return;
              const hasOtherMenu = () => [...document.querySelectorAll('.menu')].some((m) => !m.contains(card.current));
              if (e.key === 'Escape' && canStop && !hasOtherMenu()) {
                e.preventDefault();
                actions.stop();
              }
              // Esc Esc on the empty field while Claude waits — the rewind, as on Claude Code's idle prompt (T-078)
              if (e.key === 'Escape' && !canStop && !hasOtherMenu()) {
                // Keep the first press of the pair from taking the Mac window out of full screen.
                if (macEscape(n) && canRewind && !text.trim()) e.preventDefault();
                if (escPair.press(Date.now()) && canRewind && !text.trim()) {
                  e.preventDefault();
                  setRewinding(true);
                }
              } else if (e.key !== 'Escape') escPair.reset();
            }}
          />
          <div className="cmp-tools" ref={tools}>
            {can && !pending && (
              <div className="menu-wrap pic-wrap">
                <AttachButton
                  open={menu === 'photo'}
                  busy={attach.busy}
                  hasMenu={attachHasMenu}
                  onClick={() => (attachHasMenu ? setMenu((m) => (m === 'photo' ? 'none' : 'photo')) : attach.pickFiles())}
                />
                {menu === 'photo' && (
                  <div className="menu cmp-menu pic-menu" role="menu" aria-label="Прикрепить файлы">
                    <AttachMenuItems
                      reading={attach.readingClipboard}
                      showClipboard={attachCanClipboard}
                      onPickFiles={attach.pickFiles}
                      onPickPhotos={attach.pickPhotos}
                      onPasteClipboard={attach.pasteClipboard}
                    />
                  </div>
                )}
              </div>
            )}
            <div className="menu-wrap">
              <button
                type="button"
                className={`cmp-chip${menu === 'commands' ? ' on' : ''}`}
                aria-expanded={menu === 'commands'}
                aria-haspopup="menu"
                title="Модель и сжатие разговора"
                onClick={() => {
                  setAgyMenuPage('main');
                  setMenu((m) => (m === 'commands' ? 'none' : 'commands'));
                }}
              >
                <span className="cmp-model">{name || 'Модель'}</span>
                {mode && <span className="cmp-mode">{mode}</span>}
                <IcChevronDown size={16} />
              </button>
              {menu === 'commands' &&
                (codex ? (
                  <CodexMenu model={model} onClose={close} onRewind={canRewind ? () => setRewinding(true) : null} />
                ) : agy ? (
                  <AgyMenu model={model} initialPage={agyMenuPage} onClose={close} onRewind={canRewind ? () => setRewinding(true) : null} />
                ) : (
                  <CommandMenu model={model} onClose={close} onRewind={canRewind ? () => setRewinding(true) : null} />
                ))}
            </div>
            {money && (
              <span className={`cmp-money${money.priced ? '' : ' unknown'}`} title={moneyHint(money)}>
                <span className="cmp-sum">{money.money}</span>
                {money.cached && <span className="cmp-cached">{money.cached}</span>}
              </span>
            )}
            {words && (
              <button
                type="button"
                className={`cmp-chip agents${menu === 'agents' ? ' on' : ''}${words.needsInput ? ' needs' : words.running ? ' live' : ''}`}
                aria-expanded={menu === 'agents'}
                aria-haspopup="menu"
                onClick={() => setMenu((m) => (m === 'agents' ? 'none' : 'agents'))}
              >
                {words.needsInput > 0 ? <IcStateNeedsInput size={14} /> : words.running > 0 ? <IcSpinner size={14} className="spin" /> : null}
                <span className="cmp-long">{words.text}</span>
                <span className="cmp-short">{words.short}</span>
              </button>
            )}
            {menu === 'agents' && (
              <AgentsMenu
                agents={agents}
                onOpen={(id) => {
                  close();
                  onOpenAgent(id);
                }}
              />
            )}
            <span className="cmp-gap" />
            {voiceSet && can && (
              <MicButton
                onStart={liveElsewhere ? jumpToLive : voice.start}
                hotkey={voiceHotkeyLabel}
                busy={liveElsewhere}
                title={liveElsewhere ? `Перейти к записи: ${liveElsewhereTitle}` : undefined}
                ariaLabel={liveElsewhere ? `Перейти к записи: ${liveElsewhereTitle}` : undefined}
              />
            )}
            {canStop && (
              <button
                type="button"
                className={`cmp-btn stop${model.stopping ? ' wait' : ''}`}
                title={model.stopping ? `${who} останавливается` : `Остановить ${who}${inLayer && MAC ? '' : ' (Esc)'}`}
                aria-label={model.stopping ? `${who} останавливается` : `Остановить ${who}`}
                aria-disabled={model.stopping}
                onClick={() => actions.stop()}
              >
                {model.stopping ? <IcSpinner size={16} className="spin" /> : <IcStop size={16} />}
              </button>
            )}
            <button
              type="button"
              className={`cmp-btn send${ready ? ' ready' : ''}`}
              aria-disabled={!ready}
              title={touch ? sendTitle : `${sendTitle} (Enter) · новая строка — Shift+Enter`}
              aria-label={sendTitle}
              // the button keeps the field's focus (and a phone's keyboard open)
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => void submit()}
            >
              <IcArrowUp size={16} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
