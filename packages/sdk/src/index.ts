import type { ApiKeyRecord, ApiScope, ResourceGrant } from '../../api-auth/src/contracts.ts';
import type {
  SandboxBackend,
  SandboxContainerInstance,
  SandboxRecord,
  SandboxSnapshotRecord,
} from '../../sandbox/src/contracts.ts';
import type {
  AcpEngineConfig,
  RuntimeEngineConfig,
  RuntimeEvent,
  RuntimeRunRecord,
  RuntimeSessionRecord,
  SessionVisibility,
} from '../../runtime-protocol/src/contracts.ts';
import type { AgUiEvent, EventProtocol, JsonPatchOp } from '../../runtime-protocol/src/ag-ui.ts';
import type { PendingInterrupt } from '../../runtime-protocol/src/interrupts.ts';
import type { AgentRevision, AgentSpec, ClientPlugin, ClientPluginInput, EnvironmentRecord } from '../../control-plane/src/contracts.ts';
import type { GitAccount, GitIdentity, GitPluginConfig, RedactedGitAccount, RedactedGitConfig } from '../../native-git/src/config.ts';

export interface PluginCatalogEntry {
  id: string;
  title: string;
  description: string;
  workspace: boolean;
  schema: unknown;
  defaults: Record<string, unknown>;
}

export interface CredentialStatus {
  ref: string;
  configured: boolean;
  source?: string;
  writable?: boolean;
}

export interface RedactedMcpServer {
  name: string;
  url: string;
  headerNames: string[];
  toolCallTimeoutMs: number;
  enabled: boolean;
}

export interface McpServerInput {
  name: string;
  url: string;
  headers?: Record<string, string>;
  toolCallTimeoutMs?: number;
  enabled?: boolean;
}

export interface ModelSelectionInput {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface BuiltinConfigSchemaEntry {
  namespace: string;
  title: string;
  description: string;
  schema: Record<string, unknown>;
}

export interface EnvironmentConfigView {
  revision: number;
  models: {
    baseModel: ModelSelectionInput;
    defaultModel?: ModelSelectionInput;
    deepseek: Record<string, unknown>;
    piAi: Record<string, unknown>;
  };
  mcpServers: RedactedMcpServer[];
  git: RedactedGitConfig;
  workspaceRuntime: { shell: 'auto' | 'worker' | 'container'; containerInstance: 'basic' | 'standard-1' | 'standard-2' };
  permissions: { defaultPreset?: string };
  loop: { maxParallelToolCalls: number };
  subagents: Record<string, unknown>;
  profileEnablement: Record<string, boolean>;
  credentials: CredentialStatus[];
  namespaces: Array<{ ns: string; revision: number; value: Record<string, unknown>; schema?: unknown }>;
}

export type {
  ApiKeyRecord,
  ApiScope,
  ResourceGrant,
  SandboxBackend,
  SandboxContainerInstance,
  SandboxRecord,
  SandboxSnapshotRecord,
  AcpEngineConfig,
  RuntimeEngineConfig,
  RuntimeEvent,
  RuntimeRunRecord,
  RuntimeSessionRecord,
  SessionVisibility,
  AgUiEvent,
  EventProtocol,
  JsonPatchOp,
  PendingInterrupt,
  AgentRevision,
  AgentSpec,
  ClientPlugin,
  ClientPluginInput,
  EnvironmentRecord,
  GitAccount,
  GitIdentity,
  GitPluginConfig,
  RedactedGitAccount,
  RedactedGitConfig,
};

export interface WeftClientOptions {
  baseUrl: string;
  apiKey: string;
  environmentId?: string;
  endUserId?: string;
  fetch?: (input: string, init?: RequestInit) => Promise<{
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
    body: ReadableStream<Uint8Array> | null;
  }>;
}

export class WeftApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'WeftApiError';
  }
}

export interface WhoAmIResponse {
  kind: 'api_key' | 'capability';
  keyId: string;
  tenantId: string;
  environmentId: string;
  keyEnvironmentId: string;
  scopes: ApiScope[];
  resource?: ResourceGrant;
  endUserId?: string;
  expiresAt?: string;
}

export interface ExecResult {
  execId: string;
  sandboxId: string;
  backend: 'worker' | 'container';
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

export interface ExecStreamEvent {
  event: string;
  data: Record<string, unknown>;
}

export interface EvalResult {
  id: string;
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'expired';
  stdout: string;
  stderr: string;
  value?: unknown;
  exitCode?: number;
  outputTruncated?: boolean;
  error?: { code: string; message: string; retryable: boolean };
}

async function* parseSseStream<T>(
  body: ReadableStream<Uint8Array>,
  map: (event: string, data: unknown) => T | undefined,
): AsyncGenerator<T> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
  let dataLines: string[] = [];

  const flush = (): T | undefined => {
    if (!dataLines.length) {
      currentEvent = 'message';
      return undefined;
    }
    const raw = dataLines.join('\n');
    const eventName = currentEvent;
    currentEvent = 'message';
    dataLines = [];
    let parsed: unknown = raw;
    try { parsed = JSON.parse(raw); } catch { /* keep string */ }
    return map(eventName, parsed);
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (!line) {
          const item = flush();
          if (item !== undefined) yield item;
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) currentEvent = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        const trimmed = line.replace(/\r$/, '');
        if (trimmed.startsWith('event:')) currentEvent = trimmed.slice(6).trim();
        else if (trimmed.startsWith('data:')) dataLines.push(trimmed.slice(5).trimStart());
      }
    }
    const last = flush();
    if (last !== undefined) yield last;
  } finally {
    reader.releaseLock();
  }
}

export class SandboxHandle {
  constructor(
    private readonly client: Weft,
    readonly record: SandboxRecord,
  ) {}

  get id(): string {
    return this.record.id;
  }

  async get(): Promise<{ sandbox: SandboxRecord; container: { available: boolean; status: string } }> {
    return this.client.requestJson('GET', `/api/v1/sandboxes/${encodeURIComponent(this.id)}`);
  }

  async delete(): Promise<{ id: string; deleted: boolean }> {
    return this.client.requestJson('DELETE', `/api/v1/sandboxes/${encodeURIComponent(this.id)}`);
  }

  async exec(
    command: string,
    options: {
      cwd?: string;
      env?: Record<string, string>;
      stdin?: string;
      timeoutMs?: number;
      backend?: 'worker' | 'container';
      sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
      root?: string;
    } = {},
  ): Promise<ExecResult> {
    return this.client.requestJson('POST', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/exec`, {
      command,
      ...options,
      stream: false,
    });
  }

  async *execStream(
    command: string,
    options: {
      cwd?: string;
      env?: Record<string, string>;
      stdin?: string;
      timeoutMs?: number;
      backend?: 'worker' | 'container';
      sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
      root?: string;
    } = {},
  ): AsyncGenerator<ExecStreamEvent> {
    const response = await this.client.requestRaw('POST', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/exec`, {
      body: { command, ...options, stream: true },
      accept: 'text/event-stream',
    });
    if (!response.body) return;
    yield* parseSseStream(response.body, (event, data) => ({
      event,
      data: (data && typeof data === 'object' ? data : { value: data }) as Record<string, unknown>,
    }));
  }

  async eval(
    code: string,
    options: { input?: unknown; cwd?: string; root?: string; writable?: boolean; timeoutMs?: number } = {},
  ): Promise<EvalResult> {
    return this.client.requestJson('POST', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/eval`, {
      code,
      ...options,
    });
  }

  readonly files = {
    read: async (path: string): Promise<{ value: { path: string; type: 'file'; size: number; version: string; content: string } }> =>
      this.client.requestJson('GET', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/files?path=${encodeURIComponent(path)}`),
    list: async (path = '/workspace'): Promise<{ value: { path: string; type: 'file' | 'directory'; size: number; version: string }[] }> =>
      this.client.requestJson('GET', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/files?path=${encodeURIComponent(path)}`),
    readBytes: async (path: string): Promise<Uint8Array> => {
      const res = await this.client.requestRaw(
        'GET',
        `/api/v1/sandboxes/${encodeURIComponent(this.id)}/files?path=${encodeURIComponent(path)}&format=raw`,
      );
      return new Uint8Array(await res.arrayBuffer());
    },
    write: async (path: string, content: string, expectedVersion?: string | null): Promise<{ value: { operation: string; version: string; revision: number } }> =>
      this.client.requestJson('PUT', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/files`, {
        path,
        content,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      }),
    mkdir: async (path: string): Promise<{ value: unknown }> =>
      this.client.requestJson('PUT', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/files`, {
        path,
        type: 'directory',
      }),
    edit: async (
      path: string,
      oldString: string,
      newString: string,
      options: { replaceAll?: boolean; expectedVersion?: string } = {},
    ): Promise<{ value: { version: string } }> =>
      this.client.requestJson('PATCH', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/files`, {
        path,
        oldString,
        newString,
        ...options,
      }),
    move: async (path: string, destination: string, expectedVersion?: string): Promise<{ value: unknown }> =>
      this.client.requestJson('PATCH', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/files`, {
        path,
        destination,
        ...(expectedVersion ? { expectedVersion } : {}),
      }),
    delete: async (path: string, expectedVersion?: string): Promise<{ value: unknown }> => {
      const qs = new URLSearchParams({ path, ...(expectedVersion ? { expectedVersion } : {}) });
      return this.client.requestJson('DELETE', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/files?${qs}`);
    },
  };

  async search(query: string, options: { path?: string; limit?: number } = {}): Promise<{ value: { matches: { path: string; line: number; text: string }[]; truncated: boolean } }> {
    const qs = new URLSearchParams({
      query,
      ...(options.path ? { path: options.path } : {}),
      ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
    });
    return this.client.requestJson('GET', `/api/v1/sandboxes/${encodeURIComponent(this.id)}/search?${qs}`);
  }

  async snapshot(options: { id?: string; metadata?: Record<string, string> } = {}): Promise<SandboxSnapshotRecord> {
    const res = await this.client.requestJson<{ snapshot: SandboxSnapshotRecord }>(
      'POST',
      `/api/v1/sandboxes/${encodeURIComponent(this.id)}/snapshots`,
      options,
    );
    return res.snapshot;
  }
}

export class SessionHandle {
  constructor(
    private readonly client: Weft,
    readonly record: RuntimeSessionRecord,
  ) {}

  get id(): string {
    return this.record.id;
  }

  async get(): Promise<{ session: RuntimeSessionRecord; runs: RuntimeRunRecord[] }> {
    return this.client.requestJson('GET', `/api/v1/sessions/${encodeURIComponent(this.id)}`);
  }

  async *run(
    input: string,
    options: {
      idempotencyKey?: string;
      sandboxId?: string;
      agent?: { id: string; revision?: number };
      model?: ModelSelectionInput;
      persona?: string;
      callbackUrl?: string;
    } = {},
  ): AsyncGenerator<RuntimeEvent> {
    const response = await this.client.requestRaw('POST', `/api/v1/sessions/${encodeURIComponent(this.id)}/runs`, {
      body: { input, ...options, stream: true, protocol: 'weft-v1' },
      accept: 'text/event-stream',
    });
    if (!response.body) return;
    yield* parseSseStream(response.body, (_event, data) => data as RuntimeEvent);
  }

  /** Stream a run using the AG-UI v1 event protocol (RUN_STARTED, REASONING_*, TEXT_MESSAGE_*, TOOL_CALL_*, STATE_DELTA, RUN_FINISHED). */
  async *runAgUi(
    input: string,
    options: {
      idempotencyKey?: string;
      sandboxId?: string;
      agent?: { id: string; revision?: number };
      model?: ModelSelectionInput;
      persona?: string;
      callbackUrl?: string;
    } = {},
  ): AsyncGenerator<AgUiEvent> {
    const response = await this.client.requestRaw('POST', `/api/v1/sessions/${encodeURIComponent(this.id)}/runs?protocol=ag-ui`, {
      body: { input, ...options, stream: true, protocol: 'ag-ui' },
      accept: 'application/vnd.ag-ui+event-stream',
    });
    if (!response.body) return;
    yield* parseSseStream(response.body, (_event, data) => data as AgUiEvent);
  }

  async startRun(
    input: string,
    options: {
      idempotencyKey?: string;
      sandboxId?: string;
      agent?: { id: string; revision?: number };
      model?: ModelSelectionInput;
      persona?: string;
      callbackUrl?: string;
    } = {},
  ): Promise<{ run: RuntimeRunRecord; deduplicated?: boolean }> {
    return this.client.requestJson('POST', `/api/v1/sessions/${encodeURIComponent(this.id)}/runs`, {
      input,
      ...options,
      stream: false,
    });
  }

  async events(options: { afterSeq?: number; limit?: number } = {}): Promise<{ sessionId: string; events: RuntimeEvent[]; lastSeq: number }> {
    const qs = new URLSearchParams();
    if (options.afterSeq !== undefined) qs.set('afterSeq', String(options.afterSeq));
    if (options.limit !== undefined) qs.set('limit', String(options.limit));
    const suffix = qs.size ? `?${qs}` : '';
    return this.client.requestJson('GET', `/api/v1/sessions/${encodeURIComponent(this.id)}/events${suffix}`);
  }
}

export class Weft {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly environmentId?: string;
  private readonly endUserId?: string;
  private readonly fetchImpl: NonNullable<WeftClientOptions['fetch']>;

  constructor(options: WeftClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    if (options.environmentId) this.environmentId = options.environmentId;
    if (options.endUserId) this.endUserId = options.endUserId;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** Return a lightweight client targeting a specific environment (using X-Weft-Environment). */
  withEnvironment(environmentId: string): Weft {
    return new Weft({
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      environmentId,
      ...(this.endUserId ? { endUserId: this.endUserId } : {}),
      fetch: this.fetchImpl,
    });
  }

  async requestRaw(
    method: string,
    path: string,
    options: { body?: unknown; accept?: string; extraHeaders?: Record<string, string> } = {},
  ) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      ...(this.environmentId ? { 'x-weft-environment': this.environmentId } : {}),
      ...(this.endUserId ? { 'x-weft-end-user': this.endUserId } : {}),
      ...(options.accept ? { accept: options.accept } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...options.extraHeaders,
    };
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    if (!response.ok) {
      const text = await response.text();
      let code = 'REQUEST_ERROR';
      let message = `Weft API request failed (${response.status})`;
      try {
        const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } | string };
        if (typeof parsed.error === 'string') {
          message = parsed.error;
        } else if (parsed.error) {
          code = parsed.error.code ?? code;
          message = parsed.error.message ?? message;
        }
      } catch {
        if (text) message = text;
      }
      throw new WeftApiError(response.status, code, message);
    }
    return response;
  }

  async requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.requestRaw(method, path, body !== undefined ? { body } : {});
    return JSON.parse(await response.text()) as T;
  }

  whoami(): Promise<WhoAmIResponse> {
    return this.requestJson('GET', '/api/v1/whoami');
  }

  readonly tokens = {
    mint: (input: {
      scopes: ApiScope[];
      resource: ResourceGrant;
      endUserId?: string;
      ttlSeconds?: number;
    }): Promise<{ token: string; expiresAt: string; scopes: ApiScope[]; resource: ResourceGrant; endUserId?: string }> =>
      this.requestJson('POST', '/api/v1/tokens', input),
  };

  readonly environments = {
    list: async (): Promise<EnvironmentRecord[]> =>
      (await this.requestJson<{ environments: EnvironmentRecord[] }>('GET', '/api/v1/environments')).environments,
    get: async (environmentId: string): Promise<EnvironmentRecord> =>
      (await this.requestJson<{ environment: EnvironmentRecord }>('GET', `/api/v1/environments/${encodeURIComponent(environmentId)}`)).environment,
    create: async (input: {
      id?: string;
      name: string;
      configuration?: string;
      config?: Record<string, Record<string, unknown>>;
      credentials?: Record<string, string>;
    }): Promise<EnvironmentRecord> =>
      (await this.requestJson<{ environment: EnvironmentRecord }>('POST', '/api/v1/environments', input)).environment,
    rename: async (environmentId: string, name: string): Promise<EnvironmentRecord> =>
      (await this.requestJson<{ environment: EnvironmentRecord }>('PATCH', `/api/v1/environments/${encodeURIComponent(environmentId)}`, { name })).environment,
    copy: async (environmentId: string, input: { name: string; requestId?: string }): Promise<EnvironmentRecord> =>
      (await this.requestJson<{ environment: EnvironmentRecord }>('POST', `/api/v1/environments/${encodeURIComponent(environmentId)}/copy`, {
        name: input.name,
        requestId: input.requestId ?? crypto.randomUUID(),
      })).environment,
    suspend: async (environmentId: string): Promise<EnvironmentRecord> =>
      (await this.requestJson<{ environment: EnvironmentRecord }>('POST', `/api/v1/environments/${encodeURIComponent(environmentId)}/lifecycle`, { action: 'suspend' })).environment,
    resume: async (environmentId: string): Promise<EnvironmentRecord> =>
      (await this.requestJson<{ environment: EnvironmentRecord }>('POST', `/api/v1/environments/${encodeURIComponent(environmentId)}/lifecycle`, { action: 'resume' })).environment,
    delete: async (environmentId: string): Promise<EnvironmentRecord> =>
      (await this.requestJson<{ environment: EnvironmentRecord }>('DELETE', `/api/v1/environments/${encodeURIComponent(environmentId)}`)).environment,
  };

  readonly apiKeys = {
    list: async (environmentId?: string): Promise<ApiKeyRecord[]> => {
      const suffix = environmentId ? `?environmentId=${encodeURIComponent(environmentId)}` : '';
      return (await this.requestJson<{ keys: ApiKeyRecord[] }>('GET', `/api/v1/api-keys${suffix}`)).keys;
    },
    create: (input: { name: string; scopes: ApiScope[]; environmentId?: string; expiresInSeconds?: number }): Promise<{ key: ApiKeyRecord; token: string }> =>
      this.requestJson('POST', '/api/v1/api-keys', input),
    revoke: (keyId: string): Promise<{ id: string; revoked: boolean; alreadyRevoked: boolean }> =>
      this.requestJson('DELETE', `/api/v1/api-keys/${encodeURIComponent(keyId)}`),
  };

  readonly sandboxes = {
    create: async (input: {
      id?: string;
      backend?: SandboxBackend;
      containerInstance?: SandboxContainerInstance;
      ttlSeconds?: number;
      snapshotId?: string;
      fromSandboxId?: string;
      metadata?: Record<string, string>;
    } = {}): Promise<SandboxHandle> => {
      const res = await this.requestJson<{ sandbox: SandboxRecord }>('POST', '/api/v1/sandboxes', input);
      return new SandboxHandle(this, res.sandbox);
    },
    get: async (sandboxId: string): Promise<SandboxHandle> => {
      const res = await this.requestJson<{ sandbox: SandboxRecord }>('GET', `/api/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
      return new SandboxHandle(this, res.sandbox);
    },
    list: async (): Promise<SandboxRecord[]> =>
      (await this.requestJson<{ sandboxes: SandboxRecord[] }>('GET', '/api/v1/sandboxes')).sandboxes,
    delete: (sandboxId: string): Promise<{ id: string; deleted: boolean }> =>
      this.requestJson('DELETE', `/api/v1/sandboxes/${encodeURIComponent(sandboxId)}`),
    listSnapshots: async (): Promise<SandboxSnapshotRecord[]> =>
      (await this.requestJson<{ snapshots: SandboxSnapshotRecord[] }>('GET', '/api/v1/sandboxes/snapshots')).snapshots,
  };

  readonly agents = {
    list: async (): Promise<AgentRevision[]> =>
      (await this.requestJson<{ agents: AgentRevision[] }>('GET', '/api/v1/agents')).agents,
    get: async (agentId: string, revision?: number): Promise<AgentRevision> => {
      const suffix = revision === undefined ? '' : `?revision=${revision}`;
      return (await this.requestJson<{ agent: AgentRevision }>('GET', `/api/v1/agents/${encodeURIComponent(agentId)}${suffix}`)).agent;
    },
    publish: async (spec: AgentSpec, expectedRevision: number): Promise<AgentRevision> =>
      (await this.requestJson<{ agent: AgentRevision }>('POST', '/api/v1/agents', { spec, expectedRevision })).agent,
  };

  readonly plugins = {
    list: (): Promise<{
      upstream: string;
      plugins: PluginCatalogEntry[];
      clientPlugins: ClientPlugin[];
      builtinConfigPlugins: BuiltinConfigSchemaEntry[];
    }> =>
      this.requestJson('GET', '/api/v1/plugins'),
    publishClient: async (input: ClientPluginInput): Promise<ClientPlugin> =>
      (await this.requestJson<{ clientPlugin: ClientPlugin }>('POST', '/api/v1/plugins/client', input)).clientPlugin,
    enableClient: async (pluginId: string, revision: string, enabled: boolean): Promise<ClientPlugin> =>
      (await this.requestJson<{ clientPlugin: ClientPlugin }>(
        'POST',
        `/api/v1/plugins/client/${encodeURIComponent(pluginId)}/enable`,
        { revision, enabled },
      )).clientPlugin,
  };

  readonly config = {
    get: (): Promise<EnvironmentConfigView> =>
      this.requestJson('GET', '/api/v1/config'),
    namespaces: {
      get: async (ns: string): Promise<{ ns: string; revision: number; value: Record<string, unknown>; schema?: unknown }> =>
        (await this.requestJson<{ namespace: { ns: string; revision: number; value: Record<string, unknown>; schema?: unknown } }>(
          'GET',
          `/api/v1/config/namespaces/${encodeURIComponent(ns)}`,
        )).namespace,
      update: async (
        ns: string,
        patch: Record<string, unknown>,
        expectedRevision?: number,
      ): Promise<{ ns: string; revision: number; value: Record<string, unknown>; schema?: unknown }> =>
        (await this.requestJson<{ namespace: { ns: string; revision: number; value: Record<string, unknown>; schema?: unknown } }>(
          'PATCH',
          `/api/v1/config/namespaces/${encodeURIComponent(ns)}`,
          { patch, ...(expectedRevision !== undefined ? { expectedRevision } : {}) },
        )).namespace,
      replace: async (
        ns: string,
        section: Record<string, unknown>,
        expectedRevision?: number,
      ): Promise<{ ns: string; revision: number; value: Record<string, unknown>; schema?: unknown }> =>
        (await this.requestJson<{ namespace: { ns: string; revision: number; value: Record<string, unknown>; schema?: unknown } }>(
          'PUT',
          `/api/v1/config/namespaces/${encodeURIComponent(ns)}`,
          { section, ...(expectedRevision !== undefined ? { expectedRevision } : {}) },
        )).namespace,
    },
    models: {
      get: (): Promise<{ models: EnvironmentConfigView['models']; revision: number }> =>
        this.requestJson('GET', '/api/v1/config/models'),
      update: (input: {
        default?: ModelSelectionInput;
        deepseek?: Record<string, unknown>;
        providers?: Record<string, unknown>;
      }): Promise<{ models: EnvironmentConfigView['models']; revision: number }> =>
        this.requestJson('PATCH', '/api/v1/config/models', input),
    },
    mcpServers: {
      list: async (): Promise<RedactedMcpServer[]> =>
        (await this.requestJson<{ servers: RedactedMcpServer[] }>('GET', '/api/v1/config/mcp-servers')).servers,
      set: async (servers: McpServerInput[]): Promise<RedactedMcpServer[]> =>
        (await this.requestJson<{ servers: RedactedMcpServer[] }>('PUT', '/api/v1/config/mcp-servers', { servers })).servers,
    },
    git: {
      get: (): Promise<{ git: RedactedGitConfig; revision: number; schema: Record<string, unknown> }> =>
        this.requestJson('GET', '/api/v1/config/git'),
      set: (input: Partial<GitPluginConfig>): Promise<{ git: RedactedGitConfig; revision: number }> =>
        this.requestJson('PUT', '/api/v1/config/git', input),
    },
    schemas: {
      list: async (): Promise<BuiltinConfigSchemaEntry[]> =>
        (await this.requestJson<{ schemas: BuiltinConfigSchemaEntry[] }>('GET', '/api/v1/config/schemas')).schemas,
      get: (ns: string): Promise<BuiltinConfigSchemaEntry> =>
        this.requestJson('GET', `/api/v1/config/schemas/${encodeURIComponent(ns)}`),
    },
    runtime: {
      get: (): Promise<{
        workspaceRuntime: EnvironmentConfigView['workspaceRuntime'];
        permissions: EnvironmentConfigView['permissions'];
        loop: EnvironmentConfigView['loop'];
        subagents: EnvironmentConfigView['subagents'];
        profileEnablement: EnvironmentConfigView['profileEnablement'];
        revision: number;
      }> => this.requestJson('GET', '/api/v1/config/runtime'),
      update: (input: {
        shell?: 'auto' | 'worker' | 'container';
        containerInstance?: 'basic' | 'standard-1' | 'standard-2';
        maxParallelToolCalls?: number;
        defaultPermissionPreset?: string;
        pluginEnablement?: Record<string, boolean>;
      }): Promise<{
        workspaceRuntime: EnvironmentConfigView['workspaceRuntime'];
        permissions: EnvironmentConfigView['permissions'];
        loop: EnvironmentConfigView['loop'];
        subagents: EnvironmentConfigView['subagents'];
        profileEnablement: EnvironmentConfigView['profileEnablement'];
        revision: number;
      }> => this.requestJson('PATCH', '/api/v1/config/runtime', input),
    },
    credentials: {
      list: async (refs?: string[]): Promise<CredentialStatus[]> => {
        const suffix = refs && refs.length > 0 ? `?refs=${encodeURIComponent(refs.join(','))}` : '';
        return (await this.requestJson<{ credentials: CredentialStatus[] }>('GET', `/api/v1/config/credentials${suffix}`)).credentials;
      },
      set: (ref: string, value: string): Promise<CredentialStatus> =>
        this.requestJson('PUT', `/api/v1/config/credentials/${encodeURIComponent(ref)}`, { value }),
      delete: (ref: string): Promise<CredentialStatus> =>
        this.requestJson('DELETE', `/api/v1/config/credentials/${encodeURIComponent(ref)}`),
    },
  };

  readonly sessions = {
    create: async (input: {
      id?: string;
      title?: string;
      agent?: { id: string; revision?: number };
      sandboxId?: string;
      cwd?: string;
      persona?: string;
      engine?: RuntimeEngineConfig;
      metadata?: Record<string, string>;
    } = {}): Promise<SessionHandle> => {
      const res = await this.requestJson<{ session: RuntimeSessionRecord }>('POST', '/api/v1/sessions', input);
      return new SessionHandle(this, res.session);
    },
    get: async (sessionId: string): Promise<SessionHandle> => {
      const res = await this.requestJson<{ session: RuntimeSessionRecord }>('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}`);
      return new SessionHandle(this, res.session);
    },
    list: async (filter: { visibility?: SessionVisibility } = {}): Promise<RuntimeSessionRecord[]> => {
      const suffix = filter.visibility === undefined ? '' : `?visibility=${encodeURIComponent(filter.visibility)}`;
      return (await this.requestJson<{ sessions: RuntimeSessionRecord[] }>('GET', `/api/v1/sessions${suffix}`)).sessions;
    },
  };

  readonly runs = {
    get: async (runId: string): Promise<RuntimeRunRecord> =>
      (await this.requestJson<{ run: RuntimeRunRecord }>('GET', `/api/v1/runs/${encodeURIComponent(runId)}`)).run,
    list: async (sessionId?: string): Promise<RuntimeRunRecord[]> => {
      const suffix = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
      return (await this.requestJson<{ runs: RuntimeRunRecord[] }>('GET', `/api/v1/runs${suffix}`)).runs;
    },
    cancel: (runId: string): Promise<{ runId: string; cancelled: boolean }> =>
      this.requestJson('POST', `/api/v1/runs/${encodeURIComponent(runId)}/cancel`),
    approve: (runId: string, input: { approvalId: string; decision: 'allow' | 'deny'; scope?: 'once' | 'session' }) =>
      this.requestJson('POST', `/api/v1/runs/${encodeURIComponent(runId)}/approve`, input),
    reply: (runId: string, input: { questionId: string; answer: string | string[] }) =>
      this.requestJson('POST', `/api/v1/runs/${encodeURIComponent(runId)}/reply`, input),
    resume: (runId: string, input: {
      interruptId: string;
      decision?: 'allow' | 'deny';
      scope?: 'once' | 'session';
      answer?: string | string[] | Record<string, unknown>;
    }) => this.requestJson('POST', `/api/v1/runs/${encodeURIComponent(runId)}/resume`, input),
    pendingInterrupts: async (runId: string): Promise<PendingInterrupt[]> =>
      (await this.requestJson<{ run: RuntimeRunRecord; pendingInterrupts?: PendingInterrupt[] }>(
        'GET',
        `/api/v1/runs/${encodeURIComponent(runId)}`,
      )).pendingInterrupts ?? [],
  };
}
