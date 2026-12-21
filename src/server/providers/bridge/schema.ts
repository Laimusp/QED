/**
 * The parameters of Claude Code's tools as the services take them. Claude Code writes JSON Schema 2020-12 (`$schema`,
 * `additionalProperties`, `exclusiveMinimum`, `const`, `allOf`, `anyOf`, `format` — counted on 2.1.317). The OpenAI
 * formats take it as is but `$schema`; Gemini takes the OpenAPI subset of its function declarations only, so for it the
 * schema is cut down to that subset: what is lost is only a check the tool repeats itself.
 */
import { isObj, type Json } from './anthropic.js';

/** Any service: the schema without its `$schema` line. */
export function plainSchema(s: Json): Json {
  const { $schema: _drop, ...rest } = s;
  return rest;
}

const GEMINI_KEYS = new Set(['type', 'format', 'title', 'description', 'nullable', 'enum', 'maxItems', 'minItems', 'properties', 'required', 'minProperties', 'maxProperties', 'minLength', 'maxLength', 'pattern', 'anyOf', 'items', 'minimum', 'maximum']);
const GEMINI_FORMATS: Record<string, Set<string>> = { string: new Set(['enum', 'date-time']), number: new Set(['float', 'double']), integer: new Set(['int32', 'int64']) };

/** `#/$defs/X`, `#/definitions/X` of the root schema; null — not a local reference or not found. */
function localRef(ref: unknown, root: Json): Json | null {
  if (typeof ref !== 'string') return null;
  const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
  if (!m) return null;
  const defs = root[m[1]];
  const name = m[2].replace(/~1/g, '/').replace(/~0/g, '~');
  return isObj(defs) && isObj(defs[name]) ? (defs[name] as Json) : null;
}

/**
 * The schema in Gemini's subset: local `$ref` inlined (a cycle — a plain object), `allOf` merged in, `oneOf` →
 * `anyOf`, `const` → a one-value `enum`, `["x","null"]` → `nullable`.
 */
export function geminiSchema(v: unknown, depth = 0, root?: Json, seen: ReadonlySet<string> = new Set()): Json {
  if (!isObj(v) || depth > 40) return {};
  const top = root ?? v;
  if (typeof v.$ref === 'string') {
    const target = localRef(v.$ref, top);
    if (!target || seen.has(v.$ref)) return { type: 'object', ...(typeof v.description === 'string' ? { description: v.description } : {}) };
    const { $ref: _r, ...rest } = v;
    return geminiSchema({ ...target, ...rest }, depth + 1, top, new Set([...seen, v.$ref]));
  }
  let s: Json = { ...v };
  if (Array.isArray(s.allOf)) {
    const merged: Json = { ...s };
    delete merged.allOf;
    for (const raw of s.allOf) {
      const part = isObj(raw) && typeof raw.$ref === 'string' ? (localRef(raw.$ref, top) ?? {}) : raw;
      if (!isObj(part)) continue;
      for (const [k, x] of Object.entries(part)) {
        if (k === 'properties' && isObj(x)) merged.properties = { ...(isObj(merged.properties) ? merged.properties : {}), ...x };
        else if (k === 'required' && Array.isArray(x)) merged.required = [...new Set([...(Array.isArray(merged.required) ? merged.required : []), ...x])];
        else if (!(k in merged)) merged[k] = x;
      }
    }
    s = merged;
  }
  if (Array.isArray(s.oneOf) && !s.anyOf) s.anyOf = s.oneOf;
  if (s.const !== undefined && s.enum === undefined && typeof s.const === 'string') s.enum = [s.const];
  if (typeof s.exclusiveMinimum === 'number' && s.minimum === undefined) s.minimum = s.exclusiveMinimum;
  if (typeof s.exclusiveMaximum === 'number' && s.maximum === undefined) s.maximum = s.exclusiveMaximum;
  if (Array.isArray(s.type)) {
    const types = s.type.filter((t): t is string => typeof t === 'string');
    const own = types.filter((t) => t !== 'null');
    if (types.includes('null')) s.nullable = true;
    if (own.length === 1) s.type = own[0];
    else {
      delete s.type;
      if (own.length > 1 && !s.anyOf) s.anyOf = own.map((t) => ({ type: t }));
    }
  }
  const out: Json = {};
  for (const [k, x] of Object.entries(s)) {
    if (!GEMINI_KEYS.has(k)) continue;
    if (k === 'properties' && isObj(x)) out.properties = Object.fromEntries(Object.entries(x).map(([p, sub]) => [p, geminiSchema(sub, depth + 1, top, seen)]));
    else if (k === 'items') out.items = geminiSchema(Array.isArray(x) ? x[0] : x, depth + 1, top, seen);
    else if (k === 'anyOf' && Array.isArray(x)) out.anyOf = x.map((sub) => geminiSchema(sub, depth + 1, top, seen));
    else out[k] = x;
  }
  if (typeof out.format === 'string' && !(typeof out.type === 'string' && GEMINI_FORMATS[out.type]?.has(out.format))) delete out.format;
  if (out.enum !== undefined && !(Array.isArray(out.enum) && out.enum.every((e) => typeof e === 'string'))) delete out.enum;
  if (Array.isArray(out.required)) {
    const props = isObj(out.properties) ? out.properties : {};
    const req = out.required.filter((r): r is string => typeof r === 'string' && r in props);
    if (req.length) out.required = req;
    else delete out.required;
  }
  return out;
}

/** A schema of no parameters: Gemini refuses an object with empty `properties` — such a tool goes without parameters. */
export const noParams = (s: Json): boolean => s.type === 'object' && (!isObj(s.properties) || Object.keys(s.properties).length === 0);
