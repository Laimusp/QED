import mark from '../../icon/qed.svg?inline';

/** Bundled with the UI so the sign also survives a lost connection. Keep one accessible name at any width. */
export function Brand() {
  return (
    <span className="brand">
      <img src={mark} alt="QED" draggable={false} />
      <span aria-hidden="true">QED</span>
    </span>
  );
}
