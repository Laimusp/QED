/**
 * Voice recordings go only to the chosen service. Credentials remain separate across engines.
 * Online engines follow the same network settings as model providers. Requests sharing an id share
 * one recognition and can recover the transcript for VOICE_KEEP_MS after a dropped connection.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { VoiceArchiveStore } from './archive.js';
import { LocalVoice, selection } from './local.js';
import { AsrError, type Bridge } from './asr-bridge.js';
import {
  type LocalSelection,
  AGENT_KINDS,
  DEFAULT_VOICE_HOTKEY,
  MODELS_RETRY_MS,
  MODELS_TTL_MS,
  VOICE_CHUNK_MAX_INFLIGHT,
  VOICE_HOTKEY_OFF,
  VOICE_KEEP_MS,
  chunkBaseFromId,
  chunkIndexFromId,
  formatVoiceHotkey,
  isAgentKind,
  isDefaultVoiceArchive,
  isDefaultVoiceChunking,
  isNetworkAgentMode,
  isNetworkMode,
  isNetworkScope,
  isProxyKind,
  isVoiceEngine,
  normalizeVoiceArchive,
  normalizeVoiceChunking,
  validateVoiceArchiveUpdate,
  validateVoiceChunkLogEvent,
  validateVoiceChunkingUpdate,
  validateVoiceHotkey,
  type NetworkAgents,
  type ProxyKind,
  type TranscribeResponse,
  type VoiceArchiveInfo,
  type VoiceArchiveSaveResponse,
  type VoiceArchiveSettings,
  type VoiceCheckRequest,
  type VoiceCheckResponse,
  type VoiceChunkErrorCode,
  type VoiceChunkLogEvent,
  type VoiceChunking,
  type VoiceEngine,
  type VoiceModel,
  type VoiceModelsResponse,
  type VoiceStatus,
  type VoiceUpdate,
} from '../../shared/api.js';
import { AGENT_LABEL, NETWORK_AGENT_MODE_LABEL, NETWORK_MODE_LABEL, NETWORK_SCOPE_LABEL, PROXY_KIND_LABEL, VOICE_ENGINE_LABEL, proxyLabel } from '../../shared/labels.js';
import { activeProxy, defaultNetworkAgents, networkFile, networkFromRaw, type Network } from './network.js';
import { SpeechHttpError, speechKey, speechModel, speechRequest, speechSettings, speechUrl, type OpenAiSpeech } from './openai.js';
import { writeFileAtomic } from '../../shared/store.js';
import {
  authOfToken,
  CODEX_AUDIO,
  codexAuthFile,
  codexChunkTarget,
  codexLoginRefused,
  codexMessage,
  codexRefusalWords,
  codexTimingWords,
  codexTranscribe,
  codexView,
  codexWarm,
  readCodexAuth,
  silenceWav,
  UpstreamLimiter,
  type CodexAnswer,
  type CodexAuth,
  type CodexLogin,
} from './codex.js';
import { orMessage, orRequest, ReachError, type OrAnswer } from './openrouter.js';
import { isKnownKind, parseProxy, proxyLine, proxyView, withKind, type Proxy } from './proxy.js';

/** The models a voice input takes while none is chosen: the first OpenRouter lists, in this order. */
export const DEFAULT_VOICE_MODELS = ['openai/gpt-4o-mini-transcribe', 'openai/whisper-large-v3-turbo', 'openai/whisper-large-v3', 'openai/whisper-1'];
/** The check: one small request (GET /api/v1/key) — the proxy, the tunnel, TLS, OpenRouter's answer. */
export const CHECK_TIMEOUT_MS = 12_000;
/** A provider has 60 s to answer OpenRouter; the upload from a phone comes on top. */
export const TRANSCRIBE_TIMEOUT_MS = 120_000;
const MODELS_TIMEOUT_MS = 15_000;
/** The recognitions asked with an id, at most this many (the oldest go first). */
export const VOICE_KEEP_MAX = 100;
/** A Codex token lapsing within this long is renewed before the recording goes (the upload and the answer take seconds). */
export const CODEX_RENEW_BEFORE_MS = 60_000;
/** Codex's renewal of its login: the app-server's start (~0.3 s, a cold one up to 20 s) and a request to auth.openai.com. */
export const CODEX_RENEW_TIMEOUT_MS = 30_000;
/** A dictation through Codex this slow, or sent more than once, is logged with where its time went (T-195). */
export const CODEX_SLOW_MS = 3000;
/** A renewal of Codex's login this slow is logged: the recording waited for it. */
const CODEX_RENEW_SLOW_MS = 2000;
/** The kinds tried for a line that does not say it, all at once; the order breaks a tie of the error to show. */
const TRY_KINDS: readonly ProxyKind[] = ['http', 'socks5', 'socks4'];

/** An OpenRouter key as copied: printable, no spaces. */
const KEY_RE = /^[\x21-\x7e]{16,300}$/;
/** An OpenRouter model id: `openai/whisper-1`, `~google/gemini-flash-latest`, `x:free`. */
const MODEL_RE = /^[~A-Za-z0-9][A-Za-z0-9._~:/-]{0,199}$/;

/** A refusal of a voice route: the status and the words for the person («что не так → что сделать»). */
export class VoiceRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra?: { code?: VoiceChunkErrorCode },
  ) {
    super(message);
    this.name = 'VoiceRefusal';
  }
}

export interface VoiceOptions {
  asr?: { connect?(): Promise<Bridge>; legacy?(): Promise<boolean> };
  settingsFile: string;
  log: (line: string) => void;
  /** OpenRouter's address; tests pass a local server */
  base?: string;
  now?: () => number;
  /** Codex's auth.json (`codexAuthFile()`); tests pass a file of their own, App passes active Codex account getter (T-418) */
  codexFile?: string | (() => string);
  /** ChatGPT's dictation (CODEX_TRANSCRIBE_URL); tests pass a local server */
  codexUrl?: string;
  /** no answer this long — the recording goes again (codex.ts `codexHedgeMs` of the body); tests pass a short one */
  codexHedgeMs?: number;
  /**
   * Codex renews its login and gives the new token (app.ts: its app-server, `getAuthStatus` with `refreshToken`); null —
   * no login. Absent — a lapsed token is sent as it is and ChatGPT's refusal says to log in again.
   */
  codexRenew?: () => Promise<string | null>;
  /** Local folder for saved voice dictations (defaults to `<dirname(settingsFile)>/voice-archive`). */
  archiveDir?: string;
  /** Bytes per MB in archive quota checks (defaults to 1024 * 1024; tests may override for small fixtures). */
  archiveBytesPerMb?: number;
}

interface Saved extends Network {
  local: LocalSelection;
  key: string | null;
  openai: OpenAiSpeech;
  model: string | null;
  engine: VoiceEngine;
  hotkey: string | null;
  chunking: VoiceChunking;
  archive: VoiceArchiveSettings;
}

type Patch = { local?: LocalSelection } & Omit<VoiceUpdate, 'openai' | 'chunking' | 'archive'> & {
  openai?: OpenAiSpeech;
  chunking?: VoiceChunking;
  archive?: VoiceArchiveSettings;
};

interface ChunkArchiveSession {
  at: number;
  engine: VoiceEngine;
  model: string;
  chunks: Map<number, string>;
}

interface ChunkDispatchMode {
  kind: 'chunk' | 'fallback';
  target: string;
  id?: string;
}

/** 2-hex-char engine prefix inside the 24-hex-char `chunk_target` so server guards separate engine vs target changes. */
const CHUNK_TARGET_PREFIX: Record<VoiceEngine, string> = {
  openrouter: '01',
  openai: '02',
  codex: 'c0',
  local: '03',
};

function chunkTargetEngine(target: string | null | undefined): VoiceEngine | null {
  if (!target || target.length < 2) return null;
  const p = target.slice(0, 2);
  for (const [engine, prefix] of Object.entries(CHUNK_TARGET_PREFIX)) {
    if (prefix === p) return engine as VoiceEngine;
  }
  return null;
}

function openaiReady(cfg: OpenAiSpeech): boolean {
  if (!cfg.url || !cfg.model) return false;
  try {
    const host = new URL(cfg.url).hostname;
    return !!cfg.key || !['api.openai.com', 'api.groq.com'].includes(host);
  } catch {
    return false;
  }
}

const TAIL_SKIP_REASON_LABEL = {
  silence: 'тишина',
  noise: 'шум',
  click: 'щелчок',
} as const;

function fmtDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  return safe < 1000 ? `${safe} мс` : `${(safe / 1000).toFixed(1).replace('.', ',')} с`;
}

function fmtBytes(bytes: number): string {
  const safe = Math.max(0, Math.round(bytes));
  if (safe < 1024) return `${safe} Б`;
  if (safe < 10 * 1024) return `${(safe / 1024).toFixed(1).replace('.', ',')} КБ`;
  return `${Math.round(safe / 1024)} КБ`;
}

function wavDurationMs(audio: Buffer): number | null {
  if (audio.length <= 44) return null;
  if (audio.subarray(0, 4).toString('ascii') !== 'RIFF' || audio.subarray(8, 12).toString('ascii') !== 'WAVE') return null;
  const byteRate = audio.readUInt32LE(28);
  if (!byteRate || byteRate > 1_000_000) return null;
  return Math.round(((audio.length - 44) / byteRate) * 1000);
}

function fmtAudioMeta(audio: Buffer): string {
  const dur = wavDurationMs(audio);
  return dur !== null ? `${fmtDuration(dur)}, ${fmtBytes(audio.length)}` : fmtBytes(audio.length);
}

function fmtSplitMode(pauseSplit: boolean | undefined): string | null {
  if (pauseSplit === undefined) return null;
  return pauseSplit ? 'паузы вкл' : 'строго по времени';
}

function fmtRequestKind(mode?: ChunkDispatchMode): string {
  if (!mode) return 'целиком';
  if (mode.kind === 'fallback') return 'автооткат';
  const idx = chunkIndexFromId(mode.id);
  return idx !== null ? `часть #${idx}` : 'часть';
}

function fmtAcoustics(e: VoiceChunkLogEvent, includeZeroRun: boolean): string[] {
  const parts: string[] = [];
  if (e.active_ms !== undefined) parts.push(`активно ${fmtDuration(e.active_ms)}`);
  if (e.max_run_ms !== undefined && (includeZeroRun || e.max_run_ms > 0)) parts.push(`подряд ${fmtDuration(e.max_run_ms)}`);
  if (e.peak_db !== undefined && e.threshold_db !== undefined) {
    parts.push(`пик ${e.peak_db} дБ / порог ${e.threshold_db} дБ`);
  }
  return parts;
}

function formatChunkEventLog(e: VoiceChunkLogEvent): string {
  const mode = fmtSplitMode(e.pause_split);
  const partMeta = [fmtDuration(e.duration_ms), ...(e.bytes !== undefined ? [fmtBytes(e.bytes)] : [])].join(', ');
  if (e.kind === 'tail_skipped' || e.kind === 'chunk_skipped') {
    const reason = e.reason ? TAIL_SKIP_REASON_LABEL[e.reason] : 'шум';
    const parts = [reason, partMeta, ...fmtAcoustics(e, false)];
    if (mode) parts.push(mode);
    const label = e.kind === 'tail_skipped' ? `хвост #${e.chunk_index} пропущен` : `часть #${e.chunk_index} пропущена`;
    return `голосовой ввод (по частям): ${label} (${parts.join(', ')})`;
  }
  if (e.kind === 'empty_chunk') {
    const parts = [e.may_speak === false ? 'без речи — принята' : 'возможная речь', partMeta, ...fmtAcoustics(e, true)];
    if (mode) parts.push(mode);
    return `голосовой ввод (по частям): пустая часть #${e.chunk_index} (${parts.join(', ')})`;
  }
  if (e.kind === 'dictation_summary') {
    const outcomeText =
      e.outcome === 'ok'
        ? 'слова получены'
        : e.outcome === 'empty'
          ? 'без слов'
          : e.outcome === 'refused'
            ? 'остановлена'
            : e.outcome === 'cancelled'
              ? 'отменена'
              : 'ошибка';
    const parts: string[] = [];
    if (e.chunks_sent !== undefined) parts.push(`частей ${e.chunks_sent}`);
    if (e.chunks_skipped !== undefined && e.chunks_skipped > 0) parts.push(`пропущено ${e.chunks_skipped}`);
    parts.push(`запись ${partMeta}`);
    if (e.wait_ms !== undefined) parts.push(`ожидание ${fmtDuration(e.wait_ms)}`);
    if (e.tail_skipped) parts.push('хвост пропущен');
    if (e.fallback_used) parts.push('автооткат');
    if (mode) parts.push(mode);
    return `голосовой ввод (по частям): итог — ${outcomeText} (${parts.join(', ')})`;
  }
  // auto_fallback_whole
  const fullMeta = [
    ...(e.full_duration_ms !== undefined ? [fmtDuration(e.full_duration_ms)] : []),
    ...(e.full_bytes !== undefined ? [fmtBytes(e.full_bytes)] : []),
  ].join(' / ');
  const partDetail = [partMeta, ...fmtAcoustics(e, true)].join(', ');
  const detail: string[] = [`часть #${e.chunk_index} (${partDetail})`];
  if (fullMeta) detail.push(`вся запись ${fullMeta}`);
  if (mode) detail.push(mode);
  if (e.status !== undefined) detail.push(`код ${e.status}`);
  if (e.code) detail.push(e.code);
  switch (e.outcome) {
    case 'ok':
      return `голосовой ввод (по частям): автооткат целиком — слова получены (${detail.join(', ')})`;
    case 'empty':
      return `голосовой ввод (по частям): автооткат целиком — снова пустой ответ (${detail.join(', ')})`;
    case 'refused':
      return `голосовой ввод (по частям): автооткат целиком остановлен (${detail.join(', ')})`;
    case 'error':
      return `голосовой ввод (по частям): автооткат целиком — ошибка (${detail.join(', ')})`;
    case 'cancelled':
      return `голосовой ввод (по частям): автооткат целиком отменён пользователем (${detail.join(', ')})`;
    default:
      return `голосовой ввод (по частям): автооткат целиком запущен (${detail.join(', ')})`;
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {});

/** `sk-or-v1-0123…cdef` → `sk-or-v1-…cdef`: enough to tell two keys apart, nothing to use. */
export function maskKey(key: string): string {
  const tail = key.slice(-4);
  const dash = key.lastIndexOf('-', key.length - 5);
  const head = dash > 0 && dash <= 12 ? key.slice(0, dash + 1) : key.slice(0, 3);
  return `${head}…${tail}`;
}

/** Content-Type of the recording → OpenRouter's `input_audio.format`; null — not a sound it takes. */
export function audioFormat(type: string | undefined): string | null {
  const t = (type ?? '').split(';')[0].trim().toLowerCase();
  const map: Record<string, string> = {
    'audio/wav': 'wav',
    'audio/wave': 'wav',
    'audio/x-wav': 'wav',
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mp4': 'm4a',
    'audio/m4a': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/flac': 'flac',
    'audio/x-flac': 'flac',
  };
  return Object.hasOwn(map, t) ? map[t] : null;
}

export class VoiceService {
  private readonly o: VoiceOptions;
  private list: VoiceModel[] | null = null;
  private listAt = 0;
  private listError: string | null = null;
  private listTriedAt = 0;
  private listInflight: Promise<void> | null = null;
  /** the recognitions asked with an id (T-166): going, or their words for VOICE_KEEP_MS after the start; a refusal leaves */
  private readonly asked = new Map<string, { at: number; answer: Promise<TranscribeResponse> }>();
  /** one renewal of Codex's login at a time: two at once would spend the same refresh token twice */
  private renewing: Promise<string | null> | null = null;
  /** shared concurrency cap for chunked recognition requests across engines (T-359, T-413) */
  private readonly chunkLimiter = new UpstreamLimiter(VOICE_CHUNK_MAX_INFLIGHT);
  /** local WAV + JSONL archive for dictation quality evaluation (T-421; untouched while disabled) */
  private readonly archiveStore: VoiceArchiveStore;
  /** server-verified chunk transcripts awaiting full-WAV archive commit on chunked completion (T-421) */
  private readonly chunkArchiveSessions = new Map<string, ChunkArchiveSession>();

  readonly local: LocalVoice;
  private runningLocal = new Map<string, AbortController>();
  private activeTranscriptions = 0;

  /** True while any local or remote speech transcription is in flight (holds server restart). */
  busy(): boolean {
    return this.activeTranscriptions > 0 || this.runningLocal.size > 0;
  }

  constructor(o: VoiceOptions) {
    this.o = o;
    this.archiveStore = new VoiceArchiveStore({
      dir: o.archiveDir ?? path.join(path.dirname(o.settingsFile), 'voice-archive'),
      log: o.log,
      now: o.now,
      bytesPerMb: o.archiveBytesPerMb,
    });
    this.local = new LocalVoice({ ...o.asr, read: () => this.read(), write: local => this.write({ local }) });
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private raw(): Record<string, unknown> {
    try {
      return networkFile(this.o.settingsFile);
    } catch (e) {
      throw new VoiceRefusal(500, (e as Error).message);
    }
  }

  private read(): Saved {
    const raw = this.raw();
    const or = obj(raw.openrouter);
    const voice = obj(raw.voice);
    const key = typeof or.key === 'string' && KEY_RE.test(or.key) ? or.key : null;
    const openai = speechSettings(obj(voice.openai));
    const model = typeof voice.model === 'string' && MODEL_RE.test(voice.model) ? voice.model : null;
    if (voice.engine !== undefined && !isVoiceEngine(voice.engine)) {
      throw new VoiceRefusal(409, 'Неизвестный способ распознавания → обнови QED или выбери другой способ');
    }
    const engine = voice.engine ?? 'openrouter';
    let hotkey: string | null = DEFAULT_VOICE_HOTKEY;
    if (voice.hotkey === VOICE_HOTKEY_OFF || voice.hotkey === null) {
      hotkey = null;
    } else if (typeof voice.hotkey === 'string') {
      const checked = validateVoiceHotkey(voice.hotkey);
      hotkey = checked.ok ? checked.value : DEFAULT_VOICE_HOTKEY;
    }
    const chunking = normalizeVoiceChunking(voice.chunking);
    const archive = normalizeVoiceArchive(voice.archive);
    return { local: selection(voice.local), key, ...networkFromRaw(raw), model, engine, openai, hotkey, chunking, archive };
  }

  /** Merge a validated patch without changing unrelated settings or dropping another engine's key. */
  private write(patch: Patch): void {
    const raw = this.raw();
    const or = obj(raw.openrouter);
    const voice = obj(raw.voice);
    const put = (o: Record<string, unknown>, k: string, v: string | null | undefined) => {
      if (v === undefined) return;
      if (v === null) delete o[k];
      else o[k] = v;
    };
    // Older builds interpret an unrecognised engine as OpenRouter. Keep its credentials
    // out of that legacy route until the user explicitly re-enables an online engine.
    if (patch.local) voice.local = patch.local;
    if ((patch.engine ?? voice.engine) === 'local') {
      if (or.key !== undefined) voice.saved_router_key = or.key;
      delete or.key;
      put(voice, 'saved_router_key', patch.key);
    } else {
      if (voice.saved_router_key !== undefined && or.key === undefined) or.key = voice.saved_router_key;
      delete voice.saved_router_key;
      put(or, 'key', patch.key);
    }
    if (patch.network_mode !== undefined || patch.network_scope !== undefined || patch.network_agents !== undefined || patch.proxy !== undefined) {
      const current = networkFromRaw(raw);
      const network = obj(raw.network);
      const hadAgents = !!network.agents && typeof network.agents === 'object' && !Array.isArray(network.agents);
      const line = patch.proxy === undefined ? (current.proxy ? proxyLine(current.proxy) : null) : patch.proxy;
      const scope = patch.network_scope ?? current.scope;
      const mode =
        patch.network_mode ??
        (patch.proxy === null ? 'direct' : current.mode === 'direct' && patch.proxy !== undefined ? 'strict-proxy' : current.mode);
      const baseAgents = patch.proxy === null ? defaultNetworkAgents('direct') : { ...current.agents };
      const agents: NetworkAgents = {
        claude: patch.network_agents?.claude ?? baseAgents.claude,
        codex: patch.network_agents?.codex ?? baseAgents.codex,
        antigravity: patch.network_agents?.antigravity ?? baseAgents.antigravity,
      };
      const anyAgentProxy = scope === 'split' && AGENT_KINDS.some((a) => agents[a] === 'proxy');
      if ((mode !== 'direct' || anyAgentProxy) && !line) throw new VoiceRefusal(400, 'сначала добавь адрес прокси в настройках сети');
      network.mode = mode;
      put(network, 'proxy', line);
      if (scope === 'split') {
        network.scope = 'split';
        network.agents = agents;
      } else {
        delete network.scope;
        if (hadAgents || patch.network_agents !== undefined) {
          if (patch.proxy === null) delete network.agents;
          else network.agents = agents;
        }
      }
      raw.network = network;
      delete or.proxy;
    }
    if (patch.openai) {
      const openai = obj(voice.openai);
      openai.url = patch.openai.url;
      openai.model = patch.openai.model;
      put(openai, 'key', patch.openai.key ?? null);
      voice.openai = openai;
    }
    put(voice, 'model', patch.model);
    // `openrouter` is the default: not written, so a file of before T-169 and one switched back look the same
    put(voice, 'engine', patch.engine === 'openrouter' ? null : patch.engine);
    // DEFAULT_VOICE_HOTKEY is the default (absent in settings.json); explicit disable writes `'off'`
    if (patch.hotkey !== undefined) {
      put(voice, 'hotkey', patch.hotkey === null ? VOICE_HOTKEY_OFF : patch.hotkey === DEFAULT_VOICE_HOTKEY ? null : patch.hotkey);
    }
    if (patch.chunking !== undefined) {
      if (isDefaultVoiceChunking(patch.chunking)) delete voice.chunking;
      else voice.chunking = { ...patch.chunking };
    }
    if (patch.archive !== undefined) {
      if (isDefaultVoiceArchive(patch.archive)) delete voice.archive;
      else voice.archive = { ...patch.archive };
    }
    if (Object.keys(or).length) raw.openrouter = or;
    else delete raw.openrouter;
    if (Object.keys(voice).length) raw.voice = voice;
    else delete raw.voice;
    writeFileAtomic(this.o.settingsFile, JSON.stringify(raw, null, 2) + '\n');
  }

  private defaultModel(): string {
    const ids = this.list?.map((m) => m.id) ?? [];
    return DEFAULT_VOICE_MODELS.find((id) => ids.includes(id)) ?? (ids.length ? ids[0] : DEFAULT_VOICE_MODELS[0]);
  }

  private target(s: Saved): string {
    let destination: unknown;
    if (s.engine === 'local') {
      const { model, device, language } = s.local;
      destination = [model, device, language];
    } else if (s.engine === 'codex') {
      const login = readCodexAuth(this.codexFile());
      destination = login.login === 'ready' ? codexChunkTarget(login, s) : null;
    } else {
      destination = s.engine === 'openai' ? s.openai : [s.key, s.model ?? this.defaultModel()];
    }
    return createHash('sha256').update(JSON.stringify([s.engine, destination])).digest('hex').slice(0, 24);
  }

  private chunkTarget(s: Saved, login?: CodexLogin): string | undefined {
    if (s.engine === 'local') {
      if (!s.local.model) return undefined;
      const { model, device, language } = s.local;
      return (
        CHUNK_TARGET_PREFIX.local +
        createHash('sha256')
          .update(JSON.stringify(['local', model, device, language]))
          .digest('hex')
          .slice(0, 22)
      );
    }
    const route = s.proxy ? proxyLine(s.proxy) : null;
    if (s.engine === 'codex') {
      const auth = login ?? readCodexAuth(this.codexFile());
      return auth.login === 'ready' ? codexChunkTarget(auth, s) : undefined;
    }
    if (s.engine === 'openrouter') {
      if (!s.key) return undefined;
      return (
        CHUNK_TARGET_PREFIX.openrouter +
        createHash('sha256')
          .update(JSON.stringify(['openrouter', s.key, s.model ?? this.defaultModel(), s.mode, route]))
          .digest('hex')
          .slice(0, 22)
      );
    }
    if (!openaiReady(s.openai)) return undefined;
    return (
      CHUNK_TARGET_PREFIX.openai +
      createHash('sha256')
        .update(JSON.stringify(['openai', s.openai.url, s.openai.model, s.openai.key ?? '', s.mode, route]))
        .digest('hex')
        .slice(0, 22)
    );
  }

  status(): VoiceStatus {
    const s = this.read();
    const login = s.engine === 'local' ? { login: 'none' as const } : readCodexAuth(this.codexFile());
    let chunkTarget: string | undefined;
    if (s.chunking.enabled) {
      if (s.engine === 'local') {
        chunkTarget = this.chunkTarget(s);
      } else {
        try {
          activeProxy(s);
          chunkTarget = this.chunkTarget(s, login);
        } catch {
          chunkTarget = undefined;
        }
      }
    }
    return {
      key: s.key ? maskKey(s.key) : null,
      model: s.model,
      default_model: this.defaultModel(),
      network_mode: s.mode,
      network_scope: s.scope,
      network_agents: { ...s.agents },
      openai: { url: s.openai.url, model: s.openai.model, has_key: !!s.openai.key },
      proxy: s.proxy ? proxyView(s.proxy) : null,
      engine: s.engine,
      ...(s.engine === 'local' ? { local: s.local } : {}),
      voice_target: this.target(s),
      codex: codexView(login),
      hotkey: s.hotkey,
      chunking: { ...s.chunking },
      ...(chunkTarget ? { chunk_target: chunkTarget } : {}),
      archive: { ...s.archive, ...this.archiveStore.cachedStats() },
    };
  }

  /** PATCH /api/voice: checks the form of each field (not the network — POST /api/voice/check does), writes, logs. */
  update(u: VoiceUpdate): VoiceStatus {
    const patch: Patch = {};
    const log: string[] = [];
    if (u.engine !== undefined) {
      if (!isVoiceEngine(u.engine)) throw new VoiceRefusal(400, `распознавание ${JSON.stringify(u.engine)} — нужно одно из: openrouter, codex, openai, local`);
      patch.engine = u.engine;
      log.push(`голосовой ввод: распознаёт ${VOICE_ENGINE_LABEL[u.engine]}`);
    }
    if (u.key !== undefined) {
      if (u.key === null || u.key === '') {
        patch.key = null;
        log.push('голосовой ввод: ключ OpenRouter убран');
      } else {
        const k = typeof u.key === 'string' ? u.key.trim() : '';
        if (!KEY_RE.test(k)) throw new VoiceRefusal(400, 'ключ OpenRouter — строка без пробелов, как её дал сайт (sk-or-v1-…) → скопируй его целиком');
        patch.key = k;
        log.push(`голосовой ввод: ключ OpenRouter ${maskKey(k)} сохранён`);
      }
    }
    if (u.openai !== undefined) {
      if (!u.openai || typeof u.openai !== 'object' || Array.isArray(u.openai)) throw new VoiceRefusal(400, 'параметры распознавания должны быть объектом');
      const prev = this.read().openai;
      const url = u.openai.url === undefined ? prev.url : speechUrl(u.openai.url);
      const model = u.openai.model === undefined ? prev.model : u.openai.model;
      if (!url) throw new VoiceRefusal(400, 'укажи полный адрес HTTPS без пароля и параметров, на этом ПК можно HTTP');
      if (!speechModel(model)) throw new VoiceRefusal(400, 'укажи имя модели без пробелов, например whisper-1');
      const key = u.openai.key === undefined ? (url === prev.url ? prev.key : undefined) : u.openai.key;
      if (key !== undefined && key !== null && key !== '' && !speechKey(key)) throw new VoiceRefusal(400, 'ключ распознавания — строка без пробелов');
      patch.openai = { url, model, ...(key ? { key } : {}) };
    }
    if (u.network_mode !== undefined) {
      if (!isNetworkMode(u.network_mode)) throw new VoiceRefusal(400, 'выбери режим подключения к сети');
      patch.network_mode = u.network_mode;
      log.push(`сеть: ${NETWORK_MODE_LABEL[u.network_mode]}`);
    }
    if (u.network_scope !== undefined) {
      if (!isNetworkScope(u.network_scope)) throw new VoiceRefusal(400, 'выбери общий или раздельный маршрут сети');
      patch.network_scope = u.network_scope;
      log.push(`сеть: маршрут — ${NETWORK_SCOPE_LABEL[u.network_scope].toLowerCase()}`);
    }
    if (u.network_agents !== undefined) {
      if (!u.network_agents || typeof u.network_agents !== 'object' || Array.isArray(u.network_agents)) {
        throw new VoiceRefusal(400, 'маршруты агентов должны быть объектом');
      }
      const nextAgents: Partial<NetworkAgents> = {};
      for (const [k, v] of Object.entries(u.network_agents)) {
        if (!isAgentKind(k)) throw new VoiceRefusal(400, `неизвестный агент ${k}`);
        if (!isNetworkAgentMode(v)) throw new VoiceRefusal(400, `для ${AGENT_LABEL[k]} выбери «Напрямую» или «Через прокси»`);
        nextAgents[k] = v;
        log.push(`сеть: ${AGENT_LABEL[k]} — ${NETWORK_AGENT_MODE_LABEL[v].toLowerCase()}`);
      }
      if (Object.keys(nextAgents).length) patch.network_agents = nextAgents;
    }
    if (u.proxy !== undefined) {
      if (u.proxy === null || (typeof u.proxy === 'string' && !u.proxy.trim())) {
        patch.proxy = null;
        log.push('сеть: прокси убран');
      } else {
        if (typeof u.proxy !== 'string') throw new VoiceRefusal(400, 'прокси — строка');
        const p = parseProxy(u.proxy);
        if ('error' in p) throw new VoiceRefusal(400, `прокси: ${p.error}`);
        if (u.proxy_kind !== undefined && !isProxyKind(u.proxy_kind)) throw new VoiceRefusal(400, `вид прокси ${JSON.stringify(u.proxy_kind)} — нужен один из: http, https, socks4, socks5`);
        const proxy = p.proxy.kind === null && u.proxy_kind ? withKind(p.proxy, u.proxy_kind) : p.proxy;
        patch.proxy = proxyLine(proxy);
        log.push(`сеть: прокси — ${proxyLabel(proxyView(proxy))}`);
      }
    }
    if (u.model !== undefined) {
      if (u.model === null || u.model === '') {
        patch.model = null;
        log.push('голосовой ввод: модель по умолчанию');
      } else {
        if (typeof u.model !== 'string' || !MODEL_RE.test(u.model)) throw new VoiceRefusal(400, `модель ${JSON.stringify(u.model)} — нужно имя модели OpenRouter (openai/whisper-1)`);
        if (this.list?.length && !this.list.some((m) => m.id === u.model)) throw new VoiceRefusal(400, `модели ${u.model} нет в списке OpenRouter → выбери из списка`);
        patch.model = u.model;
        log.push(`голосовой ввод: модель ${u.model}`);
      }
    }
    if (u.hotkey !== undefined) {
      const checked = validateVoiceHotkey(u.hotkey);
      if (!checked.ok) throw new VoiceRefusal(400, checked.error);
      patch.hotkey = checked.value;
      log.push(checked.value ? `голосовой ввод: клавиши записи ${formatVoiceHotkey(checked.value)}` : 'голосовой ввод: клавиши записи выключены');
    }
    let pruneLimit: number | null = null;
    if (u.chunking !== undefined) {
      const checked = validateVoiceChunkingUpdate(u.chunking, this.read().chunking);
      if (!checked.ok) throw new VoiceRefusal(400, checked.error);
      patch.chunking = checked.value;
      log.push(
        checked.value.enabled
          ? `голосовой ввод: по частям вкл (${checked.value.seconds} с, ${checked.value.pause_split ? 'на паузах' : 'строго по времени'})`
          : `голосовой ввод: по частям выкл (${checked.value.seconds} с, ${checked.value.pause_split ? 'на паузах' : 'строго по времени'})`,
      );
    }
    if (u.archive !== undefined) {
      const prevArchive = this.read().archive;
      const checked = validateVoiceArchiveUpdate(u.archive, prevArchive);
      if (!checked.ok) throw new VoiceRefusal(400, checked.error);
      patch.archive = checked.value;
      if (checked.value.max_mb < prevArchive.max_mb) pruneLimit = checked.value.max_mb;
      log.push(
        checked.value.enabled
          ? `голосовой ввод: сохранение записей вкл (до ${checked.value.max_mb} МБ)`
          : `голосовой ввод: сохранение записей выкл (до ${checked.value.max_mb} МБ)`,
      );
    }
    if (Object.keys(patch).length) {
      try {
        this.write(patch);
        if (patch.engine && patch.engine !== 'local') this.local.close();
        if (pruneLimit !== null) this.archiveStore.prune(pruneLimit);
      } catch (e) {
        if (e instanceof VoiceRefusal) throw e;
        throw new VoiceRefusal(500, `настройки не сохранены: ${(e as Error).message}`);
      }
      for (const l of log) this.o.log(l);
    }
    return this.status();
  }

  /**
   * One request through `proxy`: a proxy without its kind — each kind at once, the first that reaches OpenRouter wins
   * (the others are stopped). Returns the answer and the kind it went by.
   */
  private async reach(proxy: Proxy | null, req: (p: (Proxy & { kind: ProxyKind }) | null, signal: AbortSignal) => Promise<OrAnswer>): Promise<{ answer: OrAnswer; proxy: (Proxy & { kind: ProxyKind }) | null }> {
    if (!proxy) return { answer: await req(null, new AbortController().signal), proxy: null };
    if (isKnownKind(proxy)) return { answer: await req(proxy, new AbortController().signal), proxy };
    const stop = new AbortController();
    const tries = TRY_KINDS.map((kind) => {
      const p = withKind(proxy, kind);
      return req(p, stop.signal).then((answer) => ({ answer, proxy: p }));
    });
    try {
      const won = await Promise.any(tries);
      stop.abort();
      return won;
    } catch (e) {
      const errors = (e as AggregateError).errors as Error[];
      // a proxy that spoke one of the kinds and refused (a login, a rule) says more than «not this kind» of the others
      const said = errors.find((x) => x instanceof ReachError && !x.wrongKind);
      throw said ?? errors[0];
    }
  }

  /** Writes the kind a kept proxy turned out to be, if the file still holds that proxy. */
  private learnKind(saved: Proxy, used: (Proxy & { kind: ProxyKind }) | null): void {
    if (!used || saved.kind) return;
    try {
      const now = this.read();
      if (!now.proxy || proxyLine(now.proxy) !== proxyLine(saved)) return;
      this.write({ proxy: proxyLine(used), network_mode: now.mode });
      this.o.log(`сеть: прокси оказался ${PROXY_KIND_LABEL[used.kind]}`);
    } catch {
      // the next use tries the kinds again
    }
  }

  /**
   * The kept proxy with its kind: a proxy kept without it is found out by the small request of the check first, so a
   * recording never goes through two tunnels at once (a proxy that speaks two kinds would bill it twice).
   */
  private async known(saved: Proxy | null): Promise<(Proxy & { kind: ProxyKind }) | null> {
    if (!saved) return null;
    if (isKnownKind(saved)) return saved;
    try {
      const { proxy } = await this.reach({ ...saved, allowDirect: false }, (p, signal) =>
        orRequest({ method: 'GET', path: '/api/v1/key', proxy: p, timeoutMs: CHECK_TIMEOUT_MS, signal, base: this.o.base }),
      );
      this.learnKind(saved, proxy);
      return proxy && { ...proxy, allowDirect: saved.allowDirect };
    } catch (e) {
      if (saved.allowDirect) return null;
      throw e;
    }
  }

  /** POST /api/voice/check. Never throws for the network: what failed is in the answer. */
  async check(r: VoiceCheckRequest): Promise<VoiceCheckResponse> {
    if (r.engine !== undefined && !isVoiceEngine(r.engine)) throw new VoiceRefusal(400, `распознавание ${JSON.stringify(r.engine)} — нужно одно из: openrouter, codex, openai, local`);
    const saved = this.read();
    if (r.engine === 'local') {
      const result = await this.local.settings({ op: 'check' });
      return { ok: true, proxy: null, latency_ms: result.checkMs ?? null };
    }
    let proxy: Proxy | null;
    if (r.engine === 'openai' || r.engine === 'codex') {
      const started = performance.now();
      try {
        let used = saved.mode === 'direct' ? null : saved.proxy;
        if (saved.proxy) saved.proxy.onDirect = () => { used = null; };
        if (r.engine === 'openai') {
          await this.openaiRecognize(saved, silenceWav(), 'audio/wav', CHECK_TIMEOUT_MS);
        } else {
          const answer = await this.codexSend(silenceWav(), CODEX_AUDIO.wav, undefined, saved);
          if (answer.status !== 200) return { proxy: null, ok: false, latency_ms: answer.ms, error: codexRefusalWords(answer.status, codexMessage(answer.json), answer.json) };
          return { proxy: used ? proxyView(used) : null, ok: true, latency_ms: answer.ms };
        }
        return { proxy: used ? proxyView(used) : null, ok: true, latency_ms: Math.round(performance.now() - started) };
      } catch (e) {
        return { proxy: null, ok: false, latency_ms: null, error: (e as Error).message };
      }
    }
    if (saved.mode === 'strict-proxy' && (r.proxy === null || (typeof r.proxy === 'string' && !r.proxy.trim()) || (r.proxy === undefined && !saved.proxy))) {
      return { ok: false, proxy: null, latency_ms: null, error: 'включён обязательный прокси → проверь адрес в настройках сети' };
    }
    const voiceCheck = r.engine === 'openrouter' || r.key !== undefined;
    if (r.proxy === undefined) proxy = voiceCheck ? (saved.mode === 'direct' ? null : saved.proxy) : saved.proxy;
    else if (r.proxy === null || (typeof r.proxy === 'string' && !r.proxy.trim())) proxy = null;
    else {
      if (typeof r.proxy !== 'string') throw new VoiceRefusal(400, 'прокси — строка');
      const p = parseProxy(r.proxy);
      if ('error' in p) throw new VoiceRefusal(400, `прокси: ${p.error}`);
      proxy = p.proxy;
    }
    let key: string | null = saved.key;
    if (r.key !== undefined) {
      const k = typeof r.key === 'string' ? r.key.trim() : '';
      if (!KEY_RE.test(k)) throw new VoiceRefusal(400, 'ключ OpenRouter — строка без пробелов, как её дал сайт (sk-or-v1-…) → скопируй его целиком');
      key = k;
    }
    // GET /api/v1/key: small, answers without a key too (401) — any answer proves the way; with a key it says if it is taken
    try {
      const { answer, proxy: used } = await this.reach(proxy, (p, signal) =>
        orRequest({ method: 'GET', path: '/api/v1/key', key: key ?? undefined, proxy: p, timeoutMs: CHECK_TIMEOUT_MS, signal, base: this.o.base }),
      );
      if (r.proxy === undefined && saved.proxy) this.learnKind(saved.proxy, used);
      const out: VoiceCheckResponse = { proxy: used ? proxyView(used) : null, ok: true, latency_ms: answer.ms };
      if (key) {
        if (answer.status === 200) out.key = { ok: true };
        else if (answer.status === 401 || answer.status === 403) out.key = { ok: false, error: 'OpenRouter не принял ключ → скопируй его заново на openrouter.ai/keys' };
        else out.key = { ok: null, error: `OpenRouter ответил ${answer.status}${orMessage(answer.json) ? `: ${orMessage(answer.json)}` : ''}` };
      }
      return out;
    } catch (e) {
      const out: VoiceCheckResponse = { proxy: proxy ? proxyView(proxy) : null, ok: false, latency_ms: null, error: (e as Error).message };
      if (key) out.key = { ok: null };
      return out;
    }
  }

  /** GET /api/voice/models: OpenRouter's speech-to-text models, kept MODELS_TTL_MS; a failed read is retried after MODELS_RETRY_MS. */
  async models(): Promise<VoiceModelsResponse> {
    if (this.read().engine === 'local') return { models: [] };
    const fresh = this.list && this.now() - this.listAt < MODELS_TTL_MS;
    const mayTry = this.now() - this.listTriedAt >= MODELS_RETRY_MS;
    if (!fresh && mayTry) {
      this.listInflight ??= this.readModels().finally(() => (this.listInflight = null));
      // the first read is waited for; later ones answer with the kept list while the new one comes
      if (!this.list) await this.listInflight;
    }
    return { models: this.list ?? [], ...(this.listError ? { error: this.listError } : {}) };
  }

  private async readModels(): Promise<void> {
    this.listTriedAt = this.now();
    const saved = this.read();
    try {
      const answer = await orRequest({ method: 'GET', path: '/api/v1/models?output_modalities=transcription', proxy: await this.known(activeProxy(saved)), timeoutMs: MODELS_TIMEOUT_MS, base: this.o.base });
      if (answer.status !== 200) throw new ReachError(`OpenRouter ответил ${answer.status}${orMessage(answer.json) ? `: ${orMessage(answer.json)}` : ''}`);
      const data = (answer.json as { data?: unknown } | null)?.data;
      if (!Array.isArray(data)) throw new ReachError('OpenRouter прислал список не того вида');
      const list: VoiceModel[] = [];
      for (const m of data) {
        const id = (m as { id?: unknown }).id;
        const name = (m as { name?: unknown }).name;
        if (typeof id === 'string' && MODEL_RE.test(id)) list.push({ id, name: typeof name === 'string' && name.trim() ? name.trim() : id });
      }
      this.list = list;
      this.listAt = this.now();
      this.listError = null;
    } catch (e) {
      this.listError = `список моделей OpenRouter не прочитан: ${(e as Error).message}`;
    }
  }

  /** GET /api/voice/archive: fresh disk stats and local folder path (never creates folder when absent). */
  archiveInfo(): VoiceArchiveInfo {
    return this.archiveStore.refreshStats();
  }

  /** DELETE /api/voice/archive: removes all saved WAV files and manifest.jsonl. */
  clearArchive(): VoiceArchiveInfo {
    this.chunkArchiveSessions.clear();
    return this.archiveStore.clear();
  }

  /**
   * POST /api/voice/archive/save: commits the full unbroken WAV of a completed chunked dictation
   * using server-verified chunk transcripts (no forged text, idempotent per baseId, no-op when disabled).
   */
  saveChunkedArchive(
    client: string,
    audio: Buffer,
    baseId: string,
    target: string,
    chunkIndices: number[],
  ): VoiceArchiveSaveResponse {
    const archiveCfg = this.read().archive;
    if (!archiveCfg.enabled) return { saved: false };
    const now = this.now();
    for (const [k, v] of this.chunkArchiveSessions) {
      if (now - v.at >= VOICE_KEEP_MS) this.chunkArchiveSessions.delete(k);
    }
    const sessionKey = JSON.stringify([client, baseId, target]);
    const session = this.chunkArchiveSessions.get(sessionKey);
    if (!session) return { saved: false };
    if (!chunkIndices.every((idx) => session.chunks.has(idx))) return { saved: false };
    const text = chunkIndices
      .map((idx) => session.chunks.get(idx) ?? '')
      .filter(Boolean)
      .join(' ')
      .trim();
    this.chunkArchiveSessions.delete(sessionKey);
    if (!text) return { saved: false };
    const saved = this.archiveStore.save({
      audio,
      text,
      engine: session.engine,
      model: session.model,
      mode: 'chunked',
      maxMb: archiveCfg.max_mb,
    });
    return saved ? { saved: true, ...this.archiveStore.cachedStats() } : { saved: false };
  }

  private recordArchivedResult(
    client: string | undefined,
    audio: Buffer,
    text: string,
    engine: VoiceEngine,
    model: string,
    mode?: ChunkDispatchMode,
  ): void {
    if (!client) return;
    let archiveCfg: VoiceArchiveSettings;
    try {
      archiveCfg = this.read().archive;
    } catch {
      return;
    }
    if (!archiveCfg.enabled) return;
    if (mode?.kind === 'chunk') {
      const baseId = chunkBaseFromId(mode.id);
      const idx = chunkIndexFromId(mode.id);
      if (!baseId || idx === null || !mode.target) return;
      const now = this.now();
      for (const [k, v] of this.chunkArchiveSessions) {
        if (now - v.at >= VOICE_KEEP_MS) this.chunkArchiveSessions.delete(k);
      }
      const sessionKey = JSON.stringify([client, baseId, mode.target]);
      let session = this.chunkArchiveSessions.get(sessionKey);
      if (!session) {
        while (this.chunkArchiveSessions.size >= VOICE_KEEP_MAX) {
          this.chunkArchiveSessions.delete(this.chunkArchiveSessions.keys().next().value as string);
        }
        session = { at: now, engine, model, chunks: new Map() };
        this.chunkArchiveSessions.set(sessionKey, session);
      } else {
        session.at = now;
        session.engine = engine;
        session.model = model;
      }
      session.chunks.set(idx, text);
      return;
    }
    if (!text) return;
    this.archiveStore.save({
      audio,
      text,
      engine,
      model,
      mode: mode?.kind === 'fallback' ? 'fallback' : 'whole',
      maxMb: archiveCfg.max_mb,
    });
  }

  /**
   * POST /api/voice/chunk-event: writes privacy-safe chunking diagnostics (tail skipped, empty chunk, auto-fallback)
   * directly to server.log without any speech text or audio bytes (T-388).
   */
  logChunkEvent(raw: unknown): void {
    const checked = validateVoiceChunkLogEvent(raw);
    if (!checked.ok) throw new VoiceRefusal(400, checked.error);
    this.o.log(formatChunkEventLog(checked.value));
  }

  /**
   * POST /api/voice/transcribe: the recording → its words. `id` — the board's name of the recording: the same id again
   * joins the recognition going or gets its words kept; a refusal is not kept, the next ask tries anew.
   * `chunk` — present for early chunks (`?chunk=1&target=…`, T-359) and one-time automatic whole fallbacks
   * (`?fallback=1&target=…`, T-388): verifies engine, setting, network and account match `target` before joining or
   * sending, and caps concurrent upstream Codex sends at 2.
   */
  cancelLocal(client: string, id: string) {
    this.runningLocal.get(JSON.stringify([client, id]))?.abort();
  }

  transcribe(
    audio: Buffer,
    type: string | undefined,
    id?: string | null,
    chunk?: { target?: string | null; fallback?: boolean },
    request: { client: string; local?: boolean; target?: string | null } = { client: 'pc' },
  ): Promise<TranscribeResponse> {
    let saved: Saved;
    let mode: ChunkDispatchMode | undefined;
    let target: string;
    if (chunk) {
      try {
        saved = this.verifyChunkTarget(chunk.target, !!request.local);
        mode = { kind: chunk.fallback ? 'fallback' : 'chunk', target: chunk.target ?? '', id: id ?? undefined };
        target = mode.target;
      } catch (e) {
        if (chunk.fallback && e instanceof VoiceRefusal) {
          this.o.log(
            `голосовой ввод (по частям): автооткат целиком остановлен (${e.status}${e.extra?.code ? `, ${e.extra.code}` : ''}, ${fmtAudioMeta(audio)})`,
          );
        }
        return Promise.reject(e);
      }
    } else {
      try {
        saved = this.read();
        target = this.target(saved);
        if ((saved.engine === 'local') !== !!request.local || (request.local && (!request.target || !id)) ||
            (request.target != null && target !== request.target)) {
          throw new VoiceRefusal(409, 'Способ распознавания изменился → верни прежние настройки и повтори');
        }
      } catch (e) { return Promise.reject(e); }
    }
    if (!id) return this.recognize(saved, audio, type, mode, request.client);
    const key = JSON.stringify([request.client, id, mode?.kind ?? 'whole', target]);
    const now = this.now();
    for (const [k, v] of this.asked) if (now - v.at >= VOICE_KEEP_MS) this.asked.delete(k);
    const had = this.asked.get(key);
    if (had) return had.answer;
    while (this.asked.size >= VOICE_KEEP_MAX) this.asked.delete(this.asked.keys().next().value as string);
    const job = { at: now, answer: request.local
      ? this.recognizeLocal(audio, type, JSON.stringify([request.client, id]), request.client, mode)
      : this.recognize(saved, audio, type, mode, request.client) };
    this.asked.set(key, job);
    job.answer.catch(() => {
      if (this.asked.get(key) === job) this.asked.delete(key);
    });
    return job.answer;
  }

  private verifyChunkTarget(target: string | null | undefined, localRoute = false): Saved {
    const saved = this.read();
    if ((saved.engine === 'local') !== localRoute) {
      throw new VoiceRefusal(409, 'служба распознавания изменилась → ранняя отправка остановлена', { code: 'chunk_engine_changed' });
    }
    const targetEngine = chunkTargetEngine(target);
    if (targetEngine && targetEngine !== saved.engine) {
      throw new VoiceRefusal(409, 'служба распознавания изменилась → ранняя отправка остановлена', { code: 'chunk_engine_changed' });
    }
    if (!saved.chunking.enabled) {
      throw new VoiceRefusal(409, 'распознавание по частям выключено → ранняя отправка остановлена', { code: 'chunk_disabled' });
    }
    if (saved.engine === 'local') {
      if (!saved.local.model) {
        throw new VoiceRefusal(409, 'выбери модель в настройках локальной диктовки');
      }
      if (!target || this.chunkTarget(saved) !== target) {
        throw new VoiceRefusal(409, 'параметры локальной модели изменились → ранняя отправка остановлена', { code: 'chunk_target_changed' });
      }
      return saved;
    }
    try {
      activeProxy(saved);
    } catch (e) {
      throw new VoiceRefusal(502, (e as Error).message, { code: 'chunk_proxy_error' });
    }
    if (saved.engine === 'codex') {
      const login = readCodexAuth(this.codexFile());
      if (login.login !== 'ready') {
        throw new VoiceRefusal(
          409,
          login.login === 'api-key'
            ? 'Codex вошёл по ключу API, а распознаванию нужен вход ChatGPT → войди в Codex через ChatGPT: Настройки → Второе мнение'
            : 'Codex не вошёл в ChatGPT → войди в Codex: Настройки → Второе мнение',
        );
      }
      if (!target || codexChunkTarget(login, saved) !== target) {
        throw new VoiceRefusal(409, 'маршрут или учётная запись изменились → ранняя отправка остановлена', { code: 'chunk_target_changed' });
      }
      return saved;
    }
    if (saved.engine === 'openrouter') {
      if (!saved.key) {
        throw new VoiceRefusal(409, 'голосовой ввод не настроен → вставь ключ OpenRouter: Настройки → Голосовой ввод');
      }
      if (!target || this.chunkTarget(saved) !== target) {
        throw new VoiceRefusal(409, 'настройки распознавания или маршрут изменились → ранняя отправка остановлена', { code: 'chunk_target_changed' });
      }
      return saved;
    }
    if (!saved.openai.url || !saved.openai.model) {
      throw new VoiceRefusal(409, 'укажи адрес и модель в настройках голосового ввода');
    }
    if (!openaiReady(saved.openai)) {
      throw new VoiceRefusal(409, 'вставь ключ сервиса в настройках голосового ввода');
    }
    if (!target || this.chunkTarget(saved) !== target) {
      throw new VoiceRefusal(409, 'настройки распознавания или маршрут изменились → ранняя отправка остановлена', { code: 'chunk_target_changed' });
    }
    return saved;
  }

  private async withChunkLimit<T>(
    mode: ChunkDispatchMode | undefined,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!mode) return fn();
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeoutCtrl.signal]) : timeoutCtrl.signal;
    const release = await this.chunkLimiter.acquire(sig);
    clearTimeout(timer);
    if (!release) {
      if (signal?.aborted) throw new AsrError('Распознавание отменено', 499);
      throw new VoiceRefusal(502, `сервис распознавания не ответил за ${Math.round(timeoutMs / 1000)} с`);
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async recognizeLocal(audio: Buffer, type: string | undefined, key: string, client: string, mode?: ChunkDispatchMode): Promise<TranscribeResponse> {
    this.activeTranscriptions++;
    try {
      return await this.runRecognizeLocal(audio, type, key, client, mode);
    } finally {
      this.activeTranscriptions--;
    }
  }

  private async runRecognizeLocal(audio: Buffer, type: string | undefined, key: string, client: string, mode?: ChunkDispatchMode): Promise<TranscribeResponse> {
    if (audioFormat(type) !== 'wav' || audio.length <= 44 || audio.toString('ascii', 0, 4) !== 'RIFF' ||
        audio.toString('ascii', 8, 12) !== 'WAVE' || audio.readUInt32LE(4) !== audio.length - 8 ||
        audio.readUInt16LE(20) !== 1 || audio.readUInt16LE(22) !== 1 || audio.readUInt32LE(24) !== 16000 ||
        audio.readUInt16LE(34) !== 16) {
      throw new VoiceRefusal(415, 'Не удалось подготовить WAV 16 кГц на этом устройстве → повтори или обнови браузер');
    }
    if (this.runningLocal.has(key)) throw new VoiceRefusal(429, 'Запись уже обрабатывается');
    const controller = new AbortController();
    this.runningLocal.set(key, controller);
    const started = performance.now();
    try {
      const wantModelName = (() => {
        try {
          return this.read().archive.enabled;
        } catch {
          return false;
        }
      })();
      const result = await this.withChunkLimit(mode, controller.signal, TRANSCRIBE_TIMEOUT_MS, async () => {
        if (mode) this.verifyChunkTarget(mode.target, true);
        return this.local.recognize(audio, controller.signal, wantModelName);
      });
      const ms = Math.round(performance.now() - started);
      if (mode?.kind === 'chunk' && !result.text) {
        const idx = chunkIndexFromId(mode.id);
        this.o.log(
          `голосовой ввод (по частям): пустой ответ локальной модели на часть${idx !== null ? ` #${idx}` : ''} (${fmtAudioMeta(audio)}, ответ ${fmtDuration(ms)})`,
        );
      } else if (mode?.kind === 'fallback') {
        this.o.log(
          `голосовой ввод (по частям): автооткат целиком — ${result.text ? 'слова получены' : 'снова пустой ответ'} (${fmtAudioMeta(audio)}, ответ ${fmtDuration(ms)})`,
        );
      }
      this.recordArchivedResult(client, audio, result.text, 'local', result.model, mode);
      return { text: result.text };
    } catch (e) {
      if (mode?.kind === 'fallback') {
        const status = e instanceof VoiceRefusal || e instanceof AsrError ? e.status : 503;
        const code = e instanceof VoiceRefusal ? e.extra?.code : undefined;
        this.o.log(
          `голосовой ввод (по частям): автооткат целиком остановлен (${status}${code ? `, ${code}` : ''}, ${fmtAudioMeta(audio)})`,
        );
      }
      if (mode && e instanceof AsrError && e.status === 429) {
        throw new VoiceRefusal(429, e.message, { code: 'chunk_rate_limited' });
      }
      throw e;
    } finally { this.runningLocal.delete(key); }
  }

  private async recognize(saved: Saved, audio: Buffer, type: string | undefined, mode?: ChunkDispatchMode, client?: string): Promise<TranscribeResponse> {
    this.activeTranscriptions++;
    try {
      return await this.runRecognize(saved, audio, type, mode, client);
    } finally {
      this.activeTranscriptions--;
    }
  }

  private async runRecognize(saved: Saved, audio: Buffer, type: string | undefined, mode?: ChunkDispatchMode, client?: string): Promise<TranscribeResponse> {
    if (saved.engine === 'local') {
      if (mode) throw new VoiceRefusal(409, 'служба распознавания изменилась → ранняя отправка остановлена', { code: 'chunk_engine_changed' });
      throw new VoiceRefusal(409, 'Для локальной диктовки обнови страницу');
    }
    if (saved.engine === 'codex') return this.codexRecognize(audio, type, mode, client);
    if (saved.engine === 'openai') return this.openaiRecognize(saved, audio, type, TRANSCRIBE_TIMEOUT_MS, mode, client);
    if (!saved.key) throw new VoiceRefusal(409, 'голосовой ввод не настроен → вставь ключ OpenRouter: Настройки → Голосовой ввод');
    const format = audioFormat(type);
    if (!format) throw new VoiceRefusal(415, `запись ${type ? `вида ${type.split(';')[0]}` : 'без вида'} OpenRouter не примет → нужен звук wav, webm, ogg, mp4 или mp3`);
    if (!audio.length) throw new VoiceRefusal(400, 'запись пустая → скажи что-нибудь');
    let model = saved.model ?? this.defaultModel();
    let answer: OrAnswer;
    try {
      answer = await this.withChunkLimit(mode, undefined, TRANSCRIBE_TIMEOUT_MS, async () => {
        const fresh = mode ? this.verifyChunkTarget(mode.target, false) : saved;
        try {
          const proxy = await this.known(activeProxy(fresh));
          const ready = mode ? this.verifyChunkTarget(mode.target, false) : fresh;
          if (!ready.key) throw new VoiceRefusal(409, 'голосовой ввод не настроен → вставь ключ OpenRouter: Настройки → Голосовой ввод');
          model = ready.model ?? this.defaultModel();
          return await orRequest({
            method: 'POST',
            path: '/api/v1/audio/transcriptions',
            key: ready.key,
            body: { model, input_audio: { data: audio.toString('base64'), format } },
            proxy,
            timeoutMs: TRANSCRIBE_TIMEOUT_MS,
            base: this.o.base,
          });
        } catch (e) {
          if (e instanceof VoiceRefusal) throw e;
          const why = (e as Error).message;
          this.o.log(`голосовой ввод: OpenRouter недоступен — ${why}`);
          throw new VoiceRefusal(502, fresh.proxy ? `${why} → проверь прокси в настройках` : why);
        }
      });
    } catch (e) {
      if (mode?.kind === 'fallback' && e instanceof VoiceRefusal) {
        this.o.log(
          `голосовой ввод (по частям): автооткат целиком остановлен (${e.status}${e.extra?.code ? `, ${e.extra.code}` : ''}, ${fmtAudioMeta(audio)})`,
        );
      }
      throw e;
    }
    if (answer.status === 200) {
      const text = (answer.json as { text?: unknown } | null)?.text;
      if (typeof text !== 'string') {
        if (mode?.kind === 'fallback') {
          this.o.log(`голосовой ввод (по частям): автооткат целиком — ответ без текста (${fmtAudioMeta(audio)}, ответ ${fmtDuration(answer.ms)})`);
        }
        throw new VoiceRefusal(502, 'OpenRouter ответил без текста → попробуй ещё раз или выбери другую модель');
      }
      const trimmed = text.trim();
      if (mode?.kind === 'chunk' && !trimmed) {
        const idx = chunkIndexFromId(mode.id);
        this.o.log(
          `голосовой ввод (по частям): пустой ответ OpenRouter на часть${idx !== null ? ` #${idx}` : ''} (${fmtAudioMeta(audio)}, ответ ${fmtDuration(answer.ms)})`,
        );
      } else if (mode?.kind === 'fallback') {
        this.o.log(
          `голосовой ввод (по частям): автооткат целиком — ${trimmed ? 'слова получены' : 'снова пустой ответ'} (${fmtAudioMeta(audio)}, ответ ${fmtDuration(answer.ms)})`,
        );
      }
      this.recordArchivedResult(client, audio, trimmed, 'openrouter', model, mode);
      return { text: trimmed };
    }
    const said = orMessage(answer.json);
    const words = refusalWords(answer.status, said, model);
    this.o.log(`голосовой ввод: OpenRouter отказал (${answer.status}) — ${said || words}`);
    if (mode?.kind === 'fallback') {
      this.o.log(`голосовой ввод (по частям): автооткат целиком — отказ ${answer.status} (${fmtAudioMeta(audio)})`);
    }
    if (mode && answer.status === 429) {
      throw new VoiceRefusal(429, words, { code: 'chunk_rate_limited' });
    }
    throw new VoiceRefusal(answer.status >= 500 ? 502 : answer.status === 401 || answer.status === 402 ? 409 : 400, words);
  }

  private async openaiRecognize(saved: Saved, audio: Buffer, type: string | undefined, timeoutMs: number, mode?: ChunkDispatchMode, client?: string): Promise<TranscribeResponse> {
    const format = audioFormat(type);
    if (!format || !CODEX_AUDIO[format]) throw new VoiceRefusal(415, 'нужен звук wav, webm, ogg, mp4 или mp3');
    if (!audio.length) throw new VoiceRefusal(400, 'запись пустая → скажи что-нибудь');
    if (!saved.openai.url || !saved.openai.model) throw new VoiceRefusal(409, 'укажи адрес и модель в настройках голосового ввода');
    let usedModel = saved.openai.model;
    try {
      const { text, ms } = await this.withChunkLimit(mode, undefined, timeoutMs, async () => {
        const fresh = mode ? this.verifyChunkTarget(mode.target, false) : saved;
        usedModel = fresh.openai.model;
        const route = activeProxy(fresh);
        const proxy = route ? withKind(route, route.kind ?? 'http') : null;
        return speechRequest(fresh.openai, audio, format, proxy, timeoutMs);
      });
      if (mode?.kind === 'chunk' && !text) {
        const idx = chunkIndexFromId(mode.id);
        this.o.log(
          `голосовой ввод (по частям): пустой ответ сервиса на часть${idx !== null ? ` #${idx}` : ''} (${fmtAudioMeta(audio)}, ответ ${fmtDuration(ms)})`,
        );
      } else if (mode?.kind === 'fallback') {
        this.o.log(
          `голосовой ввод (по частям): автооткат целиком — ${text ? 'слова получены' : 'снова пустой ответ'} (${fmtAudioMeta(audio)}, ответ ${fmtDuration(ms)})`,
        );
      }
      this.recordArchivedResult(client, audio, text, 'openai', usedModel, mode);
      return { text };
    } catch (e) {
      if (e instanceof VoiceRefusal) {
        if (mode?.kind === 'fallback') {
          this.o.log(
            `голосовой ввод (по частям): автооткат целиком остановлен (${e.status}${e.extra?.code ? `, ${e.extra.code}` : ''}, ${fmtAudioMeta(audio)})`,
          );
        }
        throw e;
      }
      if (mode && e instanceof SpeechHttpError) {
        if (mode.kind === 'fallback') {
          this.o.log(`голосовой ввод (по частям): автооткат целиком — отказ ${e.status} (${fmtAudioMeta(audio)})`);
        }
        if (e.status === 429) throw new VoiceRefusal(429, e.message, { code: 'chunk_rate_limited' });
        if (e.status === 401 || e.status === 403) throw new VoiceRefusal(409, e.message);
      } else if (mode?.kind === 'fallback') {
        this.o.log(`голосовой ввод (по частям): автооткат целиком — ошибка (${fmtAudioMeta(audio)})`);
      }
      throw new VoiceRefusal(502, (e as Error).message);
    }
  }

  // ---------- ChatGPT's dictation by the login of Codex (T-169) ----------------------------------------

  private codexFile(): string {
    return typeof this.o.codexFile === 'function' ? this.o.codexFile() : (this.o.codexFile ?? codexAuthFile());
  }

  /**
   * GET /api/voice?warm=1 at the microphone's press (T-195): with the codex engine a connection to chatgpt.com is opened
   * while the person speaks, and the recording goes over it (5 words: 0.7–1.0 s instead of 1.1–3.6 s). Never waits, never throws;
   * resolves when the connection is there (tests).
   */
  warm(): Promise<boolean> {
    try {
      const saved = this.read();
      if (saved.engine !== 'codex' || saved.mode !== 'direct') return Promise.resolve(false);
    } catch {
      return Promise.resolve(false);
    }
    return codexWarm({ url: this.o.codexUrl });
  }

  /** Codex renews its login (one renewal at a time); null — it could not or there is no login. Never throws. */
  private renew(had: CodexAuth): Promise<CodexAuth | null> {
    // The external login client manages its own network. Never start it for a mandatory proxy.
    if (this.read().mode === 'strict-proxy') return Promise.resolve(null);
    const ask = this.o.codexRenew;
    if (!ask) return Promise.resolve(null);
    if (!this.renewing) {
      const started = performance.now();
      this.renewing = ask()
        .catch((e: Error) => {
          this.o.log(`голосовой ввод: Codex не обновил вход — ${e.message}`);
          return null;
        })
        .finally(() => {
          this.renewing = null;
          const ms = performance.now() - started;
          if (ms >= CODEX_RENEW_SLOW_MS) this.o.log(`голосовой ввод: запись ждала обновления входа Codex ${(ms / 1000).toFixed(1).replace('.', ',')} с`);
        });
    }
    return this.renewing.then((token) => {
      if (!token) return null;
      // Codex wrote the new token into auth.json: the file names the account; the token's claim if the file lags
      const now = readCodexAuth(this.codexFile());
      return now.login === 'ready' && now.token === token ? now : authOfToken(token, had.accountId);
    });
  }

  /**
   * The login from auth.json, renewed first when its token lapses within CODEX_RENEW_BEFORE_MS (`renewed` — the renewal
   * was asked: a refusal after it is not renewed again); no login — a refusal.
   */
  private async codexAuth(): Promise<{ auth: CodexAuth; renewed: boolean }> {
    const l = readCodexAuth(this.codexFile());
    if (l.login !== 'ready') {
      throw new VoiceRefusal(
        409,
        l.login === 'api-key'
          ? 'Codex вошёл по ключу API, а распознаванию нужен вход ChatGPT → войди в Codex через ChatGPT: Настройки → Второе мнение'
          : 'Codex не вошёл в ChatGPT → войди в Codex: Настройки → Второе мнение',
      );
    }
    if (l.expiresAt !== null && l.expiresAt - this.now() < CODEX_RENEW_BEFORE_MS) return { auth: (await this.renew(l)) ?? l, renewed: true };
    return { auth: l, renewed: false };
  }

  /**
   * The recording to ChatGPT; a token ChatGPT refuses (401, a 403 in its JSON) is renewed by Codex and the recording sent
   * once more. The network failing — a refusal 502 in words. A slow or re-sent dictation is logged with where its time
   * went (codexTimingWords): the log shows the hung part next time.
   */
  private async codexSend(
    audio: Buffer,
    format: { type: string; ext: string },
    mode?: ChunkDispatchMode,
    overrideNetwork?: Network,
  ): Promise<CodexAnswer> {
    const guarded = !!mode;
    const assertChunkAllowed = (authForSend?: CodexAuth): Saved => {
      const freshSaved = this.verifyChunkTarget(mode?.target, false);
      if (authForSend && codexChunkTarget(authForSend, freshSaved) !== mode?.target) {
        throw new VoiceRefusal(409, 'учётная запись Codex изменилась → ранняя отправка остановлена', { code: 'chunk_target_changed' });
      }
      return freshSaved;
    };
    const { auth, renewed } = await this.codexAuth();
    if (guarded) assertChunkAllowed(auth);
    const send = async (a: CodexAuth): Promise<CodexAnswer> => {
      let answer: CodexAnswer;
      const network = guarded ? assertChunkAllowed(a) : (overrideNetwork ?? this.read());
      try {
        const route = activeProxy(network);
        const proxy = route ? withKind(route, route.kind ?? 'http') : null;
        answer = await codexTranscribe({
          proxy,
          auth: a,
          audio,
          format,
          timeoutMs: TRANSCRIBE_TIMEOUT_MS,
          url: this.o.codexUrl,
          hedgeMs: this.o.codexHedgeMs,
          ...(guarded
            ? {
                upstreamLimit: this.chunkLimiter,
                beforeSend: (curAuth) => {
                  assertChunkAllowed(curAuth);
                },
              }
            : {}),
        });
      } catch (e) {
        if (e instanceof VoiceRefusal) throw e;
        const why = (e as Error).message;
        this.o.log(`голосовой ввод: ChatGPT недоступен — ${why}`);
        throw new VoiceRefusal(502, `${why} → проверь, что Codex работает на этом ПК`);
      }
      if (answer.tries > 1 || answer.ms >= CODEX_SLOW_MS) {
        this.o.log(`голосовой ввод: ${codexTimingWords(answer)} (${fmtRequestKind(mode)}, ${fmtAudioMeta(audio)})`);
      }
      return answer;
    };
    const answer = await send(auth);
    if (!codexLoginRefused(answer) || renewed) return answer;
    const fresh = await this.renew(auth);
    if (!fresh || fresh.token === auth.token) return answer;
    if (guarded) assertChunkAllowed(fresh);
    this.o.log('голосовой ввод: вход Codex обновлён, запись отправлена ещё раз');
    return send(fresh);
  }

  private async codexRecognize(audio: Buffer, type: string | undefined, mode?: ChunkDispatchMode, client?: string): Promise<TranscribeResponse> {
    const fmt = audioFormat(type);
    const format = fmt ? CODEX_AUDIO[fmt] : undefined;
    if (!format) throw new VoiceRefusal(415, `запись ${type ? `вида ${type.split(';')[0]}` : 'без вида'} ChatGPT не примет → нужен звук wav, webm, ogg, mp4 или mp3`);
    if (!audio.length) throw new VoiceRefusal(400, 'запись пустая → скажи что-нибудь');
    let answer: CodexAnswer;
    try {
      answer = await this.codexSend(audio, format, mode);
    } catch (e) {
      if (mode?.kind === 'fallback' && e instanceof VoiceRefusal) {
        this.o.log(
          `голосовой ввод (по частям): автооткат целиком остановлен (${e.status}${e.extra?.code ? `, ${e.extra.code}` : ''}, ${fmtAudioMeta(audio)})`,
        );
      }
      throw e;
    }
    if (answer.status === 200) {
      const text = (answer.json as { text?: unknown } | null)?.text;
      if (typeof text !== 'string') {
        if (mode?.kind === 'fallback') {
          this.o.log(`голосовой ввод (по частям): автооткат целиком — ответ без текста (${fmtAudioMeta(audio)}, ответ ${fmtDuration(answer.ms)})`);
        }
        throw new VoiceRefusal(502, 'ChatGPT ответил без текста → повтори запись');
      }
      const trimmed = text.trim();
      if (mode?.kind === 'chunk' && !trimmed) {
        const idx = chunkIndexFromId(mode.id);
        this.o.log(
          `голосовой ввод (по частям): пустой ответ ChatGPT на часть${idx !== null ? ` #${idx}` : ''} (${fmtAudioMeta(audio)}, ответ ${fmtDuration(answer.ms)})`,
        );
      } else if (mode?.kind === 'fallback') {
        this.o.log(
          `голосовой ввод (по частям): автооткат целиком — ${trimmed ? 'слова получены' : 'снова пустой ответ'} (${fmtAudioMeta(audio)}, ответ ${fmtDuration(answer.ms)})`,
        );
      }
      this.recordArchivedResult(client, audio, trimmed, 'codex', 'chatgpt-transcribe', mode);
      return { text: trimmed };
    }
    const said = codexMessage(answer.json);
    const words = codexRefusalWords(answer.status, said, answer.json);
    this.o.log(`голосовой ввод: ChatGPT отказал (${answer.status}) — ${said || words}`);
    if (mode?.kind === 'fallback') {
      this.o.log(`голосовой ввод (по частям): автооткат целиком — отказ ${answer.status} (${fmtAudioMeta(audio)})`);
    }
    if (mode && answer.status === 429) {
      throw new VoiceRefusal(429, words, { code: 'chunk_rate_limited' });
    }
    // 409 — the settings (log in again); a 403 of the site's guard is the way: «Повторить» may go once it is back
    throw new VoiceRefusal(codexLoginRefused(answer) ? 409 : answer.status >= 500 || answer.status === 403 ? 502 : 400, words);
  }
}

/** OpenRouter's refusal of a transcription in the person's words; its own message after a colon when it has one. */
export function refusalWords(status: number, said: string, model: string): string {
  const tail = said ? `: ${said}` : '';
  switch (status) {
    case 401:
      return 'OpenRouter не принял ключ → вставь его заново: Настройки → Голосовой ввод';
    case 402:
      return 'на счету OpenRouter не хватает денег → пополни баланс на openrouter.ai/credits';
    case 404:
      return `у OpenRouter нет модели ${model} → выбери другую в настройках${tail}`;
    case 408:
    case 504:
      return 'модель не успела распознать запись → запиши короче или повтори';
    case 413:
      return 'запись слишком большая для OpenRouter → запиши короче';
    case 429:
      return 'OpenRouter просит подождать → повтори через минуту';
    default:
      return status >= 500 ? `OpenRouter не справился (${status})${tail} → повтори позже` : `OpenRouter отказал (${status})${tail}`;
  }
}
