import { execFile } from 'node:child_process';
import path from 'node:path';
import { LOCAL_IDLE_MINUTES, type LocalSelection, type LocalVoiceStatus } from '../../shared/api.js';
import { AsrBridge, AsrError, type Bridge, type Reply } from './asr-bridge.js';
import { executable, GIGA, importModel, uploadInfo, type Upload } from './asr-install.js';
import type { Network } from './network.js';

const hash = /^[a-f0-9]{64}$/;
const label = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\x00-\x1f]/.test(v);
const optional = (v: unknown) => label(v) ? v : undefined;
const changed = () => new AsrError('Настройки изменились → верни локальную модель и повтори');
const missing = () => new AsrError('Выбери модель в настройках локальной диктовки');
const blocked = () => new AsrError('Верба работает отдельно → проверь совместную работу в настройках голоса');
const fields = ({ model, device, language }: LocalSelection) => ({ model, device, language });
const initial: LocalSelection = { model: null, device: null, language: null, idle: 15 };

export function selection(raw: unknown): LocalSelection {
  const s = raw as LocalSelection;
  if (!s || (s.model !== null && (!label(s.model) || !hash.test(s.model))) ||
      (s.device !== null && !label(s.device)) || (s.language !== null && !label(s.language)) ||
      !LOCAL_IDLE_MINUTES.includes(s.idle)) return { ...initial };
  return { ...fields(s), idle: s.idle };
}

function runningVerba(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise(resolve => {
    const tasklist = path.join(process.env.SystemRoot!, 'System32', 'tasklist.exe');
    execFile(tasklist, ['/FI', 'IMAGENAME eq Verba.exe', '/NH', '/FO', 'CSV'],
      { windowsHide: true, encoding: 'utf8', timeout: 4000 }, (err, output) => resolve(!err && /^"verba\.exe"/im.test(output)));
  });
}

interface Options {
  read(): { engine: string; local: LocalSelection } & Network;
  write(s: LocalSelection): void;
  connect?: () => Promise<Bridge>;
  legacy?: () => Promise<boolean>;
}

/** All operations except explicit installation and PC import are strictly offline. */
export class LocalVoice {
  private connection?: Promise<Bridge | null>;
  private timer?: NodeJS.Timeout;
  private consent = false;
  private changing = false;
  private epoch = 0;
  private active = 0;
  private pendingRetain = false;
  private discovered = false;
  private modelNames = new Map<string, string>([[GIGA, 'GigaAM-Dev-Q8_0.gguf']]);

  constructor(private options: Options) {}

  close() {
    this.epoch++;
    this.consent = false;
    this.pendingRetain = false;
    this.discovered = false;
    clearTimeout(this.timer);
    const old = this.connection;
    this.connection = undefined;
    void old?.then(b => b?.close(), () => {});
  }

  private current(epoch: number) {
    const saved = this.options.read();
    if (this.epoch !== epoch || saved.engine !== 'local') throw changed();
    return saved;
  }

  private async open(epoch: number, install = false, signal?: AbortSignal): Promise<Bridge | null> {
    const saved = this.current(epoch);
    if (!this.connection) {
      const disconnected = () => {
        if (this.connection === attempt) {
          this.discovered = false;
          this.connection = undefined;
          clearTimeout(this.timer);
        }
      };
      const attempt = (async () => {
        if (this.options.connect) return this.options.connect();
        const exe = await executable(install ? saved : undefined, signal);
        this.current(epoch);
        if (!exe) return null;
        return AsrBridge.connect(exe, disconnected);
      })();
      this.connection = attempt;
      void attempt.then(b => { if (!b) disconnected(); }, disconnected);
    }
    const b = await this.connection;
    this.current(epoch);
    return b;
  }

  private async snapshot(b: Bridge | null, s: LocalSelection): Promise<LocalVoiceStatus> {
    const state: LocalVoiceStatus = {
      selection: s, installed: !!b, recommended: GIGA, models: [], devices: [],
      loaded: false, shared: false, verbaConnected: false, legacy: false, paused: false,
    };
    if (b) {
      const [m, d, status] = await Promise.all([
        b.request('models'), b.request('devices'), b.request('status', fields(s)),
      ]);
      if (!Array.isArray(m.models) || !Array.isArray(d.devices) || typeof status.verbaConnected !== 'boolean') {
        throw new AsrError('Обнови движок локальной диктовки');
      }
      for (const row of m.models) {
        if (label(row?.id) && hash.test(row.id) && label(row.name) && Array.isArray(row.languages) && row.languages.every(label)) {
          state.models.push({ id: row.id, name: row.name, languages: row.languages });
          this.modelNames.set(row.id, row.name);
        }
      }
      for (const row of d.devices) {
        if (label(row?.id) && label(row.name)) state.devices.push({ id: row.id, name: optional(row.description) ?? row.name });
      }
      state.device = optional(status.device);
      state.verbaConnected = status.verbaConnected;
      state.verbaModel = optional(status.verbaModel);
      state.verbaDevice = optional(status.verbaDevice);
      state.loaded = !!s.model && status.loaded === true;
      state.shared = state.loaded && state.verbaConnected && status.shared === true;
    }
    state.legacy = !state.verbaConnected && await (this.options.legacy ?? runningVerba)();
    if (!state.legacy) this.consent = false;
    state.paused = state.legacy && !this.consent;
    return state;
  }

  private async retain(b: Bridge, s: LocalSelection, epoch: number) {
    this.current(epoch);
    clearTimeout(this.timer);
    if (!s.model || s.idle === 0) {
      await b.request('release');
      return;
    }
    await b.request('hold', fields(s));
    if (epoch !== this.epoch || s.idle < 0) return;
    this.timer = setTimeout(() => { void b.request('release').catch(() => {}); }, s.idle * 60_000);
    this.timer.unref();
  }

  async settings(action?: Reply, upload?: Upload): Promise<LocalVoiceStatus> {
    const epoch = this.epoch;
    const saved = this.current(epoch);
    const s = saved.local;
    if (!action && !upload) {
      const b = await this.open(epoch);
      const state = await this.snapshot(b, s);
      // A permanent hold should also work after a restart. Do not warm a second
      // configuration on periodic polls or while the older application is active.
      if (b && !this.discovered && !state.paused && s.model && s.idle < 0 && !this.changing) {
        this.discovered = true;
        await this.retain(b, s, epoch);
      }
      return state;
    }
    if (this.changing || this.active) throw new AsrError('Дождись конца проверки или записи', 429);
    this.changing = true;
    try {
      if (upload) uploadInfo(upload);
      const op = upload ? 'import' : action?.op;
      if (typeof op !== 'string' || !['import', 'install', 'continue', 'select', 'check'].includes(op) || (op === 'import' && !upload)) {
        throw new AsrError('Неизвестная операция локальной диктовки', 400);
      }
      const b = await this.open(epoch, op === 'install' || !!upload, upload?.signal);
      const state = await this.snapshot(b, s);
      if (op === 'continue') {
        this.consent = state.legacy;
        return { ...state, paused: false };
      }
      if (state.paused) throw blocked();
      let next = { ...s };
      if (op === 'select') {
        const input = action?.selection as LocalSelection;
        next = selection(input);
        if (!input || input.model !== next.model || input.device !== next.device || input.language !== next.language || input.idle !== next.idle) {
          throw new AsrError('Проверь параметры локальной модели', 400);
        }
        const model = state.models.find(m => m.id === next.model);
        if ((next.model && !model) || (next.device && !state.devices.some(d => d.id === next.device)) ||
            (next.language && !model?.languages.includes(next.language))) throw missing();
      }
      if (op === 'install' || upload) {
        if (!b) throw missing();
        next.model = !upload && state.models.some(m => m.id === GIGA) ? GIGA : await importModel(b, next.device, saved, upload);
        next.language = null;
      }
      let checkMs: number | undefined;
      if (op !== 'select' || (next.model && (next.model !== s.model || next.device !== s.device || next.language !== s.language))) {
        if (!b || !next.model) throw missing();
        const check = await b.request('check', fields(next), undefined, upload?.signal);
        if (!label(check.device) || typeof check.runMs !== 'number') throw new AsrError('Не удалось проверить модель');
        checkMs = check.runMs;
      }
      upload?.signal.throwIfAborted();
      if (JSON.stringify(this.current(epoch).local) !== JSON.stringify(s)) throw changed();
      // Commit only after the actual model check. Roll back this client's hold on
      // failure (disk full, settings changed or an interrupted PC upload).
      try {
        if (b) await this.retain(b, next, epoch);
        if (JSON.stringify(this.current(epoch).local) !== JSON.stringify(s)) throw changed();
        upload?.signal.throwIfAborted();
        this.options.write(next);
        this.discovered = true;
      } catch (e) {
        if (b && epoch === this.epoch) await this.retain(b, s, epoch).catch(() => {});
        throw e;
      }
      return { ...await this.snapshot(b, next), checkMs };
    } finally { this.changing = false; }
  }

  async recognize(audio: Buffer, signal: AbortSignal, wantModelName = false) {
    if (this.changing || this.active >= 4) throw new AsrError('Движок занят → повтори позже', 429);
    const epoch = this.epoch;
    const s = this.current(epoch).local;
    if (!s.model) throw missing();
    this.active++;
    let bridge: Bridge | null = null;
    try {
      const b = await this.open(epoch);
      if (!b) throw missing();
      bridge = b;
      const status = await b.request('status', fields(s));
      if (status.verbaConnected !== true && !this.consent && await (this.options.legacy ?? runningVerba)()) throw blocked();
      if (JSON.stringify(this.current(epoch).local) !== JSON.stringify(s)) throw changed();
      if (wantModelName && !this.modelNames.has(s.model)) {
        try {
          const m = await b.request('models');
          if (Array.isArray(m.models)) {
            for (const row of m.models) {
              if (label(row?.id) && hash.test(row.id) && label(row.name)) this.modelNames.set(row.id, row.name);
            }
          }
        } catch {
          // Fall back to the model hash if metadata lookup fails.
        }
      }
      if (signal.aborted) throw new AsrError('Запись отменена', 499);
      const result = await b.request('transcribe', fields(s), audio, signal);
      if (typeof result.text !== 'string' || result.truncated) throw new AsrError('Не удалось распознать всю запись');
      this.pendingRetain = true;
      return { text: result.text.trim(), model: this.modelNames.get(s.model) ?? s.model };
    } finally {
      // Defer retain/release until the last concurrent recognition finishes so `idle: 0` never unloads under another chunk.
      if (this.active === 1 && this.pendingRetain) {
        this.pendingRetain = false;
        if (epoch === this.epoch && bridge) await this.retain(bridge, s, epoch).catch(() => {});
      }
      this.active--;
    }
  }
}
