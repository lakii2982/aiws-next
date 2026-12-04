import { AcpClient, AcpError } from './acp.mjs';

export const codexAppProtocol = 'codex-app-server';
export const codexAppArgs = ['app-server', '--listen', 'stdio://'];
const requestTimeoutMs = 12000;

const modelId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(value) ? value : undefined;

// The app server and ACP use the same newline-delimited JSON-RPC transport.
// Codex uses its own method and notification names and never auto-approves tools.
class CodexAppClient extends AcpClient {
  constructor(options) {
    super({ ...options, args: codexAppArgs });
    this.turns = new Map();
  }

  async connect(timeoutMs = requestTimeoutMs) {
    this.start();
    await this.request('initialize', {
      clientInfo: { name: 'aiws-next-bridge', version: '1.0.0' }, capabilities: { experimentalApi: true },
    }, { timeoutMs });
    this.notify('initialized', {});
  }

  turnRecord(id) {
    if (!this.turns.has(id)) this.turns.set(id, { text: '' });
    return this.turns.get(id);
  }

  retainConfigurationChange(change) {
    if (this.configurationChange && (this.configurationChange.kind === 'model_rerouted' || change.kind !== 'model_rerouted')) return;
    this.configurationChange = change;
    this.onConfigurationChange?.(change);
  }

  onMessage(message) {
    const { method, params } = message;
    if (!this.sessionId || params?.threadId !== this.sessionId || message.id !== undefined) {
      return super.onMessage(message);
    }
    if (method === 'thread/settings/updated') {
      const settings = params.threadSettings ?? {};
      const { provider, model, reasoning_effort } = this.expected;
      const changed_fields = [];
      if (settings.model !== undefined && settings.model !== model) changed_fields.push('model');
      if (settings.modelProvider !== undefined && settings.modelProvider !== provider) changed_fields.push('provider');
      if (settings.effort !== undefined && settings.effort !== reasoning_effort) changed_fields.push('reasoning_effort');
      if (changed_fields.length) this.retainConfigurationChange({
        kind: 'settings_changed', observed_at: new Date().toISOString(), changed_fields,
        ...(changed_fields.includes('model') && { from_model: modelId(model), to_model: modelId(settings.model) }),
      });
      return;
    }
    const turnId = params.turnId ?? params.turn?.id;
    if (typeof turnId !== 'string' || !turnId || !this.promptStarted) return;
    const turn = this.turnRecord(turnId);
    if (method === 'model/rerouted' && params.toModel !== this.expected.model) {
      turn.configurationChange ??= { kind: 'model_rerouted', observed_at: new Date().toISOString(),
        from_model: modelId(params.fromModel) ?? modelId(this.expected.model), to_model: modelId(params.toModel) };
      if (turnId === this.turnId) this.retainConfigurationChange(turn.configurationChange);
    }
    if (method === 'turn/started') {
      const onPromptActivity = this.onPromptActivity;
      this.onPromptActivity = null;
      onPromptActivity?.();
    }
    if (method === 'item/completed' && params.item?.type === 'agentMessage') turn.text = params.item.text ?? '';
    if (method === 'thread/tokenUsage/updated') this.usage = params.tokenUsage?.total ?? this.usage;
    if (method === 'turn/completed') {
      turn.finished = params.turn;
      turn.resolve?.(turn.finished);
    }
  }

  failAll(error) {
    super.failAll(error);
    for (const turn of this.turns.values()) turn.reject?.(error);
  }

  async configureExact(configuration, timeoutMs = requestTimeoutMs) {
    const { provider, model, reasoning_effort } = configuration;
    const result = await this.request('thread/start', {
      cwd: this.cwd, ephemeral: true, model, modelProvider: provider,
      config: { model_reasoning_effort: reasoning_effort },
      approvalPolicy: 'never', sandbox: 'workspace-write',
    }, { timeoutMs });
    if (result.model !== model || result.modelProvider !== provider || result.reasoningEffort !== reasoning_effort
      || typeof result.thread?.id !== 'string' || !result.thread.id || result.cwd !== this.cwd
      || result.approvalPolicy !== 'never' || result.sandbox?.type !== 'workspaceWrite') {
      throw new AcpError('Codex did not confirm the requested model, effort and workspace policy');
    }
    this.expected = configuration;
    this.sessionId = result.thread.id;
    return this.sessionId;
  }

  async prompt(text) {
    if (this.configurationChange) throw new AcpError('Codex changed the confirmed settings before prompting');
    this.promptStarted = true;
    const { turn } = await this.request('turn/start', {
      threadId: this.sessionId, input: [{ type: 'text', text }],
    }, { timeoutMs: requestTimeoutMs });
    this.turnId = turn?.id;
    if (!this.turnId || this.exited) throw new AcpError('Codex did not return an active turn', { sessionId: this.sessionId });
    const record = this.turnRecord(this.turnId);
    if (record.configurationChange) this.retainConfigurationChange(record.configurationChange);
    const finished = record.finished ?? await new Promise((resolve, reject) => Object.assign(record, { resolve, reject }));
    if (this.configurationChange) {
      throw new AcpError('Codex reported a change to the confirmed model or reasoning effort', { partialText: record.text, sessionId: this.sessionId });
    }
    if (finished.status !== 'completed') {
      throw new AcpError(finished.error?.message ?? `Codex turn ended with status ${finished.status}`, { partialText: record.text, sessionId: this.sessionId });
    }
    return { text: record.text, stopReason: 'end_turn', usage: this.usage, sessionId: this.sessionId };
  }

  cancel() {
    if (this.turnId) void this.request('turn/interrupt', {
      threadId: this.sessionId, turnId: this.turnId,
    }, { timeoutMs: 4000 }).catch(() => {});
  }
}

export async function availableCodexConfigurations(options) {
  const client = new CodexAppClient(options);
  try {
    await client.connect(4000);
    const [{ config }, { data }] = await Promise.all([
      client.request('config/read', { includeLayers: false, cwd: options.cwd }, { timeoutMs: 6000 }),
      client.request('model/list', { limit: 100, includeHidden: false }, { timeoutMs: 6000 }),
    ]);
    const provider = config?.model_provider ?? 'openai';
    if (typeof provider !== 'string' || !provider || !Array.isArray(data)) return [];
    const configurations = data.flatMap(({ model, supportedReasoningEfforts }) => typeof model === 'string' && model && !/astra/i.test(model)
      && Array.isArray(supportedReasoningEfforts) ? supportedReasoningEfforts.flatMap(({ reasoningEffort }) =>
        typeof reasoningEffort === 'string' && reasoningEffort ? [{ provider, model, reasoning_effort: reasoningEffort }] : []) : []);
    const sample = configurations.find(choice => data.some(model => model.model === choice.model
      && model.defaultReasoningEffort && model.defaultReasoningEffort !== choice.reasoning_effort)) ?? configurations[0];
    if (!sample) return [];
    await client.configureExact(sample, 4000);
    return configurations;
  } finally {
    await client.close();
  }
}

export async function runCodexAppTask({ prompt, exactConfiguration, onSpawn, onSessionId, onConfigured, onPromptActivity, onConfigurationChange, ...options }) {
  const client = new CodexAppClient(options);
  client.onConfigurationChange = onConfigurationChange;
  try {
    const connected = client.connect();
    onSpawn?.(client);
    await connected;
    const sessionId = await client.configureExact(exactConfiguration);
    onSessionId?.(sessionId);
    onConfigured?.();
    client.onPromptActivity = onPromptActivity;
    return await client.prompt(prompt);
  } finally {
    await client.close();
  }
}
