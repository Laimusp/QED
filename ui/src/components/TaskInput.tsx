import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import type { AgentKind } from '@shared/api';
import { createTask, startNewTask } from '../actions';
import { IcPlus, IcTerminal } from '../icons2';
import { launchAgentChoices } from '../lib/agent';
import { TOUCH_QUERY } from '../lib/mobile';
import { sameRoot } from '../lib/projects';
import { plural } from '../lib/text';
import { getState, useStore } from '../store';
import { joinWords } from '../voice/audio';
import { loadVoice } from '../voice/settings';
import { AgentLaunchMenu, openAgentMenuFromEvent, type AgentMenuAt } from './AgentLaunchMenu';
import { MicButton, VoiceBar, VoiceWhy, useVoice } from './chat/Voice';
import { PhotoButton, PhotoInput, PhotoPopupMenu, Shots, pastedPictures, toBase64, usePhotoAttach, usePhotoMenuMode, type Shot } from './Shots';
import { WinterLights } from './Winter';
import { useMedia } from './useMedia';

/** Which way the card goes: into the queue, or into work at once with its terminal (T-107). */
type Go = 'queue' | 'work';

/**
 * One line: the task title. Enter creates the card in the queue, Ctrl+Enter (Cmd+Enter on a Mac) puts it into work at
 * once and opens its terminal (T-107); while the field has text, the two buttons at its right end do the same with the
 * mouse — «В очередь» and «В работу» (the accent: it opens a session). The description is written later, in the session
 * with Claude.
 * A pasted multi-line text keeps its lines: the first one becomes the title, the rest goes to the description
 * (the server stores the whole text in the card). Ctrl+V of a picture (T-094) puts its thumbnail under the field, as in
 * the chat: the pictures go with the card, and its session opens them at its start.
 * The chat's microphone at the field's right end (T-120, ui/design/voice.md §«Поле новой задачи»): while it records the
 * field is its bar, ■ puts the words after the field's text and the focus back at its end.
 */
export function TaskInput() {
  const [text, setText] = useState('');
  /** the way of the card being made; null — none */
  const [busy, setBusy] = useState<Go | null>(null);
  const [shots, setShots] = useState<Shot[]>([]);
  /** the pictures as of the last change: two pastes before a render see each other */
  const shotsNow = useRef(shots);
  /** why a picture did not go in, or why Enter made no card ('' — nothing to say) */
  const [why, setWhy] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  const workBtn = useRef<HTMLButtonElement>(null);
  const picBtn = useRef<HTMLButtonElement>(null);
  const [agentMenu, setAgentMenu] = useState<AgentMenuAt | null>(null);
  const [photoMenu, setPhotoMenu] = useState(false);
  const touch = useMedia(TOUCH_QUERY);
  const photoHasMenu = usePhotoMenuMode(touch);
  const settings = useStore((s) => s.settings);
  const agentChoices = launchAgentChoices(settings);
  /** the same as `busy`, at once: a second Enter while the pictures are read must not make a second card */
  const sending = useRef(false);
  const extraLines = text.split('\n').filter((l, i) => i > 0 && l.trim()).length;
  /** the voice input's settings: null — not read yet or an older server (no microphone then) */
  const voiceSet = useStore((s) => s.voice);
  useEffect(() => {
    if (!voiceSet) void loadVoice();
  }, []);
  const textNow = useRef(text);
  textNow.current = text;
  const voice = useVoice({ key: 'new-task' }, (words) => {
    setText(joinWords(textNow.current, words));
    setWhy('');
    requestAnimationFrame(() => {
      const el = ref.current;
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

  const editShots = (next: Shot[]) => {
    shotsNow.current = next;
    setShots(next);
  };
  const photo = usePhotoAttach({
    shotsNow,
    onShots: editShots,
    onWhy: setWhy,
    what: 'task',
    onMenuClose: () => setPhotoMenu(false),
  });
  useEffect(
    () => () => {
      for (const s of shotsNow.current) URL.revokeObjectURL(s.url);
      shotsNow.current = [];
    },
    [],
  );
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = pastedPictures(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void photo.addFiles(files);
  };
  const dropShot = (id: string) => {
    const gone = shotsNow.current.find((s) => s.id === id);
    if (gone) URL.revokeObjectURL(gone.url);
    editShots(shotsNow.current.filter((s) => s.id !== id));
    setWhy('');
  };

  const submit = async (go: Go, agent?: AgentKind) => {
    const t = text.trim();
    if (sending.current) return;
    if (!t) {
      // pictures alone make no card: the title names the task (and the link search reads only words)
      if (shotsNow.current.length) setWhy('Сначала название задачи — картинки приложатся к ней');
      return;
    }
    sending.current = true;
    const originRepo = getState().repo?.root ?? null;
    const sent = shotsNow.current;
    let pictures: string[] = [];
    try {
      pictures = await Promise.all(sent.map((s) => toBase64(s.file)));
    } catch {
      sending.current = false;
      setWhy('Картинка не прочиталась — вставь её ещё раз');
      return;
    }
    if (!sameRoot(originRepo, getState().repo?.root ?? null)) {
      sending.current = false;
      return;
    }
    // the new card lands at the top of the backlog: make that spot visible before it arrives (it fades in there)
    if (go === 'queue') document.querySelector<HTMLElement>('.col[data-status="backlog"] .col-body')?.scrollTo({ top: 0 });
    setBusy(go);
    setWhy('');
    const id = await createTask(t, undefined, pictures);
    sending.current = false;
    setBusy(null);
    const sameProject = sameRoot(originRepo, getState().repo?.root ?? null);
    if (id && sameProject) {
      setText('');
      // only the ones sent: a picture pasted while the card was being made stays for the next one
      for (const s of sent) URL.revokeObjectURL(s.url);
      editShots(shotsNow.current.filter((s) => !sent.includes(s)));
    }
    // into work: the field is free once the card is made; the start and the terminal follow as a drag does them, and
    // the terminal takes the focus — never launch if the board switched projects meanwhile (T-427)
    if (id && go === 'work' && sameProject) void startNewTask(id, agent, originRepo);
    else if (sameProject) ref.current?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit(e.ctrlKey || e.metaKey ? 'work' : 'queue');
    }
  };

  const hint = extraLines > 0 ? `+ ${plural(extraLines, ['строка', 'строки', 'строк'])} → в описание` : '';
  const ready = !!text.trim() || busy !== null;
  const mic = !!voiceSet;
  const pictures = (shots.length > 0 || !!why) && <Shots className="tb-shots" shots={shots} why={why} onDrop={dropShot} touch={touch} />;
  // the field gives its frame to the bar: the text waits in it and gets the words after it
  if (recording)
    return (
      <div className="taskbar">
        <WinterLights />
        <PhotoInput inputRef={photo.inputRef} onChange={photo.onInputChange} />
        <div className="field voicing">
          <VoiceBar v={voice} touch={false} send={false} />
        </div>
        {pictures}
      </div>
    );
  return (
    <div className="taskbar">
      <WinterLights />
      <PhotoInput inputRef={photo.inputRef} onChange={photo.onInputChange} />
      <div className={`field has-pic${ready ? ' has-go' : ''}${mic ? ' has-mic' : ''}`}>
        <IcPlus />
        <textarea
          ref={ref}
          rows={1}
          placeholder="Название задачи…"
          value={text}
          disabled={busy !== null}
          onChange={(e) => {
            setText(e.target.value);
            if (why) setWhy('');
          }}
          onKeyDown={onKey}
          onPaste={onPaste}
          aria-label="Название новой задачи"
          spellCheck={false}
        />
        {hint && <span className="hint">{hint}</span>}
        <span className="tb-icons">
          <PhotoButton
            btnRef={picBtn}
            open={photoMenu}
            busy={photo.busy}
            disabled={busy !== null}
            hasMenu={photoHasMenu}
            onClick={() => (photoHasMenu ? setPhotoMenu((v) => !v) : photo.pickFiles())}
          />
          {mic && <MicButton onStart={voice.start} disabled={busy !== null} />}
        </span>
        {ready && (
          <span className="tb-go">
            <button className="btn sm" disabled={busy !== null} onClick={() => void submit('queue')} title="В очередь — Enter">
              {busy === 'queue' ? 'Создаю…' : 'В очередь'}
            </button>
            <button
              ref={workBtn}
              className="btn sm primary"
              disabled={busy !== null}
              onClick={() => void submit('work')}
              onContextMenu={(e) => {
                const next = openAgentMenuFromEvent(e, canPickAgent);
                if (next) setAgentMenu(next);
              }}
              aria-haspopup={agentChoices.length ? 'menu' : undefined}
              aria-expanded={agentChoices.length ? !!agentMenu : undefined}
              title={
                agentChoices.length
                  ? 'Сразу в работу и открыть терминал — Ctrl+Enter · правая кнопка — выбор агента'
                  : 'Сразу в работу и открыть терминал — Ctrl+Enter'
              }
            >
              <IcTerminal size={16} />
              {busy === 'work' ? 'Создаю…' : 'В работу'}
            </button>
          </span>
        )}
      </div>
      <VoiceWhy v={voice} />
      {pictures}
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
    </div>
  );
}
