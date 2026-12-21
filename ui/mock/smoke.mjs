#!/usr/bin/env node
/**
 * Smoke test for a running QED backend (mock or real): REST + WS round-trip per src/shared/api.ts.
 *   node ui/mock/smoke.mjs [port=4242] [task=T-003]
 * Exit 0 when: state received, session spawned, scrollback received, term chunks flow after input, session changes state,
 * the session's chat (T-053) gives a snapshot and shows a message sent from it (`chat-ops` with the person's message).
 */
import WebSocket from 'ws';

const port = process.argv[2] || '4242';
const task = process.argv[3] || 'T-003';
const base = `http://127.0.0.1:${port}`;
const log = (...a) => console.log('[smoke]', ...a);
const seen = { state: false, scrollback: false, term: 0, states: [], chat: false, chatEcho: false };
const CHAT_TEXT = 'привет из чата';
let sid = null;

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
ws.on('error', (e) => {
  log('ws error', e.message);
  process.exit(2);
});
ws.on('message', async (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === 'state') {
    seen.state = true;
    log('state: tasks', m.state.tasks.length, '· sessions', m.state.sessions.map((s) => `${s.task}:${s.state}`).join(',') || '—');
    const r = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task, cols: 100, rows: 30 }) });
    const j = await r.json();
    if (!r.ok) {
      log('spawn failed', r.status, j);
      process.exit(1);
    }
    sid = j.session.session_id;
    log('spawn ->', r.status, j.session.state);
    ws.send(JSON.stringify({ type: 'attach', session: sid }));
    ws.send(JSON.stringify({ type: 'chat-open', session: sid }));
  } else if (m.type === 'chat' && m.snapshot.session === sid) {
    seen.chat = true;
    log('chat: journal', m.snapshot.journal, '· items', m.snapshot.items.length, '· seq', m.snapshot.seq);
    const r = await fetch(`${base}/api/sessions/${sid}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: CHAT_TEXT }) });
    log('chat send ->', r.status);
  } else if (m.type === 'chat-ops' && m.session === sid) {
    if (m.ops.some((o) => o.op === 'put' && o.item.kind === 'user' && o.item.text === CHAT_TEXT)) {
      seen.chatEcho = true;
      log('chat echo, seq', m.seq);
    }
  } else if (m.type === 'term-scrollback' && m.session === sid) {
    seen.scrollback = true;
    log('scrollback bytes', Buffer.from(m.data, 'base64').length);
    ws.send(JSON.stringify({ type: 'input', session: sid, data: 'привет\r' }));
  } else if (m.type === 'term' && m.session === sid) {
    seen.term++;
    if (seen.term <= 3) log('term', JSON.stringify(Buffer.from(m.data, 'base64').toString('utf8')).slice(0, 90));
  } else if (m.type === 'session') {
    if (m.session.session_id === sid) {
      seen.states.push(m.session.state);
      log('session', m.session.state, m.session.last_message ? '· ' + m.session.last_message.slice(0, 50) : '');
    }
  } else if (m.type !== 'task') log('msg', m.type, m.task ?? '', m.message ?? '');
});

setTimeout(async () => {
  const ok = seen.state && seen.scrollback && seen.term > 0 && seen.states.length > 0 && seen.chat && seen.chatEcho;
  if (sid) await fetch(`${base}/api/sessions/${sid}`, { method: 'DELETE' }).catch(() => {});
  log(ok ? 'OK' : 'FAIL', JSON.stringify({ ...seen, term: seen.term }));
  ws.close();
  process.exit(ok ? 0 : 1);
}, 4500);
