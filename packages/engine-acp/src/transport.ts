import { ContainerProcessClient } from '../../workspace/src/process-client.ts';
import type { ProcessOffsets, ProcessSpec } from '../../workspace/src/process-protocol.ts';

/** Bound every single JSON-RPC NDJSON line to 4 MiB to protect DO memory. */
export const MAX_ACP_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 8192;
const WRITE_CHUNK_BYTES = 65_536;

export interface AcpTransportCloseInfo {
  exitCode?: number | null;
  signal?: string | null;
  stderr?: string;
  error?: string;
}

export interface AcpLineTransport {
  start(signal?: AbortSignal): Promise<void>;
  send(line: string): Promise<void>;
  onLine(listener: (line: string) => void): () => void;
  onClose(listener: (info: AcpTransportCloseInfo) => void): () => void;
  close(): Promise<void>;
  stderrTail(): string;
}

export interface ProcessServiceTransportOptions {
  connectProcess: (epoch?: number) => Promise<Response>;
  syncProcesses: (epoch?: number) => Promise<void>;
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  graceMs?: number;
}

/**
 * Runs an ACP coding agent process inside Weft's Workspace container via
 * `processd` (`ContainerProcessClient` over `PROCESS_PATH`) using stdin/stdout NDJSON.
 */
export class ProcessServiceAcpTransport implements AcpLineTransport {
  private readonly client: ContainerProcessClient;
  private readonly processId = crypto.randomUUID();
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly closeListeners = new Set<(info: AcpTransportCloseInfo) => void>();
  private readonly encoder = new TextEncoder();
  private writeTail: Promise<void> = Promise.resolve();
  private stdinSequence = 0;
  private started = false;
  private closed = false;
  private stderr = '';
  private pumpTask: Promise<void> | undefined;

  constructor(private readonly options: ProcessServiceTransportOptions) {
    this.client = new ContainerProcessClient(options.connectProcess, options.syncProcesses);
  }

  onLine(listener: (line: string) => void): () => void {
    this.lineListeners.add(listener);
    return () => { this.lineListeners.delete(listener); };
  }

  onClose(listener: (info: AcpTransportCloseInfo) => void): () => void {
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  stderrTail(): string {
    return this.stderr;
  }

  private emitClose(info: AcpTransportCloseInfo): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) {
      try { listener(info); } catch { /* ignore listener failure */ }
    }
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.started) return;
    signal?.throwIfAborted();
    const spec: ProcessSpec = {
      kind: 'pipe',
      argv: [...this.options.argv],
      cwd: this.options.cwd,
      env: this.options.env ?? {},
      sandbox: { mode: 'workspace-write', root: '/workspace' },
      graceMs: this.options.graceMs ?? 3000,
    };
    await this.client.sync();
    signal?.throwIfAborted();
    await this.client.call(api => api.start(this.processId, spec));
    this.started = true;
    this.pumpTask = this.pumpStdout();
    void this.pumpTask.catch(() => {});
  }

  private async pumpStdout(): Promise<void> {
    let offsets: ProcessOffsets = { stdout: 0, stderr: 0, control: 0 };
    let synced = Date.now();
    const stdoutDecoder = new TextDecoder('utf-8', { fatal: false });
    const stderrDecoder = new TextDecoder('utf-8', { fatal: false });
    let pendingLine = '';
    let pendingBytes = 0;

    const flushLine = (rawLine: string) => {
      const trimmed = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!trimmed.trim()) return;
      for (const listener of [...this.lineListeners]) {
        try { listener(trimmed); } catch { /* ignore listener error */ }
      }
    };

    try {
      for (;;) {
        const frame = await this.client.call(api => api.read(this.processId, offsets));
        offsets = frame.offsets;

        if (frame.stderr.length > 0) {
          this.stderr = (this.stderr + stderrDecoder.decode(frame.stderr, { stream: true })).slice(-MAX_STDERR_CHARS);
        }

        if (frame.stdout.length > 0) {
          pendingBytes += frame.stdout.byteLength;
          const decoded = stdoutDecoder.decode(frame.stdout, { stream: true });
          const combined = pendingLine + decoded;
          const parts = combined.split('\n');
          pendingLine = parts.pop() ?? '';
          for (const part of parts) {
            flushLine(part);
          }
          pendingBytes = this.encoder.encode(pendingLine).byteLength;
          if (pendingBytes > MAX_ACP_LINE_BYTES) {
            throw new Error(`ACP agent emitted a JSON-RPC frame exceeding ${MAX_ACP_LINE_BYTES} bytes`);
          }
        }

        if (
          ((frame.active || frame.stdout.length > 0 || frame.stderr.length > 0) && Date.now() - synced >= 1000)
          || frame.outcome
        ) {
          await this.client.sync().catch(() => {});
          synced = Date.now();
        }

        if (frame.error) {
          this.emitClose({ error: frame.error, stderr: this.stderr });
          return;
        }
        if (frame.outcome) {
          const tail = pendingLine + stdoutDecoder.decode();
          if (tail.trim()) flushLine(tail);
          this.emitClose({
            exitCode: frame.outcome.exitCode,
            signal: frame.outcome.signal,
            stderr: this.stderr,
          });
          return;
        }
      }
    } catch (error) {
      this.emitClose({
        error: error instanceof Error ? error.message : String(error),
        stderr: this.stderr,
      });
    }
  }

  async send(line: string): Promise<void> {
    if (this.closed) throw new Error('ACP transport is closed');
    if (!this.started) throw new Error('ACP transport has not been started');
    const payload = line.endsWith('\n') ? line : `${line}\n`;
    const bytes = this.encoder.encode(payload);
    if (bytes.byteLength > MAX_ACP_LINE_BYTES) {
      throw new Error(`Outbound ACP JSON-RPC line exceeds ${MAX_ACP_LINE_BYTES} bytes`);
    }
    const writeOp = this.writeTail.then(async () => {
      if (this.closed) throw new Error('ACP transport is closed');
      for (let offset = 0; offset < bytes.byteLength; offset += WRITE_CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + WRITE_CHUNK_BYTES);
        const seq = ++this.stdinSequence;
        await this.client.call(api => api.write(this.processId, seq, 'stdin', chunk, false));
      }
    });
    this.writeTail = writeOp.catch(() => {});
    await writeOp;
  }

  async close(): Promise<void> {
    if (!this.started) {
      this.emitClose({});
      this.client.close();
      return;
    }
    try {
      if (!this.closed) {
        await this.client.call(api => api.terminate(this.processId)).catch(() => {});
      }
      await this.client.sync().catch(() => {});
    } finally {
      this.emitClose({ stderr: this.stderr });
      this.client.close();
    }
  }
}

/**
 * In-memory bidirectional NDJSON transport pair for deterministic tests and
 * simulated ACP agents (without requiring a Docker container).
 */
export function createMemoryAcpTransportPair(): {
  client: AcpLineTransport;
  agent: {
    send(line: string): void;
    onLine(listener: (line: string) => void): () => void;
    close(info?: AcpTransportCloseInfo): void;
  };
} {
  const clientLineListeners = new Set<(line: string) => void>();
  const agentLineListeners = new Set<(line: string) => void>();
  const clientCloseListeners = new Set<(info: AcpTransportCloseInfo) => void>();
  let closed = false;

  const notifyClose = (info: AcpTransportCloseInfo) => {
    if (closed) return;
    closed = true;
    for (const listener of [...clientCloseListeners]) {
      try { listener(info); } catch { /* ignore */ }
    }
  };

  const client: AcpLineTransport = {
    async start(signal?: AbortSignal) {
      signal?.throwIfAborted();
    },
    async send(line: string) {
      if (closed) throw new Error('Memory ACP transport is closed');
      const trimmed = line.endsWith('\n') ? line.slice(0, -1) : line;
      if (new TextEncoder().encode(trimmed).byteLength > MAX_ACP_LINE_BYTES) {
        throw new Error(`Outbound ACP line exceeds ${MAX_ACP_LINE_BYTES} bytes`);
      }
      queueMicrotask(() => {
        if (closed) return;
        for (const listener of [...agentLineListeners]) {
          listener(trimmed);
        }
      });
    },
    onLine(listener) {
      clientLineListeners.add(listener);
      return () => { clientLineListeners.delete(listener); };
    },
    onClose(listener) {
      clientCloseListeners.add(listener);
      return () => { clientCloseListeners.delete(listener); };
    },
    async close() {
      notifyClose({ exitCode: 0 });
    },
    stderrTail() {
      return '';
    },
  };

  const agent = {
    send(line: string) {
      if (closed) return;
      const trimmed = line.endsWith('\n') ? line.slice(0, -1) : line;
      queueMicrotask(() => {
        if (closed) return;
        for (const listener of [...clientLineListeners]) {
          listener(trimmed);
        }
      });
    },
    onLine(listener: (line: string) => void) {
      agentLineListeners.add(listener);
      return () => { agentLineListeners.delete(listener); };
    },
    close(info: AcpTransportCloseInfo = { exitCode: 0 }) {
      notifyClose(info);
    },
  };

  return { client, agent };
}
