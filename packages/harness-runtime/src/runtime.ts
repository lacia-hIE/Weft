import { Context } from '@deepseek-ai/cordis';
import { type Agent, type AssistantStreamFrame, type AgentCancelCause, type AgentSetup } from '@deepseek-ai/dsh-agent';
import type { AdmittedPromptContentPart } from '@deepseek-ai/dsh-attachment';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import { mountOfficialProfile } from '../../native-profile/src/loader.ts';
import { createUserMessage, type LlmAdapter } from '@deepseek-ai/dsh-llm';
import { SessionId, SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import SessionTitle, {SessionTitleInvalidError, normalizeSessionTitle} from '@deepseek-ai/dsh-session-title';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { mountModelSelection, selectLiveHarnessModel, setupModelSelection } from './model-selection.ts';
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types';
import {installImSessionTitles} from './im-session-titles.ts';

/** Trusted dependencies supplied by the platform; a Context belongs to one session. */
export interface RuntimeOptions {
  sessionId: string;
  meta?: { cwd?: string; agentPreset?: string; parentSession?: string; isSeeded?: boolean };
  /** A fork's exact inherited prefix (the original `buildForkSeed` output) and its length. */
  seed?: { events: readonly SessionEvent[]; inherited: number };
  presentation?: boolean;
  /** The environment's configuration of official profile rows, applied as the rows are created. */
  profileOverrides?: import('../../native-profile/src/loader.ts').ProfileOverrides;
  profileEnablement?: import('../../harness-profile/src/management.ts').ProfileEnablement;
  requestId?: import('@deepseek-ai/dsh-api-session-controller/types').SessionRequestId;
  clientTimeZone?: string;
  promptContent?: readonly AdmittedPromptContentPart[];
  /** Resolve multimodal prompt content once the Session's AttachmentStore is mounted. */
  admitPromptContent?: (ctx: Context) => Promise<readonly AdmittedPromptContentPart[]>;
  persona: string;
  model: { provider: string; model: string; maxTokens?:number };
  /** A single adapter for `model.provider`; used only when `mountModels` is absent. */
  adapter?: LlmAdapter;
  /** Mount the model providers as profile entries, in place of a single adapter. */
  mountModels?: (ctx: Context) => Promise<void>;
  signal?: AbortSignal;
  cancellationCause?: () => AgentCancelCause;
  onEvent?: (event: SessionEvent, session: Session) => void;
  onFrame?: (frame: AssistantStreamFrame, agent: Agent) => void;
  onAgent?: (agent: Agent, ctx: Context) => void;
  onAgentDisposed?: (agent: Agent) => void;
  onSessionCreated?: (session: Session) => void;
  onSessionDisposed?: (session: Session) => void;
  mountPersistence?: (ctx: Context) => Promise<void>;
  mountTools?: (ctx: Context) => Promise<void>;
  setupAgent?: AgentSetup;
  agentLoop?: {maxParallelToolCalls: number};
  beforeAssembly?: (targetProvider?: string) => Promise<void>;
  defaultModel?: () => import('@deepseek-ai/dsh-agent').ModelSelection;
}

export interface HarnessSessionHost {
  ctx: Context;
  agent: Agent;
  dispose(): Promise<void>;
}

/** A real native root and Agent; its owner chooses the lifetime, not a model turn. */
export async function openHarnessSession(options: RuntimeOptions): Promise<HarnessSessionHost> {
  const ctx = new Context();
  let owned: Agent | undefined;
  let closing: Promise<void> | undefined;
  const dispose = () => closing ??= (async () => {
    try { await ctx.fiber.dispose(); }
    finally {
      if (owned) {
        options.onAgentDisposed?.(owned);
        options.onSessionDisposed?.(owned.session);
      }
    }
  })();
  try {
    options.signal?.throwIfAborted();
    if (options.onEvent) ctx.on('session/event', (session, event) => { options.onEvent!(structuredClone(event), session); }, {global: true});
    if (options.onFrame) ctx.on('agent/assistant-stream', ({ frame, agent }) => { options.onFrame!(structuredClone(frame), agent); }, {global: true});
    if (options.onSessionCreated) ctx.on('session/created', session => { options.onSessionCreated!(session); }, {global: true});
    // Root services of the official profile (llm, sessions, projections, token meter, commands,
    // questions, subagent model selection), loaded from its rows; tools, agents and goals follow the system prompt.
    await mountOfficialProfile(ctx, 'core', options.presentation === true, options.profileOverrides);
    await ctx.plugin(SystemPrompt, { personaPrefix: options.persona });
    await mountOfficialProfile(ctx, 'agents', options.presentation === true, options.profileOverrides);
    // The title service follows the Agent registry the `agent` row provides.
    if (options.presentation) await ctx.plugin(SessionTitle, { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 });
    if (options.presentation) installImSessionTitles(ctx);
    if (options.mountPersistence) await options.mountPersistence(ctx);
    await ctx.plugin(AgentLoop, { agents: [], ...options.agentLoop });
    if (options.mountModels) await options.mountModels(ctx);
    else if (options.adapter) ctx.llm.registerAdapter([options.model.provider], options.adapter);
    else throw new Error('A Harness runtime needs model providers');
    await mountOfficialProfile(ctx, 'late', options.presentation === true, options.profileOverrides, options.profileEnablement);
    if (options.mountTools) await options.mountTools(ctx);
    // Install before resume: persisted waking input may start assembling as
    // soon as the native factory releases the restored Agent.
    if (options.beforeAssembly) ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      await options.beforeAssembly!();
      return next();
    }, {prepend: true});
    const sessionId = SessionId(options.sessionId);
    const agentOptions = options.model;
    const setup: AgentSetup | undefined = options.presentation
      ? (agentCtx, agent) => {setupModelSelection(agentCtx); return options.setupAgent?.(agentCtx, agent);}
      : options.setupAgent;
    const stored = await ctx.get('sessionPersistence')?.stat(sessionId);
    const handle = stored
      ? await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, ...(setup ? {setup} : {}) })
      : await ctx.agents.create({ sessionId, agentOptions, ...(setup ? {setup} : {}),
        ...(options.meta ? { meta: (({parentSession, ...meta}) => ({...meta, ...(parentSession ? {parentSession: SessionId(parentSession)} : {})}))(options.meta) } : {}),
        ...(options.seed ? {seed: options.seed.events, inheritedEventCount: SessionLogOffset(options.seed.inherited)} : {}) });
    owned = handle.agent;
    if (options.presentation) mountModelSelection(handle.agent, options.beforeAssembly);
    options.signal?.throwIfAborted();
    options.onAgent?.(handle.agent, ctx);
    return {ctx, agent: handle.agent, dispose};
  } catch (error) { await dispose(); throw error; }
}

/** One-shot callers share the exact same native assembly and dispose explicitly. */
async function withHarnessSession<T>(options: RuntimeOptions, operation: (ctx: Context, agent: Agent) => Promise<T>): Promise<T> {
  const host = await openHarnessSession(options);
  try { return await operation(host.ctx, host.agent); }
  finally { await host.dispose(); }
}

/** Create or restore the real native Agent/Session without submitting a prompt. */
export async function initializeHarnessSession(options: RuntimeOptions, configure?:(ctx:Context,agent:Agent)=>void|Promise<void>): Promise<void> {
  await withHarnessSession(options, async (ctx, agent) => {
    await configure?.(ctx,agent);
    if (options.presentation && !ctx.sessionTitle.get(agent.session)) await ctx.sessionTitle.refresh(agent.session);
    await ctx.get('sessionPersistence')?.flush();
  });
}

export async function renameHarnessSession(options: RuntimeOptions, title: string): Promise<{title: string; seq: number}> {
  if (!normalizeSessionTitle(title, 80)) throw new RemoteError('session/title-invalid', 'Title must not be empty', {sessionId: SessionId(options.sessionId)});
  return withHarnessSession({...options, presentation: true}, (ctx, agent) => renameLiveHarnessSession(ctx, agent, title));
}

export async function selectHarnessModel(options: RuntimeOptions, selection: ModelSelection): Promise<{selected: ModelSelection}> {
  return withHarnessSession({...options, presentation: true}, (ctx, agent) => selectLiveHarnessModel(ctx, agent, selection));
}

export async function renameLiveHarnessSession(ctx: Context, agent: Agent, title: string): Promise<{title: string; seq: number}> {
  try {
    const accepted = ctx.sessionTitle.rename(agent.session, title);
    await ctx.get('sessionPersistence')?.flush();
    const latest = ctx.sessionTitle.get(agent.session) ?? accepted;
    return {title: latest.title, seq: latest.eventSeq};
  } catch (error) {
    if (error instanceof SessionTitleInvalidError) throw new RemoteError('session/title-invalid', 'Title must not be empty', {sessionId: agent.session.id});
    throw error;
  }
}

/** Run the unchanged upstream driver and return its committed event vocabulary. */
export async function runHarnessTurn(options: RuntimeOptions, input: string): Promise<readonly SessionEvent[]> {
  return withHarnessSession(options, async (ctx, agent) => {
    const cancel = () => { agent.cancel(options.cancellationCause?.() ?? {kind: 'user'}); };
    options.signal?.addEventListener('abort', cancel, {once: true});
    const failures: unknown[] = [];
    ctx.on('agent/error', ({error}) => { failures.push(error); });
    const content = options.admitPromptContent
      ? await options.admitPromptContent(ctx)
      : options.promptContent
        ? options.promptContent
        : [{type: 'text' as const, text: input}];
    agent.followup(createUserMessage({content: [...content], source: {kind: 'user', ...(options.requestId !== undefined ? {rpcId: options.requestId} : {}), ...(options.clientTimeZone !== undefined ? {clientTimeZone: options.clientTimeZone} : {})}}));
    try { await agent.whenIdle(); } finally { options.signal?.removeEventListener('abort', cancel); }
    await ctx.get('sessionPersistence')?.flush();
    options.signal?.throwIfAborted();
    if (failures.length) throw new AggregateError(failures, 'Harness turn failed');
    return structuredClone(agent.session.snapshotEvents());
  });
}
