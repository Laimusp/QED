/**
 * The conversation lives here, inside agy-host, even when both the terminal and the board disconnect.
 * ACP is only the existing vocabulary of the durable journal/WS interface. On the other side there is
 * one agy server, no ACP process. Never replay a send on a transport failure.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AGY_APP_DATA_DIR } from '../../shared/agypaths.js';
import { hookPayload, runQedHook } from '../agent/hooks.js';
import { isObj, str } from './items.js';
import { isQedContext, qedContextPart, stripQedContext } from './journal.js';
import { AgyLs, ConversationMissing, type AgentUpdate, type AgyStep } from './ls.js';
import { CascadeModels, additionalPrompt, cascadeSettings, workspaceUris, type CascadeModelConfigData } from './cascade-config.js';
import { approval, questionResponse, StepJournal, userParts, type Question } from './cascade-steps.js';
import type { CascadeRoute } from './cascade-route.js';

type Obj = Record<string, unknown>;
type Input = NonNullable<AgyStep['userInput']>;
type Snapshot = { status: string; trajectory: { trajectoryId: string; steps?: AgyStep[] } };
type Echo = { id: string; text: string; accepted: boolean; notified?: boolean };
const IDLE = 'CASCADE_RUN_STATUS_IDLE';
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';

/** Stable across incremental edits. Temporary, empty versions of a step have no identity yet. */
function identity(s: AgyStep): string {
  if (s.userInput) {
    const parts = userParts(s.userInput);
    if (!parts.length) return '';
    return 'u:' + (s.userInput.clientMessageId || JSON.stringify(parts));
  }
  const toolId = s.metadata?.toolCall?.id || s.mcpTool?.toolCall?.id;
  if (toolId) return 't:' + toolId;
  if (s.plannerResponse) return 'planner';
  // The stream can publish an empty slot before the user/tool payload.
  return '';
}

type Interaction = { index: number; trajectoryId: string; questions: Question[] };

/** Default wait for `agy server run` to publish `daemon/cli-server.json` on one start attempt. */
export const SERVER_READY_TIMEOUT_MS = 35_000;

export async function serverReady(
  home: string,
  pid: number,
  token: string,
  signal: AbortSignal,
  timeoutMs = SERVER_READY_TIMEOUT_MS,
) {
  const file = path.join(home, '.gemini', AGY_APP_DATA_DIR, 'daemon', 'cli-server.json');
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (!signal.aborted) {
    let descriptor;
    try { descriptor = JSON.parse(await fs.promises.readFile(file, 'utf8')); }
    catch { /* daemon has not published the descriptor yet */ }
    if (descriptor?.pid === pid && token && descriptor.csrfToken === token &&
        Number.isInteger(descriptor.port) && descriptor.port > 0 && descriptor.port <= 65535) {
      return { ls: new AgyLs(descriptor.port, token), descriptor: descriptor as Obj };
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await delay(Math.min(100, left), null, { signal });
  }
  signal.throwIfAborted();
  throw new Error('Локальный сервер Antigravity не ответил → проверь версию agy и вход');
}

export interface CascadeSink {
  message(m: Obj): void;
  request(m: Obj): void;
  note(text: string): void;
  model(id: string, fromBoard?: boolean): void;
  idle(): void;
  log(text: string): void;
  /** Emitted once `SendUserCascadeMessage` (or its trajectory echo) proves prompt `id` was accepted by the server (T-390). */
  accepted?(id: string): void;
}

export class CascadeEngine {
  private models!: CascadeModels;
  private conversation = '';
  private system = '';
  private readonly instructions = new Map<string, string>();
  private startup?: { ready: Promise<void>; resolve: () => void };
  private title = '';
  private terminalContext: Promise<string> | null = null;
  private feed?: AbortController;
  private queue = Promise.resolve();
  private steps!: StepJournal;
  private length = 0;
  private completed = 0;
  private revision = 0;
  private readonly prompts = new Set<string>();
  private readonly awaitingEcho = new Map<string, Echo>();
  private readonly sent = new Set<string>();
  private readonly keys: string[] = [];
  private echoTimer?: NodeJS.Timeout;
  private idleFrame?: AgentUpdate;
  private frozen?: NodeJS.Timeout;
  private readonly questions = new Map<string, Interaction>();
  private readonly permissions = new Set<number>();
  private running = false;
  private selfTurn = false;
  private cancelRequested = false;
  private readonly cancelledSteps = new Set<number>();
  private plannerDoneStep = -1;
  private failure = '';
  private stopped = false;
  private readonly hook = runQedHook(line => this.sink.log(line), 'Antigravity');

  constructor(
    private readonly ls: AgyLs,
    private readonly cwd: string,
    private readonly route: CascadeRoute,
    private readonly sink: CascadeSink,
    private readonly fullAccess = false,
  ) {}

  get port(): number { return this.ls.port; }
  get busy(): boolean { return this.running || this.prompts.size > 0; }

  owns(id: string): boolean {
    return !!id && id === this.conversation && !this.stopped;
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.echoTimer);
    clearTimeout(this.frozen);
    this.startup?.resolve();
    this.feed?.abort();
  }

  /** Do not strand an open terminal if QED goes away between the two halves of a rewind. */
  disconnected(): void {
    this.startup?.resolve();
    this.resumeFeed();
  }

  private resumeFeed(): void {
    clearTimeout(this.frozen);
    if (!this.stopped && this.conversation && this.feed?.signal.aborted) {
      this.feed = new AbortController();
      void this.follow(this.conversation, this.feed.signal, true);
    }
  }

  private respond(id: string, result: Obj = {}, error?: string, code = -32000): void {
    if (!this.stopped && id) this.sink.message({ jsonrpc: '2.0', id, ...(error ? { error: { code, message: error } } : { result }) });
  }

  private update(update: Obj): void {
    this.sink.message({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: this.conversation, update } });
  }

  /** Serialize changes through acceptance, not until idle: steer, answers and Esc must get through mid-turn. */
  accept(m: Obj): void {
    const id = str(m.id);
    this.queue = this.queue.then(async () => {
      if (this.stopped) return;
      const p = isObj(m.params) ? m.params : {};
      if (m.method !== 'initialize' && !this.models) throw new Error('Сначала подключись к серверу Antigravity');
      if (m.method !== 'session/load' && m.method !== 'session/resume' && (p.sessionId || m.method === 'session/prompt')) {
        if (!this.conversation) throw new Error('Разговор Antigravity ещё не открыт');
        if (p.sessionId !== this.conversation) throw new Error('Разговор Antigravity уже сменился');
      }
      switch (m.method) {
        case 'initialize':
          for (let attempt = 0; ; attempt++) {
            try {
              this.models = new CascadeModels(await this.ls.call('GetCascadeModelConfigData', {}));
              break;
            } catch (e) {
              if (attempt || this.stopped) throw e;
              await delay(1500);
            }
          }
          this.respond(id, { protocolVersion: 1 });
          break;
        case 'authenticate':
          if (this.busy && this.route.provider !== (p.methodId === 'gemini-api-key')) throw new Error('Смена провайдера доступна между ходами');
          this.route.provider = p.methodId === 'gemini-api-key';
          this.respond(id);
          break;
        case 'session/new':
        case 'session/load':
        case 'session/resume':
          try { await this.open(id, p); }
          catch (e) { this.resumeFeed(); throw e; }
          break;
        case 'session/close':
          // Freeze projection around RevertToCascadeStep. No closing the daemon's conversation.
          if (this.busy) throw new Error('Antigravity работает → останови ход перед откатом');
          this.feed?.abort();
          clearTimeout(this.frozen);
          this.frozen = setTimeout(() => this.resumeFeed(), 60_000);
          this.frozen.unref();
          this.respond(id);
          break;
        case 'session/set_model':
        case 'session/set_config_option':
          this.models.configure(p);
          this.changedModel(false);
          this.respond(id, { configOptions: this.models.options });
          break;
        case 'qed/refresh_models': {
          const data = await this.ls.call<CascadeModelConfigData>('GetCascadeModelConfigData', {});
          this.models = new CascadeModels(data, this.models.current);
          this.respond(id, this.models.session);
          break;
        }
        case 'qed/context':
          if (typeof p.system === 'string') {
            this.system = p.system;
            this.instructions.delete('style');
            this.instructions.delete('profile');
          }
          if (p.text !== undefined) this.instructions.set(str(p.slot) || 'style', str(p.text));
          if (p.slot === 'start') {
            this.startup?.resolve();
            this.startup = undefined;
          }
          this.respond(id);
          break;
        case 'session/prompt':
          await this.send(id, Array.isArray(p.prompt) ? p.prompt.filter(isObj) : []);
          break;
        case 'session/cancel': {
          const cancelling = this.busy;
          if (cancelling) this.cancelRequested = true;
          try {
            await this.ls.call('CancelCascadeInvocation', { cascadeId: this.conversation, killBackgroundTasks: true });
          } catch (e) {
            if (cancelling) this.cancelRequested = false;
            throw e;
          }
          if (this.busy) {
            this.cancelRequested = true;
            this.awaitingEcho.clear();
            this.recheckSoon();
          }
          this.respond(id);
          break;
        }
        case 'qed/answer': {
          const question = this.questions.get(str(p.ask));
          if (!question) throw new Error('Вопрос Antigravity уже закрыт');
          const answers = isObj(p.answers) ? p.answers as Record<string, string> : {};
          await this.interact(question, { askQuestion: questionResponse(question.questions, answers) });
          if (this.questions.delete(str(p.ask))) this.update({
            sessionUpdate: 'tool_call_update', toolCallId: str(p.ask).slice('agy-ask:'.length), name: 'ask_question',
            status: 'completed', rawOutput: { answers },
          });
          this.respond(id);
          break;
        }
        default: throw new Error('Antigravity не поддерживает эту команду');
      }
    }).catch((e: Error) => {
      if (id) this.respond(id, {}, e.message, e instanceof ConversationMissing ? -32004 : -32000);
      else if (!this.stopped) this.sink.note(e.message);
    });
  }

  private get rules(): string {
    return [this.system, ...this.instructions.values()].filter(Boolean).join('\n\n');
  }

  private settings() {
    return cascadeSettings(this.cwd, this.models.planModel, this.rules, this.fullAccess);
  }

  private async open(id: string, params: Obj): Promise<void> {
    if (this.busy) throw new Error('Antigravity ещё работает');
    const ws = workspaceUris(this.cwd);
    const resume = str(params.sessionId);
    const cascadeId = resume || (await this.ls.call<{ cascadeId: string }>('StartCascade', {
      source: 'CORTEX_TRAJECTORY_SOURCE_CLI', trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE', workspaceUris: ws,
    })).cascadeId;
    if (!cascadeId) throw new Error('Antigravity не назвал разговор');
    const snapshot = resume ? await this.ls.snapshot(cascadeId) : undefined;
    if (this.stopped) return;
    this.feed?.abort();
    clearTimeout(this.frozen);
    const same = this.conversation === cascadeId;
    if (!same) {
      this.instructions.clear();
      this.sent.clear();
      this.title = '';
    } else {
      this.instructions.delete('style');
      this.instructions.delete('profile');
    }
    this.startup?.resolve();
    this.startup = undefined;
    if (params.qedStart) {
      let resolve!: () => void;
      const ready = new Promise<void>(r => { resolve = r; });
      this.startup = { ready, resolve };
    }
    this.system = additionalPrompt(params);
    this.conversation = cascadeId;
    this.terminalContext = null;
    const history = snapshot?.trajectory.steps ?? [];
    const prefix = this.prefix(history, same, snapshot?.status === RUNNING);
    this.resetSteps(history.slice(0, prefix));
    this.sink.model(this.models.current);
    this.respond(id, { sessionId: cascadeId, ...this.models.session });
    if (snapshot && prefix < history.length) this.fromSnapshot(snapshot);
    const feed = this.feed = new AbortController();
    void this.follow(cascadeId, feed.signal);
    void this.commands(cascadeId, feed.signal);
  }

  /** Rebuild only the historical prefix. A new TUI message can already be in the snapshot of a cut. */
  private prefix(history: AgyStep[], same: boolean, active: boolean): number {
    if (same) {
      let mismatch = false;
      for (const [i, step] of history.entries()) {
        const key = identity(step);
        if (key && key !== this.keys[i]) mismatch = true;
        if (mismatch && step.userInput) return i;
      }
    }
    if (!active) return history.length;
    for (let i = history.length - 1; i >= 0; i--) if (history[i].userInput) return i;
    return 0;
  }

  private resetSteps(history: AgyStep[]): void {
    this.keys.length = 0;
    this.idleFrame = undefined;
    this.running = false;
    this.selfTurn = false;
    this.questions.clear();
    this.permissions.clear();
    this.steps = new StepJournal(u => this.update(u));
    this.completed = this.length = history.length;
    history.forEach((s, i) => { this.keys[i] = identity(s); this.steps.apply(i, s, true); });
    this.failure = '';
    this.cancelRequested = false;
    this.cancelledSteps.clear();
    this.plannerDoneStep = -1;
  }

  private async commands(cascadeId: string, signal: AbortSignal): Promise<void> {
    try {
      const result = await this.ls.call<{ commands?: Array<{ info?: { name?: string }; description?: string }> }>(
        'GetSlashCommands', { cascadeId, workspaceUris: workspaceUris(this.cwd), ...this.settings() });
      if (signal.aborted) return;
      const availableCommands = result.commands?.map(c => ({ name: c.info?.name, description: c.description })) ?? [];
      this.update({ sessionUpdate: 'available_commands_update', availableCommands });
    } catch { /* optional discovery, never delay the first send or terminal attach */ }
  }

  private changedModel(terminal: boolean): void {
    this.sink.model(this.models.current, !terminal);
    this.update({ sessionUpdate: 'config_option_update', configOptions: this.models.options, terminal, provider: this.route.provider });
  }

  private markAccepted(echo: Echo): void {
    if (echo.notified) return;
    echo.notified = true;
    this.sink.accepted?.(echo.id);
  }

  private async send(id: string, parts: Obj[]): Promise<void> {
    const message = randomUUID();
    const media = parts.filter(p => p.type === 'image').map(p => ({ mimeType: p.mimeType, inlineData: p.data }));
    const texts = parts.filter(p => p.type === 'text').map(p => str(p.text));
    const visible = texts.filter(t => !isQedContext(t));
    const settings = this.settings();
    if (visible.length || media.length) {
      // Keep slash expansion at the start of the actual user input; instructions aren't a terminal user row.
      const hidden = texts.filter(isQedContext);
      if (hidden.length) settings.cascadeConfig.plannerConfig.declarativeMixinConfig.promptSections.push({
        custom: { title: 'qed-context', content: hidden.join('\n') },
      });
    }
    const items = (visible.length || media.length ? visible : texts).map(text => ({ text }));
    this.prompts.add(id);
    this.selfTurn = false;
    this.terminalContext = null;
    this.sent.add(message);
    if (this.sent.size > 4096) this.sent.delete(this.sent.values().next().value!);
    const echo: Echo = { id, text: items.map(x => x.text).join('\n'), accepted: false };
    this.awaitingEcho.set(message, echo);
    try {
      await this.ls.call('SendUserCascadeMessage', {
        cascadeId: this.conversation, clientMessageId: message, items, media, ...settings,
      });
      echo.accepted = true;
      this.markAccepted(echo);
      if (this.awaitingEcho.has(message)) this.recheckSoon();
    } catch (e) {
      // A lost unary reply can race the stream. Never re-send, and keep the id even on failure.
      if (this.awaitingEcho.has(message)) await this.checkSnapshot();
      if (!this.awaitingEcho.delete(message)) return;
      this.prompts.delete(id);
      this.respond(id, {}, (e as Error).message);
      if (this.idleFrame) this.finish(this.idleFrame);
    }
  }

  private async checkSnapshot(): Promise<void> {
    const signal = this.feed?.signal;
    if (signal && !signal.aborted) {
      try { await this.reconcile(this.conversation, signal); }
      catch (e) { this.sink.log('Не удалось сверить историю Antigravity: ' + (e as Error).message); }
    }
  }

  private recheckSoon(): void {
    if (this.echoTimer || this.stopped) return;
    this.echoTimer = setTimeout(async () => {
      this.echoTimer = undefined;
      if (!this.awaitingEcho.size && !this.cancelRequested) return;
      await this.checkSnapshot();
      if (this.awaitingEcho.size || this.cancelRequested) this.recheckSoon();
    }, 750);
    this.echoTimer.unref();
  }

  /** Native terminal submissions bypass QED's send path. Run UserPromptSubmit once, at the new
   * USER_INPUT, never while replaying history. Keep its result for retries of that generation. */
  private user(input: Input): void {
    const message = str(input.clientMessageId);
    this.failure = '';
    this.cancelRequested = false;
    this.cancelledSteps.clear();
    this.plannerDoneStep = -1;
    this.running = true;
    this.selfTurn = false;
    this.terminalContext = null;
    const prompt = userParts(input);
    if (!message) {
      const match = [...this.awaitingEcho].find(([, v]) => v.text === str(prompt[0]?.text));
      if (match) {
        this.markAccepted(match[1]);
        this.awaitingEcho.delete(match[0]);
        return;
      }
    }
    const matchedEcho = this.awaitingEcho.get(message);
    if (matchedEcho) {
      this.markAccepted(matchedEcho);
      this.awaitingEcho.delete(message);
      return;
    }
    if (this.sent.has(message)) return;
    const id = 'terminal:' + randomUUID();
    this.prompts.add(id);
    this.sink.request({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: this.conversation, prompt, terminal: true, shared: true } });
    const config = isObj(input.userConfig) ? input.userConfig.plannerConfig : undefined;
    const chosen = this.models.idFor(isObj(config) && config.planModel);
    if (chosen) {
      this.models.choose(chosen);
      this.changedModel(true);
    }
    const text = stripQedContext(str(prompt[0]?.text));
    const session = process.env.QED_SESSION;
    this.terminalContext = session
      ? this.hook('user-prompt-submit', hookPayload('user-prompt-submit', session, this.cwd, { prompt: text }), process.env, this.cwd)
          .then(h => h.context ? qedContextPart(h.context).text : '')
      : Promise.resolve('');
  }

  /** TUI reads (including the current stream) are immediate. Hold a new send until QED has supplied its rules. */
  async beforeTerminalSend(): Promise<void> {
    await this.startup?.ready;
    if (this.stopped || this.feed?.signal.aborted) throw new Error('Разговор Antigravity перезагружается');
  }

  /** The server builds a terminal prompt itself. Its first model request can race the stream's user frame. */
  async context(cascadeId: string, lastStep: number): Promise<string> {
    if (cascadeId !== this.conversation) return '';
    await this.startup?.ready;
    const waiting = () => Number.isSafeInteger(lastStep) && lastStep >= 0 && !this.keys[lastStep];
    for (let i = 0; i < 3 && waiting() && !this.stopped; i++) {
      await delay(60);
      if (waiting()) await this.checkSnapshot();
    }
    if (cascadeId !== this.conversation || this.stopped) return '';
    const context = this.terminalContext;
    return context ? [this.rules, await context].filter(Boolean).join('\n\n') : '';
  }

  private interact(where: { index: number; trajectoryId: string }, value: Obj): Promise<unknown> {
    return this.ls.call('HandleCascadeUserInteraction', {
      cascadeId: this.conversation,
      interaction: { trajectoryId: where.trajectoryId, stepIndex: where.index, ...value },
    });
  }

  private apply(index: number, step: AgyStep, trajectoryId: string): void {
    const key = identity(step);
    if (key) this.keys[index] = key;
    // Background commands and corrections can finish below the last IDLE boundary.
    const late = index < this.completed;
    const newInput = this.steps.apply(index, step, false, late);
    if (newInput && step.userInput) this.user(step.userInput);
    if (late) return;
    if (step.errorMessage) {
      const error = step.errorMessage.error;
      this.failure = error?.shortError || error?.modelErrorMessage || error?.userErrorMessage || 'Ошибка Antigravity';
    }
    if (step.plannerResponse && step.status?.endsWith('_DONE')) {
      this.failure = '';
      if (index > this.plannerDoneStep) this.plannerDoneStep = index;
    }
    if (step.status?.match(/_(CANCELED|CANCELLED|INTERRUPTED)$/)) this.cancelledSteps.add(index);
    else if (step.status) this.cancelledSteps.delete(index);
    const call = step.metadata?.toolCall?.id;
    const waiting = step.status === 'CORTEX_STEP_STATUS_WAITING';
    if (call && step.askQuestion) {
      const key = 'agy-ask:' + call;
      if (waiting) this.questions.set(key, { index, trajectoryId, questions: step.askQuestion.questions ?? [] });
      else this.questions.delete(key);
    }
    if (waiting && !this.permissions.has(index)) {
      const grant = approval(step);
      if (grant) {
        this.permissions.add(index);
        if (!this.fullAccess) {
          this.sink.note('Antigravity запрашивает разрешение → ответь в терминале сессии');
          return;
        }
        void this.interact({ index, trajectoryId }, grant).catch(() => {
          this.permissions.delete(index);
          this.sink.note('Разрешение не передано → ответь в терминале Antigravity');
        });
      }
    }
  }

  /** A replacement branch may have exactly the same number of steps. A sparse cut needs a snapshot. */
  private frame(u: AgentUpdate, snapshot = false): boolean {
    if (u.conversationId !== this.conversation) return true;
    const change = u.mainTrajectoryUpdate?.stepsUpdate;
    const steps = change?.steps ?? [];
    const indices = change?.indices;
    const cut = (change?.totalLength !== undefined && change.totalLength < this.length) ||
      steps.some((s, i) => {
        const old = this.keys[indices?.[i] ?? i];
        const key = identity(s);
        return old && key && key !== old;
      });
    if (cut) {
      if (!snapshot && (steps.length !== change?.totalLength || indices?.some((index, i) => index !== i))) return false;
      const prefix = this.prefix(steps, true, u.status === RUNNING);
      if (this.prompts.size && !this.awaitingEcho.size) {
        this.cancelRequested = true;
        this.finish({ conversationId: this.conversation, status: IDLE });
      }
      const id = 'history:' + randomUUID();
      this.sink.request({ jsonrpc: '2.0', id, method: 'session/load', params: { sessionId: this.conversation } });
      this.resetSteps(steps.slice(0, prefix));
      this.respond(id, { sessionId: this.conversation, ...this.models.session });
    }
    this.revision++;
    if (u.status === RUNNING) {
      this.running = true;
      this.idleFrame = undefined;
    }
    const title = u.mainTrajectoryUpdate?.metadata?.title;
    if (title && title !== this.title) {
      this.title = title;
      this.update({ sessionUpdate: 'session_info_update', title });
    }
    for (let i = 0; i < steps.length; i++) {
      const index = indices?.[i] ?? i;
      this.apply(index, steps[i], u.trajectoryId ?? '');
      this.length = Math.max(this.length, index + 1);
    }
    if (this.running && !this.prompts.size && !this.selfTurn && u.status !== IDLE) {
      this.selfTurn = true;
      this.update({ sessionUpdate: 'self_turn_start' });
    }
    if (u.status === IDLE) {
      // Only a fresh IDLE snapshot *after* acceptance can settle a slash command with no USER_INPUT.
      if (snapshot) for (const [k, v] of this.awaitingEcho) if (v.accepted) this.awaitingEcho.delete(k);
      this.finish(u);
    }
    return true;
  }

  private finish(u: AgentUpdate): void {
    if (this.awaitingEcho.size) { this.idleFrame = u; return; }
    this.idleFrame = undefined;
    if (!this.running && !this.prompts.size && this.length <= this.completed) return;
    this.running = false;
    this.selfTurn = false;
    this.completed = this.length;
    this.terminalContext = null;
    const error = this.failure || u.executorMetadata?.executionError;
    const stepCancelled = [...this.cancelledSteps].some(i => i >= this.plannerDoneStep);
    const cancelled = this.cancelRequested || stepCancelled || /CANCEL|INTERRUPT/.test(u.executorMetadata?.terminationReason ?? '');
    const usage = this.steps.takeUsage();
    const ids = [...this.prompts];
    this.prompts.clear();
    this.cancelRequested = false;
    this.cancelledSteps.clear();
    this.plannerDoneStep = -1;
    this.failure = '';
    this.permissions.clear();
    for (const ask of this.questions.keys()) this.update({
      sessionUpdate: 'tool_call_update', toolCallId: ask.slice('agy-ask:'.length), name: 'ask_question', status: 'failed',
    });
    this.questions.clear();
    if (!ids.length) {
      this.update({
        sessionUpdate: 'usage_update',
        usage,
        shared: true,
        stopReason: cancelled ? 'cancelled' : 'end_turn',
        ...(!cancelled && error ? { error } : {}),
      });
    }
    for (const [i, id] of ids.entries()) {
      if (i < ids.length - 1) this.respond(id, { stopReason: 'end_turn' });
      else this.respond(id, { stopReason: cancelled ? 'cancelled' : 'end_turn', usage }, cancelled ? undefined : error);
    }
    this.sink.idle();
  }

  private fromSnapshot(snapshot: Snapshot): void {
    const steps = snapshot.trajectory.steps ?? [];
    this.frame({ conversationId: this.conversation, status: snapshot.status, trajectoryId: snapshot.trajectory.trajectoryId,
      mainTrajectoryUpdate: { stepsUpdate: { steps, totalLength: steps.length } } }, true);
  }

  private async reconcile(cascadeId: string, signal: AbortSignal): Promise<void> {
    const revision = this.revision;
    const snapshot = await this.ls.snapshot(cascadeId);
    if (!signal.aborted && revision === this.revision) this.fromSnapshot(snapshot);
  }

  private async follow(cascadeId: string, signal: AbortSignal, refresh = false): Promise<void> {
    let failures = refresh ? 1 : 0;
    while (!signal.aborted) {
      try {
        if (failures) await this.reconcile(cascadeId, signal);
        if (signal.aborted) return;
        for await (const u of this.ls.updates(cascadeId, signal)) {
          if (signal.aborted) return;
          failures = 0;
          if (!this.frame(u)) await this.reconcile(cascadeId, signal);
        }
      } catch { /* a broken stream is resumed from a snapshot, never by repeating a prompt */ }
      if (signal.aborted) return;
      if (++failures === 3) this.sink.note('Поток Antigravity прервался → восстанавливаю связь с локальным сервером');
      await delay(Math.min(250 * 2 ** failures, 5000), null, { signal }).catch(() => undefined);
    }
  }
}
