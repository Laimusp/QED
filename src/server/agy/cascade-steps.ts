/** Translate agy 1.6's indexed, cumulative steps into the existing chat journal vocabulary.
 * Only keep rendered state. Configs, model signatures, binary media and raw server frames stay out of the journal. */
import { clip } from '../chat/parse.js';
import { READ_TOOLS, isObj, num, str, stripStepOutputPrefixes } from './items.js';
import type { AgyStep } from './ls.js';
import { stepChange } from './undo.js';

type Obj = Record<string, unknown>;
export type Question = NonNullable<NonNullable<AgyStep['askQuestion']>['questions']>[number] & { selectedOptionIds?: string[]; isMultiSelect?: boolean };

export function userParts(input: NonNullable<AgyStep['userInput']>): Obj[] {
  const text = input.items?.map(i => str(i.text)).filter(Boolean).join('\n') || input.userResponse || '';
  const parts: Obj[] = text ? [{ type: 'text', text }] : [];
  for (const media of input.media ?? []) {
    if (isObj(media)) parts.push({ type: 'image', mimeType: media.mimeType, data: '' });
  }
  return parts;
}

export function questionResponse(questions: Question[], answers: Record<string, string>): Obj {
  return {
    responses: questions.map(q => {
      const name = q.question ?? '';
      const answer = Object.hasOwn(answers, name) ? answers[name]?.trim() : '';
      // Keep arbitrary write-ins intact. An option itself can contain a comma.
      const exact = q.options?.find(o => o.text === answer && o.id);
      const selected = exact ? [exact] : [];
      if (answer && !exact && q.isMultiSelect) {
        let rest = answer;
        const options = [...(q.options ?? [])].sort((a, b) => (b.text?.length ?? 0) - (a.text?.length ?? 0));
        while (rest) {
          const match = options.find(o => o.text && o.id && !selected.includes(o) &&
            (rest === o.text || rest.startsWith(o.text + ',')));
          if (!match || rest === match.text + ',') { selected.length = 0; break; }
          selected.push(match);
          rest = rest.slice(match.text!.length + 1).trimStart();
        }
      }
      return {
        question: q.question, options: q.options, isMultiSelect: q.isMultiSelect,
        ...(!answer ? { skipped: true } : selected?.length ? { selectedOptionIds: selected.map(o => o.id) } : { writeInResponse: answer }),
      };
    }),
  };
}

/** Approval of an explicit permission only. Never fabricate a person's answer to an elicitation. */
export function approval(step: AgyStep): Obj | null {
  const r = step.requestedInteraction;
  if (!r) return null;
  if (r.permission) return { permission: { allow: true, scope: 'PERMISSION_SCOPE_ONCE' } };
  if (r.filePermission) return { filePermission: { allow: true, scope: 'PERMISSION_SCOPE_ONCE' } };
  for (const kind of ['runCommand', 'mcp', 'readUrlContent', 'sendCommandInput']) {
    if (r[kind]) return { [kind]: { confirm: true } };
  }
  return null;
}

function stepErrorText(step: AgyStep): string {
  const err = step.error;
  if (!err) return '';
  if (typeof err === 'string') return err;
  return str(err.userErrorMessage) || str(err.shortError) || str(err.modelErrorMessage) || str(err.fullError);
}

function genericStepResult(step: AgyStep): string {
  const result = step.generic?.result;
  if (typeof result === 'string' && result) return stripStepOutputPrefixes(result);
  if (isObj(result)) {
    const inline = str(result.result);
    if (inline) return stripStepOutputPrefixes(inline);
    const uri = str(result.fullOutputUri);
    if (uri) return `The output was large and was saved to: ${uri}`;
  }
  return '';
}

/** Extracts text output from agy 1.6 MCP steps (`CORTEX_STEP_TYPE_MCP_TOOL` or `CORTEX_STEP_TYPE_GENERIC` `call_mcp_tool` / `mcp_*`). */
function mcpStepOutput(step: AgyStep, toolName: string): string {
  const mcp = step.mcpTool;
  if (mcp) {
    const inline = str(mcp.resultString);
    if (inline) return stripStepOutputPrefixes(inline);
    const uri = str(mcp.resultUri);
    if (uri) return `The output was large and was saved to: ${uri}`;
  }
  if (toolName !== 'call_mcp_tool' && !toolName.startsWith('mcp_')) return '';
  return genericStepResult(step);
}

/** Extracts text output for READ tools (`viewFile`, `viewFileOutline`, or `generic.result` of `READ_TOOLS`). Never opens non-READ generic steps such as `invoke_subagent`. */
function readStepOutput(step: AgyStep, toolName: string): string {
  if (toolName === 'invoke_subagent' || toolName === 'browser_subagent') return '';
  const vf = step.viewFile;
  if (vf) {
    const inline = str(vf.content) || str(vf.rawContent);
    if (inline) return stripStepOutputPrefixes(inline);
  }
  const vfo = step.viewFileOutline;
  if (vfo) {
    const inline =
      str(vfo.contents) ||
      str(vfo.rawContent) ||
      (Array.isArray(vfo.outlineItems) ? vfo.outlineItems.filter((x): x is string => typeof x === 'string' && !!x).join('\n') : '');
    if (inline) return stripStepOutputPrefixes(inline);
  }
  if (!READ_TOOLS.has(toolName)) return '';
  return genericStepResult(step);
}

function tool(step: AgyStep, index: number, status: string): Obj | null {
  const baseCall = step.metadata?.toolCall ?? step.mcpTool?.toolCall;
  const modCall = step.metadata?.modifiedToolCall;
  const callId = modCall?.id || baseCall?.id;
  const rawName = modCall?.name || baseCall?.name;
  const argsJson = modCall?.argumentsJson || baseCall?.argumentsJson;
  if (!callId || !rawName) return null;
  const cleanName = rawName.replace(/^default_api:/, '');
  const name =
    step.mcpTool?.serverName && cleanName !== 'call_mcp_tool' && !cleanName.startsWith('mcp_')
      ? `mcp__${step.mcpTool.serverName}__${cleanName}`
      : cleanName;
  let rawInput: Obj = {};
  try {
    const args = JSON.parse(argsJson || '{}');
    if (isObj(args)) rawInput = args;
  } catch { /* a partial argument */ }
  const vf = step.viewFile;
  if (vf) {
    if (!rawInput.AbsolutePath && !rawInput.Path && !rawInput.file_path && str(vf.absolutePathUri)) {
      rawInput.AbsolutePath = vf.absolutePathUri;
    }
    if (
      rawInput.StartLine === undefined &&
      rawInput.startLine === undefined &&
      rawInput.start_line === undefined &&
      rawInput.offset === undefined &&
      rawInput.Offset === undefined
    ) {
      const s = num(vf.startLine);
      if (s !== undefined && s > 0) rawInput.StartLine = s;
    }
    if (
      rawInput.EndLine === undefined &&
      rawInput.endLine === undefined &&
      rawInput.end_line === undefined &&
      rawInput.limit === undefined &&
      rawInput.Limit === undefined
    ) {
      const e = num(vf.endLine);
      if (e !== undefined && e > 0) rawInput.EndLine = e;
    }
  }
  const vfo = step.viewFileOutline;
  if (vfo && !rawInput.AbsolutePath && !rawInput.Path && !rawInput.file_path && str(vfo.absolutePathUri)) {
    rawInput.AbsolutePath = vfo.absolutePathUri;
  }
  const questions: Question[] = step.askQuestion?.questions ?? [];
  const answers: Record<string, string> = {};
  if (questions.length) {
    rawInput.questions = questions.map(q => {
      const selected = q.selectedOptionIds ?? q.selectedOptions;
      const text = q.writeInResponse || q.options?.filter(o => o.id && selected?.includes(o.id)).map(o => o.text).join(', ');
      if (text && q.question) answers[q.question] = text;
      return { question: q.question, options: q.options?.map(o => o.text), isMultiSelect: q.isMultiSelect };
    });
  }
  const content: Obj[] = [];
  const edit = stepChange(step, index);
  if (edit && 'change' in edit && edit.change.whole) {
    const { path, whole } = edit.change;
    content.push({ type: 'diff', path, oldText: whole.before, newText: whole.after });
  }
  const command = step.runCommand;
  const combined = command?.combinedOutput ?? command?.combinedOutputSnapshot;
  // Persist the tool result once, instead of duplicating a growing stdout and argv on every frame.
  const rawOutputText = status === 'in_progress' ? '' : (
    str(command?.output) ||
    (isObj(combined) ? str(combined.full) || str(combined.truncated) : str(combined)) ||
    mcpStepOutput(step, cleanName) ||
    readStepOutput(step, cleanName) ||
    str(step.generic?.output) ||
    str(step.metadata?.toolCallOutput) ||
    (status === 'failed' ? stepErrorText(step) : '')
  );
  const output = rawOutputText ? clip(rawOutputText) : '';
  if (output) content.push({ type: 'content', content: { type: 'text', text: output } });
  return {
    toolCallId: callId, name, rawInput, status, content,
    rawOutput: { output, exit_code: command?.exitCode, ...(Object.keys(answers).length ? { answers } : {}) },
  };
}

export class StepJournal {
  private readonly seen = new Map<number, { text: string; thought: string; call: string; user: boolean }>();
  readonly usage = new Map<number, { inputTokens: number; outputTokens: number; cachedReadTokens: number }>();
  constructor(private readonly emit: (update: Obj) => void) {}

  /** True only for a newly observed USER_INPUT. A partial step can arrive before its payload. */
  apply(index: number, step: AgyStep, replay: boolean, late = false): boolean {
    const previous = this.seen.get(index) ?? { text: '', thought: '', call: '', user: false };
    const newInput = !!step.userInput && !previous.user && userParts(step.userInput).length > 0;
    if (newInput) previous.user = true;
    this.seen.set(index, previous);
    if (step.userInput && newInput && replay) {
      for (const content of userParts(step.userInput)) this.emit({ sessionUpdate: 'user_message_chunk', stepIndex: index, content });
    }
    const p = step.plannerResponse;
    if (p) {
      const thought = p.thinking ?? '';
      if (thought && thought !== previous.thought) {
        const delta = !!previous.thought && thought.startsWith(previous.thought);
        this.emit({ sessionUpdate: 'agent_thought_chunk', stepIndex: index, late, delta, replace: !delta && !!previous.thought,
          content: { type: 'text', text: delta ? thought.slice(previous.thought.length) : thought } });
        previous.thought = thought;
      }
      const text = p.modifiedResponse || p.response || '';
      if (text && text !== previous.text) {
        const append = text.startsWith(previous.text);
        this.emit({ sessionUpdate: 'agent_message_chunk', stepIndex: index, late, continuation: !!previous.text, replace: !append, content: { type: 'text', text: append ? text.slice(previous.text.length) : text } });
        previous.text = text;
      }
      const u = step.metadata?.modelUsage;
      if (!replay && !late && isObj(u)) this.usage.set(index, {
        inputTokens: Number(u.inputTokens) || 0, outputTokens: Number(u.outputTokens) || 0, cachedReadTokens: Number(u.cacheReadTokens) || 0,
      });
    }
    const status = step.status?.endsWith('_DONE') ? 'completed' :
      /_(ERROR|INVALID|FAILED|DENIED|CANCELED|CANCELLED|INTERRUPTED|CLEARED)$/.test(step.status ?? '') ? 'failed' : 'in_progress';
    const call = tool(step, index, status);
    if (call && (call.name !== 'ask_question' || status !== 'in_progress' || step.status?.endsWith('_WAITING'))) {
      const signature = JSON.stringify(call);
      if (previous.call !== signature) {
        const args = call.rawInput as Obj;
        const list = args.steps ?? args.entries ?? args.todos;
        if (call.name === 'update_steps' && Array.isArray(list)) {
          if (status === 'completed') this.emit({
            sessionUpdate: 'plan', stepIndex: index,
            entries: list.filter(isObj).map(x => ({
              content: str(x.title) || str(x.content),
              status: x.status === 'done' ? 'completed' : str(x.status),
            })),
          });
        } else this.emit({ sessionUpdate: previous.call ? 'tool_call_update' : 'tool_call', late, ...call });
        previous.call = signature;
      }
    }
    return newInput;
  }

  takeUsage() {
    const usage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 };
    for (const u of this.usage.values()) {
      usage.inputTokens += u.inputTokens;
      usage.outputTokens += u.outputTokens;
      usage.cachedReadTokens += u.cachedReadTokens;
    }
    this.usage.clear();
    return usage;
  }
}
