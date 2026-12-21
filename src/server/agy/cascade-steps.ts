/** Translate agy 1.6's indexed, cumulative steps into the existing chat journal vocabulary.
 * Only keep rendered state. Configs, model signatures, binary media and raw server frames stay out of the journal. */
import { clip } from '../chat/parse.js';
import { isObj, str } from './items.js';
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

function tool(step: AgyStep, index: number, status: string): Obj | null {
  const call = step.metadata?.toolCall;
  if (!call?.id || !call.name) return null;
  let rawInput: Obj = {};
  try {
    const args = JSON.parse(call.argumentsJson || '{}');
    if (isObj(args)) rawInput = args;
  } catch { /* a partial argument */ }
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
  // Persist the command result once, instead of duplicating a growing stdout and argv on every frame.
  const output = status === 'in_progress' ? '' : clip(str(command?.output) ||
    (isObj(combined) ? str(combined.full) || str(combined.truncated) : str(combined)) ||
    str(step.generic?.output) || str(step.metadata?.toolCallOutput));
  if (output) content.push({ type: 'content', content: { type: 'text', text: output } });
  return {
    toolCallId: call.id, name: call.name, rawInput, status, content,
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
