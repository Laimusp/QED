/**
 * The menu of the model chip of a session on Antigravity (T-251, T-303, ui/design/antigravity-models.md): «Модель ›» —
 * Antigravity profiles, agy's own list (GET /api/agy/models) as families («Gemini», «Claude и GPT») with «Как решит
 * Antigravity», then a group per QED provider; «Глубина размышлений ›» — the levels of the model the session runs on;
 * «Сжать разговор» (`/compact`, agy's own command); «Откатить разговор». A choice goes to POST /api/sessions/:id/agy
 * and agy takes it from the next turn (ACP `authenticate` + `session/set_config_option`) — nothing restarts, so every
 * row (including switching between Google and QED providers) is open at any time, while agy works too.
 */
import { useEffect, useState } from 'react';
import { profileAgent, profileLayoutSwitch, profilePromptMode, profileSendMode, type AgyEffort, type AgyModel, type AgyModelsResponse, type ModelProfile, type SessionAgyRequest } from '@shared/api';
import { AGY_EFFORT_LABEL } from '@shared/labels';
import type { ChatModel } from '../../chat/types';
import { IcArrowLeft, IcCheck, IcChevronRight } from '../../icons2';
import {
  AGY_EFFORT_UNSET_LABEL,
  AGY_MODEL_UNSET_LABEL,
  agyEffortLacking,
  agyEffortShown,
  agyLevelIn,
  agyLevels,
  agyModelGroupsOf,
  agyModelName,
  agyModelOf,
  agyModelsProblem,
  agyProviderGroups,
} from '../../lib/agy';
import { loadProfiles } from '../../profiles';
import { loadAgyModels, noAnswerStyle } from '../../settings';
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
 * What the session's turns run on: the family chosen for it (`SessionInfo.agy_model`), else the model its conversation
 * reports (`ChatModel.model`, a whole id of agy — `gemini-4-neon-high`); null — neither known.
 */
export function agyRuns(model: ChatModel): string | null {
  return model.session.agy_model ?? model.model ?? null;
}

/** What the chip of an Antigravity session names: its active Antigravity profile, else the model's name; '' — nothing known. */
export function agyChipName(model: ChatModel, models: readonly AgyModel[], profiles?: readonly ModelProfile[]): string {
  const pid = model.session.profile;
  if (pid) {
    const p = profiles?.find((x) => x.id === pid && profileAgent(x) === 'antigravity');
    if (p) return p.name;
  }
  const value = agyRuns(model);
  return value ? agyModelName(value, models, model.session.agy_provider ?? null) : '';
}

/** «Модель ›» of the menu: Antigravity profiles (T-283), «Как решит Antigravity», agy's quota groups, then QED providers (T-303). */
export function AgyModelPage({
  model,
  list,
  listError,
  profiles,
  onBack,
  onClose,
  onPick,
}: {
  model: ChatModel;
  list: AgyModelsResponse | null;
  listError: string | null;
  profiles?: readonly ModelProfile[];
  onBack: () => void;
  onClose: () => void;
  onPick: (c: SessionAgyRequest, same: boolean) => void;
}) {
  const models = list?.models ?? [];
  const activeProfile = model.session.profile ?? null;
  const chosen = model.session.agy_model ?? null;
  const provider = model.session.agy_provider ?? null;
  const problem = listError ?? agyModelsProblem(list);
  const agyProfs = (profiles ?? []).filter((p) => profileAgent(p) === 'antigravity');
  const groups = agyProviderGroups(models);
  // the chosen model is gone from the list: it stays the current row, by its value
  const gone = !activeProfile && !!chosen && models.length > 0 && !agyModelOf(chosen, models, provider);
  const own = !provider ? agyModelOf(chosen, models, null) : undefined;
  const def = list?.default ? `${agyModelName(list.default.model, models)} · ${AGY_EFFORT_LABEL[list.default.effort]}` : undefined;
  const profileSub = (p: ModelProfile) => {
    const mName = agyModelName(p.model, models, p.provider ?? null);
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
    <div className="menu cmp-menu" role="menu" aria-label="Модель Antigravity">
      <button type="button" className="item cm-back" onClick={onBack}>
        <IcArrowLeft size={16} />
        <span className="main">
          <span>Модель</span>
        </span>
      </button>
      <div className="cm-scroll">
        {!list && !listError && <div className="cm-note">Спрашиваю список у Antigravity…</div>}
        {problem && <div className="cm-note err">{problem}</div>}
        {agyProfs.length > 0 && (
          <>
            <div className="menu-label">Профили</div>
            {agyProfs.map((p) => (
              <Pick
                key={`p:${p.id}`}
                label={p.name}
                sub={profileSub(p)}
                current={activeProfile === p.id}
                onPick={() => onPick({ profile: p.id }, activeProfile === p.id)}
              />
            ))}
            <div className="sep cm-own-sep" />
          </>
        )}
        <Pick
          label={AGY_MODEL_UNSET_LABEL}
          sub={def}
          current={!activeProfile && !chosen && !provider}
          onPick={() => onPick({ model: null, provider: null }, !activeProfile && !chosen && !provider)}
        />
        {gone && <Pick label={chosen} sub={provider ? 'нет среди моделей провайдеров' : 'нет в списке Antigravity'} current disabled onPick={onClose} />}
        {agyModelGroupsOf(models).flatMap((g) => [
          ...(g.name
            ? [
                <div key={`g:${g.name}`} className="menu-label">
                  {g.name}
                </div>,
              ]
            : []),
          ...g.models.map((m) => (
            <Pick
              key={m.id}
              label={m.name}
              current={!activeProfile && !provider && own?.id === m.id}
              onPick={() => onPick({ model: m.id, provider: null }, !activeProfile && !provider && own?.id === m.id)}
            />
          )),
        ])}
        {groups.flatMap((g) => [
          <div key={`gp:${g.id}`} className="menu-label">
            {g.name}
          </div>,
          ...g.models.map((m) => (
            <Pick
              key={`${g.id} ${m.id}`}
              label={m.name}
              current={!activeProfile && provider === g.id && chosen === m.id}
              onPick={() => onPick({ model: m.id, provider: g.id }, !activeProfile && provider === g.id && chosen === m.id)}
            />
          )),
        ])}
      </div>
    </div>
  );
}

export function AgyMenu({ model, onClose, onRewind, initialPage = 'main' }: { model: ChatModel; onClose: () => void; onRewind: (() => void) | null; initialPage?: Page }) {
  const { actions, phone, touch } = useChatEnv();
  // the style of answers in the menu — on a phone, as Claude Code's (on the PC its buttons stand over the chat)
  const styles = useStore((st) => phone && !!st.settings && !noAnswerStyle(st.settings));
  const list = useStore((s) => s.agyModels);
  const listError = useStore((s) => s.agyModelsError);
  const profiles = useStore((s) => s.profiles)?.profiles;
  const [page, setPage] = useState<Page>(initialPage);
  useEffect(() => {
    setPage(initialPage);
  }, [initialPage]);
  // the list lives in the store (the settings read it too); asked on each open — a login may have changed it
  useEffect(() => {
    void loadAgyModels();
    void loadProfiles();
  }, []);
  const models = list?.models ?? [];
  const s = model.session;
  const activeProf = s.profile ? profiles?.find((p) => p.id === s.profile && profileAgent(p) === 'antigravity') : undefined;
  const provider = s.agy_provider ?? null;
  /** what its turns run on, for the levels: the chosen family/model, else what the conversation reports */
  const runs = agyRuns(model);
  const levels = agyLevels(runs, models, list?.default, provider);
  const wanted: AgyEffort | null = s.agy_effort ?? null;
  // nothing chosen: the level the conversation reports (a whole id of agy), else the model's own
  const reported = provider ? null : agyLevelIn(model.model, models);
  const effort = agyEffortShown(wanted, levels);
  const change = (c: SessionAgyRequest, same: boolean) => {
    onClose();
    if (!same) void actions.agy(c);
  };

  if (page === 'model') return <AgyModelPage model={model} list={list} listError={listError} profiles={profiles} onBack={() => setPage('main')} onClose={onClose} onPick={change} />;

  if (page === 'effort') {
    const lacking = agyEffortLacking(wanted, levels);
    const own = reported ?? levels.fallback;
    return (
      <div className="menu cmp-menu" role="menu" aria-label="Глубина размышлений Antigravity">
        <button type="button" className="item cm-back" onClick={() => setPage('main')}>
          <IcArrowLeft size={16} />
          <span className="main">
            <span>Глубина размышлений</span>
          </span>
        </button>
        <div className="cm-scroll">
          {lacking && wanted && (
            <div className="cm-note">
              У этой модели нет глубины «{AGY_EFFORT_LABEL[wanted]}» — {effort ? `Antigravity возьмёт «${AGY_EFFORT_LABEL[effort]}»` : 'Antigravity выберет сам'}
            </div>
          )}
          <Pick label={AGY_EFFORT_UNSET_LABEL} sub={own ? AGY_EFFORT_LABEL[own] : undefined} current={!wanted} onPick={() => change({ effort: null }, !wanted)} />
          {levels.levels.map((l) => (
            <Pick key={l} label={cap(AGY_EFFORT_LABEL[l])} current={wanted === l} onPick={() => change({ effort: l }, wanted === l)} />
          ))}
        </div>
      </div>
    );
  }

  const name = activeProf ? activeProf.name : runs ? agyModelName(runs, models, provider) : AGY_MODEL_UNSET_LABEL.toLowerCase();
  const own = reported ?? levels.fallback;
  const depth = levels.noEffort
    ? 'у этой модели её нет'
    : wanted && effort
      ? AGY_EFFORT_LABEL[effort]
      : `${AGY_EFFORT_UNSET_LABEL.toLowerCase()}${own ? ` · ${AGY_EFFORT_LABEL[own]}` : ''}`;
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
      {/* agy's own command, typed as text: it retells the conversation and goes on from the retelling */}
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
          <span className="sub">Antigravity перескажет его коротко и продолжит с пересказа</span>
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
