import mark from '../../icon/qed.svg?inline';
import { useWinterActive } from '../lib/winter';
import { WinterCap } from './Winter';

/** Bundled with the UI so the sign also survives a lost connection. Keep one accessible name at any width. */
export function Brand() {
  const hat = useWinterActive('hat');
  return (
    <span className="brand">
      <img src={mark} alt="QED" draggable={false} />
      <span aria-hidden="true">
        QE
        <span className="wn-letter">
          D
          <span className="wn-origin">{hat && <WinterCap />}</span>
        </span>
      </span>
      <i className="wn-icon" aria-hidden="true">
        {hat && <WinterCap />}
      </i>
    </span>
  );
}
