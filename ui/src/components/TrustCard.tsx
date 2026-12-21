/**
 * «Разрешить команды проекта?» over the board (T-185, ui/design/project-trust.md): the commands of the open project's
 * config.yaml QED would run by itself — checks of the merge, the release — and the person has not allowed on this PC.
 * Until «Разрешить» they never run: a merge with checks waits in the queue, a release ends «не выложено». Not modal: it
 * takes no focus from the terminal, and «Разрешить» is never focused by itself — a key meant for Claude Code must not
 * allow a command. «Не сейчас» hides it until the list changes or something starts waiting for it.
 */
import { useState } from 'react';
import type { ProjectCommand } from '@shared/api';
import { ApiError, rest } from '../api';
import { useStore } from '../store';
import '../styles/trust.css';

export const TRUST_KIND_LABEL: Record<ProjectCommand['kind'], string> = {
  merge: 'Проверка слияния',
  release: 'Выкладка',
};

export const TRUST_TITLE = 'Разрешить команды проекта?';
export const TRUST_NOTE = 'QED запустит их на этом ПК при «Готово». Разреши, только если знаешь, что они делают.';
export const TRUST_WAITING = 'Слияние или выкладка ждут разрешения.';

export interface TrustCardViewProps {
  pending: readonly ProjectCommand[];
  waiting: boolean;
  busy?: boolean;
  error?: string | null;
  onAllow?: () => void;
  onLater?: () => void;
}

/** The card itself, by props: the showcase draws it too. */
export function TrustCardView({ pending, waiting, busy = false, error = null, onAllow, onLater }: TrustCardViewProps) {
  return (
    <div className="trust-card" role="region" aria-label="Команды проекта" aria-live="polite">
      <div className="trust-title">{TRUST_TITLE}</div>
      {waiting && <div className="trust-waiting">{TRUST_WAITING}</div>}
      <ul className="trust-list">
        {pending.map((c) => (
          <li key={`${c.kind}\u0000${c.command}`} className="trust-item">
            <span className="trust-kind">{TRUST_KIND_LABEL[c.kind]}</span>
            <code className="trust-cmd">{c.command}</code>
          </li>
        ))}
      </ul>
      <div className="trust-note">{TRUST_NOTE}</div>
      {error && (
        <div className="trust-err" role="alert">
          {error}
        </div>
      )}
      <div className="trust-actions">
        <button type="button" className="btn" disabled={busy} onClick={onLater}>
          Не сейчас
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={onAllow}>
          Разрешить
        </button>
      </div>
    </div>
  );
}

/** The card of the open project: shown while it has commands to allow and the settings window is closed. */
export function TrustCard() {
  const repo = useStore((s) => s.repo);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const [later, setLater] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trust = repo?.trust;
  if (!repo || !trust?.pending.length || settingsOpen) return null;
  // «Не сейчас» holds for this list as it is: a new command, or a merge or a release starting to wait, shows it again
  const key = JSON.stringify([trust.pending, trust.waiting]);
  if (later === key) return null;
  const allow = async () => {
    setBusy(true);
    setError(null);
    try {
      // the server allows only what is still in config.yaml; the next state takes the card away
      await rest.trust({ repo: repo.root, commands: trust.pending });
    } catch (e) {
      setError(`Не разрешено: ${e instanceof ApiError ? e.message : (e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return <TrustCardView pending={trust.pending} waiting={trust.waiting} busy={busy} error={error} onAllow={() => void allow()} onLater={() => setLater(key)} />;
}
