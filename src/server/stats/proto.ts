/**
 * Minimal zero-dependency protobuf wire-format decoder for Antigravity `.db` blobs (`gen_metadata.data`,
 * `steps.metadata`) plus model name normalization & filtering across all three harnesses (T-401).
 */

export interface ProtoField {
  field: number;
  wire: number;
  val?: number;
  buf?: Uint8Array;
}

/** Decodes a protobuf message into its raw wire fields; cleanly stops on truncated or unknown wire types. */
export function decodeProto(buf: Uint8Array): ProtoField[] {
  const out: ProtoField[] = [];
  let i = 0;
  const len = buf.length;
  while (i < len) {
    let tag = 0n;
    let shift = 0n;
    let ok = false;
    while (i < len && shift < 64n) {
      const b = buf[i++];
      tag |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      if ((b & 0x80) === 0) {
        ok = true;
        break;
      }
    }
    if (!ok) break;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field <= 0) break;
    if (wire === 0) {
      let v = 0n;
      let s = 0n;
      let vok = false;
      while (i < len && s < 70n) {
        const b = buf[i++];
        v |= BigInt(b & 0x7f) << s;
        s += 7n;
        if ((b & 0x80) === 0) {
          vok = true;
          break;
        }
      }
      if (!vok) break;
      out.push({ field, wire, val: Number(v) });
    } else if (wire === 1) {
      if (i + 8 > len) break;
      i += 8;
      out.push({ field, wire });
    } else if (wire === 2) {
      let subLen = 0;
      let s = 0;
      let lok = false;
      while (i < len && s < 35) {
        const b = buf[i++];
        subLen |= (b & 0x7f) << s;
        s += 7;
        if ((b & 0x80) === 0) {
          lok = true;
          break;
        }
      }
      if (!lok || subLen < 0 || i + subLen > len) break;
      out.push({ field, wire, buf: buf.subarray(i, i + subLen) });
      i += subLen;
    } else if (wire === 5) {
      if (i + 4 > len) break;
      i += 4;
      out.push({ field, wire });
    } else {
      break;
    }
  }
  return out;
}

const decoder = new TextDecoder('utf-8', { fatal: false });

function bytesToStr(buf: Uint8Array | undefined): string {
  return buf ? decoder.decode(buf) : '';
}

/** Decodes a protobuf `google.protobuf.Timestamp` (`field 1` seconds, `field 2` nanos) to UTC ms. */
export function protoTimestampMs(buf: Uint8Array | undefined): number | null {
  if (!buf || !buf.length) return null;
  let sec = 0;
  let nanos = 0;
  let hasSec = false;
  for (const f of decodeProto(buf)) {
    if (f.field === 1 && f.wire === 0 && f.val !== undefined) {
      sec = f.val;
      hasSec = true;
    } else if (f.field === 2 && f.wire === 0 && f.val !== undefined) {
      nanos = f.val;
    }
  }
  // Plausible Unix timestamp range (2001 .. 2096)
  if (!hasSec || sec < 1_000_000_000 || sec > 4_000_000_000) return null;
  const ms = sec * 1000 + Math.floor(Math.max(0, nanos) / 1_000_000);
  return Number.isFinite(ms) ? ms : null;
}

export interface AgyGenMeta {
  modelEnum: number | null;
  modelSlug: string | null;
  displayName: string | null;
  parentCascadeId: string | null;
  subagentType: string | null;
}

/**
 * Decodes `gen_metadata.data` from an Antigravity SQLite `.db`:
 * supports both nested `field 1` wrapper (current agy) and flat top-level fields.
 */
export function decodeAgyGenMeta(buf: Uint8Array): AgyGenMeta {
  const top = decodeProto(buf);
  const f1 = top.find((x) => x.field === 1 && x.wire === 2)?.buf;
  const fields = f1 ? decodeProto(f1) : top;

  let modelEnum: number | null = null;
  let modelSlug: string | null = null;
  let displayName: string | null = null;
  let parentCascadeId: string | null = null;
  let subagentType: string | null = null;

  for (const f of fields) {
    if (f.field === 3 && f.wire === 0 && f.val !== undefined) {
      modelEnum = f.val;
    } else if (f.field === 20 && f.wire === 0 && f.val !== undefined && modelEnum === null) {
      modelEnum = f.val;
    } else if (f.field === 19 && f.wire === 2 && f.buf) {
      const s = bytesToStr(f.buf).trim();
      if (s) modelSlug = s;
    } else if (f.field === 21 && f.wire === 2 && f.buf) {
      const s = bytesToStr(f.buf).trim();
      if (s) displayName = s;
    } else if (f.field === 20 && f.wire === 2 && f.buf) {
      // Repeated map<string, string> entry: field 1 = key, field 2 = value.
      const entry = decodeProto(f.buf);
      const k = bytesToStr(entry.find((e) => e.field === 1 && e.wire === 2)?.buf);
      const v = bytesToStr(entry.find((e) => e.field === 2 && e.wire === 2)?.buf);
      if (k === 'parent_cascade_id' && v) parentCascadeId = v;
      else if (k === 'subagent_type' && v) subagentType = v;
    }
  }
  return { modelEnum, modelSlug, displayName, parentCascadeId, subagentType };
}

export interface AgyStepUsage {
  modelEnum: number | null;
  inputUncached: number;
  outputTotal: number;
  cacheWrite: number;
  cacheRead: number;
  responseId: string | null;
  thoughtTokens: number;
}

export interface AgyStepMeta {
  createdAtMs: number | null;
  completedAtMs: number | null;
  usage: AgyStepUsage | null;
}

/**
 * Decodes `steps.metadata` from an Antigravity SQLite `.db`:
 * - field 1: `createdAt` Timestamp
 * - fields 6/7/8: lifecycle / `completedAt` Timestamps
 * - field 9: `modelUsage` (f1 enum, f2 input, f3 output, f4 cacheWrite, f5 cacheRead, f7 responseId, f9 thought, f10 response)
 * - field 11: step-level model enum fallback
 */
export function decodeAgyStepMeta(buf: Uint8Array): AgyStepMeta {
  const fields = decodeProto(buf);
  let createdAtMs: number | null = null;
  let completedAtMs: number | null = null;
  let stepModelEnum: number | null = null;
  let usageBuf: Uint8Array | undefined;

  for (const f of fields) {
    if (f.field === 1 && f.wire === 2) {
      const ts = protoTimestampMs(f.buf);
      if (ts !== null) {
        createdAtMs = ts;
        if (completedAtMs === null || ts > completedAtMs) completedAtMs = ts;
      }
    } else if ((f.field === 6 || f.field === 7 || f.field === 8) && f.wire === 2) {
      const ts = protoTimestampMs(f.buf);
      if (ts !== null && (completedAtMs === null || ts > completedAtMs)) completedAtMs = ts;
    } else if (f.field === 9 && f.wire === 2 && f.buf) {
      usageBuf = f.buf;
    } else if (f.field === 11 && f.wire === 0 && f.val !== undefined) {
      stepModelEnum = f.val;
    }
  }

  let usage: AgyStepUsage | null = null;
  if (usageBuf) {
    let modelEnum: number | null = stepModelEnum;
    let inputUncached = 0;
    let outputTotal = 0;
    let cacheWrite = 0;
    let cacheRead = 0;
    let responseId: string | null = null;
    let thoughtTokens = 0;
    let responseTokens = 0;

    for (const f of decodeProto(usageBuf)) {
      if (f.field === 1 && f.wire === 0 && f.val !== undefined) modelEnum = f.val;
      else if (f.field === 2 && f.wire === 0 && f.val !== undefined) inputUncached = Math.max(0, f.val);
      else if (f.field === 3 && f.wire === 0 && f.val !== undefined) outputTotal = Math.max(0, f.val);
      else if (f.field === 4 && f.wire === 0 && f.val !== undefined) cacheWrite = Math.max(0, f.val);
      else if (f.field === 5 && f.wire === 0 && f.val !== undefined) cacheRead = Math.max(0, f.val);
      else if (f.field === 7 && f.wire === 2 && f.buf) {
        const s = bytesToStr(f.buf).trim();
        if (s) responseId = s;
      } else if (f.field === 9 && f.wire === 0 && f.val !== undefined) thoughtTokens = Math.max(0, f.val);
      else if (f.field === 10 && f.wire === 0 && f.val !== undefined) responseTokens = Math.max(0, f.val);
    }

    if (outputTotal === 0 && thoughtTokens + responseTokens > 0) {
      outputTotal = thoughtTokens + responseTokens;
    }
    const clampedThought = Math.min(thoughtTokens, outputTotal);
    const total = inputUncached + cacheRead + cacheWrite + outputTotal;
    if (total > 0 || responseId) {
      usage = {
        modelEnum,
        inputUncached,
        outputTotal,
        cacheWrite,
        cacheRead,
        responseId,
        thoughtTokens: clampedThought,
      };
    }
  }

  return { createdAtMs, completedAtMs, usage };
}

// ---------- model filtering & normalization -----------------------------------------------------

const EXCLUDED_MODEL_RE = /^(?:mock-|fake-|unknown$|test-)/i;
const LEVEL_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const TIERED_LEVEL_RE = /-tiered-(low|medium|high|xhigh|max)$/i;
const DISPLAY_LEVEL_RE = /^(.*\S)\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i;

/** Skips synthetic/mock/fake/unknown model ids across all harnesses. */
export function isExcludedModel(model: string | null | undefined): boolean {
  if (!model) return true;
  const s = model.trim();
  if (!s) return true;
  if (s.startsWith('<')) return true;
  return EXCLUDED_MODEL_RE.test(s);
}

/**
 * Normalizes an Antigravity `(modelSlug, displayName)` pair into a canonical kebab-case model id so display
 * variants of the same enum (e.g. `Gemini 4 Neon (XHigh)` and `Gemini Neon (XHigh)`) merge into one row.
 */
export function normalizeAgyModelName(slug: string | null | undefined, displayName: string | null | undefined): string {
  const cleanSlug = (slug ?? '').trim().toLowerCase();
  const cleanDisplay = (displayName ?? '').trim();

  let level = '';
  let displayBase = cleanDisplay;
  if (cleanDisplay) {
    const dm = DISPLAY_LEVEL_RE.exec(cleanDisplay);
    if (dm) {
      displayBase = dm[1].trim();
      const rawLevel = dm[2].toLowerCase();
      level = rawLevel === 'extra' ? 'xhigh' : rawLevel;
    }
  }

  if (cleanSlug) {
    let base = cleanSlug;
    const tm = TIERED_LEVEL_RE.exec(base);
    if (tm) {
      if (!level) level = tm[1].toLowerCase();
      base = base.slice(0, tm.index);
    } else {
      const lm = LEVEL_SUFFIX_RE.exec(base);
      if (lm) {
        if (!level) level = lm[1].toLowerCase();
        base = base.slice(0, lm.index);
      }
    }
    return level ? `${base}-${level}` : base;
  }

  if (displayBase) {
    const slugged = displayBase
      .toLowerCase()
      .replace(/[^a-z0-9.]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (slugged) return level ? `${slugged}-${level}` : slugged;
  }

  return 'other';
}

/**
 * Picks the better canonical slug for an Antigravity model enum when multiple `.db` rows disagree
 * (prefers slug-derived / versioned names like `gemini-4-neon-xhigh` over unversioned `gemini-neon-xhigh`).
 */
export function preferAgySlug(existing: string | null, candidate: string, fromSlugField: boolean): string {
  if (!existing || existing === 'other') return candidate;
  if (candidate === 'other') return existing;
  const existingHasDigit = /\d/.test(existing);
  const candHasDigit = /\d/.test(candidate);
  if (candHasDigit && !existingHasDigit) return candidate;
  if (existingHasDigit && !candHasDigit) return existing;
  if (fromSlugField && candidate.length >= existing.length) return candidate;
  return existing;
}
