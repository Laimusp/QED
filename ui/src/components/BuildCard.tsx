/**
 * «Перезапусти сервер QED» over the board (T-193, ui/design/server-build.md): the build of QED on disk is newer than the
 * server (`AppState.build`) — a release swapped it, the commands of qed are new at once, the server runs its old code
 * until it is restarted, and what the new commands bring (a reason of the merge queue, a route) it does not know. The
 * restart is on the PC, in the tray: the card says where. Not modal; «Не сейчас» hides it until the build changes again.
 */
import { useState } from 'react';
import { BUILD_STALE_HOW, BUILD_STALE_TEXT, BUILD_STALE_TITLE } from '@shared/labels';
import { useStore } from '../store';
import '../styles/trust.css';

/** The card itself, by props. */
export function BuildCardView({ onLater }: { onLater?: () => void }) {
  return (
    <div className="build-card" role="region" aria-label="Сервер QED" aria-live="polite">
      <div className="build-title">{BUILD_STALE_TITLE}</div>
      <div className="build-note">{BUILD_STALE_TEXT}</div>
      <div className="build-note">{BUILD_STALE_HOW}</div>
      <div className="build-actions">
        <button type="button" className="btn" onClick={onLater}>
          Не сейчас
        </button>
      </div>
    </div>
  );
}

/** Shown while the server is older than its build and the settings window is closed; «Не сейчас» holds for this build. */
export function BuildCard() {
  const build = useStore((s) => s.build);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const [later, setLater] = useState<string | null>(null);
  if (!build?.stale || settingsOpen) return null;
  const key = build.since ?? '';
  if (later === key) return null;
  return <BuildCardView onLater={() => setLater(key)} />;
}
