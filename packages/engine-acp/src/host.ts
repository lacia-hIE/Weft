import { posix } from 'node:path';
import type { InterruptRegistry, PendingInterrupt } from '../../runtime-protocol/src/interrupts.ts';
import type {
  AcpFsReadTextFileParams,
  AcpFsReadTextFileResult,
  AcpFsWriteTextFileParams,
  AcpHostCallbacks,
  AcpPermissionOption,
  AcpRequestPermissionParams,
  AcpRequestPermissionResult,
  AcpTerminalCreateParams,
  AcpTerminalCreateResult,
  AcpTerminalExitStatus,
  AcpTerminalKillParams,
  AcpTerminalOutputParams,
  AcpTerminalOutputResult,
  AcpTerminalReleaseParams,
  AcpTerminalWaitForExitParams,
  AcpTerminalWaitForExitResult,
} from './contracts.ts';

const WORKSPACE_ROOT = '/workspace';
const DEFAULT_OUTPUT_BYTE_LIMIT = 256 * 1024;
const MAX_OUTPUT_BYTE_LIMIT = 2 * 1024 * 1024;

export function resolveWorkspacePath(inputPath: string, cwd = WORKSPACE_ROOT): string {
  if (!inputPath || inputPath.length > 2048 || /[\\\0\r\n]/.test(inputPath)) {
    throw new Error('Invalid workspace path');
  }
  const base = posix.resolve(WORKSPACE_ROOT, cwd);
  const resolved = posix.resolve(base, inputPath);
  if (resolved !== WORKSPACE_ROOT && !resolved.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw new Error(`Path "${inputPath}" escapes /workspace`);
  }
  return resolved;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface AcpWorkspaceBridge {
  readText(path: string): Promise<string>;
  writeText(path: string, content: string): Promise<void>;
  exec(request: {
    id: string;
    command: string;
    cwd: string;
    env?: Record<string, string>;
  }): Promise<Response>;
  killExec(id: string): Promise<void>;
}

export interface WorkspaceAcpHostOptions {
  runId: string;
  cwd?: string;
  workspace: AcpWorkspaceBridge;
  interrupts: InterruptRegistry;
  permissionPolicy?: 'ask' | 'allow' | 'deny';
  onInterruptRaised?: (interrupt: PendingInterrupt) => void;
}

interface ManagedTerminal {
  id: string;
  output: string;
  outputBytes: number;
  maxBytes: number;
  truncated: boolean;
  exitStatus: AcpTerminalExitStatus | null;
  done: Promise<AcpTerminalExitStatus>;
  killed: boolean;
}

function pickPermissionOption(
  options: AcpPermissionOption[],
  preferredKinds: string[],
): AcpPermissionOption | undefined {
  for (const kind of preferredKinds) {
    const match = options.find(opt => opt.kind === kind);
    if (match) return match;
  }
  return undefined;
}

/**
 * Concrete `AcpHostCallbacks` implementation that binds ACP Agent callbacks to
 * Weft's `WorkspaceDO` (VFS + exec) and `SessionDO`'s `InterruptRegistry`.
 */
export function createWorkspaceAcpHost(options: WorkspaceAcpHostOptions): AcpHostCallbacks {
  const defaultCwd = resolveWorkspacePath(options.cwd ?? WORKSPACE_ROOT);
  const policy = options.permissionPolicy ?? 'ask';
  const terminals = new Map<string, ManagedTerminal>();
  const encoder = new TextEncoder();

  const appendTerminalOutput = (term: ManagedTerminal, chunk: string) => {
    if (!chunk) return;
    const chunkBytes = encoder.encode(chunk).byteLength;
    if (term.outputBytes + chunkBytes <= term.maxBytes) {
      term.output += chunk;
      term.outputBytes += chunkBytes;
      return;
    }
    term.truncated = true;
    const combined = term.output + chunk;
    // Keep the most recent bytes (tail truncation per ACP terminal spec).
    const encoded = encoder.encode(combined);
    const sliced = encoded.subarray(Math.max(0, encoded.byteLength - term.maxBytes));
    term.output = new TextDecoder('utf-8', { fatal: false }).decode(sliced);
    term.outputBytes = sliced.byteLength;
  };

  const pumpTerminal = async (term: ManagedTerminal, response: Response): Promise<AcpTerminalExitStatus> => {
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      appendTerminalOutput(term, text || `Terminal exec failed (${response.status})\n`);
      const status: AcpTerminalExitStatus = { exitCode: 1, signal: null };
      term.exitStatus = status;
      return status;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let buffer = '';
    let exitCode: number | null = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const frame = JSON.parse(trimmed) as { type?: string; data?: unknown; code?: unknown };
            if ((frame.type === 'stdout' || frame.type === 'stderr') && typeof frame.data === 'string') {
              appendTerminalOutput(term, frame.data);
            } else if (frame.type === 'exit' && typeof frame.code === 'number') {
              exitCode = frame.code;
            }
          } catch {
            appendTerminalOutput(term, trimmed + '\n');
          }
        }
      }
      if (buffer.trim()) {
        try {
          const frame = JSON.parse(buffer.trim()) as { type?: string; data?: unknown; code?: unknown };
          if ((frame.type === 'stdout' || frame.type === 'stderr') && typeof frame.data === 'string') {
            appendTerminalOutput(term, frame.data);
          } else if (frame.type === 'exit' && typeof frame.code === 'number') {
            exitCode = frame.code;
          }
        } catch {
          appendTerminalOutput(term, buffer);
        }
      }
    } catch (error) {
      if (!term.killed) {
        appendTerminalOutput(term, `\n${error instanceof Error ? error.message : String(error)}\n`);
        exitCode = 1;
      }
    } finally {
      reader.releaseLock();
    }
    const status: AcpTerminalExitStatus = term.killed
      ? { exitCode: null, signal: 'SIGKILL' }
      : { exitCode, signal: null };
    term.exitStatus = status;
    return status;
  };

  return {
    async readTextFile(params: AcpFsReadTextFileParams): Promise<AcpFsReadTextFileResult> {
      const target = resolveWorkspacePath(params.path, defaultCwd);
      let content = await options.workspace.readText(target);
      if (params.line !== undefined || params.limit !== undefined) {
        const lines = content.split('\n');
        const start = Math.max(0, (params.line ?? 1) - 1);
        const end = params.limit !== undefined ? start + Math.max(0, params.limit) : lines.length;
        content = lines.slice(start, end).join('\n');
      }
      return { content };
    },

    async writeTextFile(params: AcpFsWriteTextFileParams): Promise<void> {
      const target = resolveWorkspacePath(params.path, defaultCwd);
      await options.workspace.writeText(target, params.content);
    },

    async terminalCreate(params: AcpTerminalCreateParams): Promise<AcpTerminalCreateResult> {
      if (terminals.size >= 16) {
        throw new Error('Too many concurrent ACP terminals (limit 16)');
      }
      const terminalId = `term_${crypto.randomUUID().slice(0, 12)}`;
      const cwd = params.cwd ? resolveWorkspacePath(params.cwd, defaultCwd) : defaultCwd;
      const command = params.args && params.args.length > 0
        ? [params.command, ...params.args.map(shellQuote)].join(' ')
        : params.command;
      const env = params.env && params.env.length > 0
        ? Object.fromEntries(params.env.map(item => [item.name, item.value]))
        : undefined;
      const maxBytes = Math.min(
        MAX_OUTPUT_BYTE_LIMIT,
        Math.max(1024, params.outputByteLimit ?? DEFAULT_OUTPUT_BYTE_LIMIT),
      );
      const response = await options.workspace.exec({
        id: terminalId,
        command,
        cwd,
        ...(env ? { env } : {}),
      });
      const term: ManagedTerminal = {
        id: terminalId,
        output: '',
        outputBytes: 0,
        maxBytes,
        truncated: false,
        exitStatus: null,
        done: Promise.resolve({ exitCode: 0, signal: null }),
        killed: false,
      };
      term.done = pumpTerminal(term, response);
      void term.done.catch(() => {});
      terminals.set(terminalId, term);
      return { terminalId };
    },

    async terminalOutput(params: AcpTerminalOutputParams): Promise<AcpTerminalOutputResult> {
      const term = terminals.get(params.terminalId);
      if (!term) throw new Error(`Unknown terminal "${params.terminalId}"`);
      return {
        output: term.output,
        truncated: term.truncated,
        exitStatus: term.exitStatus,
      };
    },

    async terminalWaitForExit(params: AcpTerminalWaitForExitParams): Promise<AcpTerminalWaitForExitResult> {
      const term = terminals.get(params.terminalId);
      if (!term) throw new Error(`Unknown terminal "${params.terminalId}"`);
      return await term.done;
    },

    async terminalKill(params: AcpTerminalKillParams): Promise<void> {
      const term = terminals.get(params.terminalId);
      if (!term) return;
      term.killed = true;
      await options.workspace.killExec(term.id).catch(() => {});
    },

    async terminalRelease(params: AcpTerminalReleaseParams): Promise<void> {
      const term = terminals.get(params.terminalId);
      if (!term) return;
      terminals.delete(params.terminalId);
      if (!term.exitStatus) {
        term.killed = true;
        await options.workspace.killExec(term.id).catch(() => {});
      }
    },

    async requestPermission(
      params: AcpRequestPermissionParams,
      signal?: AbortSignal,
    ): Promise<AcpRequestPermissionResult> {
      const list = Array.isArray(params.options) ? params.options : [];

      if (policy === 'allow') {
        const chosen = pickPermissionOption(list, ['allow_once', 'allow_always']) ?? list[0];
        return chosen
          ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          : { outcome: { outcome: 'cancelled' } };
      }

      if (policy === 'deny') {
        const chosen = pickPermissionOption(list, ['reject_once', 'reject_always']);
        return chosen
          ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          : { outcome: { outcome: 'cancelled' } };
      }

      const interruptId = `acp_perm_${params.toolCall.toolCallId || crypto.randomUUID().slice(0, 8)}`;
      const summary = params.toolCall.title
        ? `Permission required: ${params.toolCall.title}`
        : `Permission required for tool ${params.toolCall.kind ?? params.toolCall.toolCallId}`;

      let resolution: unknown;
      try {
        resolution = await options.interrupts.wait(
          {
            id: interruptId,
            runId: options.runId,
            kind: 'approval',
            event: 'acp/session/request_permission',
            summary,
            payload: {
              toolCall: params.toolCall,
              options: list,
            },
          },
          signal,
          options.onInterruptRaised,
        );
      } catch {
        return { outcome: { outcome: 'cancelled' } };
      }

      if (resolution === 'allowed-session') {
        const chosen = pickPermissionOption(list, ['allow_always', 'allow_once']) ?? list[0];
        return chosen
          ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          : { outcome: { outcome: 'cancelled' } };
      }
      if (resolution === 'allowed-once') {
        const chosen = pickPermissionOption(list, ['allow_once', 'allow_always']) ?? list[0];
        return chosen
          ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
          : { outcome: { outcome: 'cancelled' } };
      }
      const rejected = pickPermissionOption(list, ['reject_once', 'reject_always']);
      return rejected
        ? { outcome: { outcome: 'selected', optionId: rejected.optionId } }
        : { outcome: { outcome: 'cancelled' } };
    },

    async cleanup(): Promise<void> {
      const active = [...terminals.values()];
      terminals.clear();
      await Promise.all(
        active.map(async term => {
          if (!term.exitStatus) {
            term.killed = true;
            await options.workspace.killExec(term.id).catch(() => {});
          }
        }),
      );
    },
  };
}
