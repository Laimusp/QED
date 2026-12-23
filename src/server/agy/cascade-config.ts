import { pathToFileURL } from 'node:url';
import { isObj, str } from './items.js';
import { splitAgyLevel } from './models.js';

type Obj = Record<string, unknown>;

export type CascadeModelConfigData = {
  clientModelConfigs?: Array<{ modelId?: string; modelOrAlias?: { model?: string }; disabled?: boolean }>;
  defaultOverrideModelConfig?: { modelOrAlias?: { model?: string } };
};

/** Model ids are the CLI names, planModel is an opaque enum supplied by this particular server. */
export class CascadeModels {
  private readonly models = new Map<string, string>();
  current = '';
  private readonly preferred: string;

  constructor(config: CascadeModelConfigData, keepCurrent?: string) {
    for (const m of config.clientModelConfigs ?? []) {
      if (!m.disabled && m.modelId && m.modelOrAlias?.model) this.models.set(m.modelId, m.modelOrAlias.model);
    }
    this.preferred = this.idFor(config.defaultOverrideModelConfig?.modelOrAlias?.model);
    const kept = keepCurrent && this.models.has(keepCurrent) ? keepCurrent : '';
    this.current = kept || this.preferred || this.models.keys().next().value || '';
    if (!this.current) throw new Error('Antigravity не загрузил модели → проверь вход и подключение к сети');
  }

  idFor(model: unknown): string {
    for (const [id, value] of this.models) if (value === model) return id;
    return '';
  }

  choose(id: string): void {
    const level = splitAgyLevel(this.current)?.level;
    const found = this.models.has(id) ? id : [this.preferred, `${id}-${level}`, `${id}-high`, ...this.models.keys()]
      .find(k => this.models.has(k) && splitAgyLevel(k)?.base === id);
    if (!found) throw new Error('Antigravity не предлагает выбранную модель или уровень');
    this.current = found;
  }

  configure(params: Obj): void {
    const split = splitAgyLevel(this.current);
    const value = str(params.value);
    if (params.configId === 'model') this.choose(value);
    else if (params.configId === 'thought_level') {
      if (split) this.choose(`${split.base}-${value}`);
    }
    else this.choose(str(params.modelId));
  }

  get options() {
    const split = splitAgyLevel(this.current);
    return [{ id: 'model', currentValue: split?.base ?? this.current }, { id: 'thought_level', currentValue: split?.level ?? '' }];
  }

  get session() {
    return {
      models: { currentModelId: this.current, availableModels: Array.from(this.models.keys(), modelId => ({ modelId })) },
      configOptions: this.options,
    };
  }

  get planModel() { return this.models.get(this.current)!; }
}

export function additionalPrompt(params: Obj): string {
  const agy = isObj(params._meta) ? params._meta.antigravity : null;
  return isObj(agy) && isObj(agy.systemPrompt) ? str(agy.systemPrompt.append) : '';
}

export function workspaceUris(cwd: string): string[] {
  return [pathToFileURL(cwd).href];
}

const builtins = (words: string) => words.split(' ').map(name => ({ name, builtin: true }));

/** agy 1.6.0's interactive CLI defaults, observed in USER_INPUT.userConfig. Sending just planModel and
 * the QED section replaces the CLI's tools, rules and skills with a single manage_task tool. */
/** agy itself has an isolated profile. Its shell commands keep the owner's profile and network settings. */
export function commandEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    ...(env.USERPROFILE ? { USERPROFILE: env.USERPROFILE } : {}),
    ...(env.HOME ? { HOME: env.HOME } : {}),
    CLOUD_CODE_URL: env.CLOUD_CODE_URL ?? '',
    ANTIGRAVITY_SERVER_CSRF_TOKEN: '',
  };
}

/**
 * The native client sends Connect's application/proto, not JSON. Protobuf merges repeated
 * occurrences of an embedded message. Append only runCommand.env, leaving user input,
 * the model, tools and unknown fields byte-for-byte intact (agy 1.6.0 descriptors).
 */
export function terminalEnvironment(env: NodeJS.ProcessEnv): Buffer {
  const size = (n: number): number[] => n < 128 ? [n] : [(n & 127) | 128, ...size(n >>> 7)];
  const field = (tag: number, data: Buffer) => Buffer.concat([Buffer.from([...size(tag * 8 + 2), ...size(data.length)]), data]);
  const entries = Object.entries(commandEnvironment(env)).map(([key, value]) =>
    field(28, Buffer.concat([field(1, Buffer.from(key)), field(2, Buffer.from(value))])));
  // SendUserCascadeMessageRequest.cascadeConfig.plannerConfig.toolConfig.runCommand
  return field(5, field(1, field(13, field(8, Buffer.concat(entries)))));
}

export function cascadeSettings(cwd: string, planModel: string, system: string, fullAccess = false) {
  const sections = 'identity terminal_sandbox artifacts guidelines work_efficiently communication_style slash_commands messaging mcp_servers skills user_rules cli_overrides user_information subagent_reminder';
  const promptSections: Obj[] = sections.split(' ').map(builtinName => ({ builtinName }));
  if (system) promptSections.push({ custom: { title: 'QED', content: system } });
  return {
    customAgentSpec: { builtinAgent: { defaultAgent: { isGoogle: false, isInteractive: true, surface: 'AGENT_SURFACE_CLI' } } },
    cascadeConfig: {
      dynamicWorkspaceUris: workspaceUris(cwd),
      executorConfig: { useCoreDirect: true },
      plannerConfig: {
        planModel,
        declarativeMixinConfig: {
          promptSections,
          tools: builtins('read_file run_command manage_task send_message schedule write_file edit_file generate_image search_web ask_question'),
          preInvocationHooks: builtins('message_delivery context_summary'),
          postInvocationHooks: builtins('chain_check message_continue_check terminal_step_check max_generator_invocations_check content_filter_check empty_output_continuation_check force_invocation no_tool_call_check'),
          preToolHooks: builtins('battle_mode_tool_args'),
          postToolHooks: fullAccess ? builtins('trusted_cli_grants') : [],
          stopHooks: builtins('goal_stop idle_subagent_guard'),
          toolDecorators: builtins('tool_timestamp output_truncation'),
          forceDisableFundamentalComponents: true,
        },
        customizationDiscoveryConfig: {
          skills: { inheritUser: true, builtinSkillNames: ['agy-customizations', 'antigravity_guide'] },
          agents: { inheritUser: true }, mcp: { inheritUser: true }, hooks: { inheritUser: true },
        },
        toolConfig: {
          runCommand: {
            env: commandEnvironment(),
            autoCommandConfig: { autoExecutionPolicy: fullAccess ? 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER' : 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF' },
            enableTerminalSandbox: !fullAccess,
          },
          permissionConfig: fullAccess ? {
            enterpriseConfig: { enforceWorkspaceValidation: false },
            effectiveGrants: { allow: ['execute_url(*)', 'read_url(*)', 'download_url(*)', 'mcp(*)', 'read_file(*)', 'write_file(*)'] },
            defaultGrants: { allow: ['command(*)', 'unsandboxed(*)'] },
          } : { enterpriseConfig: { enforceWorkspaceValidation: true } },
        },
      },
    },
  };
}
