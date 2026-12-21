import type { ReactNode } from 'react';
import { useAccess } from './access';
import { NoLinkScreen, PairScreen } from './PairScreen';

/**
 * What the page shows instead of the board, if anything (main.tsx wraps the board in it): the pairing screen for a
 * device without access, «Нет связи с ПК» for a device page that got no answer. While /api/me is asked, and on the PC,
 * the board itself shows (its own «подключение…» first).
 */
export function AccessGate({ children }: { children: ReactNode }) {
  const phase = useAccess((a) => a.phase);
  if (phase === 'pair') return <PairScreen />;
  if (phase === 'offline') return <NoLinkScreen />;
  return <>{children}</>;
}
