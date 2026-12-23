/**
 * Standalone Antigravity PreToolUse command for built-in subagent prompt delivery (T-367).
 * Intercepts `invoke_subagent`, `send_message` and `swarm` (action: `add`), asks the running QED board server
 * (`POST /hook/subagent-call` using `QED_PORT` and `QED_SESSION`) to apply the session's active profile
 * (`layout_switch` and/or `send_mode=file`) and record readable originals in `MessageOriginals`.
 *
 * Fail-open: any missing env, unreachable server, invalid JSON, skipped tool (`image-generator`), or plain profile
 * writes `{}\n` and exits 0 so Antigravity proceeds untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHAT_SESSION_HEADER,
  DEFAULT_HOST,
  ROUTES,
  type SubagentCallDeliveryRequest,
  type SubagentCallDeliveryResponse,
} from '../../shared/api.js';

export type AgySubagentDeliver = (req: SubagentCallDeliveryRequest) => Promise<SubagentCallDeliveryResponse>;

export interface AgyDeliveryHookOutput {
  decision?: 'allow';
  overwrite?: Record<string, unknown>;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

async function deliverViaBoard(port: number, session: string, req: SubagentCallDeliveryRequest): Promise<SubagentCallDeliveryResponse> {
  try {
    const res = await fetch(`http://${DEFAULT_HOST}:${port}${ROUTES.hookSubagentCall}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CHAT_SESSION_HEADER]: session,
      },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return { transformed: false, text: req.text };
    const data = (await res.json()) as Partial<SubagentCallDeliveryResponse>;
    if (data && data.transformed === true && typeof data.text === 'string') {
      return { transformed: true, text: data.text, ...(typeof data.file === 'string' ? { file: data.file } : {}) };
    }
  } catch {
    // fail-open: never stall or break built-in subagent calls when board server is unavailable
  }
  return { transformed: false, text: req.text };
}

/** Evaluates one Antigravity PreToolUse payload and returns `{ decision: 'allow', overwrite }` or `{}`. */
export async function evaluateAgyDeliveryHook(
  stdinText: string,
  env: NodeJS.ProcessEnv,
  deliver?: AgySubagentDeliver,
): Promise<AgyDeliveryHookOutput> {
  if (env.QED_HOOK_SKIP === '1') return {};
  let runDeliver = deliver;
  if (!runDeliver) {
    const session = env.QED_SESSION?.trim();
    const port = Number(env.QED_PORT);
    if (!session || !Number.isInteger(port) || port <= 0 || port > 65535) return {};
    runDeliver = (req) => deliverViaBoard(port, session, req);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(stdinText.replace(/^\u{FEFF}/u, ''));
  } catch {
    return {};
  }
  if (!isObj(payload) || !isObj(payload.toolCall)) return {};
  const name = typeof payload.toolCall.name === 'string' ? payload.toolCall.name : '';
  const args = isObj(payload.toolCall.args) ? payload.toolCall.args : null;
  if (!name || !args) return {};
  const cwd = (typeof payload.cwd === 'string' && payload.cwd.trim()) || env.QED_CWD?.trim() || undefined;

  if (name === 'invoke_subagent') {
    const typeName =
      typeof args.TypeName === 'string'
        ? args.TypeName.trim()
        : typeof args.typeName === 'string'
          ? args.typeName.trim()
          : '';
    // Nano Banana image model has no file-reading tools or QWERTY decoding capability.
    if (typeName.toLowerCase() === 'image-generator') return {};
    const key = typeof args.Prompt === 'string' ? 'Prompt' : typeof args.prompt === 'string' ? 'prompt' : null;
    if (!key) return {};
    const prompt = args[key] as string;
    if (!prompt.trim()) return {};
    const external = Boolean(typeName && typeName.toLowerCase() !== 'self');
    const res = await runDeliver({
      text: prompt,
      original: prompt,
      ...(cwd ? { cwd } : {}),
      engine: 'antigravity',
      ...(external ? { external_system_prompt: true } : {}),
    });
    if (res.transformed && res.text !== prompt) {
      return { decision: 'allow', overwrite: { [key]: res.text } };
    }
    return {};
  }

  if (name === 'send_message') {
    const key = typeof args.Message === 'string' ? 'Message' : typeof args.message === 'string' ? 'message' : null;
    if (!key) return {};
    const msg = args[key] as string;
    if (!msg.trim()) return {};
    const res = await runDeliver({
      text: msg,
      original: msg,
      ...(cwd ? { cwd } : {}),
      engine: 'antigravity',
    });
    if (res.transformed && res.text !== msg) {
      return { decision: 'allow', overwrite: { [key]: res.text } };
    }
    return {};
  }

  if (name === 'swarm') {
    if (args.action !== 'add') return {};
    const overwrite: Record<string, unknown> = {};
    let changed = false;
    if (typeof args.brief === 'string' && args.brief.trim()) {
      const res = await runDeliver({
        text: args.brief,
        original: args.brief,
        ...(cwd ? { cwd } : {}),
        engine: 'antigravity',
        external_system_prompt: true,
      });
      if (res.transformed && res.text !== args.brief) {
        overwrite.brief = res.text;
        changed = true;
      }
    }
    if (Array.isArray(args.tasks) && args.tasks.length) {
      let tasksChanged = false;
      const nextTasks: unknown[] = [];
      for (const item of args.tasks) {
        if (typeof item === 'string' && item.trim()) {
          const res = await runDeliver({
            text: item,
            original: item,
            ...(cwd ? { cwd } : {}),
            engine: 'antigravity',
            external_system_prompt: true,
          });
          if (res.transformed && res.text !== item) {
            nextTasks.push(res.text);
            tasksChanged = true;
            continue;
          }
        }
        nextTasks.push(item);
      }
      if (tasksChanged) {
        overwrite.tasks = nextTasks;
        changed = true;
      }
    }
    return changed ? { decision: 'allow', overwrite } : {};
  }

  return {};
}

function isMainModule(metaUrl: string): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const a = fs.realpathSync(fileURLToPath(metaUrl));
    const b = fs.realpathSync(path.resolve(argv1));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = path.resolve(fileURLToPath(metaUrl));
    const b = path.resolve(argv1);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
}

if (isMainModule(import.meta.url)) {
  let out: AgyDeliveryHookOutput = {};
  try {
    const input = fs.readFileSync(0, 'utf8');
    out = await evaluateAgyDeliveryHook(input, process.env);
  } catch {
    out = {};
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
