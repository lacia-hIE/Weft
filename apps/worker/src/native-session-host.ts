import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm';
import { SessionId, type UserMessage } from '@deepseek-ai/dsh-session';
import type { SessionPromptRequest, SessionUpdateQueueRequest } from '@deepseek-ai/dsh-api-session-controller/types';
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { openHarnessSession, type RuntimeOptions, type HarnessSessionHost } from '../../../packages/harness-runtime/src/runtime.ts';
import { turnFailure, type TurnFailure, type TurnTimeouts } from '../../../packages/model-provider/src/index.ts';
import {resolvePromptFileReceipts} from '../../../.generated/official-prompt-files.ts';
import {AttachmentError, type AdmittedPromptContentPart} from '@deepseek-ai/dsh-attachment';
import type {Context} from '@deepseek-ai/cordis';
import type {} from '../../../packages/native-attachments/src/index.ts';
import { TurnWatchdog } from './turn-watchdog.ts';

interface Owner {
  waitUntil(promise: Promise<unknown>): void;
  changed(): Promise<void>;
  failed(failure: TurnFailure, sessionId?: string): Promise<void>;
}
export class NativeHostReplacedError extends Error {}

/** A DO owns this native Agent root across turns, including its plugin fibers. */
export class NativeSessionHost {
  private runtime: HarnessSessionHost | undefined;
  private admission = Promise.resolve();
  private publication = Promise.resolve();
  private driver: Promise<void> | undefined;
  private readonly watchdog: TurnWatchdog;
  private closed = false;
  private constructor(private readonly options: RuntimeOptions, turnTimeouts: TurnTimeouts, private readonly owner: Owner) {
    this.watchdog = new TurnWatchdog(turnTimeouts, (sessionId, reason) => {
      this.runtime?.ctx.agents.get(SessionId(sessionId))?.cancel({kind: 'hook', reason: 'turn-deadline'}, {keepInbox: true});
      owner.waitUntil(owner.failed({
        code: 'TURN_TIMEOUT',
        message: reason === 'idle' ? 'Turn timed out due to inactivity' : 'Turn deadline exceeded',
        status: 504,
      }, sessionId));
    });
  }

  static async open(options: RuntimeOptions, turnTimeouts: TurnTimeouts, owner: Owner): Promise<NativeSessionHost> {
    const host = new NativeSessionHost(options, turnTimeouts, owner);
    host.runtime = await openHarnessSession({...options, onEvent: (event, session) => {
      options.onEvent?.(event, session);
      if (event.type === 'turn/start') {
        host.watchdog.start(session.id);
        if (session.header.parentSession) {
          for (const ancestor of host.lineage(session.header.parentSession)) host.watchdog.activity(ancestor, true);
        }
      } else if (event.type === 'turn/end') {
        host.watchdog.stop(session.id);
        if (session.header.parentSession) {
          for (const ancestor of host.lineage(session.header.parentSession)) host.watchdog.activity(ancestor, true);
        }
      } else {
        for (const id of host.lineage(session.id, session.header.parentSession)) host.watchdog.activity(id, true);
      }
      host.changed();
    }, onFrame: (frame, agent) => {
      options.onFrame?.(frame, agent);
      for (const id of host.lineage(agent.id, agent.session.header.parentSession)) host.watchdog.activity(id);
    }});
    for (const event of ['user-questions/request', 'approval/request'] as const) {
      host.runtime.ctx.on(event as 'user-questions/request', (async (request: {readonly agent?: {id: string; session: {header: {parentSession?: string}}}}, next: () => unknown) => {
        const ids = request.agent ? host.lineage(request.agent.id, request.agent.session.header.parentSession) : [];
        for (const id of ids) host.watchdog.pause(id);
        try { return await next(); }
        finally { for (const id of ids) host.watchdog.resume(id); }
      }) as never, {global: true, prepend: true});
    }
    host.runtime.ctx.on('agent/status', () => {host.changed(); host.watch();}, {global: true});
    host.runtime.ctx.on('agent/error', ({error, agent}) => {owner.waitUntil(owner.failed(turnFailure(error), agent.id));}, {global: true});
    host.runtime.ctx.on('agent/disposed', ({agent}) => {host.watchdog.stop(agent.id);}, {global: true});
    host.runtime.ctx.sessionProjections.onChanged(() => {host.changed();});
    host.changed();
    // Cold recovery can release persisted queued input after factory setup.
    host.watch();
    return host;
  }

  get ctx() { return this.runtime!.ctx; }
  get agent() { return this.runtime!.agent; }
  private lineage(sessionId: string, parentSession?: string): string[] {
    const ids = [sessionId];
    const seen = new Set(ids);
    let next = parentSession ?? this.runtime?.ctx.agents.get(SessionId(sessionId))?.session.header.parentSession;
    while (next && !seen.has(next)) {
      seen.add(next);
      ids.push(next);
      next = this.runtime?.ctx.agents.get(SessionId(next))?.session.header.parentSession;
    }
    return ids;
  }
  private changed(): void {
    if (!this.runtime || this.closed) return;
    this.publication = this.publication.catch(() => {}).then(async () => {
      if (this.closed) return;
      await this.ctx.get('sessionPersistence')?.flush();
      await this.owner.changed();
    });
    this.owner.waitUntil(this.publication);
  }
  private watch(): void {
    const running = () => this.ctx.agents.list().some(agent => agent.status === 'running');
    if (this.driver || this.closed || !running()) return;
    const drive = async () => {
      do {
        await this.agent.whenIdle();
        await this.ctx.get('subagents')?.waitForTreeWork(this.agent);
        await this.ctx.get('sessionPersistence')?.flush();
      } while (!this.closed && running());
      this.changed();
    };
    const pending = drive().finally(() => {
      if (this.driver === pending) this.driver = undefined;
      if (!this.closed && running()) this.watch();
    });
    this.driver = pending;
    this.owner.waitUntil(pending);
  }
  async whenIdle(): Promise<void> {
    await this.agent.whenIdle();
    await this.ctx.get('sessionPersistence')?.flush();
    await this.publication;
  }
  async waitClientTool<T>(operation: () => Promise<T>): Promise<T> {
    this.watchdog.pause(this.agent.id);
    try {return await operation();}
    finally {this.watchdog.resume(this.agent.id);}
  }
  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.admission.then(operation);
    this.admission = result.then(() => {}, () => {});
    return result;
  }
  private seen(requestId: string): boolean {
    return this.agent.session.snapshotEvents().some(event =>
      event.type === 'user/message' ? event.data.source.kind === 'user' && 'rpcId' in event.data.source && event.data.source.rpcId === requestId
      : event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.source.kind === 'user' && 'rpcId' in message.source && message.source.rpcId === requestId));
  }
  async prompt(request: SessionPromptRequest): Promise<void> {
    await this.serialized(async () => {
      if (this.closed) throw new NativeHostReplacedError('Native host was replaced before admission');
      if (this.seen(request.requestId)) return;
      if (!request.content.some(block => block.type !== 'text' || block.text.trim().length)) throw new RemoteError('gateway/bad-request', 'Prompt content is empty', {});
      const timeZone = request.clientTimeZone === undefined ? undefined : canonicalClientTimeZone(request.clientTimeZone);
      if (request.clientTimeZone !== undefined && timeZone === undefined) throw new RemoteError('session/invalid-time-zone', 'Invalid client time zone', {value: request.clientTimeZone});
      if (this.agent.inbox.nextTurn.length + this.agent.inbox.nextStep.length >= 32) throw new RemoteError('session/agent-busy', 'Session inbox is full', {reason: 'queue-full'});
      await this.options.beforeAssembly?.();
      this.agent.ctx.fiber.assertActive();
      const uploads = this.ctx.fileUploads;
      const admission = resolvePromptFileReceipts(request.content, id => uploads.resolve(this.agent, id));
      let content;
      try {content = await this.ctx.attachments.admitPromptContent(admission.content);}
      catch (error) {if (error instanceof AttachmentError) throw new RemoteError('session/attachment-invalid', error.message, {reason: error.code}); throw error;}
      if (this.closed) throw new NativeHostReplacedError('Native host was replaced during attachment admission');
      this.agent.ctx.fiber.assertActive();
      using binding = uploads.bindPrompt(this.agent, admission.receiptIds, request.requestId);
      const message = createUserMessage({content, source: {kind: 'user', rpcId: request.requestId, ...(timeZone === undefined ? {} : {clientTimeZone: timeZone})}});
      if (request.mode === 'steer') this.agent.steer(message);
      else this.agent.followup(message);
      binding.commit();
      this.watch();
      // Native inbox splices are durable admission, even before the message is
      // consumed by a running turn. No model await is held by the prompt RPC.
      await this.ctx.get('sessionPersistence')?.flush();
      this.changed();
    });
  }
  /** Admit pre-resolved multimodal content (e.g. AG-UI ContentPart[]) directly into this live native Session. */
  async promptAdmitted(requestId: string, admit: (ctx: Context) => Promise<readonly AdmittedPromptContentPart[]>, mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    await this.serialized(async () => {
      if (this.closed) throw new NativeHostReplacedError('Native host was replaced before admission');
      if (this.seen(requestId)) return;
      if (this.agent.inbox.nextTurn.length + this.agent.inbox.nextStep.length >= 32) throw new RemoteError('session/agent-busy', 'Session inbox is full', {reason: 'queue-full'});
      await this.options.beforeAssembly?.();
      this.agent.ctx.fiber.assertActive();
      const content = await admit(this.ctx);
      if (!content.some(block => block.type !== 'text' || block.text.trim().length)) {
        throw new RemoteError('gateway/bad-request', 'Prompt content is empty', {});
      }
      if (this.closed) throw new NativeHostReplacedError('Native host was replaced during attachment admission');
      this.agent.ctx.fiber.assertActive();
      const message = createUserMessage({content: [...content], source: {kind: 'user', rpcId: requestId}});
      if (mode === 'steer') this.agent.steer(message);
      else this.agent.followup(message);
      this.watch();
      await this.ctx.get('sessionPersistence')?.flush();
      this.changed();
    });
  }
  async webhook(message:UserMessage,admit:()=>Promise<void>):Promise<void> {
    await this.serialized(async()=>{
      if(this.closed)throw new NativeHostReplacedError('Native host was replaced before webhook admission');
      await this.options.beforeAssembly?.();await admit();this.agent.ctx.fiber.assertActive();
      this.agent.followup(message);this.watch();await this.ctx.get('sessionPersistence')?.flush();this.changed();
    });
  }
  async reconfigureBlank<T>(preset: string, operation: () => Promise<T>): Promise<T> {
    return this.serialized(async () => {
      if (this.closed) throw new NativeHostReplacedError('Native host was replaced before configuration');
      const boundary = this.ctx.agents.turnBoundaryOf(this.agent.session);
      if (this.agent.status === 'running' || this.agent.inbox.nextTurn.length || this.agent.inbox.nextStep.length || (boundary.lastTurn > 0 || boundary.openTurnStartSeq !== null)) {
        throw new RemoteError('agent-preset/locked', 'This session has already started', {sessionId: this.agent.id, agentPreset: preset});
      }
      return operation();
    });
  }
  async updateQueue(request: SessionUpdateQueueRequest): Promise<void> {
    await this.serialized(async () => {
      const turn = this.agent.inbox.nextTurn.find(message => message.id === request.itemId);
      const step = this.agent.inbox.nextStep.find(message => message.id === request.itemId);
      const message = turn ?? step;
      if (!message) throw new RemoteError('session/queue-item-not-found', 'Queued item is no longer pending', {itemId: request.itemId});
      switch (request.action.kind) {
        case 'edit': {
          if (request.action.content.some(block => block.type !== 'text')) throw new RemoteError('session/attachment-invalid', 'Queue edits accept text only', {reason: 'QUEUE_EDIT_NON_TEXT'});
          if (!request.action.content.some(block => block.type === 'text' && block.text.trim().length)) throw new RemoteError('gateway/bad-request', 'Queue edit content is empty', {});
          this.agent.inbox.replace(request.itemId, freezeMessage<UserMessage>({...message, content: [...request.action.content]})); break;
        }
        case 'remove': {
          this.agent.inbox.remove(request.itemId);
          if (message.source.kind === 'user' && 'rpcId' in message.source && typeof message.source.rpcId === 'string') this.ctx.fileUploads.retirePrompt(this.agent, message.source.rpcId);
          break;
        }
        case 'steer': {
          if (!turn || this.agent.status !== 'running') throw new RemoteError('session/steer-unavailable', 'Current turn no longer accepts steering', {itemId: request.itemId});
          this.agent.inbox.remove(request.itemId); this.agent.steer(message); this.watch(); break;
        }
      }
      await this.ctx.get('sessionPersistence')?.flush();
      this.changed();
    });
  }
  cancel(): void {this.agent.cancel({kind: 'user'}, {keepInbox: true}); this.watch();}
  async deliver(message: UserMessage, wakeup: boolean): Promise<void> {
    await this.serialized(async () => {
      this.agent.send(message, 'next-step', wakeup);
      if (wakeup) this.watch();
      await this.ctx.get('sessionPersistence')?.flush();
      this.changed();
    });
  }
  async dispose(): Promise<void> {
    this.closed = true; this.watchdog.dispose();
    await this.runtime?.dispose();
    await this.publication.catch(() => {});
  }
}
