import { Component, StrictMode, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { boot } from './boot';
import { Brand } from './components/Brand';
import { WinterRuntime } from './components/Winter';
import { AccessGate } from './remote/Gate';
import { RemoteOverlay } from './remote/Overlay';
import { startRemote } from './remote/start';
import './styles/tokens.css';
import './styles/app.css';
import './styles/settings.css';
import './styles/voice-local.css';
import './styles/chat.css';
import './styles/stats.css';
import './styles/winter.css';

const errors: string[] = [];
(window as unknown as { __qedErrors: string[] }).__qedErrors = errors;
window.addEventListener('error', (e) => errors.push(`${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => errors.push(`unhandled: ${String((e.reason as Error)?.message ?? e.reason)}`));

/** A render crash shows one line instead of a blank page (and keeps the stack in window.__qedErrors). */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    errors.push(`${error.message}\n${error.stack ?? ''}\n${info.componentStack ?? ''}`);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="picker">
          <div className="box">
            <Brand />
            <div style={{ color: 'var(--err)' }}>Интерфейс упал: {this.state.error.message}</div>
            <div className="hint">
              Перезагрузи страницу (F5). Детали — в консоли браузера.{' '}
              <button className="btn sm" onClick={() => location.reload()}>
                перезагрузить
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// GET /api/me first (T-034): a device without access gets the pairing screen and no connection at all; the board starts
// (boot) once the page may show it — the PC board waits for the answer 1.5 s at most (remote/start.ts, remote/access.ts)
startRemote(boot);
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <WinterRuntime />
      <AccessGate>
        <App />
        <RemoteOverlay />
      </AccessGate>
    </ErrorBoundary>
  </StrictMode>,
);
