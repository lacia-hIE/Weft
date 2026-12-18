import { z } from 'zod';

const envKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'Invalid environment variable name');

export const acpEngineConfigSchema = z.object({
  type: z.literal('acp'),
  command: z.array(z.string().min(1).max(1024)).min(1).max(64),
  cwd: z.string().min(1).max(2048).optional(),
  env: z
    .record(envKeySchema, z.string().max(4096))
    .refine(record => Object.keys(record).length <= 64, 'At most 64 env entries are allowed')
    .optional(),
  envSecretRefs: z
    .record(envKeySchema, z.string().min(1).max(256))
    .refine(record => Object.keys(record).length <= 32, 'At most 32 envSecretRefs entries are allowed')
    .optional(),
  containerInstance: z.enum(['basic', 'standard-1', 'standard-2']).optional(),
  permissionPolicy: z.enum(['ask', 'allow', 'deny']).default('ask'),
  timeoutMs: z.number().int().min(5_000).max(30 * 60 * 1000).optional(),
}).strict();
export type AcpEngineConfig = z.infer<typeof acpEngineConfigSchema>;

export const runtimeEngineConfigSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('dsh') }).strict(),
  acpEngineConfigSchema,
]);
export type RuntimeEngineConfig = z.infer<typeof runtimeEngineConfigSchema>;

// ─── JSON-RPC 2.0 Wire Types (ACP over NDJSON) ───────────────────────────────

export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_INTERNAL_ERROR = -32603;

// ─── ACP Protocol Method Types ───────────────────────────────────────────────

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
}

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities?: AcpClientCapabilities;
  clientInfo?: { name: string; version: string };
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: {
      image?: boolean;
      audio?: boolean;
      embeddedContext?: boolean;
    };
    mcpCapabilities?: {
      http?: boolean;
      sse?: boolean;
    };
  };
  agentInfo?: { name: string; title?: string; version?: string };
}

export interface AcpMcpServerSpec {
  type: 'http' | 'sse';
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AcpSessionNewParams {
  cwd: string;
  mcpServers: AcpMcpServerSpec[];
  systemPrompt?: string;
}

export interface AcpSessionNewResult {
  sessionId: string;
}

export interface AcpSessionLoadParams {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServerSpec[];
}

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name?: string; mimeType?: string }
  | { type: string; [key: string]: unknown };

export interface AcpSessionPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[];
}

export interface AcpSessionPromptResult {
  stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export interface AcpPlanEntry {
  content: string;
  priority?: 'high' | 'medium' | 'low' | string;
  status?: 'pending' | 'in_progress' | 'completed' | string;
}

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export type AcpSessionUpdate =
  | {
      sessionUpdate: 'agent_thought_chunk' | 'agent_thought';
      content: AcpContentBlock | string;
    }
  | {
      sessionUpdate: 'agent_message_chunk' | 'agent_message';
      content: AcpContentBlock | string;
    }
  | {
      sessionUpdate: 'tool_call';
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: AcpToolCallStatus;
      rawInput?: unknown;
      content?: unknown;
    }
  | {
      sessionUpdate: 'tool_call_update';
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: AcpToolCallStatus;
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: unknown;
    }
  | {
      sessionUpdate: 'plan';
      entries: AcpPlanEntry[];
    }
  | {
      sessionUpdate: string;
      [key: string]: unknown;
    };

export interface AcpSessionUpdateParams {
  sessionId: string;
  update: AcpSessionUpdate;
}

// ─── Bidirectional Host Callback Types (Agent -> Weft) ───────────────────────

export interface AcpFsReadTextFileParams {
  sessionId?: string;
  path: string;
  line?: number;
  limit?: number;
}

export interface AcpFsReadTextFileResult {
  content: string;
}

export interface AcpFsWriteTextFileParams {
  sessionId?: string;
  path: string;
  content: string;
}

export interface AcpTerminalCreateParams {
  sessionId?: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Array<{ name: string; value: string }>;
  outputByteLimit?: number;
}

export interface AcpTerminalCreateResult {
  terminalId: string;
}

export interface AcpTerminalOutputParams {
  sessionId?: string;
  terminalId: string;
}

export interface AcpTerminalExitStatus {
  exitCode?: number | null;
  signal?: string | null;
}

export interface AcpTerminalOutputResult {
  output: string;
  truncated: boolean;
  exitStatus?: AcpTerminalExitStatus | null;
}

export interface AcpTerminalWaitForExitParams {
  sessionId?: string;
  terminalId: string;
}

export interface AcpTerminalWaitForExitResult {
  exitCode?: number | null;
  signal?: string | null;
}

export interface AcpTerminalKillParams {
  sessionId?: string;
  terminalId: string;
}

export interface AcpTerminalReleaseParams {
  sessionId?: string;
  terminalId: string;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpRequestPermissionParams {
  sessionId?: string;
  toolCall: {
    toolCallId: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
  };
  options: AcpPermissionOption[];
}

export interface AcpRequestPermissionResult {
  outcome:
    | { outcome: 'selected'; optionId: string }
    | { outcome: 'cancelled' };
}

export interface AcpHostCallbacks {
  readTextFile(params: AcpFsReadTextFileParams): Promise<AcpFsReadTextFileResult>;
  writeTextFile(params: AcpFsWriteTextFileParams): Promise<void>;
  terminalCreate(params: AcpTerminalCreateParams): Promise<AcpTerminalCreateResult>;
  terminalOutput(params: AcpTerminalOutputParams): Promise<AcpTerminalOutputResult>;
  terminalWaitForExit(params: AcpTerminalWaitForExitParams): Promise<AcpTerminalWaitForExitResult>;
  terminalKill(params: AcpTerminalKillParams): Promise<void>;
  terminalRelease(params: AcpTerminalReleaseParams): Promise<void>;
  requestPermission(params: AcpRequestPermissionParams, signal?: AbortSignal): Promise<AcpRequestPermissionResult>;
  cleanup?(): Promise<void>;
}
