#!/usr/bin/env node
// Fake `codex` for tests (QED_CODEX_BIN): `--version` and `app-server` (JSON-RPC over stdio, a JSON object per line,
// the methods QED uses). Driven by env:
//   FAKE_CODEX_DIR      — a folder: `pid-<pid>` while the server runs, `calls.log` (one method per line),
//                         `account.json` (the account/read answer's `account`; written by a login that went through)
//   FAKE_CODEX_ACCOUNT  — chatgpt (default) | apikey | none | bedrock, when account.json is absent
//   FAKE_CODEX_USED     — "<5h>,<week>" used percent (default 55,9); FAKE_CODEX_REACHED=1 — rateLimitReachedType set
//   FAKE_CODEX_RATE_ERROR — account/rateLimits/read answers this error message
//   FAKE_CODEX_LOGIN_OK — 0: the login completes with success false (default: success after 30 ms)
//   FAKE_CODEX_ASK      — 1: right after initialize the server sends a request of its own (QED must answer it)
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 9.9.9\n');
  process.exit(0);
}
if (args[0] !== 'app-server') {
  process.stderr.write(`fake codex: unknown ${args.join(' ')}\n`);
  process.exit(2);
}

const dir = process.env.FAKE_CODEX_DIR || '';
const pidFile = dir ? path.join(dir, `pid-${process.pid}`) : '';
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
const cleanup = () => {
  try {
    if (pidFile) fs.unlinkSync(pidFile);
  } catch {
    /* gone */
  }
};
process.on('exit', cleanup);
const logCall = (m) => {
  if (dir) fs.appendFileSync(path.join(dir, 'calls.log'), m + '\n');
};

const accountFile = dir ? path.join(dir, 'account.json') : '';
function account() {
  if (accountFile && fs.existsSync(accountFile)) return JSON.parse(fs.readFileSync(accountFile, 'utf8'));
  const kind = process.env.FAKE_CODEX_ACCOUNT || 'chatgpt';
  if (kind === 'none') return null;
  if (kind === 'apikey') return { type: 'apiKey' };
  if (kind === 'bedrock') return { type: 'amazonBedrock', usesCodexManagedCredentials: false };
  return { type: 'chatgpt', email: 'person@example.com', planType: 'plus' };
}

const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
let initialized = false;
let loginSeq = 0;
const now = Math.floor(Date.now() / 1000);

function handle(m) {
  if (typeof m.method !== 'string') return; // an answer to our own request
  if (m.id === undefined) {
    logCall(`notification ${m.method}`);
    return;
  }
  logCall(m.method);
  const ok = (result) => send({ id: m.id, result });
  const fail = (code, message) => send({ id: m.id, error: { code, message } });
  if (m.method === 'initialize') {
    if (!m.params?.clientInfo?.name) return fail(-32602, 'clientInfo required');
    initialized = true;
    ok({ userAgent: `${m.params.clientInfo.name}/9.9.9`, codexHome: 'C:\\fake', platformFamily: 'windows', platformOs: 'windows' });
    if (process.env.FAKE_CODEX_ASK === '1') send({ id: 'srv-1', method: 'item/tool/requestUserInput', params: {} });
    return;
  }
  if (!initialized) return fail(-32002, 'Not initialized');
  switch (m.method) {
    case 'account/read':
      return ok({ account: account(), requiresOpenaiAuth: true });
    case 'account/rateLimits/read': {
      if (process.env.FAKE_CODEX_RATE_ERROR) return fail(-32603, process.env.FAKE_CODEX_RATE_ERROR);
      const [five, week] = (process.env.FAKE_CODEX_USED || '55,9').split(',').map(Number);
      const snap = {
        limitId: 'codex',
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: five, windowDurationMins: 300, resetsAt: now + 3600 },
        secondary: { usedPercent: week, windowDurationMins: 10080, resetsAt: now + 5 * 86400 },
        credits: null,
        individualLimit: null,
        spendControlReached: false,
        planType: account()?.planType ?? 'plus',
        rateLimitReachedType: process.env.FAKE_CODEX_REACHED === '1' ? 'rate_limit_reached' : null,
      };
      return ok({ ordinaryUsageAllowed: true, rateLimits: snap, rateLimitsByLimitId: { codex: snap }, rateLimitResetCredits: null, accountId: null, rateLimitUpsell: null });
    }
    case 'account/login/start': {
      const loginId = `login-${++loginSeq}`;
      const type = m.params?.type;
      if (type === 'chatgpt') ok({ type: 'chatgpt', loginId, authUrl: 'https://auth.openai.com/oauth/authorize?fake=1' });
      else if (type === 'chatgptDeviceCode') ok({ type: 'chatgptDeviceCode', loginId, verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' });
      else return fail(-32602, `login type ${type}`);
      if (process.env.FAKE_CODEX_LOGIN_HOLD === '1') return;
      setTimeout(() => {
        const success = process.env.FAKE_CODEX_LOGIN_OK !== '0';
        if (success && accountFile) fs.writeFileSync(accountFile, JSON.stringify({ type: 'chatgpt', email: 'new@example.com', planType: 'pro' }));
        send({ method: 'account/login/completed', params: { loginId, success, error: success ? null : 'access denied', onboardingEntrypoint: null } });
      }, 30);
      return;
    }
    case 'account/login/cancel':
      return ok({ status: 'canceled' });
    default:
      return fail(-32600, `Invalid request: unknown variant \`${m.method}\``);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let n;
  while ((n = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, n).trim();
    buf = buf.slice(n + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch (e) {
      process.stderr.write(`fake codex: ${e.message}\n`);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
