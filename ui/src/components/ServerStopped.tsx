import { Brand } from './Brand';

/**
 * «Сервер QED выключен» (ui/design/app-window.md): the board was switched off from its own settings. It stands instead of the
 * board — not the board with «нет связи, переподключение…» — until the server is started again; then the first `state`
 * brings the board back by itself (store `serverStopped`).
 */
export function ServerStopped() {
  return (
    <div className="picker">
      <div className="box stopped" role="status">
        <Brand />
        <h1>Сервер QED выключен</h1>
        <div className="lead">Запустить снова — значок QED на рабочем столе.</div>
        <div className="hint">Доска вернётся сама, когда сервер запустится.</div>
      </div>
    </div>
  );
}
