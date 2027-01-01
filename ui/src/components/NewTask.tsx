/**
 * A new task on the phone (ui/design/phone.md §«Вёрстка телефона»). The field at the top of the PC's board gives its room to the list: a
 * floating «Новая задача» over the board opens a sheet from the bottom with the same one field — the title; the
 * description is told to Claude in the session, as on the PC. Two buttons share the bottom row (T-107): «В очередь» —
 * as Enter of the keyboard — creates the card (`createTask`), the board then shows «Очередь» and brings the card into
 * view (wherever the column's order puts it); «В работу» creates it and starts it at once — the sheet closes on the
 * terminal of its new session, and the board behind it shows «В работе».
 * A refusal stays in the sheet with the text — the notices are under it. Back, × and a tap above an empty sheet close it.
 * A picture pasted into the field (T-094) — its thumbnail above the title, as in the chat; it goes with the card.
 * The chat's microphone in the field's corner (T-120, ui/design/voice.md §«Поле новой задачи»): while it records the
 * field gives its place to the bar (it stays in the page, hidden — its Enter listener with it), ■ puts the words after
 * its text; the buttons wait for the words.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentKind } from '@shared/api';
import { createTask, startNewTask } from '../actions';
import { IcClose, IcPlus, IcTerminal } from '../icons2';
import { launchAgentChoices } from '../lib/agent';
import { TOUCH_QUERY } from '../lib/mobile';
import { sameRoot } from '../lib/projects';
import { plural } from '../lib/text';
import { getState, setBoardTab, setNewTaskOpen, setView, useStore } from '../store';
import { joinWords } from '../voice/audio';
import { loadVoice } from '../voice/settings';
import { AgentLaunchMenu, openAgentMenuFromEvent, type AgentMenuAt } from './AgentLaunchMenu';
import { MicButton, VoiceBar, VoiceWhy, useVoice } from './chat/Voice';
import { outside } from './settings/primitives';
import { PhotoButton, PhotoInput, PhotoPopupMenu, Shots, pastedPictures, toBase64, usePhotoAttach, usePhotoMenuMode, type Shot } from './Shots';
import { useMedia } from './useMedia';

/** The floating button over the board: the one accent of the phone's board screen. */
export function NewTaskButton() {
  return (
    <button className="btn primary fab" onClick={() => setNewTaskOpen(true)} aria-haspopup="dialog">
      <IcPlus /> Новая задача
    </button>
  );
}

/** Which way the card goes: into the queue, or into work at once with its terminal (T-107). */
type Go = 'queue' | 'work';

/** The field grows with the text up to four lines (20 px each + its padding and border), then scrolls. */
const FIELD_MAX_PX = 4 * 20 + 24;

export function NewTaskSheet() {
  const ref = useRef<HTMLDialogElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const workBtn = useRef<HTMLButtonElement>(null);
  const picBtn = useRef<HTMLButtonElement>(null);
  const [agentMenu, setAgentMenu] = useState<AgentMenuAt | null>(null);
  const [photoMenu, setPhotoMenu] = useState(false);
  const settings = useStore((s) => s.settings);
  const agentChoices = launchAgentChoices(settings);
  const [text, setText] = useState('');
  /** the way of the card being made; null — none */
  const [busy, setBusy] = useState<Go | null>(null);
  /** the server's lines of the last refusal: the sheet covers the notices, so it says them itself */
  const [refused, setRefused] = useState<string[] | null>(null);
  /** the same as `busy`, at once: two Enters before the next render must not create two cards */
  const sending = useRef(false);
  const [shots, setShots] = useState<Shot[]>([]);
  /** the pictures as of the last change: two pastes before a render see each other */
  const shotsNow = useRef(shots);
  /** why a picture did not go in ('' — nothing to say) */
  const [shotWhy, setShotWhy] = useState('');
  const editShots = (next: Shot[]) => {
    shotsNow.current = next;
    setShots(next);
  };
  const photo = usePhotoAttach({
    shotsNow,
    onShots: editShots,
    onWhy: setShotWhy,
    what: 'task',
    onMenuClose: () => setPhotoMenu(false),
  });
  const dropShot = (id: string) => {
    const gone = shotsNow.current.find((s) => s.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    editShots(shotsNow.current.filter((s) => s.id !== id));
    setShotWhy('');
  };
  // the thumbnails' addresses go with the sheet
  useEffect(() => () => shotsNow.current.forEach((s) => URL.revokeObjectURL(s.url)), []);
  const pressedOutside = useRef(false);
  const extraLines = text.split('\n').filter((l, i) => i > 0 && l.trim()).length;
  const touch = useMedia(TOUCH_QUERY);
  const photoHasMenu = usePhotoMenuMode(touch);
  /** the voice input's settings: null — not read yet or an older server (no microphone then) */
  const voiceSet = useStore((s) => s.voice);
  useEffect(() => {
    if (!voiceSet) void loadVoice();
  }, []);
  const textNow = useRef(text);
  textNow.current = text;
  // the words after the title's text; a finger's keyboard stays closed — «В очередь» and «В работу» are in sight
  const voice = useVoice({ key: 'new-task-sheet' }, (words) => {
    setText(joinWords(textNow.current, words));
    setShotWhy('');
    if (touch) return;
    requestAnimationFrame(() => {
      const el = area.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  });
  const recording = voice.phase.kind !== 'idle';
  useEffect(() => {
    if (photoMenu && (recording || busy !== null)) setPhotoMenu(false);
  }, [photoMenu, recording, busy]);
  const canPickAgent = !!text.trim() && busy === null && !recording && agentChoices.length > 0;
  useEffect(() => {
    if (!canPickAgent && agentMenu) setAgentMenu(null);
  }, [canPickAgent, agentMenu]);

  // before the first paint: showModal makes the board behind inert, the field takes the focus — the keyboard opens
  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    area.current?.focus();
  }, []);
  useLayoutEffect(() => {
    const a = area.current;
    if (!a) return;
    a.style.height = 'auto';
    a.style.height = `${Math.min(a.scrollHeight + 2, FIELD_MAX_PX)}px`;
  }, [text]);

  const close = () => ref.current?.close();
  const submit = async (go: Go, agent?: AgentKind) => {
    const t = text.trim();
    if (sending.current) return;
    if (!t) {
      if (shotsNow.current.length) setShotWhy('Сначала название задачи — картинки приложатся к ней');
      return;
    }
    sending.current = true;
    const originRepo = getState().repo?.root ?? null;
    let pictures: string[] = [];
    try {
      pictures = await Promise.all(shotsNow.current.map((s) => toBase64(s.file)));
    } catch {
      sending.current = false;
      setShotWhy('Картинка не прочиталась — вставь её ещё раз');
      return;
    }
    if (!sameRoot(originRepo, getState().repo?.root ?? null)) {
      sending.current = false;
      return;
    }
    setBusy(go);
    setRefused(null);
    const id = await createTask(t, setRefused, pictures);
    sending.current = false;
    setBusy(null);
    // refused or switched projects while creating: do not start a card in another project (T-427)
    if (!id || !ref.current || !sameRoot(originRepo, getState().repo?.root ?? null)) return;
    if (getState().view === 'graph') setView('board');
    if (go === 'work') {
      // the terminal comes over the board once the session opens; back from it, the board shows the card in work
      setBoardTab('doing');
      close();
      void startNewTask(id, agent, originRepo);
      return;
    }
    setBoardTab('backlog');
    close();
    // «Очередь» is drawn from its top; an order «сначала старые / меньшие» puts the new card last — scroll to it once
    // the board has drawn it
    requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector(`.board .card[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' })));
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  // Enter of the on-screen keyboard: Android keyboards may send it as a line break of the text (`beforeinput`) without
  // a key event while a word is being composed — the line break is cancelled, the task is created
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const onBefore = (ev: InputEvent): void => {
      if (ev.inputType !== 'insertLineBreak' && ev.inputType !== 'insertParagraph') return;
      ev.preventDefault();
      void submitRef.current('queue');
    };
    el.addEventListener('beforeinput', onBefore);
    return () => el.removeEventListener('beforeinput', onBefore);
  }, []);

  return (
    <dialog
      ref={ref}
      className="modal sheet new-task"
      aria-label="Новая задача"
      onCancel={(e) => {
        if (agentMenu || photoMenu) {
          e.preventDefault();
          setAgentMenu(null);
          setPhotoMenu(false);
        }
      }}
      onClose={() => setNewTaskOpen(false)}
      // a tap above the sheet closes it while nothing is typed: a stray tap does not throw a title away
      onMouseDown={(e) => {
        pressedOutside.current = !photoMenu && !agentMenu && outside(e);
      }}
      onClick={(e) => {
        if (pressedOutside.current && outside(e) && !text.trim() && !shotsNow.current.length && !recording) close();
        pressedOutside.current = false;
      }}
    >
      <div className="modal-box">
        <PhotoInput inputRef={photo.inputRef} onChange={photo.onInputChange} />
        <div className="modal-head">
          <h2>Новая задача</h2>
          <span className="spacer" />
          <button className="btn icon ghost" onClick={close} title="Закрыть" aria-label="Закрыть">
            <IcClose />
          </button>
        </div>
        <div className="modal-body">
          {(shots.length > 0 || !!shotWhy) && <Shots className="nt-shots" shots={shots} why={shotWhy} onDrop={dropShot} touch={touch} />}
          <div className={`nt-wrap has-pic${voiceSet ? ' has-mic' : ''}${recording ? ' voicing' : ''}`}>
            {recording && <VoiceBar v={voice} touch={touch} send={false} className="nt-voice" />}
            {!recording && (
              <PhotoButton
                btnRef={picBtn}
                open={photoMenu}
                busy={photo.busy}
                disabled={busy !== null}
                hasMenu={photoHasMenu}
                onClick={() => (photoHasMenu ? setPhotoMenu((v) => !v) : photo.pickFiles())}
              />
            )}
            <textarea
              ref={area}
              className="nt-field"
              rows={1}
              placeholder="Название задачи…"
              value={text}
              // not `disabled`: the keyboard stays open while the card is being created
              readOnly={busy !== null}
              enterKeyHint="done"
              autoCapitalize="sentences"
              aria-label="Название новой задачи"
              onChange={(e) => {
                setText(e.target.value);
                if (shotWhy) setShotWhy('');
              }}
              onPaste={(e) => {
                const files = pastedPictures(e.clipboardData);
                if (!files.length || busy !== null) return;
                e.preventDefault();
                void photo.addFiles(files);
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                void submit('queue');
              }}
            />
            {voiceSet && !recording && <MicButton onStart={voice.start} disabled={busy !== null} />}
          </div>
          <VoiceWhy v={voice} />
          {refused && (
            <div className="errors" role="alert">
              <div className="section-label">Не создана</div>
              <ul>
                {refused.map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <div className="modal-foot">
          {(extraLines > 0 || shots.length > 0) && (
            <span className="hint">
              {[
                extraLines > 0 && `+ ${plural(extraLines, ['строка', 'строки', 'строк'])} → в описание`,
                shots.length > 0 && `К задаче: ${plural(shots.length, ['картинка', 'картинки', 'картинок'])}`,
              ].filter(Boolean).join(' · ')}
            </span>
          )}
          <div className="nt-go">
            <button className="btn lg" disabled={!text.trim() || busy !== null || recording} onClick={() => void submit('queue')}>
              {busy === 'queue' ? 'Создаю…' : 'В очередь'}
            </button>
            <button
              ref={workBtn}
              className="btn primary lg"
              disabled={!text.trim() || busy !== null || recording}
              onClick={() => void submit('work')}
              onContextMenu={(e) => {
                const next = openAgentMenuFromEvent(e, canPickAgent);
                if (next) setAgentMenu(next);
              }}
              aria-haspopup={agentChoices.length ? 'menu' : undefined}
              aria-expanded={agentChoices.length ? !!agentMenu : undefined}
              title={agentChoices.length ? 'Правая кнопка — выбор агента' : undefined}
            >
              <IcTerminal />
              {busy === 'work' ? 'Создаю…' : 'В работу'}
            </button>
          </div>
        </div>
      </div>
      <PhotoPopupMenu
        open={photoMenu}
        trigger={picBtn}
        reading={photo.readingClipboard}
        onPickFiles={photo.pickFiles}
        onPasteClipboard={photo.pasteClipboard}
        onClose={() => setPhotoMenu(false)}
      />
      <AgentLaunchMenu
        at={agentMenu}
        choices={agentChoices}
        disabled={busy !== null}
        trigger={workBtn}
        onPick={(agent) => void submit('work', agent)}
        onClose={() => setAgentMenu(null)}
      />
    </dialog>
  );
}
