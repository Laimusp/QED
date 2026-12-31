/** Local appearance and sound rows («Внешний вид и звук», ui/design/settings.md). */
import type { DockPlace } from '../../lib/dockplace';
import { setBoardOnSwitch, setDockPlace, setGraphVisible, setSound, useStore } from '../../store';
import { Switch } from '../Switch';
import { SettingRow, usePcShown } from './primitives';

/** «Панель терминала» (T-108): the three places, as the segment shows them. */
export const DOCK_PLACE_STEPS: ReadonlyArray<{ value: DockPlace; label: string }> = [
  { value: 'bottom', label: 'Снизу' },
  { value: 'right', label: 'Справа' },
  { value: 'tab', label: 'Только вкладка' },
];

/** «Внешний вид и звук» → где панель терминала: the row itself, without the store (the showcase renders it on local state). */
export function DockPlaceRow({ place, onChange }: { place: DockPlace; onChange: (place: DockPlace) => void }) {
  return (
    <SettingRow label="Панель терминала" rowKey="dockPlace">
      <div className="seg" role="radiogroup" aria-label="Панель терминала">
        {DOCK_PLACE_STEPS.map((p) => (
          <button key={p.value} role="radio" aria-checked={place === p.value} className={place === p.value ? 'on' : ''} onClick={() => onChange(p.value)}>
            {p.label}
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

/** «Внешний вид и звук» → «Открывать доску при смене проекта» (T-127, T-385). */
export function BoardOnSwitchRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Открывать доску при смене проекта" rowKey="boardOnSwitch" on={on} onChange={onChange} />;
}

/** «Внешний вид и звук» → «Звук, когда сессия ждёт» (T-188). */
export function SoundRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Звук, когда сессия ждёт" rowKey="soundWait" on={on} onChange={onChange} />;
}

export function GraphRow({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return <DisplaySwitch label="Вкладка «Граф»" rowKey="graphVisible" on={on} onChange={onChange} />;
}

function DisplaySwitch({ label, rowKey, on, onChange }: { label: string; rowKey?: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <SettingRow label={label} rowKey={rowKey} className="has-switch" onToggle={() => onChange(!on)}>
      <Switch checked={on} label={label} onChange={onChange} />
    </SettingRow>
  );
}

/** «Внешний вид и звук»: layout switches (PC only), Graph tab visibility and wait sound. */
export function ViewSettings() {
  const place = useStore((s) => s.dock.place);
  const boardOnSwitch = useStore((s) => s.boardOnSwitch);
  const graphVisible = useStore((s) => s.graphVisible);
  const sound = useStore((s) => s.sound);
  const pc = usePcShown();
  return (
    <>
      {pc && <DockPlaceRow place={place} onChange={setDockPlace} />}
      {pc && <BoardOnSwitchRow on={boardOnSwitch} onChange={setBoardOnSwitch} />}
      <GraphRow on={graphVisible} onChange={setGraphVisible} />
      <SoundRow on={sound} onChange={setSound} />
    </>
  );
}
