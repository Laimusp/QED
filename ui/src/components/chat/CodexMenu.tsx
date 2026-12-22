/**
 * The menu of the model chip of a session on Codex (T-229, ui/design/codex.md): «Модель ›» — Codex's own list (GET
 * /api/codex/models) with «Как решит Codex», then the models of QED's providers Codex can reach, a group per provider
 * (T-231); «Глубина размышлений ›» — the levels of the model the session runs on; «Сжать разговор» (`/compact` as text:
 * the server makes it Codex's compaction); «Откатить разговор». A choice goes to POST /api/sessions/:id/codex and Codex
 * takes it from the next turn — nothing restarts, so the rows are open at any time, while Codex works too. A model of
 * another provider than the conversation's is taken only before its first message (a new conversation on it): Codex
 * keeps a conversation on its provider — later those rows are greyed out with the way out. Claude Code's profiles are
 * not offered: they are launches of Claude Code.
 */
import { useEffect, useState } from 'react';
import { profileAgent, profileLayoutSwitch, profilePromptMode, profileSendMode, type CodexEffort, type CodexModel, type CodexModelsResponse, type ModelProfile, type SessionCodexRequest } from '@shared/api';
import { CODEX_EFFORT_LABEL } from '@shared/labels';
import type { ChatModel } from '../../chat/types';
import { IcArrowLeft, IcCheck, IcChevronRight } from '../../icons2';
import { CODEX_EFFORT_UNSET_LABEL, CODEX_MODEL_UNSET_LABEL, codexEffortLacking, codexEffortShown, codexLevels, codexModelName, codexModelOf, codexModelsProblem, codexProviderGroups } from '../../lib/codex';
import { loadProfiles } from '../../profiles';
import { loadCodexModels, noAnswerStyle } from '../../settings';
import { StyleSwitch } from './StyleSwitch';
import { useStore } from '../../store';
import { useChatEnv } from './env';
import { rewindMenuHint } from './rewind';

type Page = 'main' | 'model' | 'effort';

/** A label of labels.ts at the start of a row: «высокая» → «Высокая». */
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** One row of a list: the name, its line under it, the check of the current one. */
function Pick({ label, sub, current, disabled = false, onPick }: { label: string; sub?: string; current: boolean; disabled?: boolean; onPick: () => void }) {
  return (
    <button type="button" role="menuitem" className={`item cm-pick${current ? ' current' : ''}`} disabled={disabled} onClick={onPick}>
      <span className="main">
        <span>{label}</span>
        {sub && <span className="sub">{sub}</span>}
      </span>
      {current && <IcCheck size={16} className="check" />}
    </button>
  );
}

/**
 * What the chip of a Codex session names: its active Codex profile, else the model chosen for it
 * (`SessionInfo.codex_model`), else the one its conversation runs on (`ChatModel.model`, from Codex's thread); '' — neither known.
 */
export function codexChipName(model: ChatModel, models: readonly CodexModel[], profiles?: readonly ModelProfile[]): string {
  const pid = model.session.profile;
  if (pid) {
    const p = profiles?.find((x) => x.id === pid && profileAgent(x) === 'codex');
    if (p) return p.name;
  }
  const value = model.session.codex_model ?? model.model;
  return value ? codexModelName(value, models, model.session.codex_provider ?? null) : '';
}

/**
 * «Модель ›» of the menu: Codex profiles (T-283), «Как решит Codex» and Codex's own list, then a group per QED
 * provider (T-231). The conversation has a word — Codex keeps it on its provider: the rows of another provider are
 * greyed out, «в новом разговоре», with the way out above them.
 */
export function CodexModelPage({
  model,
  list,
  listError,
  profiles,
  onBack,
  onClose,
  onPick,
}: {
  model: ChatModel;
  list: CodexModelsResponse | null;
  listError: string | null;
  profiles?: readonly ModelProfile[];
  onBack: () => void;
  onClose: () => void;
  onPick: (c: SessionCodexRequest, same: boolean) => void;
}) {
  const models = list?.models ?? [];
  const s = model.session;
  const activeProfile = s.profile ?? null;
  const chosen = s.codex_model ?? null;
  const provider = s.codex_provider ?? null;
  const problem = listError ?? codexModelsProblem(list);
  const codexProfs = (profiles ?? []).filter((p) => profileAgent(p) === 'codex');
  // the chosen model is gone from the list: it stays the current row, by its value
  const gone = !activeProfile && !!chosen && models.length > 0 && !codexModelOf(chosen, models, provider);
  // the conversation has a word: Codex keeps it on its provider — another provider's models wait for a new one
  const begun = model.items.length > 0 || model.local.length > 0;
  const fixed = (p: string | null) => begun && p !== provider;
  const own = models.filter((m) => !m.provider);
  const groups = codexProviderGroups(models);
  const NEW_ONLY = 'в новом разговоре';
  const profileSub = (p: ModelProfile) => {
    if (fixed(p.provider ?? null)) return NEW_ONLY;
    const mName = codexModelName(p.model, models, p.provider ?? null);
    const pName = p.provider ? groups.find((g) => g.id === p.provider)?.name : null;
    const parts = [mName, ...(pName ? [pName] : [])];
    if (p.prompt.trim()) {
      const mode = profilePromptMode(p);
      if (mode === 'chat') parts.push('инструкции в чат');
      else if (mode === 'both') parts.push('в фоне и в чат');
    }
    if (profileLayoutSwitch(p)) parts.push('смена раскладки');
    if (profileSendMode(p) === 'file') parts.push('через файл');
    return parts.join(' · ');
  };
  return (
    <div className="menu cmp-menu" role="menu" aria-label="Модель Codex">
      <button type="button" className="item cm-back" onClick={onBack}>
        <IcArrowLeft size={16} />
        <span className="main">
          <span>Модель</span>
        </span>
      </button>
      <div className="cm-scroll">
        {!list && !listError && <div className="cm-note">Спрашиваю список у Codex…</div>}
        {problem && <div className="cm-note err">{problem}</div>}
        {begun && (groups.length > 0 || codexProfs.some((p) => p.provider)) && (
          <div className="cm-note">Модель другого провайдера — только в новом разговоре: Codex не меняет провайдера начатого. Открой новый чат или начни разговор заново.</div>
        )}
        {codexProfs.length > 0 && (
          <>
            <div className="menu-label">Профили</div>
            {codexProfs.map((p) => (
              <Pick
                key={`p:${p.id}`}
                label={p.name}
                sub={profileSub(p)}
                current={activeProfile === p.id}
                disabled={fixed(p.provider ?? null)}
                onPick={() => onPick({ profile: p.id }, activeProfile === p.id)}
              />
            ))}
            <div className="sep cm-own-sep" />
          </>
        )}
        <Pick label={CODEX_MODEL_UNSET_LABEL} sub={fixed(null) ? NEW_ONLY : undefined} current={!activeProfile && !chosen} disabled={fixed(null)} onPick={() => onPick({ model: null }, !activeProfile && !chosen)} />
        {gone && <Pick label={chosen} sub={provider ? 'нет среди моделей провайдеров' : 'нет в списке Codex'} current disabled onPick={onClose} />}
        {own.map((m) => (
          <Pick
            key={m.value}
            label={m.name}
            sub={fixed(null) ? NEW_ONLY : undefined}
            current={!activeProfile && !provider && chosen === m.value}
            disabled={fixed(null)}
            onPick={() => onPick({ model: m.value, provider: null }, !activeProfile && !provider && chosen === m.value)}
          />
        ))}
        {groups.flatMap((g) => [
          <div key={`g:${g.id}`} className="menu-label">
            {g.name}
          </div>,
          ...g.models.map((m) => (
            <Pick
              key={`${g.id} ${m.value}`}
              label={m.name}
              sub={fixed(g.id) ? NEW_ONLY : undefined}
              current={!activeProfile && provider === g.id && chosen === m.value}
              disabled={fixed(g.id)}
              onPick={() => onPick({ model: m.value, provider: g.id }, !activeProfile && provider === g.id && chosen === m.value)}
            />
          )),
        ])}
      </div>
    </div>
  );
}

export function CodexMenu({ model, onClose, onRewind }: { model: ChatModel; onClose: () => void; onRewind: (() => void) | null }) {
  const { actions, phone, touch } = useChatEnv();
  // the style of answers in the menu — on a phone, as Claude Code's (on the PC its buttons stand over the chat)
  const styles = useStore((st) => phone && !!st.settings && !noAnswerStyle(st.settings));
  const list = useStore((s) => s.codexModels);
  const listError = useStore((s) => s.codexModelsError);
  const profiles = useStore((s) => s.profiles)?.profiles;
  const [page, setPage] = useState<Page>('main');
  // the list lives in the store (the settings read it too); asked on each open — a login may have changed it
  useEffect(() => {
    void loadCodexModels();
    void loadProfiles();
  }, []);
  const models = list?.models ?? [];
  const s = model.session;
  const activeProf = s.profile ? profiles?.find((p) => p.id === s.profile && profileAgent(p) === 'codex') : undefined;
  /** the model chosen for the session; null — Codex's own */
  const chosen = s.codex_model ?? null;
  /** the QED provider the conversation runs on (T-231); null — Codex's own */
  const provider = s.codex_provider ?? null;
  /** what its turns run on, for the levels: the chosen one, else what the thread says */
  const runs = chosen ?? model.model ?? null;
  const levels = codexLevels(runs, models, provider);
  const wanted: CodexEffort | null = s.codex_effort ?? null;
  const effort = codexEffortShown(wanted, levels);
  const change = (c: SessionCodexRequest, same: boolean) => {
    onClose();
    if (!same) void actions.codex(c);
  };

  if (page === 'model') return <CodexModelPage model={model} list={list} listError={listError} profiles={profiles} onBack={() => setPage('main')} onClose={onClose} onPick={change} />;

  if (page === 'effort') {
    const lacking = codexEffortLacking(wanted, levels);
    return (
      <div className="menu cmp-menu" role="menu" aria-label="Глубина размышлений Codex">
        <button type="button" className="item cm-back" onClick={() => setPage('main')}>
          <IcArrowLeft size={16} />
          <span className="main">
            <span>Глубина размышлений</span>
          </span>
        </button>
        <div className="cm-scroll">
          {lacking && wanted && (
            <div className="cm-note">
              У этой модели нет глубины «{CODEX_EFFORT_LABEL[wanted]}» — {effort ? `Codex возьмёт «${CODEX_EFFORT_LABEL[effort]}»` : 'Codex выберет сам'}
            </div>
          )}
          <Pick
            label={CODEX_EFFORT_UNSET_LABEL}
            sub={levels.fallback ? CODEX_EFFORT_LABEL[levels.fallback] : undefined}
            current={!wanted}
            onPick={() => change({ effort: null }, !wanted)}
          />
          {levels.levels.map((l) => (
            <Pick key={l} label={cap(CODEX_EFFORT_LABEL[l])} current={wanted === l} onPick={() => change({ effort: l }, wanted === l)} />
          ))}
        </div>
      </div>
    );
  }

  const name = activeProf
    ? activeProf.name
    : chosen
      ? codexModelName(chosen, models, provider)
      : model.model
        ? codexModelName(model.model, models, provider)
        : CODEX_MODEL_UNSET_LABEL.toLowerCase();
  const depth = levels.noEffort
    ? 'у этой модели её нет'
    : wanted && effort
      ? CODEX_EFFORT_LABEL[effort]
      : `${CODEX_EFFORT_UNSET_LABEL.toLowerCase()}${levels.fallback ? ` · ${CODEX_EFFORT_LABEL[levels.fallback]}` : ''}`;
  return (
    <div className="menu cmp-menu" role="menu" aria-label="Модель и разговор">
      <button type="button" role="menuitem" className="item" onClick={() => setPage('model')}>
        <span className="main">
          <span>Модель</span>
          <span className="sub">{name}</span>
        </span>
        <IcChevronRight size={16} />
      </button>
      <button type="button" role="menuitem" className="item" disabled={levels.noEffort} onClick={() => setPage('effort')}>
        <span className="main">
          <span>Глубина размышлений</span>
          <span className="sub">{depth}</span>
        </span>
        <IcChevronRight size={16} />
      </button>
      {styles && (
        <div className="cm-style">
          <span className="cm-style-label">Стиль ответов</span>
          <StyleSwitch session={model.session} onPick={(st) => actions.style(st)} />
        </div>
      )}
      <div className="sep" />
      {/* typed as text, as Claude Code's: the server turns it into Codex's own compaction of the thread */}
      <button
        type="button"
        role="menuitem"
        className="item"
        onClick={() => {
          onClose();
          void actions.send('/compact');
        }}
      >
        <span className="main">
          <span>Сжать разговор</span>
          <span className="sub">Codex перескажет его коротко и продолжит с пересказа</span>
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
