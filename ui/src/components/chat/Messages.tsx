/**
 * The person's messages, Claude's text, lines between messages, «Claude работает» at the end (ui/design/chat.md).
 * The person — a calm block on --bg-2 at the right (seen at once whose words they are); a slash command — a small mono
 * mark there; Claude — the text itself, the width of the column, no box.
 */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { agentOf, type ChatNoteItem, type ChatPeerMeta, type ChatTextItem, type ChatUserItem, type SessionInfo } from '@shared/api';
import { CHAT_LABEL, agentRunningLabel, plural, sessionStateLabel, taskRef } from '@shared/labels';
import type { LocalMessage } from '../../chat/types';
import { IcArrowRight, IcChat, IcCheck, IcChevronDown, IcClose, IcEnter, IcImage, IcInfo, IcRetry, IcSpinner, IcStateBackground, IcWarning } from '../../icons2';
import { agentProgram, agentWho } from '../../lib/agent';
import { messagePhotoItems, resolveMessageImages } from '../../lib/photoview';
import { base64ImageDataUrl } from '../../lib/pictures';
import { clock } from '../../lib/time';
import { PhotoViewer } from '../PhotoViewer';
import { ChatMarkdown } from './ChatMarkdown';
import { ChatFiles } from './Files';
import { LocalPasteCards } from './PasteCards';
import { useChatEnv, useQuickAnswers } from './env';
import { duration, since } from './feed';
import { isPickedOption, quickQuestionKey } from './quick';
import { useNow } from './useNow';

/** The words of a message; a long paste stands folded to twelve lines with «Показать всё». */
function Bubble({ text, className = '' }: { text: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !all) setLong(el.scrollHeight > el.clientHeight + 4);
  }, [text, all]);
  return (
    <>
      <div ref={ref} className={`cu-bubble${all ? '' : ' folded'} ${className}`}>
        {text}
      </div>
      {(long || all) && (
        <button type="button" className="linklike dim cu-more" onClick={() => setAll((v) => !v)}>
          {all ? 'Свернуть' : 'Показать всё'}
        </button>
      )}
    </>
  );
}

const EMPTY_BROKEN: ReadonlySet<number> = new Set();

function useMessageImages(urls: readonly string[]) {
  const urlsKey = urls.join('\0');
  const [state, setState] = useState<{ key: string; set: ReadonlySet<number> }>({ key: urlsKey, set: EMPTY_BROKEN });
  const broken = state.key === urlsKey ? state.set : EMPTY_BROKEN;
  const onBroken = useCallback(
    (index: number) => {
      setState((prev) => {
        const cur = prev.key === urlsKey ? prev.set : EMPTY_BROKEN;
        if (cur.has(index)) return prev.key === urlsKey ? prev : { key: urlsKey, set: cur };
        const next = new Set(cur);
        next.add(index);
        return { key: urlsKey, set: next };
      });
    },
    [urlsKey],
  );
  const resolved = useMemo(() => resolveMessageImages(urls, broken), [urls, broken]);
  return { resolved, onBroken };
}

/** Right-aligned thumbnails of photos attached to a sent or outgoing chat message (T-329); clicking opens `PhotoViewer`. */
function MessagePictures({
  itemKey,
  urls,
  resolved,
  onBroken,
}: {
  itemKey: string;
  urls: readonly string[];
  resolved: ReturnType<typeof resolveMessageImages>;
  onBroken: (index: number) => void;
}) {
  const { touch } = useChatEnv();
  const [shown, setShown] = useState<number | null>(null);
  const photos = useMemo(() => messagePhotoItems(itemKey, urls), [itemKey, urls]);
  useEffect(() => {
    setShown(null);
  }, [itemKey]);
  if (!resolved.showGrid) return null;
  return (
    <>
      <div className="cu-thumbs">
        {resolved.items.map((it) => (
          <button
            key={it.index}
            type="button"
            className={`cu-thumb${it.broken ? ' broken' : ''}`}
            onClick={() => setShown(it.index)}
            title={`Картинка ${it.index + 1} — открыть`}
            aria-label={`Открыть картинку ${it.index + 1}`}
          >
            {it.broken ? <IcImage size={20} /> : <img src={it.url} alt="" loading="lazy" draggable={false} onError={() => onBroken(it.index)} />}
          </button>
        ))}
      </div>
      {shown !== null && photos.length > 0 && <PhotoViewer photos={photos} index={shown} onIndex={setShown} onClose={() => setShown(null)} touch={touch} />}
    </>
  );
}

export type IncomingEventKind = 'job' | 'done' | 'stop';

export interface IncomingPeerContent {
  event: IncomingEventKind;
  eventTitle: string | null;
  lead: string;
  more: string[];
}

const PEER_STOP_PREFIX_RE = /^(Стоп-кран|Блокер|Пауза цепочки|Ошибка ревью|Проверка не прошла|Ревью не пройдено)\s*[.:]\s*/iu;
const PEER_DONE_PREFIX_RE = /^(Итог ревью|Итог задачи|Ревью чистое|Закрытие задачи)\s*[.:]\s*/iu;
const PEER_FOLD_PARAS_CHARS = 260;
const PEER_FOLD_SINGLE_CHARS = 480;
const PEER_SINGLE_LEAD_TARGET = 320;

/**
 * Classifies an incoming peer message into Variant 1 event tone (`job` / `done` / `stop`), optional coloured
 * `.event-title` lead-in, and collapsible `.detail` paragraphs for long messages (T-429, ui/design/peer-chat.md).
 */
export function parseIncomingPeerContent(rawText: string, peer: ChatPeerMeta): IncomingPeerContent {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim();
  let event: IncomingEventKind = 'job';
  let eventTitle: string | null = null;
  let rest = normalized;

  const stopMatch = PEER_STOP_PREFIX_RE.exec(normalized);
  const doneMatch = !stopMatch ? PEER_DONE_PREFIX_RE.exec(normalized) : null;
  if (stopMatch) {
    event = 'stop';
    eventTitle = `${stopMatch[1]}. `;
    rest = normalized.slice(stopMatch[0].length).trimStart();
  } else if (doneMatch) {
    event = 'done';
    eventTitle = `${doneMatch[1]}. `;
    rest = normalized.slice(doneMatch[0].length).trimStart();
  } else if (peer.intent === 'close_task') {
    event = 'done';
    eventTitle = 'Закрытие задачи. ';
  }

  const paras = rest
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (paras.length > 1 && (rest.length > PEER_FOLD_PARAS_CHARS || paras.length >= 3)) {
    return { event, eventTitle, lead: paras[0]!, more: paras.slice(1) };
  }
  if (paras.length === 1 && rest.length > PEER_FOLD_SINGLE_CHARS) {
    const lines = rest.split('\n');
    if (lines.length >= 5) {
      return { event, eventTitle, lead: lines.slice(0, 4).join('\n'), more: [lines.slice(4).join('\n')] };
    }
    const splitAt = rest.lastIndexOf(' ', PEER_SINGLE_LEAD_TARGET);
    const cut = splitAt >= 180 ? splitAt : PEER_SINGLE_LEAD_TARGET;
    const head = rest.slice(0, cut).trimEnd();
    const tail = rest.slice(cut).trimStart();
    if (tail) return { event, eventTitle, lead: `${head}…`, more: [tail] };
  }
  return { event, eventTitle, lead: rest, more: [] };
}

/** Incoming peer message rendered in approved Variant 1 «Блок слева» (T-429, ui/design/peer-chat.md). */
function IncomingPeerMessage({ item, peer }: { item: ChatUserItem; peer: ChatPeerMeta }) {
  const { agent, openSession } = useChatEnv();
  const detailId = useId();
  const [expanded, setExpanded] = useState(false);
  const parsed = useMemo(() => parseIncomingPeerContent(item.text, peer), [item.text, peer]);
  const who = agentWho(agent);
  const modeLabel =
    peer.intent === 'close_task'
      ? 'закрытие задачи'
      : peer.wake_on_finish
        ? 'ждёт итог'
        : 'без ответа';
  const tooltip = [
    `Отправитель: ${peer.from_label}`,
    `Сессия: ${peer.from_session}`,
    peer.from_repo ? `Проект: ${peer.from_repo}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const ariaLabel = peer.intent === 'close_task' ? `Команда закрытия от ${peer.from_label}` : `Сообщение от ${peer.from_label}`;

  return (
    <div className={`cu peer${item.queued ? ' queued' : ''}`}>
      <article className="incoming block" data-event={parsed.event} data-peer-intent={peer.intent} aria-label={ariaLabel}>
        <header className="meta" title={tooltip}>
          <IcChat size={16} />
          <div className="info">
            <span className="who">От {peer.from_label}</span>
            {peer.from_repo && <span className="repo">{peer.from_repo}</span>}
            <span className="mode">{modeLabel}</span>
          </div>
          <button
            type="button"
            className="open"
            aria-label={`Открыть чат (${peer.from_label})`}
            title={`Открыть ${peer.from_label}`}
            onClick={() => openSession?.(peer.from_session, peer.from_task)}
          >
            <span>
              Открыть<span className="word"> чат</span>
            </span>
            <IcArrowRight size={16} />
          </button>
        </header>
        <div className="copy">
          <p>
            {parsed.eventTitle && <span className="event-title">{parsed.eventTitle}</span>}
            {parsed.lead}
          </p>
          {parsed.more.length > 0 && (
            <>
              <div className="detail" id={detailId} hidden={!expanded}>
                {parsed.more.map((paragraph, idx) => (
                  <p key={idx}>{paragraph}</p>
                ))}
              </div>
              <button
                type="button"
                className="fold"
                aria-expanded={expanded}
                aria-controls={detailId}
                onClick={() => setExpanded((v) => !v)}
              >
                <span>{expanded ? 'Свернуть' : 'Показать всё'}</span>
                <IcChevronDown size={14} />
              </button>
            </>
          )}
        </div>
      </article>
      {!!item.queued && (
        <div className="cu-note">ждёт в очереди — {who} прочтёт после текущего шага</div>
      )}
    </div>
  );
}

export const UserMessage = memo(function UserMessage({ item, task = false }: { item: ChatUserItem; task?: boolean }) {
  const { actions, agent } = useChatEnv();
  const count = !task && item.images && item.images > 0 ? item.images : 0;
  const urls = useMemo(
    () => (count > 0 ? Array.from({ length: count }, (_, i) => actions.userImageUrl(item.id, i)) : []),
    [actions, item.id, count],
  );
  const { resolved, onBroken } = useMessageImages(urls);
  // an agent's conversation: what the person sees as «user» there is Claude's task for the agent
  if (task)
    return (
      <div className="cu task">
        <span className="cu-task-k">Задание агенту</span>
        <Bubble text={item.text} />
      </div>
    );
  // server-verified message sent by another QED chat or task session (T-429): clearly distinguished from the human user
  if (item.peer) return <IncomingPeerMessage item={item} peer={item.peer} />;
  const fallbackPics = !!item.images && !resolved.showGrid;
  const picsNote = fallbackPics && !!item.text;
  const hasFiles = !!item.files?.length;
  const who = agentWho(agent);
  return (
    <div className={`cu${item.queued ? ' queued' : ''}`}>
      {resolved.showGrid && <MessagePictures itemKey={item.id} urls={urls} resolved={resolved} onBroken={onBroken} />}
      {hasFiles && <ChatFiles files={item.files!} itemId={item.id} className="cu-files" />}
      {item.command ? (
        <div className="cu-cmd">{item.text}</div>
      ) : item.text ? (
        <Bubble text={item.text} />
      ) : !item.images && !hasFiles ? (
        <Bubble text={item.text} />
      ) : fallbackPics ? (
        <PicturesBubble n={item.images!} />
      ) : null}
      {(picsNote || !!item.queued) && (
        <div className="cu-note">
          {picsNote && <Pictures n={item.images!} />}
          {picsNote && item.queued ? ' · ' : ''}
          {item.queued ? `ждёт в очереди — ${who} прочтёт после текущего шага` : ''}
        </div>
      )}
    </div>
  );
});

/** «▣ 2 картинки»: the pictures of a message, shown as a quiet fallback when image thumbnails are unavailable. */
function Pictures({ n }: { n: number }) {
  return (
    <span className="cu-pics">
      <IcImage size={16} />
      {n} {plural(n, ['картинка', 'картинки', 'картинок'])}
    </span>
  );
}

/** A message of pictures only: their number in the block of the person's words. */
function PicturesBubble({ n }: { n: number }) {
  return (
    <div className="cu-bubble only-pics">
      <Pictures n={n} />
    </div>
  );
}

/** A message of this board not in the journal yet: dimmed until its echo; refused — why, and «Повторить» / «Убрать». */
export const LocalBubble = memo(function LocalBubble({ msg }: { msg: LocalMessage }) {
  const { actions, agent, openModelPicker, touch } = useChatEnv();
  const hasFiles = !!msg.files?.length;
  const command = !msg.questionReply && !hasFiles && !msg.pastes?.length && /^\/\S/.test(msg.text.trim());
  const urls = useMemo(() => (msg.pictures?.length ? msg.pictures.map(base64ImageDataUrl) : []), [msg.pictures]);
  const { resolved, onBroken } = useMessageImages(urls);
  const fallbackPics = !!msg.images && !resolved.showGrid;
  const pickAnotherModel = msg.failedCode === 'agy-model-unavailable' && agent === 'antigravity' && !!openModelPicker;
  return (
    <div className={`cu local${msg.failed ? ' failed' : ''}`}>
      {resolved.showGrid && <MessagePictures itemKey={msg.id} urls={urls} resolved={resolved} onBroken={onBroken} />}
      {hasFiles && <ChatFiles files={msg.files!} className="cu-files" />}
      {command ? (
        <div className="cu-cmd">{msg.text.trim()}</div>
      ) : msg.text ? (
        <Bubble text={msg.text} />
      ) : !msg.images && !hasFiles && !msg.pastes?.length ? (
        <Bubble text={msg.text} />
      ) : fallbackPics ? (
        <PicturesBubble n={msg.images!} />
      ) : null}
      {msg.pastes?.length ? <LocalPasteCards pastes={msg.pastes} touch={touch} /> : null}
      {fallbackPics && !!msg.text && (
        <div className="cu-note">
          <Pictures n={msg.images!} />
        </div>
      )}
      {msg.failed && (
        <div className="cu-fail" role="alert">
          <span className="dot8 err" />
          <span className="cu-why">Не отправлено: {msg.failed}</span>
          <button type="button" className="linklike" onClick={() => actions.retry(msg.id)}>
            <IcRetry size={16} />
            Повторить
          </button>
          {pickAnotherModel && (
            <button type="button" className="linklike" onClick={() => openModelPicker()}>
              Выбрать другую модель
            </button>
          )}
          <button type="button" className="linklike dim" onClick={() => actions.discard(msg.id)}>
            <IcClose size={16} />
            Убрать
          </button>
        </div>
      )}
    </div>
  );
});

/**
 * Non-blocking quick-answer choices under Codex's `request_user_input_async` message (Variant Б «Подсветка», T-353).
 * Subscribes to `QuickAnswersContext` only when an item carries `questions` so ordinary text blocks never re-render.
 */
function QuickQuestions({ item, inAgent }: { item: ChatTextItem; inAgent: boolean }) {
  const { actions, refs } = useChatEnv();
  const states = useQuickAnswers();
  const questions = item.questions;
  if (!questions?.length) return null;
  const inlineFirst = !!questions[0]?.inlineTitle;
  return (
    <div className={`cq-quick-list${item.text ? ' after-text' : ''}${item.text && inlineFirst ? ' inline-first' : ''}`}>
      {questions.map((q) => {
        const key = quickQuestionKey(item.id, q.index);
        const st = states.get(key) ?? { status: 'stale' as const };
        const effective = inAgent && st.status === 'active' ? ({ status: 'stale' as const }) : st;
        const active = effective.status === 'active';
        const pickedAnswer = effective.status === 'answered' || effective.status === 'sending' ? effective.answer : null;
        const opts = q.options ?? [];
        const pickedIdx = pickedAnswer !== null ? opts.findIndex((opt) => isPickedOption(opt, pickedAnswer)) : -1;
        return (
          <div key={q.index} className="cq-quick-item">
            {!q.inlineTitle && <ChatMarkdown text={q.title} refs={refs} />}
            {opts.length > 0 && (
              <div className="cq-quick" role="group" aria-label={q.title}>
                {opts.map((opt, oi) => {
                  const picked = oi === pickedIdx;
                  const sending = picked && effective.status === 'sending';
                  return (
                    <button
                      key={`${oi}:${opt}`}
                      type="button"
                      className="cq-choice"
                      disabled={!active}
                      data-picked={picked ? '' : undefined}
                      data-sending={sending ? '' : undefined}
                      aria-busy={sending || undefined}
                      title={active ? 'Ответить одним нажатием' : undefined}
                      onClick={
                        active
                          ? () => {
                              void actions.replyQuestion({
                                itemId: item.id,
                                index: q.index,
                                question: q.title,
                                answer: opt,
                              });
                            }
                          : undefined
                      }
                    >
                      {picked && (
                        <span className="cq-choice-lead" aria-hidden="true">
                          {sending ? <IcSpinner size={14} className="spin" /> : <IcCheck size={16} />}
                        </span>
                      )}
                      <span className="cq-choice-text">
                        <span className="cq-choice-label">{opt}</span>
                      </span>
                      {!picked && (
                        <span className="cq-choice-tail" aria-hidden="true">
                          <IcEnter size={16} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Claude's text; optional Codex async quick questions (T-353) and files it names on disk (T-206) under it. */
export const TextBlock = memo(function TextBlock({ item, inAgent = false }: { item: ChatTextItem; inAgent?: boolean }) {
  const { refs } = useChatEnv();
  const hasQuestions = !!item.questions?.length;
  if (!hasQuestions && !item.files?.length) return <ChatMarkdown text={item.text} refs={refs} />;
  return (
    <>
      {item.text && <ChatMarkdown text={item.text} refs={refs} />}
      {hasQuestions && <QuickQuestions item={item} inAgent={inAgent} />}
      {item.files?.length ? <ChatFiles files={item.files} itemId={item.id} /> : null}
    </>
  );
});

/** A line between messages: compaction and a new conversation as a divider, a stop as a quiet line, an error as a block. */
export const NoteLine = memo(function NoteLine({ item }: { item: ChatNoteItem }) {
  switch (item.note) {
    case 'compact':
    case 'clear':
      return (
        <div className="cn divider" role="separator">
          <span>{item.text}</span>
        </div>
      );
    case 'error':
      return (
        <div className="cn error" role="alert">
          <IcWarning size={16} />
          <span>{item.text}</span>
        </div>
      );
    case 'command':
      return <pre className="cn command">{item.text}</pre>;
    case 'interrupted':
    case 'info':
      return (
        <div className="cn quiet">
          <IcInfo size={16} />
          <span>{item.text}</span>
        </div>
      );
  }
});

export function showsWork(st: SessionInfo['state'], writing: boolean, quietStart: boolean): boolean {
  return writing || st === 'running' || (st === 'starting' && !quietStart) || st === 'background';
}

/**
 * The end of the feed while Claude works: a turning ring, «Claude работает» (or «пишет» while its text grows), the time
 * of the turn; waiting for its background work — two dots and what it waits for («ждёт фоновую команду»). Nothing while it waits for the person: the field says enough.
 */
/**
 * The end of the feed: what Claude is at. `quietStart` — Claude Code starts and the person waits for no answer (T-205):
 * the chat looks ready and the field takes words while Claude Code comes up in the background.
 */
export function WorkingLine({ session, writing, quietStart = false }: { session: SessionInfo; writing: boolean; quietStart?: boolean }) {
  const st = session.state;
  const show = showsWork(st, writing, quietStart);
  const now = useNow(show);
  // the line keeps its place while nothing runs: the feed held at its bottom would jump 40 px at each turn's start and end
  if (!show) return <div className="cw idle" aria-hidden="true" />;
  // a session of another agent (T-229, T-249) names it: «Codex пишет», «Antigravity запускается», «Codex работает»
  const kind = agentOf(session);
  const word =
    st === 'background'
      ? sessionStateLabel(session)
      : writing
        ? `${agentWho(kind)} пишет`
        : st === 'starting'
          ? `${agentProgram(kind)} запускается`
          : agentRunningLabel(kind);
  return (
    <div className="cw">
      <span className="cw-ic">{st === 'background' ? <IcStateBackground className="st-ok" /> : <IcSpinner size={14} className="spin" />}</span>
      <span className="cw-word">{word[0].toUpperCase() + word.slice(1)}</span>
      {st !== 'starting' && <span className="cw-time">{duration(since(session.updated, now))}</span>}
    </div>
  );
}

/** The top of the conversation: whose it is and since when — the chat has no header of its own (the tab names it). */
export function StartMarker({ session, title }: { session: SessionInfo; title?: string }) {
  const who = session.task ? taskRef(session.task, title, 64) : session.chat_title ? `${CHAT_LABEL} «${session.chat_title}»` : `${CHAT_LABEL} без задачи`;
  return (
    <div className="cs">
      <div className="cs-who">{who}</div>
      <div className="cs-when">начало разговора · {clock(session.started)}</div>
    </div>
  );
}
