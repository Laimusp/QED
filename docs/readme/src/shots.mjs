#!/usr/bin/env node
/**
 * Screens of the board for the README: starts the mock server (ui/mock) and the dev server of the interface on their
 * own ports, takes the screens in headless Chrome and lays them into frames → docs/readme/shot-*.webp.
 *
 *   node docs/readme/src/shots.mjs
 *
 * The live server (4242) is not touched. Needs `npm install` (vite) and Chrome (env CHROME or the usual path).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const outDir = path.resolve(here, '..');
const MOCK = 4600 + Math.floor(Math.random() * 100);
const VITE = MOCK + 800;
const raw = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-shots-'));
const procs = [];

function run(args, env = {}) {
  const p = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: 'ignore', windowsHide: true });
  procs.push(p);
  return p;
}
async function ready(url) {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await sleep(200);
  }
  throw new Error(`не поднялся ${url}`);
}

run(['ui/mock/server.mjs', '--port', String(MOCK), '--helpers', 'both', '--limits', 'normal', '--chat', 'demo',
  '--tasks', '14', '--seed', '7', '--release', 'command']);
run(['node_modules/vite/bin/vite.js', 'ui', '--port', String(VITE), '--strictPort'], { QED_BACKEND_PORT: String(MOCK) });
const BOARD = `http://127.0.0.1:${VITE}/`;
const chrome = await launch(['--disable-webgl', '--disable-3d-apis']);

try {
  await ready(`http://127.0.0.1:${MOCK}/api/state`);
  await ready(BOARD);

  // the project of the mock is called «repo» — on the pictures it is QED itself
  const RENAME = `(() => { const b = document.querySelector('.repo-btn'); if (!b) return false;
    const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) if (n.nodeValue.trim() === 'repo') { n.nodeValue = n.nodeValue.replace('repo', 'qed'); return true; }
    return false; })()`;

  async function screen(name, view, size, act) {
    const p = await chrome.page(size);
    if (size.mobile) {
      await p.send('Emulation.setUserAgentOverride', {
        userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0 Mobile Safari/537.36',
      });
    }
    await p.goto(BOARD);
    await p.eval(`localStorage.setItem('qed.view', ${JSON.stringify(view)}); true`);
    await p.goto(BOARD);
    await sleep(2500);
    if (act) await act(p);
    await p.eval(RENAME);
    const file = path.join(raw, `${name}.png`);
    await p.shot(file);
    await p.close();
    console.log(`снят: ${name}`);
    return file;
  }
  const desk = { width: 1600, height: 1000, dpr: 2 };
  const phone = { width: 390, height: 844, dpr: 3, mobile: true };
  // board + the live chat of «Разобрать, почему терминал теряет вывод» (its tab sits at ~680 px in the dock)
  const board = await screen('board', 'board', desk, async (p) => {
    await p.eval(`(() => { const t = [...document.querySelectorAll('.tab')].find((e) => (e.title || '').startsWith('T-006'))
      || document.elementFromPoint(680, 529); t.click(); return true; })()`);
    await sleep(5000);
  });
  // sessions: the conversation of «Кэш ответов API» with Claude's question and the task panel
  const sessions = await screen('sessions', 'sessions', desk, async (p) => {
    await p.eval(`(() => { [...document.querySelectorAll('.sess-row')].find((e) => e.textContent.includes('Кэш ответов API')).click(); return true; })()`);
    await sleep(2500);
  });
  const graph = await screen('graph', 'graph', { ...desk, height: 640 }, async (p) => {
    await p.eval(`(() => { const b = [...document.querySelectorAll('.dock button')].find((b) => /вернуть/.test(b.title || '')); if (b) b.click(); return true; })()`);
    await sleep(1500);
  });
  const phoneBoard = await screen('phone-board', 'board', phone, async (p) => {
    await p.eval(`document.querySelector('.dock-back')?.click(); true`);
    await sleep(600);
    await p.eval(`if (!document.querySelector('.topbar .brand img')?.naturalWidth) throw new Error('Нет знака на доске'); true`);
  });
  const phoneChat = await screen('phone-chat', 'board', phone, async (p) => {
    await p.eval(`document.querySelector('.ps-sum, .ps-title').click(); true`);
    await sleep(400);
    await p.eval(`[...document.querySelectorAll('.ps-row')].find((e) => e.querySelector('.ps-id')?.textContent === 'T-002').click(); true`);
    await sleep(2500);
  });

  // frames: rounded corners, a dark edge and a soft shadow on a transparent canvas (good on light and dark GitHub)
  const url = (f) => pathToFileURL(f).href;
  async function frame(name, html, width, height) {
    const p = await chrome.page({ width, height, dpr: 2, transparent: true });
    const file = path.join(raw, `${name}.html`);
    fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent}
      .win{position:absolute;border-radius:14px;overflow:hidden;box-shadow:0 0 0 1px rgba(0,0,0,.55),0 0 0 2px rgba(255,255,255,.05),0 22px 50px -18px rgba(0,0,0,.6)}
      .win img{display:block;width:100%}
      .phone{position:absolute;width:300px;height:633px;border-radius:50px;background:#0f0e0d;box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.1),0 0 0 1px rgba(0,0,0,.6),0 26px 50px -20px rgba(0,0,0,.65)}
      .phone .scr{position:absolute;left:11px;top:11px;width:278px;height:601px;border-radius:40px;overflow:hidden}
      .phone img{display:block;width:100%}</style>${html}`);
    await p.goto(url(file));
    await p.eval(`Promise.all([...document.images].map((i) => i.decode())).then(() => true)`);
    const out = path.join(outDir, `${name}.webp`);
    await p.shot(out, null, 92);
    await p.close();
    console.log(`${name}.webp: ${Math.round(fs.statSync(out).size / 1024)} КБ`);
  }
  const W = 960, M = 28;
  const win = (f, h) => `<div class="win" style="left:${M}px;top:${M - 8}px;width:${W}px;height:${h}px"><img src="${url(f)}"></div>`;
  await frame('shot-board', win(board, 600), W + 2 * M, 600 + 2 * M);
  await frame('shot-sessions', win(sessions, 600), W + 2 * M, 600 + 2 * M);
  await frame('shot-graph', win(graph, 384), W + 2 * M, 384 + 2 * M);
  const PW = 300 * 2 + 56;
  await frame(
    'shot-phone',
    `<div class="phone" style="left:${M}px;top:${M - 8}px"><div class="scr"><img src="${url(phoneBoard)}"></div></div>
     <div class="phone" style="left:${M + 356}px;top:${M - 8}px"><div class="scr"><img src="${url(phoneChat)}"></div></div>`,
    PW + 2 * M, 633 + 2 * M,
  );
} finally {
  await chrome.close();
  for (const p of procs) p.kill();
  try { fs.rmSync(raw, { recursive: true, force: true }); } catch {}
}
process.exit(0);
