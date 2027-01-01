import { describe, expect, it, vi } from 'vitest';
import { PAGE_ZOOM_SNIPPET } from './pagezoom';

/** Run the actual injected script. A page may register its window handler after the viewer. */
function mount() {
  const postMessage = vi.fn();
  const parent = { postMessage };
  const doc = { documentElement: { style: { zoom: '' } }, addEventListener: vi.fn(), querySelector: vi.fn() };
  const log = { error: vi.fn() };
  const listeners = new EventTarget();
  const script = PAGE_ZOOM_SNIPPET.split('<script>')[1].split('</script>')[0];
  const pending: (() => void)[] = [];
  new Function('document', 'parent', 'addEventListener', 'console', 'setTimeout', script)(
    doc,
    parent,
    listeners.addEventListener.bind(listeners),
    log,
    (fn: () => void) => pending.push(fn),
  );
  function fire(name: string, data: object) {
    const event = Object.assign(new Event(name, { cancelable: true }), data);
    listeners.dispatchEvent(event);
    return event;
  }
  const flush = () => pending.splice(0).forEach((fn) => fn());
  return { fire, flush, parent, doc, postMessage, log };
}

describe('isolated HTML page', () => {
  it('respects cancelled Esc and an inner dialog before dispatching navigation', () => {
    const { fire, flush, postMessage, doc } = mount();
    fire('keydown', { code: 'Escape' }).preventDefault();
    doc.querySelector.mockReturnValueOnce({});
    fire('keydown', { code: 'Escape' });
    fire('keydown', { code: 'ArrowLeft', shiftKey: false });
    fire('keydown', { code: 'Escape', isComposing: true });
    flush();
    expect(postMessage).not.toHaveBeenCalled();
    fire('keydown', { code: 'Escape' });
    fire('keydown', { code: 'ArrowLeft', shiftKey: true });
    fire('keydown', { code: 'ArrowRight', shiftKey: true });
    flush();
    expect(postMessage.mock.calls.map(([m]) => m.qedViewer)).toEqual(['escape', 'prev', 'next']);
  });
  it('refreshes only the preview on a physical Ctrl+R and listens only to its parent for zoom', () => {
    const { fire, postMessage, parent, doc } = mount();
    expect(fire('keydown', { code: 'KeyR', key: 'к', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(fire('keydown', { code: 'KeyR', ctrlKey: true, repeat: true }).defaultPrevented).toBe(true);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage.mock.calls[0][0].qedViewer).toBe('reload');
    const data = { qedViewer: 'scale', value: 1 };
    fire('message', { source: {}, data });
    expect(doc.documentElement.style.zoom).toBe('');
    fire('message', { source: parent, data });
    expect(doc.documentElement.style.zoom).toBe('1.1');
    expect(postMessage).toHaveBeenLastCalledWith({ qedViewer: 'zoom', value: 1.1 }, '*');
    fire('message', { source: parent, data: { ...data, value: 0 } });
    expect(doc.documentElement.style.zoom).toBe('');
  });
  it('preserves console.error and bounds messages from errors and rejected promises', () => {
    const { fire, log, postMessage } = mount();
    log.error('A', 'B');
    fire('unhandledrejection', { reason: 'problem' });
    fire('error', { message: 'x'.repeat(2000) });
    expect(postMessage.mock.calls.map(([m]) => m.value)).toEqual(['A B', 'problem', 'x'.repeat(512)]);
  });
});
