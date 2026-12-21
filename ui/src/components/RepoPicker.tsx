import { useState } from 'react';
import { openRepo, pickRepo } from '../actions';
import { IcChevronRight, IcFolder, IcFolderOpen } from '../icons2';
import { isDevice, useAccess } from '../remote/access';
import { useStore } from '../store';
import { Brand } from './Brand';
import { PastePath, basename } from './Header';

/**
 * Screen without a repo: one primary action (OS folder dialog), recent folders below, a pasted path as the fallback.
 * On another device (phone, Mac) there is no dialog: it would open on the PC's screen — recent folders and a path only.
 */
export function RepoPicker() {
  const device = useAccess((a) => isDevice(a));
  const recent = useStore((s) => s.recent);
  const conn = useStore((s) => s.conn);
  const [busy, setBusy] = useState<string | null>(null);
  const [paste, setPaste] = useState(false);
  const [needsInit, setNeedsInit] = useState<string | null>(null);

  const pick = async () => {
    if (busy) return;
    setBusy('pick');
    await pickRepo();
    setBusy(null);
  };
  const open = async (path: string, init: boolean) => {
    if (busy) return;
    setBusy(path);
    const r = await openRepo(path, init);
    setBusy(null);
    setNeedsInit(r === 'needs-init' ? path : null);
  };

  return (
    <div className="picker">
      <div className="box">
        <Brand />
        <h1>{device ? 'Выбери проект' : 'Открой папку проекта'}</h1>
        <div className="lead">
          {device ? 'Папки — на ПК: выбери из недавних или вставь путь.' : 'Она подключится к QED: внутри появится папка .qed/ с задачами и записями решений.'}
        </div>
        {!device && (
          <button className="btn primary big" disabled={!!busy} onClick={() => void pick()}>
            <IcFolderOpen /> {busy === 'pick' ? 'открываю…' : 'Открыть папку…'}
          </button>
        )}
        {recent.length > 0 && (
          <div className="recent">
            <div className="section-label">Недавние</div>
            <div className="rows">
              {recent.map((r) => (
                <button key={r} className="rowbtn" onClick={() => void open(r, true)} disabled={!!busy} title={r}>
                  <IcFolder />
                  <span className="main">
                    <span className="t">{basename(r)}</span>
                    <span className="sub">
                      <span className="mono">{r}</span>
                    </span>
                  </span>
                  <IcChevronRight size={16} />
                </button>
              ))}
            </div>
          </div>
        )}
        {needsInit && (
          <div className="init">
            <span className="dim">в {basename(needsInit)} ещё нет .qed/</span>
            <button className="btn sm primary" disabled={!!busy} onClick={() => void open(needsInit, true)}>
              Подключить папку к QED
            </button>
          </div>
        )}
        {paste || device ? (
          <PastePath />
        ) : (
          <button className="linklike dim" onClick={() => setPaste(true)}>
            диалог не открылся? вставить путь
          </button>
        )}
        {conn !== 'open' && <div className="hint" style={{ color: 'var(--warn)' }}>сервер недоступен, переподключение…</div>}
      </div>
    </div>
  );
}
