/**
 * Local voice dictation archive for recognition quality evaluation and ASR fine-tuning (T-421).
 *
 * Layout inside `<qedHome>/voice-archive/` (never inside a git project, never created while disabled):
 * - `manifest.jsonl`: one UTF-8 JSON object per line (`audio_filepath`, `text`, `duration`, `engine`, `model`, `timestamp`, `mode`).
 * - `audio/<iso>_<rand>.wav`: canonical 16 kHz, 16-bit signed PCM, mono WAV files.
 *
 * Never writes secrets, keys, account ids or speech text to `server.log`. Enforces a FIFO size quota by
 * rewriting `manifest.jsonl` atomically before deleting pruned WAV files inside `audio/`.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { VoiceArchiveEntry, VoiceArchiveInfo, VoiceArchiveMode, VoiceEngine } from '../../shared/api.js';
import { writeFileAtomic } from '../../shared/store.js';

const TARGET_RATE = 16_000;
const WAV_HEADER_BYTES = 44;
const AUDIO_SUBDIR = 'audio';
const MANIFEST_NAME = 'manifest.jsonl';

export interface NormalizedWav {
  wav: Buffer;
  /** Duration in seconds, rounded to milliseconds (e.g. 3.425). */
  duration: number;
}

function floatToInt16(sample: number): number {
  const s = Math.max(-1, Math.min(1, sample));
  return (s < 0 ? s * 0x8000 : s * 0x7fff) | 0;
}

function encodeCanonicalWav(samples: Int16Array, rate: number): Buffer {
  const dataBytes = samples.length * 2;
  const out = Buffer.allocUnsafe(WAV_HEADER_BYTES + dataBytes);
  out.write('RIFF', 0, 4, 'ascii');
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVE', 8, 4, 'ascii');
  out.write('fmt ', 12, 4, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28); // byteRate
  out.writeUInt16LE(2, 32); // blockAlign
  out.writeUInt16LE(16, 34); // bitsPerSample
  out.write('data', 36, 4, 'ascii');
  out.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    out.writeInt16LE(samples[i], WAV_HEADER_BYTES + i * 2);
  }
  return out;
}

function resampleMono(mono: Float32Array, inputRate: number, targetRate: number): Int16Array {
  if (mono.length === 0) return new Int16Array(0);
  if (inputRate === targetRate) {
    const out = new Int16Array(mono.length);
    for (let i = 0; i < mono.length; i++) out[i] = floatToInt16(mono[i]);
    return out;
  }
  const ratio = inputRate / targetRate;
  if (inputRate > targetRate) {
    // Fractional box-filter downsampling matching ui/src/voice/audio.ts.
    const outLen = Math.max(1, Math.floor(mono.length / ratio));
    const out = new Int16Array(outLen);
    let acc = 0;
    let rem = ratio;
    let written = 0;
    for (let i = 0; i < mono.length && written < outLen; i++) {
      const s = mono[i];
      let w = 1;
      while (w > 1e-12 && written < outLen) {
        if (w < rem) {
          acc += s * w;
          rem -= w;
          w = 0;
        } else {
          acc += s * rem;
          w -= rem;
          out[written++] = floatToInt16(acc / ratio);
          acc = 0;
          rem = ratio;
        }
      }
    }
    return written === out.length ? out : out.subarray(0, written);
  }
  // Linear interpolation upsampling.
  const outLen = Math.max(1, Math.round(mono.length / ratio));
  const out = new Int16Array(outLen);
  const last = mono.length - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.min(last, Math.floor(pos));
    const frac = pos - idx;
    const a = mono[idx];
    const b = idx + 1 <= last ? mono[idx + 1] : a;
    out[i] = floatToInt16(a + (b - a) * frac);
  }
  return out;
}

/**
 * Verifies a RIFF/WAVE PCM16 buffer and ensures canonical 16 kHz, 16-bit, mono WAV format.
 * Returns null for non-WAV or malformed/empty audio so broken bytes are never written to the archive.
 */
export function ensurePcm16Mono16kWav(audio: Buffer): NormalizedWav | null {
  if (audio.length < WAV_HEADER_BYTES) return null;
  if (audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') return null;

  let fmtFound = false;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= audio.length) {
    const id = audio.toString('ascii', offset, offset + 4);
    const size = audio.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (id === 'fmt ') {
      if (size < 16 || bodyStart + 16 > audio.length) return null;
      audioFormat = audio.readUInt16LE(bodyStart);
      channels = audio.readUInt16LE(bodyStart + 2);
      sampleRate = audio.readUInt32LE(bodyStart + 4);
      bitsPerSample = audio.readUInt16LE(bodyStart + 14);
      fmtFound = true;
    } else if (id === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(size, Math.max(0, audio.length - bodyStart));
      break;
    }
    const step = 8 + size + (size & 1);
    if (step <= 8 || offset + step > audio.length) break;
    offset += step;
  }

  if (!fmtFound || dataOffset < 0) return null;
  if (audioFormat !== 1 || bitsPerSample !== 16) return null;
  if (channels < 1 || channels > 8 || sampleRate < 8_000 || sampleRate > 192_000) return null;

  const bytesPerFrame = channels * 2;
  const frameCount = Math.floor(dataSize / bytesPerFrame);
  if (frameCount <= 0) return null;

  // Fast path: already canonical 44-byte 16 kHz mono 16-bit PCM WAV.
  if (
    channels === 1 &&
    sampleRate === TARGET_RATE &&
    dataOffset === WAV_HEADER_BYTES &&
    dataSize === audio.length - WAV_HEADER_BYTES &&
    audio.readUInt32LE(4) === audio.length - 8
  ) {
    return {
      wav: audio,
      duration: Math.round((frameCount / TARGET_RATE) * 1000) / 1000,
    };
  }

  // Mix down to mono and resample to 16 kHz PCM16.
  const mono = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    const base = dataOffset + i * bytesPerFrame;
    for (let ch = 0; ch < channels; ch++) {
      sum += audio.readInt16LE(base + ch * 2) / 32_768;
    }
    mono[i] = sum / channels;
  }
  const pcm16 = resampleMono(mono, sampleRate, TARGET_RATE);
  if (pcm16.length === 0) return null;
  return {
    wav: encodeCanonicalWav(pcm16, TARGET_RATE),
    duration: Math.round((pcm16.length / TARGET_RATE) * 1000) / 1000,
  };
}

export interface VoiceArchiveStoreOptions {
  dir: string;
  log: (line: string) => void;
  now?: () => number;
  /** Bytes per MB (defaults to 1024 * 1024; tests may override to exercise pruning with small buffers). */
  bytesPerMb?: number;
}

export interface SaveArchiveInput {
  audio: Buffer;
  text: string;
  engine: VoiceEngine;
  model: string;
  mode: VoiceArchiveMode;
  maxMb: number;
}

interface ParsedManifestLine {
  raw: string;
  audioPath: string | null;
}

export class VoiceArchiveStore {
  readonly dir: string;
  private readonly audioDir: string;
  private readonly manifestPath: string;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly bytesPerMb: number;
  private cache: { count: number; bytes: number } | null = null;

  constructor(opts: VoiceArchiveStoreOptions) {
    this.dir = path.resolve(opts.dir);
    this.audioDir = path.join(this.dir, AUDIO_SUBDIR);
    this.manifestPath = path.join(this.dir, MANIFEST_NAME);
    this.log = opts.log;
    this.now = opts.now ?? Date.now;
    this.bytesPerMb = opts.bytesPerMb ?? 1024 * 1024;
  }

  /** O(1) cached `{ count, bytes }` for `GET /api/voice` (lazy single read if uncached, never creates folder). */
  cachedStats(): { count: number; bytes: number } {
    if (!this.cache) this.cache = this.scanDisk();
    return { ...this.cache };
  }

  /** Fresh scan from disk for `GET /api/voice/archive` (updates cache, never creates folder). */
  refreshStats(): VoiceArchiveInfo {
    this.cache = this.scanDisk();
    return { ...this.cache, dir: this.dir };
  }

  /** Resolves a manifest `audio_filepath` strictly inside `<dir>/audio/`; returns null on traversal or invalid path. */
  private resolveAudioFile(relPath: string): string | null {
    if (!relPath || path.isAbsolute(relPath) || relPath.includes('\0')) return null;
    const resolved = path.resolve(this.dir, relPath);
    const audioPrefix = this.audioDir.endsWith(path.sep) ? this.audioDir : this.audioDir + path.sep;
    const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const normPrefix = process.platform === 'win32' ? audioPrefix.toLowerCase() : audioPrefix;
    if (!normResolved.startsWith(normPrefix)) return null;
    return resolved;
  }

  private readManifestLines(): ParsedManifestLine[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.manifestPath, 'utf8');
    } catch {
      return [];
    }
    const out: ParsedManifestLine[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let audioPath: string | null = null;
      try {
        const parsed = JSON.parse(trimmed) as { audio_filepath?: unknown };
        if (typeof parsed?.audio_filepath === 'string') audioPath = parsed.audio_filepath;
      } catch {
        // Keep malformed line untouched during scan unless pruned; do not throw.
      }
      out.push({ raw: trimmed, audioPath });
    }
    return out;
  }

  private fileSize(filePath: string): number {
    try {
      const st = fs.statSync(filePath);
      return st.isFile() ? st.size : 0;
    } catch {
      return 0;
    }
  }

  private scanDisk(): { count: number; bytes: number } {
    if (!fs.existsSync(this.dir)) return { count: 0, bytes: 0 };
    const lines = this.readManifestLines();
    let count = 0;
    for (const l of lines) {
      if (!l.audioPath) continue;
      const abs = this.resolveAudioFile(l.audioPath);
      if (abs && this.fileSize(abs) > 0) count++;
    }
    let bytes = this.fileSize(this.manifestPath);
    try {
      for (const entry of fs.readdirSync(this.audioDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        bytes += this.fileSize(path.join(this.audioDir, entry.name));
      }
    } catch {
      // No audio directory yet.
    }
    return { count, bytes };
  }

  /**
   * Saves one successfully transcribed recording (canonical 16 kHz mono WAV + JSONL row) and enforces the size limit.
   * Never throws: disk or format problems are logged without speech text and never break voice transcription.
   */
  save(input: SaveArchiveInput): boolean {
    const text = input.text.trim();
    if (!text) return false;
    const normalized = ensurePcm16Mono16kWav(input.audio);
    if (!normalized) {
      this.log('голосовой ввод (архив): запись не в формате PCM WAV — пропущена');
      return false;
    }
    try {
      fs.mkdirSync(this.audioDir, { recursive: true });
      const ts = new Date(this.now()).toISOString();
      const stamp = ts.replace(/[:.]/g, '-');
      let fileName = '';
      let absWav = '';
      for (let attempt = 0; attempt < 5; attempt++) {
        fileName = `${stamp}_${randomBytes(4).toString('hex')}.wav`;
        absWav = path.join(this.audioDir, fileName);
        try {
          fs.writeFileSync(absWav, normalized.wav, { flag: 'wx' });
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 4) continue;
          throw e;
        }
      }
      const record: VoiceArchiveEntry = {
        audio_filepath: `${AUDIO_SUBDIR}/${fileName}`,
        text,
        duration: normalized.duration,
        engine: input.engine,
        model: input.model,
        timestamp: ts,
        mode: input.mode,
      };
      const line = JSON.stringify(record) + '\n';
      fs.appendFileSync(this.manifestPath, line, 'utf8');
      if (this.cache) {
        this.cache.count += 1;
        this.cache.bytes += normalized.wav.length + Buffer.byteLength(line, 'utf8');
      } else {
        this.cache = this.scanDisk();
      }
      const maxBytes = Math.max(1, Math.floor(input.maxMb * this.bytesPerMb));
      if (this.cache.bytes > maxBytes) {
        this.pruneToBytes(maxBytes, true);
      }
      return true;
    } catch (e) {
      this.log(`голосовой ввод (архив): не удалось сохранить запись — ${(e as Error).message}`);
      this.cache = null;
      return false;
    }
  }

  /** Prunes oldest entries when the existing archive exceeds `maxMb`. Does not create any files when archive is absent. */
  prune(maxMb: number): void {
    if (!fs.existsSync(this.dir)) return;
    const maxBytes = Math.max(1, Math.floor(maxMb * this.bytesPerMb));
    const cur = this.scanDisk();
    this.cache = cur;
    if (cur.bytes <= maxBytes) return;
    this.pruneToBytes(maxBytes, false);
  }

  private pruneToBytes(maxBytes: number, keepNewest: boolean): void {
    const lines = this.readManifestLines();
    if (lines.length === 0) {
      this.cache = this.scanDisk();
      return;
    }
    const lineMeta = lines.map((l) => {
      const abs = l.audioPath ? this.resolveAudioFile(l.audioPath) : null;
      const wavBytes = abs ? this.fileSize(abs) : 0;
      const lineBytes = Buffer.byteLength(l.raw + '\n', 'utf8');
      return { ...l, abs, wavBytes, lineBytes };
    });
    let totalBytes = this.scanDisk().bytes;
    let dropCount = 0;
    const minKeep = keepNewest ? 1 : 0;
    while (totalBytes > maxBytes && lines.length - dropCount > minKeep) {
      const victim = lineMeta[dropCount];
      totalBytes = Math.max(0, totalBytes - victim.wavBytes - victim.lineBytes);
      dropCount++;
    }
    if (dropCount === 0) {
      this.cache = this.scanDisk();
      return;
    }
    const kept = lineMeta.slice(dropCount);
    const victims = lineMeta.slice(0, dropCount);
    // Rewrite manifest atomically FIRST so manifest never points to deleted WAV files on crash.
    if (kept.length > 0) {
      writeFileAtomic(this.manifestPath, kept.map((k) => k.raw).join('\n') + '\n');
    } else {
      try {
        fs.unlinkSync(this.manifestPath);
      } catch {
        // Already removed.
      }
    }
    for (const v of victims) {
      if (!v.abs) continue;
      try {
        fs.unlinkSync(v.abs);
      } catch {
        // Already missing.
      }
    }
    this.cache = this.scanDisk();
  }

  /** Deletes all archived WAV files and `manifest.jsonl`. Safe and no-op when archive does not exist. */
  clear(): VoiceArchiveInfo {
    if (!fs.existsSync(this.dir)) {
      this.cache = { count: 0, bytes: 0 };
      return { count: 0, bytes: 0, dir: this.dir };
    }
    const prev = this.scanDisk().count;
    try {
      if (fs.existsSync(this.audioDir)) {
        for (const entry of fs.readdirSync(this.audioDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const abs = path.join(this.audioDir, entry.name);
          try {
            fs.unlinkSync(abs);
          } catch {
            // Ignore race on removal.
          }
        }
        try {
          fs.rmdirSync(this.audioDir);
        } catch {
          // Non-empty (e.g. user put an unrelated file there) — leave directory intact.
        }
      }
      if (fs.existsSync(this.manifestPath)) {
        try {
          fs.unlinkSync(this.manifestPath);
        } catch {
          // Already removed.
        }
      }
      try {
        fs.rmdirSync(this.dir);
      } catch {
        // Non-empty — leave directory intact.
      }
    } catch (e) {
      this.log(`голосовой ввод (архив): не удалось очистить архив — ${(e as Error).message}`);
    }
    this.cache = this.scanDisk();
    if (prev > 0) this.log(`голосовой ввод (архив): архив очищен (удалено записей: ${prev})`);
    return { ...this.cache, dir: this.dir };
  }
}
