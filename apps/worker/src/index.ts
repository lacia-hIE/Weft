import {NativeSocketStreams} from '../../../packages/harness-runtime/src/socket-stream.ts';
import scheduleRemote from '../../../.generated/official-remotes/packages/schedule/schedule/typert.remote-client.js';
import {initialSessionPermissionSchema} from '../../../packages/native-plugins/src/session-contracts.ts';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { createSessionReader } from '../../../packages/harness-runtime/src/session-reader.ts';
import { sessionRuntime } from './runtime-options.ts';
import sessionRemote from '../../../.generated/official-remotes/packages/api/session-controller/typert.remote-client.js';
import { remoteStream } from '../../../packages/harness-runtime/src/remote-stream.ts';
import { HttpError, readJson, applyPublicOrigin, assertSameOrigin } from './http.ts';
import { handleWorkspaceRequest } from './workspace-http.ts';
import { resolveEnvironmentRequest } from "./environment-http.ts";
import { handleControlRequest } from './control-http.ts';
import { handleApiKeysConsoleRequest } from './api-keys-http.ts';
import { handlePublicApiRequest } from './api-v1.ts';
import {
  AgUiRunEncoder,
  DurableCallbackOutbox,
  InterruptRegistry,
  WeftRuntimeEventBridge,
  runtimeEngineConfigSchema,
  sessionVisibilitySchema,
  summarizeTurnEvents,
  translateAssistantFrame,
  translateSessionEvent,
  type AcpEngineConfig,
  type AgUiEvent,
  type InterruptResolutionInput,
  type PendingInterrupt,
  type RuntimeEngineConfig,
  type RuntimeEvent,
  type RuntimeRunRecord,
  type RuntimeSessionRecord,
  type RuntimeUsage,
  type SessionVisibility,
} from '../../../packages/runtime-protocol/src/index.ts';
import {RUNTIME_STATE_EVENTS, summarizeInterrupt, type WeftRuntimeBridgeOptions} from '../../../packages/runtime-protocol/src/bridge-plugin.ts';
import {
  admitAgUiContentParts,
  contentHasAgUiMedia,
  mountAgUiClientInput,
  standardAgUiInputSchema,
  type AgUiClientInput,
  type ContentPart,
} from '../../../packages/runtime-protocol/src/standard-ag-ui.ts';
import {StandardAgUiSession, type AgUiExecution} from './ag-ui-session.ts';
import type {WaterfallOutcome} from '../../../packages/harness-runtime/src/remote-waterfalls.ts';
import {
  ProcessServiceAcpTransport,
  createWorkspaceAcpHost,
  runAcpTurn,
  type AcpMcpServerSpec,
} from '../../../packages/engine-acp/src/index.ts';
import { PROCESS_PATH } from '../../../packages/workspace/src/process-protocol.ts';
import type { RunModelOverride } from '../../../packages/native-models/src/index.ts';
import type { NativeSessionContext } from '../../../packages/control-plane/src/object.ts';
import { handleNativeRequest } from './native-http.ts';
import { TenantDO, EnvironmentDO, controlFor, controlScope,tenantAddress } from '../../../packages/control-plane/src/object.ts';
import { ConnectionGateway, type GatewayScope } from '../../../packages/connection-gateway/src/index.ts';
import type { AgentRevision } from '../../../packages/control-plane/src/contracts.ts';
import { id } from '../../../packages/control-plane/src/contracts.ts';
import {supportsAgentRuntime} from '../../../packages/harness-runtime/src/revision.ts';
import { serveUi } from './ui-http.ts';
import { WorkspaceDO } from '../../../packages/workspace/src/object.ts';
import {retryInterruptedUpload} from '../../../packages/native-attachments/src/upload-retry.ts';
import {createNativeFileHost, type NativeFileEndpoint} from '../../../packages/native-files/src/index.ts';
import {AttachmentError, type ImageAttachmentRef} from '@deepseek-ai/dsh-attachment';
import uploadRemote from '../../../.generated/official-remotes/packages/client/file-upload/typert.remote-client.js';
import {agentRemoteFor} from './agent-remotes.ts';
import {invokeAgentRemote, openRemoteStream} from '../../../packages/harness-runtime/src/remote-dispatch.ts';
import {UplinkQueue} from '../../../packages/harness-runtime/src/uplink.ts';
import {LifecycleGate,guardLifecycle} from '../../../packages/environment-storage/src/lifecycle.ts';
import {openPermissionWorld} from '../../../packages/native-environment/src/permissions.ts';
import {readScheduleCatalog, readScheduleHistory, drainDueReminders} from '../../../packages/native-schedule/src/index.ts';
import {deleteStoredSchedules} from '../../../packages/native-schedule/src/delete.ts';
import {prepareScheduleTransfer, transferError, type ScheduleTransfer} from '../../../packages/native-schedule/src/transfer.ts';
import type {ScheduleEditRequest} from '@deepseek-ai/dsh-schedule';
import questionRemote from '../../../.generated/official-remotes/packages/interaction/user-questions/typert.remote-client.js';
import {FILE_UPLOAD_PATH} from '@weft/upstream/packages/client/file-upload/src/protocol.ts';
import {SESSION_LOG_EXPORT_PATH} from '@deepseek-ai/dsh-session-log-export';
import { TurnReplay } from './turn-replay.ts';
import {CHANGED_FILES_PATH, CHANGES_DIFF_PATH} from '@weft/upstream/packages/client/ui-deliverables/src/changes.ts';
import { workspaceIdSchema, workspaceAddress, workspacePath } from '../../../packages/workspace/src/protocol.ts';
export { WorkspaceDO, TenantDO, EnvironmentDO };
// The shell Dynamic Worker reaches its own WorkspaceDO through this entrypoint (ctx.exports).
export { WorkspaceServiceProxy, WorkspaceProxy } from '@cloudflare/computer';
export { WorkspaceContainerBasicDO, WorkspaceContainerStandard1DO, WorkspaceContainerStandard2DO } from '../../../packages/workspace/src/container-host.ts';
export {PluginBuilderDO} from '../../../packages/package-install/src/builder.ts';
import type {Installation, Artifact} from '../../../packages/package-install/src/contracts.ts';
import {InstalledPackageRuntime} from '../../../packages/package-install/src/runtime.ts';
import { z } from 'zod';
import { Context } from '@deepseek-ai/cordis';
import Timer from '@deepseek-ai/cordis-plugin-timer';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ComputerFileSystem } from '../../../packages/workspace/src/provider.ts';
import { createUserMessage, boundContextSummary, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-cordis-host-runner';
import { SessionId, SessionSeq, buildForkSeed, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import {readSessionReferenceMetadata} from '../../../packages/native-query/src/reference-metadata.ts';
import {WorkspaceSubprocess} from '../../../packages/workspace/src/subprocess.ts';
import { runHarnessTurn, initializeHarnessSession, renameHarnessSession, renameLiveHarnessSession, selectHarnessModel } from '../../../packages/harness-runtime/src/runtime.ts';
import { currentModelSelection, selectLiveHarnessModel } from '../../../packages/harness-runtime/src/model-selection.ts';
import { NativeSessionHost, NativeHostReplacedError } from './native-session-host.ts';
import {mountOfficialTeam} from '../../../packages/native-bundles/src/runtime.ts';
import {replaceNativePreset, nativePresetDefinition} from '../../../packages/native-composition/src/index.ts';
import { NativePlugins, nativePlugins, type NativePluginEndpoint } from '../../../packages/native-plugins/src/host.ts';
import nativePluginRemote from '../../../.generated/official-remotes/packages/extensions/cordis-host-runner/typert.remote-client.js';
import { nativePluginFsMethods } from '../../../packages/native-plugins/src/protocol.ts';
import { turnFailure, ModelConfigurationError, type ModelEnvironment, type TurnFailure } from '../../../packages/model-provider/src/index.ts';
import type { RuntimeOptions } from '../../../packages/harness-runtime/src/runtime.ts';
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';
import { initializeSessionStorage, SqliteSessionPersistence, readSessionSnapshot, readSessionMetadata, readSessionEventPage, adoptSessionHeader } from '../../../packages/session-persistence-do/src/index.ts';
import { authenticateAccess, sessionAddress, scopeSchema, type SessionScope } from '../../../packages/tenant/src/index.ts';
import {authenticateAccessAssertion, AccessAssertionUnavailable} from '../../../packages/tenant/src/access-assertion.ts';
import {subagentRemote, type SubagentEndpoint} from '../../../packages/native-subagents/src/protocol.ts';
import {nativeSessionList} from '../../../packages/harness-runtime/src/session-list.ts';
import process from 'node:process';
import type {JavaScriptList} from '../../../packages/workspace/src/javascript.ts';
import {observedLoader, observationScope} from '../../../packages/dynamic-worker-observability/src/loader.ts';
export {DynamicWorkerTail} from '../../../packages/dynamic-worker-observability/src/tail.ts';

// Every environment volume is rooted at /workspace (the Remote Events host home),
// so the Harness and shared agent homes resolve inside the environment's own filesystem.
process.env.DSH_HOME ??= '/workspace/.dsh';
process.env.DSH_AGENTS_HOME ??= '/workspace/.agents';

export interface Env extends ModelEnvironment {
  LOADER?: WorkerLoader;
  IMAGES?: ImagesBinding;
  AI?: Ai;
  UI: Fetcher;
  SESSIONS: DurableObjectNamespace<SessionDO>;
  WORKSPACES: DurableObjectNamespace<WorkspaceDO>;
  TENANTS: DurableObjectNamespace<TenantDO>;
  ENVIRONMENTS: DurableObjectNamespace<EnvironmentDO>;
  GATEWAYS?: DurableObjectNamespace<ConnectionGatewayDO>;
  /** Connections one gateway shard holds before new ones go to the next shard. */
  WEFT_GATEWAY_SHARD_CAPACITY?: string;
  /** Platform catalogue (D1): environments and their tenant ownership. */
  CONFIG_DB: D1Database;
  PLUGIN_ARTIFACTS?: R2Bucket;
  ACCESS_AUD?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_ISSUER?: string;
  ACCESS_CERTS_URL?: string;
  ACCESS_JWKS?: string | Record<string, unknown>;
  WEFT_PUBLIC_ORIGIN?: string;
}

const agentBindingSchema = z.object({ id, revision: z.number().int().positive().optional() }).strict();
type AgentBinding = z.infer<typeof agentBindingSchema>;
// Keep the DO RPC projection finite; the official projection map is augmented
// by every client package and contains recursively defined JSON contracts.
interface NativeSummary {
  sessionId: string; updatedAt: number; running: boolean; agentAvailable: boolean; blank: boolean;
  cwd?: string; formatStatus: 'current';
}
const messageSchema = z.object({ text: z.string().min(1).max(8000), requestId: z.uuid().optional(), workspaceId: workspaceIdSchema.optional(), agent: agentBindingSchema.optional() }).strict();
const cancelSchema = z.object({ requestId: z.uuid() }).strict();
type TurnResult = { ok: true; requestId: string; events: readonly SessionEvent[]; model: { provider: string; model: string } }
  | { ok: false; requestId: string; error: TurnFailure };

import type {ToolExecutionResult} from '@deepseek-ai/dsh-tools';
import {readWebhookSeed,readWebhookBootstrap,type WorkerWebhookSeed} from '../../../packages/native-plugins/src/webhook-contracts.ts';
import {environmentEgress, pluginFetch} from '../../../packages/native-plugins/src/network.ts';

/** Host-side outbound HTTP(S) gateway for WorkspaceDO backends (Worker Shell & Git credential injection). */
export class WorkspaceEgressGateway extends WorkerEntrypoint<Env, {workspaceDoId: string}> {
  override async fetch(request: Request): Promise<Response> {
    const stub = this.env.WORKSPACES.get(this.env.WORKSPACES.idFromString(this.ctx.props.workspaceDoId));
    return stub.handleEgressRequest(request);
  }
}

/** Immutable capability identity; the child never receives a namespace or secret. */
export class PluginCapabilities extends WorkerEntrypoint<Env, {scope: SessionScope; pluginId: string; runId: string}> {
  override async fetch(request: Request): Promise<Response> {
    const {scope, pluginId, runId} = this.ctx.props;
    return pluginFetch(request, async () => {await this.env.SESSIONS.getByName(sessionAddress(scope)).nativePluginNetwork(scope, pluginId, runId);});
  }
  async callFs(method: string, args: unknown[]): Promise<unknown> {
    const {scope, pluginId, runId} = this.ctx.props;
    return this.env.SESSIONS.getByName(sessionAddress(scope)).nativePluginFs(scope, pluginId, runId, method, args);
  }
}

/** Environment capabilities remain bound to one approved package activation. */
export class EnvironmentPluginCapabilities extends WorkerEntrypoint<Env, {scope: ReturnType<typeof controlScope>; name: string; digest: string; activationId: string}> {
  private owner() {return controlFor(this.env, this.ctx.props.scope);}
  override async fetch(request: Request): Promise<Response> {
    return pluginFetch(request, async () => {await this.owner().nativePackageAuthorize(this.ctx.props.scope, this.ctx.props, 'network');}, environmentEgress);
  }
  async dispatchWebhook(delivery:unknown):Promise<void> {return this.owner().nativePackageDispatchWebhook(this.ctx.props.scope,this.ctx.props,delivery);}
  async createWebhook(operationId:string,delivery:unknown,ruleId:string,request:unknown):Promise<void> {return this.owner().nativePackageCreateWebhook(this.ctx.props.scope,this.ctx.props,operationId,delivery,ruleId,request);}
  async cancelWebhook(operationId:string):Promise<void> {return this.owner().nativePackageCancelWebhook(this.ctx.props.scope,this.ctx.props,operationId);}
  async uploadSessionAttachment(sessionId: string, options: unknown, data: Uint8Array): Promise<unknown> {return this.owner().nativePackageAttachment(this.ctx.props.scope, this.ctx.props, sessionId, options, data);}
  async callSession(method: string, request: unknown): Promise<unknown> {return this.owner().nativePackageSession(this.ctx.props.scope, this.ctx.props, method, request);}
  async followSession(request: unknown): Promise<Response> {return this.owner().nativePackageFollow(this.ctx.props.scope, this.ctx.props, request);}
  async watchSession(sessionId: string, watch: boolean, questions=false): Promise<void> {return this.owner().nativePackageWatchSession(this.ctx.props.scope, this.ctx.props, sessionId, watch, questions);}
  async manageSession(sessionId: string, config: unknown): Promise<void> {return this.owner().nativePackageManageSession(this.ctx.props.scope, this.ctx.props, sessionId, config);}
  async connectionOpen(connectionId: string, version: string, spec: unknown): Promise<void> {return this.owner().nativeConnectionOpen(this.ctx.props.scope, this.ctx.props, connectionId, version, spec);}
  async connectionCall(connectionId: string, operation: 'status' | 'send' | 'update' | 'reconnect' | 'close' | 'mailCheck' | 'mailReply' | 'mailAttachment' | 'notifyLocal', argument?: unknown): Promise<unknown> {return this.owner().nativeConnectionCall(this.ctx.props.scope, this.ctx.props, connectionId, operation, argument);}
  async imDeliver(consumer: string, bot: string, event: unknown): Promise<'delivered' | 'unclaimed'> {return this.owner().nativeImDeliver(this.ctx.props.scope, this.ctx.props, consumer, bot, event);}
  async imCall(bot: string, operation: string, argument: unknown): Promise<unknown> {return this.owner().nativeImCall(this.ctx.props.scope, this.ctx.props, bot, operation, argument);}
  async imConsumers(): Promise<string[]> {return this.owner().nativeImConsumers(this.ctx.props.scope, this.ctx.props);}
  async imBots(): Promise<{bot: string; kind: string; name?: string}[]> {return this.owner().nativeImBots(this.ctx.props.scope, this.ctx.props);}
  async callFs(method: string, args: unknown[]): Promise<unknown> {return this.owner().nativePackageFs(this.ctx.props.scope, this.ctx.props, method, args);}
  async resolveCredential(ref: string): Promise<unknown> {return this.owner().nativePackageCredential(this.ctx.props.scope, this.ctx.props, ref);}
}

/** One tenant-qualified session. RPC methods are reachable only through trusted bindings. */
/**
 * The original fork default (`session-controller/src/commands.ts`, module-private):
 * the latest completed-turn prefix, including standalone events before the next turn.
 */
function latestCompletedPrefixBoundary(events: readonly SessionEvent[]): number | undefined {
  const lastTurnEnd = events.findLast(event => event.type === 'turn/end');
  if (lastTurnEnd === undefined) return undefined;
  let boundary: number = lastTurnEnd.seq;
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start' || (next.type === 'user/message' && next.surfaceOp === 'append') || next.type === 'agent/inbox/spliced') break;
    boundary = next.seq;
  }
  return boundary;
}

type NativeFollowFilter = {view?: 'turns' | undefined; afterSeq?: number | undefined};

function compactTextBlocks(content: unknown): {type: 'text'; text: string}[] {
  if (!Array.isArray(content)) return [];
  const blocks: {type: 'text'; text: string}[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && (block as {type?: unknown}).type === 'text' && typeof (block as {text?: unknown}).text === 'string') {
      blocks.push({type: 'text', text: (block as {text: string}).text});
    }
  }
  return blocks;
}

function compactTurnEvent(event: unknown): unknown {
  if (!event || typeof event !== 'object') return undefined;
  const {type, seq, time, data} = event as {type?: unknown; seq?: unknown; time?: unknown; data?: Record<string, unknown>};
  if (type === 'turn/start') return {type, seq, time};
  if (type === 'turn/end') return {type, seq, time, data: {reason: data?.reason}};
  if (type === 'user/message') {
    return {type, seq, time, data: {
      ...(data?.id !== undefined ? {id: data.id} : {}),
      ...(data?.source !== undefined ? {source: data.source} : {}),
      content: compactTextBlocks(data?.content),
    }};
  }
  if (type === 'assistant/message') {
    const message = data?.message as {content?: unknown} | undefined;
    return {type, seq, time, data: {message: {content: compactTextBlocks(message?.content)}}};
  }
  return undefined;
}

/** Trim plugin follow streams to turn boundaries, text messages and live text deltas before serialization. */
async function* compactNativeFollow(
  source: AsyncIterable<unknown>,
  filter: NativeFollowFilter,
  validate: (value: unknown) => unknown,
): AsyncIterable<unknown> {
  const turnsOnly = filter.view === 'turns';
  for await (const raw of source) {
    const frame = validate(raw) as Record<string, unknown>;
    if (frame.type === 'snapshot') {
      const records = Array.isArray(frame.records) ? frame.records as {type?: string; event?: {type?: string; seq?: number}}[] : [];
      let minSeq = filter.afterSeq !== undefined ? filter.afterSeq + 1 : -Infinity;
      if (filter.afterSeq !== undefined) {
        // Keep an in-progress turn's opening boundary if afterSeq landed after turn/start.
        for (let i = records.length - 1; i >= 0; i--) {
          const ev = records[i]?.event;
          if (ev?.type === 'turn/end') break;
          if (ev?.type === 'turn/start' && typeof ev.seq === 'number') {
            minSeq = Math.min(minSeq, ev.seq);
            break;
          }
        }
      }
      const nextRecords: unknown[] = [];
      for (const entry of records) {
        const ev = entry?.event;
        if (typeof ev?.seq === 'number' && ev.seq < minSeq) continue;
        if (!turnsOnly) {nextRecords.push(entry); continue;}
        const compact = compactTurnEvent(ev);
        if (compact) nextRecords.push({type: 'event', event: compact});
      }
      if (!turnsOnly) {
        yield {...frame, records: nextRecords};
        continue;
      }
      const assistant = frame.assistantStream as {revision?: unknown; activeAttempt?: Record<string, unknown>} | undefined;
      const active = assistant?.activeAttempt;
      const assistantStream = assistant ? {
        revision: assistant.revision,
        ...(active ? {
          activeAttempt: {
            ...active,
            stream: Array.isArray(active.stream)
              ? active.stream.filter((chunk: unknown) => !!chunk && typeof chunk === 'object' && (chunk as {type?: unknown}).type === 'text-delta')
              : [],
          },
        } : {}),
      } : undefined;
      yield {type: 'snapshot', cursor: frame.cursor, hasMore: frame.hasMore, records: nextRecords, ...(assistantStream ? {assistantStream} : {})};
      continue;
    }
    if (frame.type === 'event') {
      if (!turnsOnly) {yield frame; continue;}
      const compact = compactTurnEvent(frame.event);
      if (compact) yield {type: 'event', event: compact};
      continue;
    }
    if (frame.type === 'assistant-stream' && turnsOnly) {
      const live = frame.frame as {type?: unknown; chunk?: {type?: unknown}} | undefined;
      if (live?.type === 'chunk' && live.chunk?.type !== 'text-delta') continue;
      yield frame;
      continue;
    }
    yield frame;
  }
}

/** Internal SessionDO route behind `GET .../events` with `Accept: text/event-stream`. */
const SESSION_RESUME_PATH = '/turns/resume';

/** Shared outbound connections for every environment's packages, filled shard by shard. */
export class ConnectionGatewayDO extends ConnectionGateway<Env> {
  protected environment(scope: GatewayScope) {return controlFor(this.env, controlScope(scope.tenantId, scope.environmentId));}
  protected capacity(): number {return Math.max(1, Number(this.env.WEFT_GATEWAY_SHARD_CAPACITY ?? 500) || 500);}
}

export class SessionDO extends DurableObject<Env> {
  private readonly lifecycle:LifecycleGate;
  private readonly nativeSockets: NativeSocketStreams;
  private lifecycleRegistration:Promise<void>|undefined;
  private lifecycleRegistered=false;
  private lifecycleAdmit(input:unknown):Promise<void>|void {
    const scope=scopeSchema.parse(input);
    if(!this.ctx.id.equals(this.env.SESSIONS.idFromName(sessionAddress(scope))))throw new Error('Session scope does not match the addressed object');
    if(this.lifecycleRegistered)return;
    if(!this.lifecycleRegistration){const pending=Promise.resolve(controlFor(this.env,controlScope(scope.tenantId,scope.environmentId)).nativeRegisterResource(controlScope(scope.tenantId,scope.environmentId),'session',scope.sessionId));this.lifecycleRegistration=pending;void pending.catch(()=>{if(this.lifecycleRegistration===pending)this.lifecycleRegistration=undefined;});}
    void this.lifecycleRegistration.then(()=>{this.lifecycleRegistered=true;},()=>{});return this.lifecycleRegistration;
  }
  async nativeLifecycle(input:SessionScope,action:'freeze'|'resume'|'wake'|'delete',operation:number):Promise<void> {
    const scope=this.lifecycle.maintenance(()=>this.assertScope(input));
    if(this.lifecycle.mode==='deleted'){if(action==='delete')return;throw new Error('Session was deleted');}
    if(action==='resume'){this.lifecycle.transition('active',operation);return;}
    if(action==='wake'){
      this.lifecycle.transition('active',operation);
      return this.lifecycle.maintenance(async()=>{const at=await this.ctx.storage.get<number>('weft_paused_alarm');if(at!==undefined){await this.ctx.storage.setAlarm(Math.max(at,Date.now()+1000));await this.ctx.storage.delete('weft_paused_alarm');}});
    }
    const at=await this.lifecycle.raw.getAlarm();
    this.lifecycle.transition('suspended',operation);
    await this.lifecycle.maintenance(async()=>{
      if(at!==null && await this.ctx.storage.get('weft_paused_alarm')===undefined)await this.ctx.storage.put('weft_paused_alarm',at);
      this.nativeSockets.close();
      this.lifecycle.closeStreams();
      for(const abort of this.requests.values())abort.abort();
      for(const queue of this.uplinks.values())queue.end();this.uplinks.clear();
      await Promise.all([...this.fileObservers.values()].map(stop=>stop()));this.fileObservers.clear();
      const pending=this.nativeHostPromise;
      const host=this.nativeHost ?? await pending?.catch(()=>undefined);
      if(host){for(const agent of host.ctx.agents.list())agent.cancel({kind:'user'},{keepInbox:true});await host.dispose();}
      this.nativeHost=undefined;this.nativeHostPromise=undefined;this.installedPackages=undefined;
      const retiredPlugins=this.retiredPluginHost ?? await this.retiredPluginHostPromise?.catch(()=>undefined);
      if(retiredPlugins)await retiredPlugins.dispose();
      this.retiredPluginHost=undefined;this.retiredPluginHostPromise=undefined;
      const reader=await this.readerPromise?.catch(()=>undefined);
      if(reader){await reader.activeRuntime()?.ctx.fiber.dispose();await reader.ctx.fiber.dispose();}this.readerPromise=undefined;
      await this.lifecycle.drain();await this.ctx.storage.deleteAlarm();
      if(action==='delete')await this.lifecycle.purge(operation);else this.lifecycle.transition('suspended',operation,true);
    });
  }
  private readerPromise: Promise<Awaited<ReturnType<typeof createSessionReader>>> | undefined;
  private ownerScope: SessionScope | undefined;
  private readonly fileObservers = new Map<string, () => Promise<void>>();
  private readonly cancelledFileObservers = new Map<string, number>();
  /** The read world plus the permission projection fold of a private, Session-free permission service. */
  private async createReader(promote: (sessionId: SessionId) => void) {
    const reader = await createSessionReader(this.ctx.storage, promote);
    const scope = this.ownerScope;
    if (scope) {
      const owner = controlScope(scope.tenantId, scope.environmentId);
      const world = await openPermissionWorld(await controlFor(this.env, owner).nativePermissionDefault(owner));
      await reader.registerProjections(world.definitions);
    }
    return reader;
  }
  private observedEnvironment(scope: SessionScope): Env {
    const loader = observedLoader(this.env.LOADER, this.ctx, () => observationScope(scope, 'ptc', {resourceId: this.ctx.id.toString()}));
    return loader ? {...this.env, LOADER: loader} : this.env;
  }
  private async getReader() {
    const reader = await (this.readerPromise ??= this.createReader(sessionId => {
      const scope = this.ownerScope;
      if (!scope || scope.sessionId !== sessionId) throw new Error('Root promotion address mismatch');
      this.ctx.waitUntil(this.getNativeHost(scope).then(() => this.publishNativeSummary(scope)).catch(async error => {
        const owner = controlScope(scope.tenantId, scope.environmentId);
        await controlFor(this.env, owner).nativeEvent(owner, 'api-session/error', [sessionId, turnFailure(error).message]);
      }));
    }));
    const config = this.ctx.storage.sql.exec<{workspace_id: string}>('SELECT workspace_id FROM weft_session_config WHERE id=1 AND presentation=1').toArray()[0];
    if (config && this.ownerScope) {
      const scope = {tenantId: this.ownerScope.tenantId, environmentId: this.ownerScope.environmentId ?? 'default', workspaceId: config.workspace_id};
      const getWorkspace = () => this.env.WORKSPACES.getByName(workspaceAddress(scope));
      await reader.configureWorkspace({scope, transport: getWorkspace(), getAttachmentTransport: getWorkspace, sessionId: this.ownerScope.sessionId, cwd: this.nativeCwd(this.ownerScope.sessionId), ...(this.env.IMAGES ? {images: this.env.IMAGES} : {})});
    }
    return reader;
  }
  private tail: Promise<void> = Promise.resolve();
  private readonly requests = new Map<string, AbortController>();
  private nativeAdoption: Promise<'native' | 'pending' | 'independent'> | undefined;
  private nativeSdkRun: Pick<WeftRuntimeBridgeOptions, 'runId' | 'onInterruptRaised' | 'onStateChange'> | undefined;
  private standardAgUi: StandardAgUiSession | undefined;
  private readonly interrupts = new InterruptRegistry();
  private readonly interruptListeners = new Map<string, (interruptId: string, resolution: unknown) => void>();
  private readonly nativeTurnObservers = new Set<{
    onEvent?: RuntimeOptions['onEvent'];
    onFrame?: RuntimeOptions['onFrame'];
  }>();
  private readonly replay = new TurnReplay();
  private nativeHost: NativeSessionHost | undefined;
  private installedPackages: InstalledPackageRuntime | undefined;
  private webhookSeed():WorkerWebhookSeed|undefined {const row=this.ctx.storage.sql.exec<{seed:string}>("SELECT seed FROM weft_webhook_bootstrap WHERE id=1").toArray()[0];return row?readWebhookSeed(JSON.parse(row.seed)):undefined;}
  private nativeHostPromise: Promise<NativeSessionHost> | undefined;
  private retiredPluginHost: {ctx: Context; agent: Agent; dispose(): Promise<void>} | undefined;
  private retiredPluginHostPromise: Promise<{ctx: Context; agent: Agent; dispose(): Promise<void>}> | undefined;
  /**
   * Standalone dynamic Cordis plugin host for Sessions whose Agent runtime has retired.
   * Keeps previously authored plugins runnable, stoppable, and removable across DSH upgrades
   * without booting or mutating the retired Session's read-only Agent log.
   */
  private getRetiredPluginHost(scope: SessionScope, workspaceId: string | null): Promise<{ctx: Context; agent: Agent; dispose(): Promise<void>}> {
    if (this.retiredPluginHostPromise) return this.retiredPluginHostPromise;
    const pending = this.exclusive(async () => {
      const ctx = new Context();
      const owner = controlScope(scope.tenantId, scope.environmentId);
      const retiredAgent = {
        id: SessionId(scope.sessionId),
        steer: () => {},
        inject: () => {},
      } as unknown as Agent;
      try {
        await ctx.plugin(Timer);
        if (workspaceId !== null) {
          const workspace = {tenantId: scope.tenantId, workspaceId, ...(scope.environmentId ? {environmentId: scope.environmentId} : {})};
          await ctx.plugin(ComputerFileSystem, {
            scope: workspace,
            transport: this.env.WORKSPACES.getByName(workspaceAddress(workspace)),
            cwd: this.nativeCwd(scope.sessionId),
          }).await();
        }
        ctx.provide('tools', {
          register: () => () => {},
          getAll: () => [],
          get: () => undefined,
        } as unknown as Context['tools']);
        const plugins = await NativePlugins.mount(ctx, {
          state: this.ctx, ...(this.env.LOADER ? {loader: this.env.LOADER} : {}), scope, allowAuthoring: false, standalone: true, agent: retiredAgent,
          capability: (pluginId, runId) => {
            const exports = this.ctx.exports as unknown as {PluginCapabilities(options: {props: {scope: SessionScope; pluginId: string; runId: string}}): Fetcher};
            return exports.PluginCapabilities({props: {scope, pluginId, runId}});
          },
          sync: (inventory, pending) => controlFor(this.env, owner).nativeSyncPlugins(owner, scope.sessionId, inventory, pending),
          event: (name, args) => controlFor(this.env, owner).nativePluginEvent(owner, scope.sessionId, name, args),
          manifest: async () => (await (await controlFor(this.env, owner).nativePluginManifest(owner)).json() as {value: unknown}).value,
        });
        const host = {ctx, agent: retiredAgent, dispose: async () => { await ctx.fiber.dispose(); }};
        this.retiredPluginHost = host;
        try { await plugins.restore(retiredAgent); }
        catch (error) { this.retiredPluginHost = undefined; await host.dispose(); throw error; }
        return host;
      } catch (error) {
        await ctx.fiber.dispose().catch(() => {});
        throw error;
      }
    });
    this.retiredPluginHostPromise = pending;
    void pending.catch(() => {if (this.retiredPluginHostPromise === pending) this.retiredPluginHostPromise = undefined;});
    return pending;
  }
  private async getPluginHost(scope: SessionScope): Promise<{ctx: Context; agent: Agent}> {
    if (this.nativeHost) return this.nativeHost;
    if (this.retiredPluginHost) return this.retiredPluginHost;
    this.recoverNativePreset(scope);
    const stored = this.ctx.storage.sql.exec<{workspace_id: string | null; agent_document: string; presentation: number}>('SELECT workspace_id,agent_document,presentation FROM weft_session_config WHERE id=1').toArray()[0];
    if (!stored || stored.presentation !== 1 || !stored.agent_document) throw new RemoteError('session/not-found', 'Native Session not found', {sessionId: SessionId(scope.sessionId)});
    const profile = JSON.parse(stored.agent_document) as AgentRevision;
    if (supportsAgentRuntime(profile.upstream)) return this.getNativeHost(scope);
    return this.getRetiredPluginHost(scope, stored.workspace_id);
  }
  private getNativeHost(scope: SessionScope): Promise<NativeSessionHost> {
    if (this.nativeHostPromise) return this.nativeHostPromise;
    const pending = this.exclusive(async () => {
      this.recoverNativePreset(scope);
      const stored = this.ctx.storage.sql.exec<{workspace_id: string; agent_document: string; presentation: number}>('SELECT workspace_id,agent_document,presentation FROM weft_session_config WHERE id=1').toArray()[0];
      if (!stored || stored.presentation !== 1 || !stored.agent_document) throw new RemoteError('session/not-found', 'Native Session not found', {sessionId: SessionId(scope.sessionId)});
      const profile = JSON.parse(stored.agent_document) as AgentRevision;
      if (!supportsAgentRuntime(profile.upstream)) throw new Error('Agent runtime revision unavailable');
      const owner = controlScope(scope.tenantId, scope.environmentId);
      const runtime = await sessionRuntime(this.observedEnvironment(scope), this.ctx.storage, scope, profile, stored.workspace_id, profile.spec.persona, true, await this.getReader(), {waterfallTransport: {
        forward: (eventId, event, agentId, request) => this.forwardRuntimeWaterfall(scope, eventId, event, agentId, request),
        cancel: async eventId => {this.interrupts.cancel(eventId); await controlFor(this.env, owner).nativeEventWaterfallCancel(owner, eventId);},
      }}, this.nativeCwd(scope.sessionId), false);
      const seed=this.webhookSeed();if(seed)runtime.options.model={provider:seed.selection.provider,model:seed.selection.model,...(seed.request.model?.maxTokens===undefined?{}:{maxTokens:seed.request.model.maxTokens})};
      const pluginsReady = Promise.withResolvers<void>();
      let packageTurn: string | undefined;
      const questionCalls = new Set<string>();
      void pluginsReady.promise.catch(() => {});
      const host = await NativeSessionHost.open({...runtime.options, onEvent: (event, session) => {
        runtime.options.onEvent?.(event, session);
        for (const observer of this.nativeTurnObservers) observer.onEvent?.(event, session);
        // Titles can commit after the turn (the first-prompt LLM title row); list summaries follow them.
        if (event.type === 'session/title') this.ctx.waitUntil(this.publishNativeSummary(scope).catch(() => { /* The next turn or rename republishes. */ }));
        // Subagent turns belong to their parent's turn; watchers hear about root turns only.
        if (event.type === 'turn/end' && session.id === scope.sessionId) this.ctx.waitUntil(this.notifyTurnEnded(scope, event.seq).catch(() => { /* Watchers recover from their own cursor. */ }));
        if (session.id === scope.sessionId) {
          if (event.type === 'tool/call' && event.data.name === 'ask_user_question') questionCalls.add(event.data.callId);
          if (event.type === 'tool/result' && questionCalls.delete(event.data.message.toolCallId)
            || event.type === 'user/message' && event.data.source.kind === 'user-question-reply')
            this.ctx.waitUntil(this.notifyQuestionChanged(scope).catch(()=>{}));
        }
      }, onFrame: (frame, agent) => {
        runtime.options.onFrame?.(frame, agent);
        for (const observer of this.nativeTurnObservers) observer.onFrame?.(frame, agent);
      }, beforeAssembly: async (targetProvider?: string) => {
        await pluginsReady.promise; await runtime.options.beforeAssembly?.(targetProvider);
        if (targetProvider !== undefined) return;
        const live = this.nativeHost;
        const boundary = live?.ctx.agents.turnBoundaryOf(live.agent.session);
        const turn = String(boundary?.openTurnStartSeq ?? 'idle');
        if (turn !== packageTurn) {await this.installedPackages?.reconcile(); packageTurn = turn;}
      }, mountTools: async ctx => {
        await runtime.options.mountTools?.(ctx);
        for (const name of RUNTIME_STATE_EVENTS) ctx.on(name as never, ((...args: unknown[]) => this.nativeSdkRun?.onStateChange?.(name, structuredClone(args))) as never);
        await NativePlugins.mount(ctx, {
          state: this.ctx, ...(this.env.LOADER ? {loader: this.env.LOADER} : {}), scope, allowAuthoring: profile.spec.allowClientPlugins,
          capability: (pluginId, runId) => {
            const exports = this.ctx.exports as unknown as {PluginCapabilities(options: {props: {scope: SessionScope; pluginId: string; runId: string}}): Fetcher};
            return exports.PluginCapabilities({props: {scope, pluginId, runId}});
          },
          sync: (inventory, pending) => controlFor(this.env, owner).nativeSyncPlugins(owner, scope.sessionId, inventory, pending),
          event: (name, args) => controlFor(this.env, owner).nativePluginEvent(owner, scope.sessionId, name, args),
          manifest: async () => (await (await controlFor(this.env, owner).nativePluginManifest(owner)).json() as {value: unknown}).value,
        });
        this.installedPackages = new InstalledPackageRuntime(ctx, this.ctx, this.env.LOADER, scope, {
          list: () => controlFor(this.env, owner).nativePackageRuntime(owner),
          managed: () => controlFor(this.env, owner).nativeManagedSession(owner, scope.sessionId), sessionId: scope.sessionId,
          environmentTools: row => controlFor(this.env,owner).nativePackageTools(owner,{name:row.name,digest:row.digest,activationId:row.activationId??row.digest}),
          environmentTransport: row => {
            const receipt={name:row.name,digest:row.digest,activationId:row.activationId??row.digest};
            return {execute:async(name,args,callId,operationId)=>await controlFor(this.env,owner).nativePackageTool(owner,receipt,scope.sessionId,{name,args,callId,operationId}) as ToolExecutionResult,
              cancel:operationId=>controlFor(this.env,owner).nativePackageToolCancel(owner,receipt,scope.sessionId,operationId),waitUntil:work=>this.ctx.waitUntil(work)};
          },
          artifact: async (name, digest) => await (await controlFor(this.env, owner).nativePackageArtifact(owner, name, digest)).json() as Artifact,
          failed: (name, digest, activationId) => controlFor(this.env, owner).nativePackageFailure(owner, name, digest, activationId),
          capability: (pluginId, runId) => {
            const exported = this.ctx.exports as unknown as {PluginCapabilities(options: {props: {scope: SessionScope; pluginId: string; runId: string}}): Fetcher};
            return exported.PluginCapabilities({props: {scope, pluginId, runId}});
          },
        });
      }}, runtime.nativeTurnTimeouts, {
        waitUntil: promise => {this.ctx.waitUntil(promise);},
        changed: () => this.publishNativeSummary(scope),
        failed: (failure, sessionId) => controlFor(this.env, owner).nativeEvent(owner, 'api-session/error', [sessionId ?? scope.sessionId, failure.message]),
      });
      this.nativeHost = host;
      try {await nativePlugins(host.ctx)!.restore(host.agent); await this.installedPackages?.reconcile(); pluginsReady.resolve();}
      catch (error) {pluginsReady.reject(error); this.nativeHost = undefined; await host.dispose(); throw error;}
      return host;
    });
    this.nativeHostPromise = pending;
    void pending.catch(() => {if (this.nativeHostPromise === pending) this.nativeHostPromise = undefined;});
    return pending;
  }
  private nativeCwd(sessionId: string): string {
    const row = this.ctx.storage.sql.exec<{header_json: string}>('SELECT header_json FROM harness_sessions WHERE id=?', sessionId).toArray()[0];
    return workspacePath(row ? (JSON.parse(row.header_json) as {cwd?: string}).cwd ?? '/workspace' : '/workspace');
  }
  /** Tell the environment once the turn end is durable, so a watcher's read sees it. */
  private async notifyTurnEnded(scope: SessionScope, seq: number): Promise<void> {
    await this.nativeHost?.ctx.get('sessionPersistence')?.flush();
    const owner = controlScope(scope.tenantId, scope.environmentId);
    const control = controlFor(this.env, owner);
    await control.nativeSessionTurnEnded(owner, scope.sessionId, seq);
    if (this.hasRuntimeNativeAdoption()) await control.runtimeSessionTouch(owner, scope.sessionId, {updatedAt: new Date().toISOString()});
  }
  private async notifyQuestionChanged(scope: SessionScope): Promise<void> {
    await this.nativeHost?.ctx.get('sessionPersistence')?.flush();
    const owner=controlScope(scope.tenantId,scope.environmentId);
    await controlFor(this.env,owner).nativeQuestionChanged(owner,scope.sessionId);
  }
  private async publishNativeSummary(scope: SessionScope): Promise<void> {
    const group = await (await this.nativeReadSummaryGroup(scope)).text();
    const owner = controlScope(scope.tenantId, scope.environmentId);
    const control = controlFor(this.env, owner);
    await control.nativeSyncSessionSummaries(owner, scope.sessionId, group);
  }
  private summaryWork: Promise<unknown> = Promise.resolve();
  async nativeReadSummaryGroup(input: SessionScope): Promise<Response> {
    const scope = this.assertScope(input);
    const pending = this.summaryWork.then(async () => {
      const {items} = await (await this.nativeSessionSummaries(scope)).json() as import('@deepseek-ai/dsh-api-session-controller/types').SessionListValue;
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_summary_sequence (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL) STRICT');
      const revision = this.ctx.storage.sql.exec<{revision: number}>('INSERT INTO weft_summary_sequence VALUES (1,1) ON CONFLICT(id) DO UPDATE SET revision=revision+1 RETURNING revision').one().revision;
      return Response.json({revision, items});
    });
    this.summaryWork = pending.catch(() => {});
    return pending;
  }
  async nativeSessionSummaries(input: SessionScope): Promise<Response> {
    const scope = this.assertScope(input);
    const status = await this.nativeStatus(scope);
    if (!status) return Response.json({items: []});
    const raw: unknown = await (await this.nativeProjections(scope)).json();
    const projections = sessionRemote.methods['session/projections'].result.create().parse(raw);
    const row = {...status, ...(projections?.kind === 'sequenced' ? {projections: {kind: 'sequenced' as const, asOfSeq: projections.asOfSeq, values: projections.values}} : {})};
    const reader = await this.getReader();
    const children = (await (await nativeSessionList(reader.activeRuntime()?.ctx ?? reader.ctx)).list()).filter(item => item.origin === 'subagent');
    return Response.json(sessionRemote.methods['session/list'].result.create().parse({items: [row, ...children]}));
  }
  async nativeWorkspaceActivity(input: SessionScope): Promise<Response> {
    const scope = this.assertScope(input);
    const reader = await this.getReader();
    const ctx = this.nativeHost?.ctx ?? reader.activeRuntime()?.ctx ?? reader.ctx;
    const rest = await ctx.waterfall('workspace/session-activity', {sessionId: SessionId(scope.sessionId)}, () => Promise.resolve([]));
    const volume = {tenantId: scope.tenantId, ...(scope.environmentId ? {environmentId: scope.environmentId} : {}), workspaceId: 'default'};
    const owners = [scope.sessionId, ...(await (await nativeSessionList(ctx)).list()).filter(row => row.origin === 'subagent').map(row => row.sessionId)];
    const tasks = (await Promise.all([...new Set(owners)].map(async owner => {
      const value = await (await this.env.WORKSPACES.getByName(workspaceAddress(volume)).javascript(volume, owner, {operation: 'list'})).json() as JavaScriptList;
      return value.tasks.filter(task => task.status === 'running' || task.status === 'waiting');
    }))).flat();
    return Response.json(tasks.length ? [...rest, {kind: 'job', items: tasks.map(task => ({id: task.id, label: 'Worker JavaScript'}))}] : rest);
  }
  async nativeWorkspaceStop(input: SessionScope): Promise<void> {
    const scope = this.assertScope(input);
    const reader = await this.getReader();
    const ctx = this.nativeHost?.ctx ?? reader.activeRuntime()?.ctx ?? reader.ctx;
    await ctx.parallel('workspace/session-stop', {sessionId: SessionId(scope.sessionId)});
    const volume = {tenantId: scope.tenantId, ...(scope.environmentId ? {environmentId: scope.environmentId} : {}), workspaceId: 'default'};
    const owners = [scope.sessionId, ...(await (await nativeSessionList(ctx)).list()).filter(row => row.origin === 'subagent').map(row => row.sessionId)];
    await Promise.all([...new Set(owners)].map(owner => this.env.WORKSPACES.getByName(workspaceAddress(volume)).javascript(volume, owner, {operation: 'cancelAll'})));
    await ctx.sessionPersistence.flush();
  }
  /** Stop live container handles without opening a cold Agent or changing schedules. */
  async nativeStopContainerProcesses(input: SessionScope, workspaceId: string): Promise<void> {
    this.assertScope(input);
    const configured = this.ctx.storage.sql.exec<{workspace_id: string}>('SELECT workspace_id FROM weft_session_config WHERE id=1').toArray()[0];
    if (configured?.workspace_id !== workspaceId) return;
    const runtime = this.nativeHost ?? (this.readerPromise ? (await this.readerPromise).activeRuntime() : undefined);
    if (!runtime) return;
    const subprocess = runtime.ctx.get('subprocess');
    if (!(subprocess instanceof WorkspaceSubprocess)) return;
    if (subprocess.hasContainerActivity()) for (const agent of runtime.ctx.agents.list()) {
      if (agent.status === 'running') agent.cancel({kind: 'user'}, {keepInbox: true});
    }
    await subprocess.stopContainerProcesses();
  }

  constructor(ctx: DurableObjectState, env: Env) {
    const lifecycle=new LifecycleGate(ctx.storage);
    super(ctx, env);
    this.ctx=lifecycle.state(this.ctx);ctx=this.ctx;
    this.lifecycle=lifecycle;
    this.nativeSockets = new NativeSocketStreams(ctx);
    if(lifecycle.mode==='deleted'){lifecycle.finishBoot();return;}
    initializeSessionStorage(ctx.storage);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_webhook_bootstrap (id INTEGER PRIMARY KEY CHECK(id=1),seed TEXT NOT NULL)');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_session_config (id INTEGER PRIMARY KEY CHECK(id=1), workspace_id TEXT, agent_document TEXT, presentation INTEGER NOT NULL DEFAULT 0)');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_runtime_native_adoption (id INTEGER PRIMARY KEY CHECK(id=1), workspace_id TEXT NOT NULL) STRICT');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_pending_preset (id INTEGER PRIMARY KEY CHECK(id=1), document TEXT NOT NULL)');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_acp_state (id INTEGER PRIMARY KEY CHECK(id=1), acp_session_id TEXT, agent_name TEXT, updated_at TEXT NOT NULL) STRICT');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_acp_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, created_at TEXT NOT NULL, event_json TEXT NOT NULL) STRICT');
    lifecycle.finishBoot();
  }

  private assertScope(input: SessionScope): SessionScope {
    const scope = scopeSchema.parse(input);
    if (!this.ctx.id.equals(this.env.SESSIONS.idFromName(sessionAddress(scope)))) {
      throw new Error('Session scope does not match the addressed object');
    }
    this.ownerScope = scope;
    return scope;
  }
  private recoverNativePreset(scope: SessionScope): void {
    const row = this.ctx.storage.sql.exec<{document: string}>('SELECT document FROM weft_pending_preset WHERE id=1').toArray()[0];
    if (!row) return;
    const pending = JSON.parse(row.document) as {beforeSeq: number; profile: AgentRevision};
    const snapshot = readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId));
    this.ctx.storage.transactionSync(() => {
      if (snapshot?.events.some(event => event.seq > pending.beforeSeq && event.type === 'agent-preset/selected' && event.data.agentPreset === pending.profile.spec.id)) {
        this.ctx.storage.sql.exec('UPDATE weft_session_config SET agent_document=? WHERE id=1', JSON.stringify(pending.profile));
      }
      this.ctx.storage.sql.exec('DELETE FROM weft_pending_preset WHERE id=1');
    });
  }
  async nativeSelectPreset(input: SessionScope, preset: string, revision?: number): Promise<string> {
    const scope = this.assertScope(input);
    id.parse(preset);
    for (let attempt = 0;; attempt++) {
    try {
    const host = await this.getNativeHost(scope);
    // Take the host's queue on arrival, so a prompt sent after this selection cannot start the turn first.
    const value = await host.reconfigureBlank(preset, () => this.exclusive(async () => {
      const owner = controlScope(scope.tenantId, scope.environmentId);
      const control = controlFor(this.env, owner);
      const {value: profile} = await (await control.nativeProfile(owner, preset, revision)).json() as {value?: AgentRevision};
      if (!profile) throw new RemoteError('agent-preset/not-found', 'Unknown preset', {agentPreset: preset, available: await control.nativePresetIds(owner)});
      if (!supportsAgentRuntime(profile.upstream)) throw new Error('Agent runtime revision unavailable');
      const stored = this.ctx.storage.sql.exec<{agent_document: string}>('SELECT agent_document FROM weft_session_config WHERE id=1').one();
      const current = JSON.parse(stored.agent_document) as AgentRevision;
      if (current.spec.id === profile.spec.id && current.revision === profile.revision && JSON.stringify(current.spec) === JSON.stringify(profile.spec)) return profile.spec.id;
      this.ctx.storage.sql.exec('INSERT INTO weft_pending_preset VALUES (1,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document', JSON.stringify({beforeSeq: host.agent.session.seq - 1, profile}));
      try {
        await mountOfficialTeam(host.ctx);
        await replaceNativePreset(host.ctx, nativePresetDefinition(profile));
        const selected = await host.ctx.agentPresets.select(host.agent, preset);
        await host.ctx.sessionPersistence.flush();
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec('UPDATE weft_session_config SET agent_document=? WHERE id=1', JSON.stringify(profile));
          this.ctx.storage.sql.exec('DELETE FROM weft_pending_preset WHERE id=1');
        });
        await this.ctx.storage.sync();
        await control.trackSession(owner, {id: scope.sessionId, title: host.ctx.sessionTitle.get(host.agent.session)?.title ?? '', agentId: profile.spec.id, revision: profile.revision, workspaceId: this.ctx.storage.sql.exec<{workspace_id: string}>('SELECT workspace_id FROM weft_session_config WHERE id=1').one().workspace_id, updatedAt: new Date().toISOString()});
        return selected;
      } finally {
        try {await host.dispose();}
        finally {if (this.nativeHost === host) {this.nativeHost = undefined; this.nativeHostPromise = undefined;}}
      }
    }));
    await this.getNativeHost(scope);
    await this.publishNativeSummary(scope);
    return value;
    } catch (error) {
      // Another blank selection may have retired the host we queued against.
      // Re-enter its successor's queue, retaining the native post-turn fence.
      if (!(error instanceof NativeHostReplacedError) || attempt >= 1) throw error;
    }
    }
  }

  /** Serialize turns across awaits; DO input gates alone do not serialize model I/O. */
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async send(input: SessionScope, text: string, persona: string, requestId: string, workspaceId?: string, agent?: AgentBinding): Promise<Response> {
    const result = await this.execute(input, text, persona, requestId, workspaceId, agent);
    if (!result.ok) return Response.json({ error: result.error.message, code: result.error.code, requestId }, { status: result.error.status });
    return Response.json({ ...input, requestId, model: result.model, events: result.events }, { headers: { 'cache-control': 'private, no-store' } });
  }

  /** Cancellation must bypass the turn queue, and always targets one exact request. */
  async cancel(input: SessionScope, requestId: string): Promise<boolean> {
    this.assertScope(input);
    this.interrupts.cancelRun(requestId);
    const controller = this.requests.get(requestId);
    if (!controller) return false;
    controller.abort({ code: 'TURN_CANCELLED', message: 'Turn cancelled by user', status: 409 } satisfies TurnFailure);
    return true;
  }

  /** List currently pending interrupts (approvals / user questions) in this SessionDO. */
  async runtimePendingInterrupts(input: SessionScope, runId?: string): Promise<Response> {
    this.assertScope(input);
    return Response.json({ interrupts: this.interrupts.list(runId) });
  }

  /** Resolve a pending Cordis waterfall interrupt (`approval/request` or `user-questions/request`). */
  async runtimeResolveInterrupt(
    input: SessionScope,
    runId: string,
    interruptId: string,
    resolution: InterruptResolutionInput,
  ): Promise<Response> {
    this.assertScope(input);
    const outcome = this.interrupts.resolve(interruptId, resolution, runId);
    if (!outcome.ok) {
      return Response.json(
        { error: { code: outcome.code, message: outcome.message } },
        { status: outcome.code === 'NO_PENDING_INTERRUPT' ? 409 : 400 },
      );
    }
    this.interruptListeners.get(runId)?.(interruptId, outcome.resolvedValue);
    return Response.json({
      runId,
      interruptId,
      kind: outcome.interrupt.kind,
      resolved: true,
    });
  }

  /** A Runtime API turn may be answered by either the SDK or the native browser. */
  private async forwardRuntimeWaterfall(scope: SessionScope, eventId: string, event: string, agentId: string, request: Record<string, unknown>): Promise<WaterfallOutcome> {
    const owner = controlScope(scope.tenantId, scope.environmentId);
    const control = controlFor(this.env, owner);
    const browser = control.nativeEventWaterfall(owner, eventId, event, agentId, request) as unknown as Promise<WaterfallOutcome>;
    const run = this.nativeSdkRun;
    if (!run || (event !== 'approval/request' && event !== 'user-questions/request')) return browser;
    const sdk = this.interrupts.wait({id: eventId, runId: run.runId, kind: event === 'approval/request' ? 'approval' : 'question', event, summary: summarizeInterrupt(event, request), payload: request}, undefined, run.onInterruptRaised).then<WaterfallOutcome, WaterfallOutcome>(
      value => ({kind: 'result', value}),
      error => ({kind: 'rejected', error: {name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error)}}),
    );
    try {
      return await Promise.race([sdk, browser.then(outcome => {
        if (outcome.kind === 'next') return sdk;
        if (outcome.kind === 'result') this.interruptListeners.get(run.runId)?.(eventId, outcome.value);
        return outcome;
      })]);
    } finally {
      this.interrupts.cancel(eventId);
      await control.nativeEventWaterfallCancel(owner, eventId).catch(() => {});
    }
  }

  private async executeWorkbenchRun(
    input: SessionScope,
    text: string,
    requestId: string,
    hooks: Pick<RuntimeOptions, 'onEvent' | 'onFrame'> & Pick<WeftRuntimeBridgeOptions, 'onInterruptRaised' | 'onStateChange'> & {clientInput?: AgUiClientInput; promptParts?: readonly ContentPart[]} = {},
    modelOverride?: RunModelOverride,
    workspaceId?: string,
  ): Promise<TurnResult> {
    const scope = this.assertScope(input);
    if (workspaceId && workspaceId !== 'default') return {ok: false, requestId, error: {code: 'WORKSPACE_MISMATCH', message: 'Native sessions use the environment workspace', status: 409}};
    if (this.requests.has(requestId)) return { ok: false, requestId, error: { code: 'REQUEST_ACTIVE', message: 'Request is already active', status: 409 } };
    if (this.requests.size >= 32) return { ok: false, requestId, error: { code: 'SESSION_BUSY', message: 'Session queue is full', status: 429 } };
    const controller = new AbortController();
    this.requests.set(requestId, controller);
    try {
      const host = await this.getNativeHost(scope);
      return await this.exclusive(async (): Promise<TurnResult> => {
        await host.whenIdle();
        controller.signal.throwIfAborted();
        const observer = {
          ...(hooks.onEvent ? { onEvent: hooks.onEvent } : {}),
          ...(hooks.onFrame ? { onFrame: hooks.onFrame } : {}),
        };
        const onAbort = () => { host.cancel(); };
        controller.signal.addEventListener('abort', onAbort, { once: true });
        this.nativeTurnObservers.add(observer);
        this.nativeSdkRun = {runId: requestId, ...(hooks.onInterruptRaised ? {onInterruptRaised: hooks.onInterruptRaised} : {}), ...(hooks.onStateChange ? {onStateChange: hooks.onStateChange} : {})};
        let releaseClient: (() => void) | undefined;
        try {
          controller.signal.throwIfAborted();
          if (hooks.clientInput) {
            const client = hooks.clientInput;
            releaseClient = mountAgUiClientInput(host.agent, {...client, call: (name, callId, args, signal) => host.waitClientTool(() => client.call(name, callId, args, signal))});
          }
          if (modelOverride) {
            const provider = modelOverride.provider === 'deepseek' ? 'deepseek-official' : modelOverride.provider;
            await selectLiveHarnessModel(host.ctx, host.agent, {
              provider,
              model: modelOverride.model,
              ...(modelOverride.reasoningEffort ? { reasoningEffort: ReasoningEffortId(modelOverride.reasoningEffort) } : {}),
            });
          }
          const startSeq = host.agent.session.seq - 1;
          if (hooks.promptParts && contentHasAgUiMedia(hooks.promptParts)) {
            const parts = hooks.promptParts;
            await host.promptAdmitted(requestId, ctx => admitAgUiContentParts(ctx.attachments, parts, {signal: controller.signal}), 'queue');
          } else {
            const { request: promptRequest } = sessionRemote.methods['session/prompt']
              .input({ strict: true })
              .create()
              .parse({
                request: {
                  sessionId: scope.sessionId,
                  requestId,
                  content: [{ type: 'text', text }],
                  mode: 'queue',
                },
              });
            await host.prompt(promptRequest);
          }
          await host.whenIdle();
          await this.ctx.storage.sync();
          const committed = host.agent.session.snapshotEvents().filter(event => event.seq > startSeq);
          const selected = currentModelSelection(host.agent);
          const model = selected
            ? { provider: selected.provider, model: selected.model }
            : { provider: 'deepseek-official', model: 'deepseek-flash' };
          return { ok: true, requestId, events: committed, model };
        } catch (error) {
          return {
            ok: false,
            requestId,
            error: controller.signal.aborted
              ? (controller.signal.reason as TurnFailure | undefined) ?? { code: 'TURN_CANCELLED', message: 'Turn cancelled by user', status: 409 }
              : turnFailure(error),
          };
        } finally {
          releaseClient?.();
          controller.signal.removeEventListener('abort', onAbort);
          this.nativeTurnObservers.delete(observer);
          this.nativeSdkRun = undefined;
        }
      });
    } catch (error) {
      return {ok: false, requestId, error: controller.signal.aborted ? (controller.signal.reason as TurnFailure) : turnFailure(error)};
    } finally {
      this.requests.delete(requestId);
    }
  }

  private async execute(
    input: SessionScope, text: string, persona: string, requestId: string,
    workspaceId: string | undefined,
    agentBinding?: AgentBinding,
    hooks: Pick<RuntimeOptions, 'onEvent' | 'onFrame'> & {
      mountBridge?: (ctx: Context) => void;
      clientInput?: AgUiClientInput;
      promptParts?: readonly ContentPart[];
    } = {},
    allowWorkspaceOverride = false,
    modelOverride?: RunModelOverride,
    cwd?: string,
  ): Promise<TurnResult> {
    const scope = this.assertScope(input);
    if (this.requests.has(requestId)) return { ok: false, requestId, error: { code: 'REQUEST_ACTIVE', message: 'Request is already active', status: 409 } };
    if (this.requests.size >= 32) return { ok: false, requestId, error: { code: 'SESSION_BUSY', message: 'Session queue is full', status: 429 } };
    const controller = new AbortController();
    this.requests.set(requestId, controller);
    let began = false;
    let outcome: TurnResult | undefined;
    try {
      return outcome = await this.exclusive(async (): Promise<TurnResult> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          controller.signal.throwIfAborted();
          const stored = this.ctx.storage.sql.exec<{ workspace_id: string | null; agent_document: string | null; presentation: number }>('SELECT workspace_id,agent_document,presentation FROM weft_session_config WHERE id=1').toArray()[0];
          if (stored?.presentation === 1) return {ok: false, requestId, error: {code: 'NATIVE_SESSION_REQUIRED', message: 'Use the native Session API for this session', status: 409}};
          let profile = stored?.agent_document ? JSON.parse(stored.agent_document) as AgentRevision : undefined;
          if (stored && agentBinding && (!profile || profile.spec.id !== agentBinding.id || (agentBinding.revision !== undefined && profile.revision !== agentBinding.revision))) {
            return { ok: false, requestId, error: { code: 'AGENT_MISMATCH', message: 'Session is bound to another agent revision; start a new session', status: 409 } };
          }
          if (!stored && agentBinding) {
            profile = await controlFor(this.env, controlScope(scope.tenantId, scope.environmentId)).agent(controlScope(scope.tenantId, scope.environmentId), agentBinding.id, agentBinding.revision);
            if (!profile) return { ok: false, requestId, error: { code: 'AGENT_NOT_FOUND', message: 'Agent revision not found', status: 404 } };
          }
          if (profile && !supportsAgentRuntime(profile.upstream)) return { ok: false, requestId, error: { code: 'RUNTIME_REVISION_UNAVAILABLE', message: 'This agent revision belongs to another Harness runtime; publish a reviewed revision after migration', status: 409 } };
          if (workspaceId !== undefined) workspaceIdSchema.parse(workspaceId);
          if (stored && workspaceId !== undefined && workspaceId !== stored.workspace_id) {
            return { ok: false, requestId, error: { code: 'WORKSPACE_MISMATCH', message: 'Session is already bound to another workspace', status: 409 } };
          }
          const attachedWorkspace = stored
            ? stored.workspace_id
            : allowWorkspaceOverride
              ? workspaceId ?? profile?.spec.workspaceId ?? null
              : profile?.spec.workspaceId ?? workspaceId ?? null;
          if (!allowWorkspaceOverride && profile && workspaceId !== undefined && workspaceId !== attachedWorkspace) return { ok: false, requestId, error: { code: 'WORKSPACE_MISMATCH', message: 'Workspace conflicts with the published agent', status: 409 } };
          this.replay.begin(); began = true;
          const effectiveCwd = cwd ? workspacePath(cwd) : '/workspace';
          const runtime = await sessionRuntime(this.observedEnvironment(scope), this.ctx.storage, scope, profile, attachedWorkspace, persona, false, undefined, {...hooks, onEvent: (event, session) => {
            hooks.onEvent?.(event, session);
            if (session.id === scope.sessionId) this.replay.event(event);
          }}, effectiveCwd, true, modelOverride);
          if (hooks.mountBridge) {
            const baseMountTools = runtime.options.mountTools;
            runtime.options.mountTools = async ctx => {
              hooks.mountBridge!(ctx);
              await baseMountTools?.(ctx);
            };
          }
          if (hooks.clientInput) {
            const client = hooks.clientInput;
            const onAgent = runtime.options.onAgent;
            runtime.options.onAgent = (agent, ctx) => {onAgent?.(agent, ctx); mountAgUiClientInput(agent, client);};
          }
          if (!stored) this.ctx.storage.sql.exec('INSERT INTO weft_session_config (id,workspace_id,agent_document) VALUES (1,?,?)', attachedWorkspace, profile ? JSON.stringify(profile) : null);
          if (profile) await controlFor(this.env, controlScope(scope.tenantId, scope.environmentId)).trackSession(controlScope(scope.tenantId, scope.environmentId), {
            id: scope.sessionId, title: text.slice(0, 80), agentId: profile.spec.id, revision: profile.revision, workspaceId: attachedWorkspace!, updatedAt: new Date().toISOString(),
          });
          timer = setTimeout(() => { controller.abort({ code: 'TURN_TIMEOUT', message: 'Turn deadline exceeded', status: 504 } satisfies TurnFailure); }, runtime.turnTimeoutMs);
          const promptParts = hooks.promptParts;
          const events = await runHarnessTurn({
            ...runtime.options,
            ...(promptParts && contentHasAgUiMedia(promptParts)
              ? {admitPromptContent: ctx => admitAgUiContentParts(ctx.get('attachments' as never), promptParts, {signal: controller.signal})}
              : {}),
            signal: controller.signal,
            cancellationCause: () => controller.signal.reason?.code === 'TURN_TIMEOUT' ? {kind: 'hook', reason: 'turn-deadline'} : {kind: 'user'},
          }, text);
          return { ok: true, requestId, events, model: runtime.options.model };
        } catch (error) {
          return { ok: false, requestId, error: controller.signal.aborted ? controller.signal.reason as TurnFailure : turnFailure(error) };
        } finally { if (timer !== undefined) clearTimeout(timer); }
      });
    } finally {
      this.requests.delete(requestId);
      if (began) this.replay.end(outcome?.ok
        ? {event: 'done', data: {requestId, model: outcome.model}}
        : {event: 'error', data: {requestId, ...(outcome?.error ?? {code: 'TURN_FAILED', message: 'Turn failed', status: 500})}}, this.requests.size === 0);
    }
  }

  /** Resume a validation SSE reader after `after`: committed events, the running turn's pending suffix, then later turns until idle. */
  private resumeTurns(scope: SessionScope, after: number): Response {
    const id = SessionId(scope.sessionId);
    const metadata = readSessionMetadata(this.ctx.storage, id);
    if (!metadata) return Response.json({error: 'Session not found'}, {status: 404});
    if (after > this.replay.known(metadata.eventCount)) return Response.json({error: 'Last-Event-ID is ahead of the session log', code: 'RESUME_AHEAD'}, {status: 409});
    const committed = (from: number) => {
      const count = readSessionMetadata(this.ctx.storage, id)?.eventCount ?? 0;
      return from < count ? readSessionEventPage(this.ctx.storage, id, from, count) : [];
    };
    const abort = new AbortController();
    const frames = this.replay.follow(after, committed, () => this.requests.size === 0, abort.signal);
    const encoder = new TextEncoder();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const write = (text: string) => {
          if ((controller.desiredSize ?? 0) < -1_048_576) { abort.abort(); controller.error(new Error('Stream consumer is too slow')); return; }
          controller.enqueue(encoder.encode(text));
        };
        heartbeat = setInterval(() => { write(`event: ping\ndata: {}\n\n`); }, 5000);
        this.ctx.waitUntil((async () => {
          try {
            for await (const frame of frames) {
              if (abort.signal.aborted) break;
              write(`event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n${'id' in frame ? `id: ${frame.id}\n` : ''}\n`);
            }
            if (!abort.signal.aborted) controller.close();
          } catch (error) {
            if (!abort.signal.aborted) controller.error(error);
          } finally { clearInterval(heartbeat); }
        })());
      },
      cancel: () => { clearInterval(heartbeat); abort.abort(); },
    }, {highWaterMark: 65_536, size: chunk => chunk.byteLength});
    return new Response(body, {headers: {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'private, no-store'}});
  }

  /** Native Web creation opens a real persisted Session before its first prompt. */
  async nativeCreate(input: SessionScope, binding?: AgentBinding, workspaceId?: string, cwd?: string, webhookRaw?:unknown, initialPermission?: string): Promise<boolean> {
    const scope = this.assertScope(input);const webhook=webhookRaw===undefined?undefined:readWebhookBootstrap(webhookRaw);
    const permissionPreset = initialPermission === undefined ? undefined : initialSessionPermissionSchema.parse(initialPermission);
    if (webhook && permissionPreset !== undefined) throw new Error('Webhook permissions are owned by the verified webhook request');
    const known = this.ctx.storage.sql.exec<{workspace_id: string; agent_document: string; presentation: number}>('SELECT workspace_id,agent_document,presentation FROM weft_session_config WHERE id=1').toArray()[0];
    const existing = readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId));
    // An explicit initial permission always belongs to a fresh Session. Never
    // change an existing Session's permission while trying to reuse its ID.
    if((webhook || permissionPreset !== undefined) && (known || existing))return false;
    if (known && existing) {
      if (known.presentation !== 1 || existing.events.some(event => event.type === 'turn/start') || (workspaceId && workspaceId !== known.workspace_id) || (cwd && workspacePath(cwd) !== (existing.header.cwd ?? '/workspace'))) return false;
      const profile = JSON.parse(known.agent_document) as AgentRevision;
      // The client can offer a blank from before an incompatible upgrade.
      // Keep its history and let creation allocate a current-runtime Session.
      if (!supportsAgentRuntime(profile.upstream)) return false;
      try {await this.nativeSelectPreset(scope, binding?.id ?? profile.spec.id, binding?.revision ?? (binding ? undefined : profile.revision));}
      catch (error) {if (error instanceof RemoteError && error.code === 'agent-preset/locked') return false; throw error;}
      return true;
    }
    if (existing || known) return false;
    const result = await this.exclusive(async () => {
      if (this.ctx.storage.sql.exec('SELECT id FROM weft_session_config WHERE id=1').toArray().length) return 'race' as const;
      if (readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId))) return false;
      const owner = controlScope(scope.tenantId, scope.environmentId);
      const control = controlFor(this.env, owner);
      // Without a binding the environment resolves its default preset in the same call.
      const {value: profile} = await (await control.nativeProfile(owner, binding?.id, binding?.revision)).json() as {value?: AgentRevision};
      if (!profile) throw new RemoteError('agent-preset/not-found', 'Unknown preset', {agentPreset: binding?.id ?? await control.nativePresetDefault(owner), available: await control.nativePresetIds(owner)});
      if (!supportsAgentRuntime(profile.upstream)) throw new Error('Agent runtime revision unavailable');
      const attachedWorkspace = workspaceId ?? profile.spec.workspaceId;
      workspaceIdSchema.parse(attachedWorkspace);
      const reader = await this.getReader();
      const directory = workspacePath(cwd ?? '/workspace');
      const runtime = await sessionRuntime(this.observedEnvironment(scope), this.ctx.storage, scope, profile, attachedWorkspace, profile.spec.persona, true, reader, {}, directory, false);
      let configure:Parameters<typeof initializeHarnessSession>[1];
      if (permissionPreset !== undefined) configure = (ctx, agent) => {ctx.permissionPresets.set(agent.session, permissionPreset);};
      if(webhook) {
        const seed=readWebhookSeed({...webhook,selection:webhook.request.model?{provider:webhook.request.model.provider,model:webhook.request.model.model}:runtime.options.defaultModel?.()??runtime.options.model});
        this.ctx.storage.sql.exec('INSERT INTO weft_webhook_bootstrap VALUES (1,?)',JSON.stringify(seed));
        configure=(ctx,agent)=>{
          ctx.permissionPresets.set(agent.session,seed.request.permissionPreset);ctx.sessionTitle.rename(agent.session,seed.request.title);
          agent.session.append('model/selection',seed.selection);
        };
      }
      await initializeHarnessSession(runtime.options,configure);
      this.ctx.storage.sql.exec('INSERT INTO weft_session_config (id,workspace_id,agent_document,presentation) VALUES (1,?,?,1) ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,agent_document=excluded.agent_document,presentation=1', attachedWorkspace, JSON.stringify(profile));
      const [, group] = await Promise.all([
        control.trackSession(owner, {id: scope.sessionId, title: '', agentId: profile.spec.id, revision: profile.revision, workspaceId: attachedWorkspace, updatedAt: new Date().toISOString()}),
        this.nativeReadSummaryGroup(scope).then(response => response.text()),
      ]);
      await control.nativeSyncSessionSummaries(owner, scope.sessionId, group);
      return true;
    });
    return result === 'race' ? this.nativeCreate(scope, binding, workspaceId, cwd, webhookRaw, initialPermission) : result;
  }

  /** Promote an idle SDK DSH session on the environment workspace, retaining its log and identity. */
  async nativeAdoptRuntime(input: SessionScope, record: RuntimeSessionRecord): Promise<'native' | 'pending' | 'independent'> {
    const scope = this.assertScope(input);
    if (record.id !== scope.sessionId || record.environmentId !== (scope.environmentId ?? 'default') || record.engine?.type === 'acp' || (record.sandboxId && record.sandboxId !== 'default')) return 'independent';
    if (this.nativeAdoption) return this.nativeAdoption;
    if (this.requests.size) return 'pending';
    const pending = this.exclusive(async (): Promise<'native' | 'pending' | 'independent'> => {
      const owner = controlScope(scope.tenantId, scope.environmentId);
      const control = controlFor(this.env, owner);
      const stored = this.ctx.storage.sql.exec<{workspace_id: string | null; agent_document: string | null; presentation: number}>('SELECT workspace_id,agent_document,presentation FROM weft_session_config WHERE id=1').toArray()[0];
      const adopted = this.ctx.storage.sql.exec<{workspace_id: string}>('SELECT workspace_id FROM weft_runtime_native_adoption WHERE id=1').toArray()[0];
      if (stored?.presentation === 1) {
        if (!adopted || !stored.agent_document) return 'independent';
        if (!await control.nativeSessionRoot(owner, scope.sessionId)) {
          const profile = JSON.parse(stored.agent_document) as AgentRevision;
          await control.trackSession(owner, {id: scope.sessionId, title: record.title ?? '', agentId: profile.spec.id, revision: profile.revision, workspaceId: 'default', updatedAt: record.updatedAt});
        }
        await control.nativeAttachWorkspace(owner, adopted.workspace_id, scope.sessionId);
        await this.publishNativeSummary(scope);
        await control.runtimeMarkSessionNative(owner, scope.sessionId);
        return 'native';
      }
      if (stored?.workspace_id && stored.workspace_id !== 'default') return 'independent';
      if (this.ctx.storage.sql.exec('SELECT id FROM weft_acp_state WHERE id=1').toArray().length) return 'independent';
      const previous = stored?.agent_document ? JSON.parse(stored.agent_document) as AgentRevision : undefined;
      const {value: resolved} = await (await control.nativeProfile(owner, previous?.spec.id ?? record.agent?.id, previous?.revision ?? record.agent?.revision)).json() as {value?: AgentRevision};
      if (!resolved || !supportsAgentRuntime(resolved.upstream) || (previous && !supportsAgentRuntime(previous.upstream))) return 'independent';
      if (!stored && !record.sandboxId && record.agent && resolved.spec.workspaceId !== 'default') return 'independent';
      const profile = !previous && !record.agent && record.persona ? {...resolved, spec: {...resolved.spec, persona: record.persona}} : resolved;
      const metadata = readSessionMetadata(this.ctx.storage, SessionId(scope.sessionId));
      const cwd = workspacePath(metadata?.header.cwd ?? record.cwd ?? '/workspace');
      if (cwd !== '/workspace') {
        const volume = {...owner, workspaceId: 'default'};
        const mkdir = await this.env.WORKSPACES.getByName(workspaceAddress(volume)).call(volume, {type: 'mkdir', path: cwd});
        if (!mkdir.ok) throw new Error(`Cannot prepare workspace directory ${cwd}`);
      }
      const workspace = await control.nativeResolveWorkspace(owner, undefined, cwd);
      adoptSessionHeader(this.ctx.storage, SessionId(scope.sessionId), workspace.path, profile.spec.id);
      const runtime = await sessionRuntime(this.observedEnvironment(scope), this.ctx.storage, scope, profile, 'default', profile.spec.persona, true, await this.getReader(), {}, workspace.path, false);
      await initializeHarnessSession(runtime.options, (ctx, agent) => {
        if (record.title) ctx.sessionTitle.rename(agent.session, record.title);
      });
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('INSERT INTO weft_session_config (id,workspace_id,agent_document,presentation) VALUES (1,?,?,1) ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,agent_document=excluded.agent_document,presentation=1', 'default', JSON.stringify(profile));
        this.ctx.storage.sql.exec('INSERT INTO weft_runtime_native_adoption VALUES (1,?)', workspace.workspaceId);
      });
      await control.trackSession(owner, {id: scope.sessionId, title: record.title ?? '', agentId: profile.spec.id, revision: profile.revision, workspaceId: 'default', updatedAt: record.updatedAt});
      await control.nativeAttachWorkspace(owner, workspace.workspaceId, scope.sessionId);
      await this.publishNativeSummary(scope);
      await control.runtimeMarkSessionNative(owner, scope.sessionId);
      return 'native';
    });
    this.nativeAdoption = pending;
    try {return await pending;}
    finally {if (this.nativeAdoption === pending) this.nativeAdoption = undefined;}
  }

  private hasRuntimeNativeAdoption(): boolean {
    return this.ctx.storage.sql.exec('SELECT id FROM weft_runtime_native_adoption WHERE id=1').toArray().length !== 0;
  }

  nativeWebhookOwned(input:SessionScope,actionId:string):boolean {this.assertScope(input);return this.webhookSeed()?.actionId===z.uuid().parse(actionId);}
  async nativeWebhookAdmit(input:SessionScope,receipt:{name:string;digest:string;activationId:string},operationId:string):Promise<void> {
    const scope=this.assertScope(input),seed=this.webhookSeed();if(!seed)throw new Error('Webhook Session bootstrap is missing');
    const host=await this.getNativeHost(scope);
    await host.webhook(createUserMessage({content:[{type:'text',text:seed.request.prompt}],source:{kind:'webhook',provider:seed.delivery.kind,source:seed.delivery.source,deliveryId:seed.delivery.deliveryId,ruleId:seed.ruleId,form:'notice',summary:boundContextSummary(seed.delivery.kind+' webhook handled by '+seed.ruleId)}}),()=>controlFor(this.env,controlScope(scope.tenantId,scope.environmentId)).nativePackageCheckWebhook(controlScope(scope.tenantId,scope.environmentId),receipt,operationId));
    await this.ctx.storage.sync();
  }

  /** The original fork seed for a Session this object owns; the default boundary is the latest completed turn. */
  async nativeForkSeed(input: SessionScope, sessionId: string, atSeq?: number): Promise<Response> {
    const scope = this.assertScope(input);
    try {
      await this.assertNativeLogicalOwner(scope, sessionId);
      await this.nativeHost?.ctx.sessionPersistence.flush();
      const stored = this.ctx.storage.sql.exec<{workspace_id: string; agent_document: string}>('SELECT workspace_id,agent_document FROM weft_session_config WHERE id=1 AND presentation=1').toArray()[0];
      const snapshot = readSessionSnapshot(this.ctx.storage, SessionId(sessionId));
      if (!stored || !snapshot) throw new RemoteError('session/not-found', `session "${sessionId}" not found`, {sessionId: SessionId(sessionId)});
      const boundary = atSeq ?? latestCompletedPrefixBoundary(snapshot.events);
      if (boundary === undefined || snapshot.events[boundary]?.seq !== boundary) {
        throw new RemoteError('session/fork-unavailable', atSeq === undefined
          ? `session "${sessionId}" has no completed turn to fork from`
          : `event ${String(atSeq)} does not exist in session "${sessionId}" (last seq: ${String(snapshot.events.at(-1)?.seq ?? 'none')})`, {sessionId: SessionId(sessionId)});
      }
      return Response.json({ok: true, value: {events: buildForkSeed(snapshot.events, SessionSeq(boundary)), inherited: boundary + 1, cwd: snapshot.header.cwd ?? '/workspace', workspaceId: stored.workspace_id, profile: JSON.parse(stored.agent_document) as AgentRevision}});
    } catch (error) {
      const failure = remoteErrorOf(error);
      if (!failure) throw error;
      return Response.json({ok: false, error: failure});
    }
  }

  /** Create this object's Session from a fork seed, as the original controller's `agents.create({seed})`. */
  async nativeCreateFork(input: SessionScope, fork: {events: SessionEvent[]; inherited: number; parentSession: string; cwd: string; workspaceId: string; profile: AgentRevision}): Promise<void> {
    const scope = this.assertScope(input);
    await this.exclusive(async () => {
      if (this.ctx.storage.sql.exec('SELECT id FROM weft_session_config WHERE id=1').toArray().length || readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId))) throw new RemoteError('gateway/internal', 'Fork Session identity was already used', {});
      if (!supportsAgentRuntime(fork.profile.upstream)) throw new Error('Agent runtime revision unavailable');
      workspaceIdSchema.parse(fork.workspaceId);
      const directory = workspacePath(fork.cwd);
      const runtime = await sessionRuntime(this.observedEnvironment(scope), this.ctx.storage, scope, fork.profile, fork.workspaceId, fork.profile.spec.persona, true, await this.getReader(), {}, directory, false);
      await initializeHarnessSession({...runtime.options, seed: {events: fork.events, inherited: fork.inherited}, meta: {...runtime.options.meta, parentSession: fork.parentSession, isSeeded: true}});
      this.ctx.storage.sql.exec('INSERT INTO weft_session_config (id,workspace_id,agent_document,presentation) VALUES (1,?,?,1)', fork.workspaceId, JSON.stringify(fork.profile));
      const owner = controlScope(scope.tenantId, scope.environmentId);
      await controlFor(this.env, owner).trackSession(owner, {id: scope.sessionId, title: '', agentId: fork.profile.spec.id, revision: fork.profile.revision, workspaceId: fork.workspaceId, updatedAt: new Date().toISOString()});
      await this.publishNativeSummary(scope);
    });
  }

  async nativeHeader(input: SessionScope) {
    const scope = this.assertScope(input);
    if (!this.ctx.storage.sql.exec('SELECT id FROM weft_session_config WHERE id=1 AND presentation=1').toArray().length) return undefined;
    return readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId))?.header;
  }

  async nativeSearchMetadata(input: SessionScope, sessionId = input.sessionId) {
    const scope = this.assertScope(input);
    await this.assertNativeLogicalOwner(scope, sessionId);
    if (!this.ctx.storage.sql.exec('SELECT id FROM weft_session_config WHERE id=1 AND presentation=1').toArray().length) return undefined;
    return readSessionMetadata(this.ctx.storage, SessionId(sessionId));
  }

  async nativeSearchPage(input: SessionScope, offset: number, end: number, sessionId = input.sessionId): Promise<Response> {
    const scope = this.assertScope(input);
    await this.assertNativeLogicalOwner(scope, sessionId);
    if (!this.ctx.storage.sql.exec('SELECT id FROM weft_session_config WHERE id=1 AND presentation=1').toArray().length) throw new RemoteError('session/not-found', 'Session not found', {sessionId: SessionId(scope.sessionId)});
    return Response.json({events: readSessionEventPage(this.ctx.storage, SessionId(sessionId), offset, end)});
  }

  private async fileHost(input: SessionScope) {
    const scope = this.assertScope(input);
    const config = this.ctx.storage.sql.exec<{workspace_id: string}>('SELECT workspace_id FROM weft_session_config WHERE id=1 AND presentation=1 AND EXISTS (SELECT 1 FROM harness_sessions WHERE id=?)', scope.sessionId).toArray()[0];
    if (!config) {
      throw new RemoteError('session/not-found', 'Session not found', {sessionId: SessionId(scope.sessionId)});
    }
    const workspaceScope = {tenantId: scope.tenantId, environmentId: scope.environmentId ?? 'default', workspaceId: config.workspace_id};
    return createNativeFileHost(this.ctx.storage, workspaceScope, scope.sessionId, this.env.WORKSPACES.getByName(workspaceAddress(workspaceScope)));
  }

  async nativeFileCall(input: SessionScope, endpoint: NativeFileEndpoint, args: unknown, rpcId: string): Promise<Response> {
    const host = await this.fileHost(input);
    try {
      const response = await host.call(endpoint, args, rpcId);
      response.headers.set('cache-control', 'private, no-store');
      return response;
    } finally {await host.dispose();}
  }
  /**
   * Reads the supplied durable image reference from the environment's store, as the original controller does,
   * without scanning Session history. Weft still requires the addressed Session to exist here, so a read never
   * instantiates an unrelated Durable Object.
   */
  async nativeImageAttachment(input: SessionScope, attachment: ImageAttachmentRef, sessionId = input.sessionId): Promise<Response> {
    const scope = this.assertScope(input);
    await this.assertNativeLogicalOwner(scope, sessionId);
    if (!readSessionSnapshot(this.ctx.storage, SessionId(sessionId))) throw new RemoteError('session/not-found', 'Session not found', {sessionId: SessionId(scope.sessionId)});
    const reader = await this.getReader();
    try {
      const stored = await (reader.activeRuntime()?.ctx ?? reader.ctx).attachments.readImage(attachment);
      return Response.json({value: {attachment: stored.ref, data: Buffer.from(stored.data).toString('base64')}});
    } catch (error) {
      if (error instanceof AttachmentError) throw new RemoteError('session/attachment-invalid', error.message, {reason: error.code});
      throw error;
    }
  }
  async nativePluginAttachment(input: SessionScope, raw: unknown, data: Uint8Array): Promise<unknown> {
    const scope = this.assertScope(input);
    const options = z.object({name: z.string().max(255), image: z.boolean().optional(), mediaType: z.string().max(100).optional()}).strict().parse(raw);
    if (!(data instanceof Uint8Array) || data.byteLength > 10 * 1024 * 1024) throw new Error('IM attachment exceeds 10 MiB');
    const host = await this.getNativeHost(scope);
    const source = () => (async function* () {yield data;})();
    const file = await retryInterruptedUpload(() => host.ctx.fileUploads.uploadStream({sessionId: host.agent.id, name: options.name, data: source()}));
    let image, imageError;
    if (options.image) {
      try {
        const route = currentModelSelection(host.agent);
        const model = route ? await host.ctx.llm.resolveModelInfo(route.provider, route.model) : undefined;
        if (model?.inputModalities && !model.inputModalities.includes('image')) throw new Error('当前模型不支持图片输入，已保留原图文件。');
        const mediaType = host.ctx.attachments.imageLimits.mediaTypes.find(type => type === options.mediaType);
        if (!mediaType) throw new Error('Image type is unavailable');
        await host.ctx.attachments.validateImage({name: options.name, mediaType, data});
        image = {type: 'image', name: options.name, mediaType, data: Buffer.from(data).toString('base64')};
      } catch {imageError = '图片未作为视觉输入接入（模型不支持、图片无效或图片服务未配置）；原件已作为文件保留。';}
    }
    await this.ctx.storage.sync();
    return {file, ...(image ? {image} : {}), ...(imageError ? {imageError} : {})};
  }
  async nativeFileUpload(input: SessionScope, raw: unknown): Promise<Response> {
    const scope = this.assertScope(input);
    const method = uploadRemote.methods['fileUploads/upload'];
    const args = method.input({strict: true}).create().parse(raw);
    if (args.agentId !== scope.sessionId) throw new RemoteError('gateway/bad-request', 'Upload agent scope mismatch', {});
    const host = await this.getNativeHost(scope);
    const value = await host.ctx.fileUploads.upload(host.agent, args.request, new AbortController().signal);
    await this.ctx.storage.sync();
    return Response.json({value: method.result.create().parse(value)});
  }

  async nativeCancelFileObserver(input: SessionScope, observerId: string): Promise<void> {
    this.assertScope(input);
    z.uuid().parse(observerId);
    const stop = this.fileObservers.get(observerId);
    if (stop) await stop();
    else {
      for (const [id, expires] of this.cancelledFileObservers) if (expires < Date.now()) this.cancelledFileObservers.delete(id);
      if (this.cancelledFileObservers.size >= 64) this.cancelledFileObservers.delete(this.cancelledFileObservers.keys().next().value!);
      this.cancelledFileObservers.set(observerId, Date.now() + 30_000);
    }
  }

  async nativePage(input: SessionScope, raw: unknown): Promise<Response> {
    const scope = this.assertScope(input);
    const {request} = sessionRemote.methods['session/page'].input({strict: true}).create().parse({request: raw});
    await this.assertNativeHistoryOwner(scope, request.address);
    return Response.json(await (await this.getReader()).history.page(request, new AbortController().signal));
  }

  private async assertNativeHistoryOwner(scope: SessionScope, address: {kind: 'session'; sessionId: string} | {kind: 'subagent'; parentSessionId: string; childSessionId: string}): Promise<void> {
    if (address.kind === 'session') {
      if (address.sessionId !== scope.sessionId) throw new Error('Session address mismatch');
    } else {
      const owner = controlScope(scope.tenantId, scope.environmentId);
      if (await controlFor(this.env, owner).nativeSessionRoot(owner, address.parentSessionId) !== scope.sessionId) throw new RemoteError('subagent/unauthorized', 'Parent is outside this session owner', {childSessionId: SessionId(address.childSessionId)});
    }
  }

  /** User controls name only the target Session; it must belong to the tree this SessionDO hosts. */
  private async assertNativeSubagentTarget(scope: SessionScope, childSessionId: string): Promise<void> {
    const owner = controlScope(scope.tenantId, scope.environmentId);
    if (childSessionId === scope.sessionId || await controlFor(this.env, owner).nativeSessionRoot(owner, childSessionId) !== scope.sessionId) {
      throw new RemoteError('subagent/unauthorized', 'Subagent is outside this session owner', {childSessionId: SessionId(childSessionId)});
    }
  }

  private async invokeSubagent(input: SessionScope, endpoint: SubagentEndpoint, raw: unknown, signal: AbortSignal) {
    const scope = this.assertScope(input);
    if (!Object.hasOwn(subagentRemote.methods, endpoint)) throw new RemoteError('gateway/method-unavailable', 'Unknown subagent method', {endpoint});
    const method = subagentRemote.methods[endpoint];
    if (endpoint === 'subagents/prompt') {
      const args = subagentRemote.methods[endpoint].input({strict: true}).create().parse(raw);
      await this.assertNativeSubagentTarget(scope, args.request.childSessionId);
      const host = await this.getNativeHost(scope);
      const value = await host.ctx.subagents.prompt(args.request, signal);
      await host.ctx.sessionPersistence.flush();
      return method.result.create().parse(value);
    }
    const args = subagentRemote.methods['subagents/interruptByUser'].input({strict: true}).create().parse(raw);
    await this.assertNativeSubagentTarget(scope, args.childSessionId);
    // Preserve native interrupt semantics: a cold or settled target is a no-op.
    const service = this.nativeHost?.ctx.subagents ?? (await this.getReader()).ctx.subagents;
    const value = service.interruptByUser(args.childSessionId);
    return method.result.create().parse(value);
  }

  private async assertNativeLogicalOwner(scope: SessionScope, sessionId: string): Promise<void> {
    if (sessionId === scope.sessionId) return;
    const owner = controlScope(scope.tenantId, scope.environmentId);
    if (await controlFor(this.env, owner).nativeSessionRoot(owner, sessionId) !== scope.sessionId) throw new RemoteError('subagent/unauthorized', 'Session is outside this owner', {childSessionId: SessionId(sessionId)});
  }

  async nativeRename(input: SessionScope, title: string) {
    const scope = this.assertScope(input);
    const active = (await this.getReader()).activeRuntime();
    if (active?.ctx.get('sessionTitle')) {
      const value = await renameLiveHarnessSession(active.ctx, active.agent, title);
      await this.publishNativeSummary(scope);
      if (this.hasRuntimeNativeAdoption()) {
        const owner = controlScope(scope.tenantId, scope.environmentId);
        await controlFor(this.env, owner).runtimeSessionTouch(owner, scope.sessionId, {title: value.title, updatedAt: new Date().toISOString()});
      }
      return value;
    }
    return this.exclusive(async () => {
      const stored = this.ctx.storage.sql.exec<{workspace_id: string; agent_document: string}>('SELECT workspace_id,agent_document FROM weft_session_config WHERE id=1').one();
      const profile = JSON.parse(stored.agent_document) as AgentRevision;
      const runtime = await sessionRuntime(this.observedEnvironment(scope), this.ctx.storage, scope, profile, stored.workspace_id, profile.spec.persona, true, await this.getReader(), {}, this.nativeCwd(scope.sessionId));
      const value = await renameHarnessSession(runtime.options, title);
      await this.publishNativeSummary(scope);
      if (this.hasRuntimeNativeAdoption()) {
        const owner = controlScope(scope.tenantId, scope.environmentId);
        await controlFor(this.env, owner).runtimeSessionTouch(owner, scope.sessionId, {title: value.title, updatedAt: new Date().toISOString()});
      }
      return value;
    });
  }

  async nativeStatus(input: SessionScope): Promise<NativeSummary | undefined> {
    const scope = this.assertScope(input);
    if (!this.ctx.storage.sql.exec('SELECT id FROM weft_session_config WHERE id=1 AND presentation=1').toArray().length) return undefined;
    const row = this.ctx.storage.sql.exec<{header_json: string; event_count: number}>('SELECT header_json,event_count FROM harness_sessions WHERE id=?', scope.sessionId).toArray()[0];
    if (!row) return undefined;
    const header = JSON.parse(row.header_json) as import('@deepseek-ai/dsh-session').SessionHeader;
    const last = this.ctx.storage.sql.exec<{time: number}>("SELECT MAX(json_extract(event_json,'$.time')) AS time FROM harness_events WHERE session_id=? AND json_extract(event_json,'$.type')='user/message' AND json_extract(event_json,'$.data.source.kind')='user'", scope.sessionId).one();
    const turn = this.ctx.storage.sql.exec("SELECT seq FROM harness_events WHERE session_id=? AND json_extract(event_json,'$.type')='turn/start' LIMIT 1", scope.sessionId).toArray().length > 0;
    const active = this.readerPromise ? (await this.readerPromise).activeRuntime()?.agent : undefined;
    const adopted = this.ctx.storage.sql.exec('SELECT id FROM weft_runtime_native_adoption WHERE id=1').toArray().length !== 0;
    return {sessionId: header.id, updatedAt: last.time ?? header.createdAt, running: active?.status === 'running', agentAvailable: active !== undefined, blank: !turn && !adopted, ...(header.cwd ? {cwd: header.cwd} : {}), formatStatus: 'current' as const};
  }

  async nativeSelectModel(input: SessionScope, raw: unknown, persistDefault = true): Promise<Response> {
    const scope = this.assertScope(input);
    const {request} = sessionRemote.methods['session/selectModel'].input({strict: true}).create().parse({request: raw});
    if (request.sessionId !== scope.sessionId) throw new Error('Session identity mismatch');
    if (!await this.nativeStatus(scope)) throw new RemoteError('session/not-found', 'Session not found', {sessionId: request.sessionId});
    const active = (await this.getReader()).activeRuntime();
    let value;
    try {
      if (active?.ctx.get('llm')) value = await selectLiveHarnessModel(active.ctx, active.agent, request);
      else value = await this.exclusive(async () => {
        const stored = this.ctx.storage.sql.exec<{workspace_id: string; agent_document: string}>('SELECT workspace_id,agent_document FROM weft_session_config WHERE id=1').one();
        const profile = JSON.parse(stored.agent_document) as AgentRevision;
        const runtime = await sessionRuntime(this.observedEnvironment(scope), this.ctx.storage, scope, profile, stored.workspace_id, profile.spec.persona, true, await this.getReader(), {}, this.nativeCwd(scope.sessionId), false);
        return selectHarnessModel(runtime.options, request);
      });
    } catch (error) {
      if (error instanceof ModelConfigurationError && error.code === 'MODEL_NOT_CONFIGURED') throw new RemoteError('models/provider-credentials-unavailable', error.message, {});
      throw error;
    }
    await this.publishNativeSummary(scope);
    const owner = controlScope(scope.tenantId, scope.environmentId);
    if (persistDefault) await controlFor(this.env, owner).nativeSaveDefaultModel(owner, value.selected);
    return Response.json(sessionRemote.methods['session/selectModel'].result.create().parse(value));
  }

  async nativeProjections(input: SessionScope, sessionId = input.sessionId): Promise<Response> {
    const scope = this.assertScope(input);
    await this.assertNativeLogicalOwner(scope, sessionId);
    if (!this.ctx.storage.sql.exec('SELECT id FROM harness_sessions WHERE id=?', sessionId).toArray().length) return Response.json(null);
    using observation = await (await this.getReader()).ctx.sessionQuery.observeSession(SessionId(sessionId));
    const checked = sessionRemote.methods['session/projections'].result.create().parse({kind: 'sequenced', asOfSeq: observation.cursor, values: observation.projections?.values ?? {}});
    if (checked?.kind !== 'sequenced') throw new Error('Expected current projections');
    return Response.json(checked);
  }

  async nativePrompt(input: SessionScope, raw: unknown): Promise<void> {
    const scope = this.assertScope(input);
    const {request} = sessionRemote.methods['session/prompt'].input({strict: true}).create().parse({request: raw});
    if (request.sessionId !== scope.sessionId) throw new Error('Session identity mismatch');
    if (!readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId))) throw new RemoteError('session/not-found', 'Session not found', {sessionId: request.sessionId});
    try {
      for (let attempt = 0;; attempt++) {
        try {await (await this.getNativeHost(scope)).prompt(request); break;}
        catch (error) {if (!(error instanceof NativeHostReplacedError) || attempt >= 1) throw error;}
      }
      await this.ctx.storage.sync();
    } catch (error) {
      if (error instanceof ModelConfigurationError && error.code === 'MODEL_NOT_CONFIGURED') throw new RemoteError('models/provider-credentials-unavailable', error.message, {});
      throw error;
    }
  }

  async nativeUpdateQueue(input: SessionScope, raw: unknown): Promise<void> {
    const scope = this.assertScope(input);
    const {request} = sessionRemote.methods['session/updateQueue'].input({strict: true}).create().parse({request: raw});
    if (request.sessionId !== scope.sessionId) throw new Error('Session identity mismatch');
    if (!readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId))) throw new RemoteError('session/queue-item-not-found', 'Queued item is no longer pending', {itemId: request.itemId});
    await (await this.getNativeHost(scope)).updateQueue(request);
    await this.ctx.storage.sync();
  }

  async nativeCancel(input: SessionScope): Promise<void> {
    this.assertScope(input);
    if (this.nativeHost) this.nativeHost.cancel();
    else for (const id of this.requests.keys()) await this.cancel(input, id);
  }

  /** Trusted plugin lifecycle feedback uses the native durable inbox. */
  async nativePluginContext(input: SessionScope, text: string, wakeup: boolean): Promise<void> {
    const scope = this.assertScope(input);
    z.string().min(1).max(32_768).parse(text);
    z.boolean().parse(wakeup);
    await (await this.getNativeHost(scope)).deliver(createUserMessage({content: [{type: 'text', text}], source: {kind: 'cordis-host-runner'}}), wakeup);
    await this.ctx.storage.sync();
  }

  async nativePluginCall(input: SessionScope, endpoint: NativePluginEndpoint, raw: unknown): Promise<Response> {
    const scope = this.assertScope(input);
    try {
      if (!readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId))) throw new RemoteError('session/not-found', 'Session not found', {sessionId: SessionId(scope.sessionId)});
      if (!Object.hasOwn(nativePluginRemote.methods, endpoint)) throw new RemoteError('gateway/method-unavailable', 'Unknown plugin method', {endpoint});
      const host = await this.getPluginHost(scope);
      const response = await nativePlugins(host.ctx)!.invoke(endpoint, raw, host.agent);
      const {value} = await response.json() as {value: unknown};
      return Response.json({ok: true, value});
    } catch (error) {
      const failure = remoteErrorOf(error);
      if (!failure) throw error;
      return Response.json({ok: false, error: failure});
    }
  }
  async nativeStopPackage(input: SessionScope, name: string): Promise<void> {
    this.assertScope(input);
    await this.installedPackages?.stop(z.string().max(214).parse(name));
  }
  private appendAcpEvent(runId: string, event: RuntimeEvent): number {
    const now = new Date().toISOString();
    const row = this.ctx.storage.sql.exec<{ seq: number }>(
      'INSERT INTO weft_acp_events (run_id, created_at, event_json) VALUES (?, ?, ?) RETURNING seq',
      runId,
      now,
      JSON.stringify(event),
    ).one();
    const withSeq = { ...event, seq: row.seq };
    this.ctx.storage.sql.exec(
      'UPDATE weft_acp_events SET event_json=? WHERE seq=?',
      JSON.stringify(withSeq),
      row.seq,
    );
    return row.seq;
  }

  private readAcpEvents(afterSeq: number, limit: number): { events: RuntimeEvent[]; lastSeq: number } {
    const rows = this.ctx.storage.sql.exec<{ seq: number; event_json: string }>(
      'SELECT seq, event_json FROM weft_acp_events WHERE seq > ? ORDER BY seq ASC LIMIT ?',
      afterSeq,
      limit,
    ).toArray();
    let lastSeq = afterSeq;
    const events: RuntimeEvent[] = [];
    for (const row of rows) {
      lastSeq = Math.max(lastSeq, row.seq);
      try {
        const parsed = JSON.parse(row.event_json) as RuntimeEvent;
        events.push({ ...parsed, seq: row.seq });
      } catch {
        /* ignore corrupted event row */
      }
    }
    return { events, lastSeq };
  }

  private async executeAcpRun(
    input: SessionScope,
    runId: string,
    text: string,
    persona: string,
    workspaceId: string | undefined,
    engine: AcpEngineConfig,
    hooks: {
      agUi?: AgUiRunEncoder;
      onAgUiEvents?: (events: AgUiEvent[]) => void;
      onWeftEvent?: (event: RuntimeEvent) => void;
      onInterruptRaised?: (interrupt: PendingInterrupt) => void;
    } = {},
    sessionCwd?: string,
  ): Promise<
    | {
        ok: true;
        kind: 'acp';
        requestId: string;
        model: { provider: string; model: string };
        outputText: string;
        stopReason: string;
        usage?: RuntimeUsage;
      }
    | { ok: false; requestId: string; error: TurnFailure }
  > {
    const scope = this.assertScope(input);
    if (this.requests.has(runId)) {
      return { ok: false, requestId: runId, error: { code: 'REQUEST_ACTIVE', message: 'Request is already active', status: 409 } };
    }
    if (this.requests.size >= 32) {
      return { ok: false, requestId: runId, error: { code: 'SESSION_BUSY', message: 'Session queue is full', status: 429 } };
    }
    const controller = new AbortController();
    this.requests.set(runId, controller);
    try {
      return await this.exclusive(async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          controller.signal.throwIfAborted();
          this.appendAcpEvent(runId, {
            type: 'message.completed',
            seq: 0,
            runId,
            role: 'user',
            text,
          });
          await this.ctx.storage.sync();
          const owner = controlScope(scope.tenantId, scope.environmentId);
          const control = controlFor(this.env, owner);
          const context = (await (await control.nativeSessionContext(owner)).json()) as NativeSessionContext;
          if (context.workspaceRuntime.shell === 'worker') {
            return {
              ok: false as const,
              requestId: runId,
              error: {
                code: 'ENGINE_UNAVAILABLE',
                message: 'ACP engine requires a workspace container, but this environment is configured for worker-only shell',
                status: 501,
              },
            };
          }

          const effectiveWorkspaceId = workspaceId ?? 'default';
          workspaceIdSchema.parse(effectiveWorkspaceId);
          const storedConfig = this.ctx.storage.sql.exec<{ workspace_id: string | null }>(
            'SELECT workspace_id FROM weft_session_config WHERE id=1',
          ).toArray()[0];
          if (storedConfig && storedConfig.workspace_id !== null && storedConfig.workspace_id !== effectiveWorkspaceId) {
            return {
              ok: false as const,
              requestId: runId,
              error: {
                code: 'WORKSPACE_MISMATCH',
                message: 'Session is already bound to another workspace',
                status: 409,
              },
            };
          }
          if (!storedConfig) {
            this.ctx.storage.sql.exec(
              'INSERT INTO weft_session_config (id, workspace_id, agent_document) VALUES (1, ?, NULL)',
              effectiveWorkspaceId,
            );
          }
          const workspaceScope = {
            tenantId: scope.tenantId,
            ...(scope.environmentId ? { environmentId: scope.environmentId } : {}),
            workspaceId: effectiveWorkspaceId,
          };
          const workspaceStub = this.env.WORKSPACES.getByName(workspaceAddress(workspaceScope));
          const container = await workspaceStub.containerState(workspaceScope);
          if (!container.available) {
            return {
              ok: false as const,
              requestId: runId,
              error: {
                code: 'ENGINE_UNAVAILABLE',
                message: 'This deployment has no workspace container available for ACP engines',
                status: 501,
              },
            };
          }

          const envVars: Record<string, string> = { ...(engine.env ?? {}) };
          for (const [varName, secretRef] of Object.entries(engine.envSecretRefs ?? {})) {
            const resolved = await control.nativeResolveCredential(owner, secretRef);
            if (!resolved) {
              return {
                ok: false as const,
                requestId: runId,
                error: {
                  code: 'SECRET_NOT_FOUND',
                  message: `Referenced credential "${secretRef}" is not configured`,
                  status: 400,
                },
              };
            }
            envVars[varName] = resolved.value;
          }

          const containerInstance = engine.containerInstance ?? context.workspaceRuntime.containerInstance ?? 'basic';
          const cwd = engine.cwd ?? sessionCwd ?? '/workspace';
          const mcpServers: AcpMcpServerSpec[] = context.mcpServers
            .filter(server => server.enabled)
            .map(server => ({
              type: 'http' as const,
              name: server.name,
              url: server.url,
              headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
            }));

          const transport = new ProcessServiceAcpTransport({
            connectProcess: epoch => workspaceStub.fetch(
              new Request(`https://workspace.internal${PROCESS_PATH}`, {
                headers: {
                  upgrade: 'websocket',
                  'x-weft-workspace': JSON.stringify(workspaceScope),
                  'x-weft-process-owner': scope.sessionId,
                  'x-weft-container-instance': containerInstance,
                  ...(epoch === undefined ? {} : { 'x-weft-container-epoch': String(epoch) }),
                },
              }),
            ),
            syncProcesses: epoch => workspaceStub.syncProcesses(workspaceScope, true, epoch),
            argv: engine.command,
            cwd,
            env: envVars,
          });

          const host = createWorkspaceAcpHost({
            runId,
            cwd,
            interrupts: this.interrupts,
            permissionPolicy: engine.permissionPolicy,
            ...(hooks.onInterruptRaised ? { onInterruptRaised: hooks.onInterruptRaised } : {}),
            workspace: {
              readText: async path => {
                const res = await workspaceStub.call(workspaceScope, { type: 'read', path });
                const body = (await res.json()) as { value?: { content?: string }; error?: string };
                if (!res.ok || typeof body.value?.content !== 'string') {
                  throw new Error(body.error ?? `Failed to read ${path}`);
                }
                return body.value.content;
              },
              writeText: async (path, content) => {
                const res = await workspaceStub.call(workspaceScope, { type: 'write', path, content });
                if (!res.ok) {
                  const body = (await res.json().catch(() => ({}))) as { error?: string };
                  throw new Error(body.error ?? `Failed to write ${path}`);
                }
              },
              exec: request => workspaceStub.exec(workspaceScope, {
                id: request.id,
                command: request.command,
                cwd: request.cwd,
                ...(request.env ? { env: request.env } : {}),
                container: { instance: containerInstance },
                sandbox: { mode: 'workspace-write', root: '/workspace' },
              }),
              killExec: execId => workspaceStub.killExec(workspaceScope, execId),
            },
          });

          const previousState = this.ctx.storage.sql.exec<{ acp_session_id: string | null }>(
            'SELECT acp_session_id FROM weft_acp_state WHERE id=1',
          ).toArray()[0];
          const resumeSessionId = previousState?.acp_session_id ?? undefined;

          const timeoutMs = engine.timeoutMs ?? 10 * 60 * 1000;
          timer = setTimeout(() => {
            controller.abort({ code: 'TURN_TIMEOUT', message: 'ACP turn deadline exceeded', status: 504 } satisfies TurnFailure);
          }, timeoutMs);

          const acpResult = await runAcpTurn({
            runId,
            transport,
            host,
            cwd,
            prompt: text,
            mcpServers,
            ...(persona ? { systemPrompt: persona } : {}),
            ...(resumeSessionId ? { resumeSessionId } : {}),
            signal: controller.signal,
            timeoutMs,
            ...(hooks.agUi ? { agUi: hooks.agUi } : {}),
            ...(hooks.onAgUiEvents ? { onAgUiEvents: hooks.onAgUiEvents } : {}),
            ...(hooks.onWeftEvent ? { onWeftEvent: hooks.onWeftEvent } : {}),
            onRecordEvent: event => {
              this.appendAcpEvent(runId, event);
            },
          });

          const modelName = acpResult.agentInfo?.name ?? engine.command[0] ?? 'acp';
          this.ctx.storage.sql.exec(
            'INSERT INTO weft_acp_state (id, acp_session_id, agent_name, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET acp_session_id=excluded.acp_session_id, agent_name=excluded.agent_name, updated_at=excluded.updated_at',
            acpResult.acpSessionId,
            modelName,
            new Date().toISOString(),
          );
          await this.ctx.storage.sync();

          return {
            ok: true as const,
            kind: 'acp' as const,
            requestId: runId,
            model: { provider: 'acp', model: modelName },
            outputText: acpResult.outputText,
            stopReason: acpResult.stopReason,
            ...(acpResult.usage ? { usage: acpResult.usage } : {}),
          };
        } catch (error) {
          if (controller.signal.aborted) {
            const reason = controller.signal.reason as Partial<TurnFailure> | undefined;
            return {
              ok: false as const,
              requestId: runId,
              error: reason && typeof reason.code === 'string' && typeof reason.message === 'string'
                ? { code: reason.code, message: reason.message, status: reason.status ?? 409 }
                : { code: 'TURN_CANCELLED', message: 'Turn cancelled by user', status: 409 },
            };
          }
          return {
            ok: false as const,
            requestId: runId,
            error: {
              code: 'ACP_ENGINE_ERROR',
              message: error instanceof Error ? error.message : String(error),
              status: 500,
            },
          };
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      });
    } finally {
      this.requests.delete(runId);
    }
  }

  private async finalizeRuntimeRun(
    scope: SessionScope,
    runId: string,
    result:
      | TurnResult
      | {
          ok: true;
          kind: 'acp';
          requestId: string;
          model: { provider: string; model: string };
          outputText: string;
          stopReason: string;
          usage?: RuntimeUsage;
        },
    callbackUrl?: string,
    persistAcpTerminal = false,
  ): Promise<{ terminalEvent: RuntimeEvent; updated?: RuntimeRunRecord }> {
    const owner = controlScope(scope.tenantId, scope.environmentId);
    const environment = controlFor(this.env, owner);
    const completedAt = new Date().toISOString();
    let patch: Partial<Pick<RuntimeRunRecord, 'status' | 'model' | 'usage' | 'outputText' | 'error' | 'completedAt'>>;
    let terminalEvent: RuntimeEvent;

    if (result.ok) {
      const summary = 'kind' in result
        ? {
            stopReason: result.stopReason,
            outputText: result.outputText,
            ...(result.usage ? { usage: result.usage } : {}),
          }
        : summarizeTurnEvents(result.events);
      const cancelled = summary.stopReason === 'cancelled';
      patch = {
        status: cancelled ? 'cancelled' : 'completed',
        model: result.model,
        ...(summary.usage ? { usage: summary.usage } : {}),
        ...(summary.outputText !== undefined ? { outputText: summary.outputText } : {}),
        completedAt,
      };
      terminalEvent = cancelled
        ? { type: 'run.cancelled', runId }
        : {
            type: 'run.completed',
            runId,
            model: result.model,
            ...(summary.usage ? { usage: summary.usage } : {}),
            ...(summary.outputText !== undefined ? { outputText: summary.outputText } : {}),
            stopReason: summary.stopReason,
          };
    } else if (result.error.code === 'TURN_CANCELLED') {
      patch = { status: 'cancelled', completedAt };
      terminalEvent = { type: 'run.cancelled', runId };
    } else {
      patch = {
        status: 'failed',
        error: { code: result.error.code, message: result.error.message },
        completedAt,
      };
      terminalEvent = {
        type: 'run.failed',
        runId,
        code: result.error.code,
        message: result.error.message,
        retryable: result.error.status >= 500 || result.error.status === 429,
      };
    }

    if (persistAcpTerminal) {
      this.appendAcpEvent(runId, terminalEvent);
      await this.ctx.storage.sync();
    }

    const updated = await environment.runtimeRunUpdate(owner, runId, patch).catch(() => undefined);
    await environment.runtimeSessionTouch(owner, scope.sessionId, { updatedAt: completedAt }).catch(() => {});

    if (callbackUrl) {
      try {
        const signingSecret = await environment.capabilitySigningKey(owner);
        const outbox = new DurableCallbackOutbox(this.ctx.storage);
        outbox.enqueue({
          id: `cb_${runId}`,
          url: callbackUrl,
          signingSecret,
          payload: {
            event: terminalEvent.type,
            runId,
            sessionId: scope.sessionId,
            environmentId: scope.environmentId ?? 'default',
            timestamp: completedAt,
            data: terminalEvent,
          },
        });
        await this.ctx.storage.sync();
        const nextDue = await outbox.drainDue();
        if (nextDue !== undefined) {
          const currentAlarm = await this.ctx.storage.getAlarm();
          if (currentAlarm === null || nextDue < currentAlarm) {
            await this.ctx.storage.setAlarm(nextDue);
          }
        }
      } catch (error) {
        console.warn('weft.runtime.callback.enqueue.failed', error);
      }
    }

    return { terminalEvent, ...(updated ? { updated } : {}) };
  }

  private async startStandardAgUiRun(scope: SessionScope, session: RuntimeSessionRecord, run: AgUiExecution): Promise<RuntimeEvent> {
    const owner = controlScope(scope.tenantId, scope.environmentId);
    const control = controlFor(this.env, owner);
    await control.runtimeRunCreateOrGet(owner, {
      id: run.id, sessionId: scope.sessionId, environmentId: session.environmentId,
      ...(session.endUserId ? {endUserId: session.endUserId} : {}), status: 'running', input: run.text,
      ...(session.sandboxId ? {sandboxId: session.sandboxId} : {}), createdAt: new Date().toISOString(),
    });
    const onAbort = () => {this.ctx.waitUntil(this.cancel(scope, run.id).then(() => {}));};
    run.signal.addEventListener('abort', onAbort, {once: true});
    this.interruptListeners.set(run.id, (interruptId, resolution) => {run.resolved(interruptId); run.emit(run.encoder.onInterruptResolved(interruptId, resolution));});
    const persona = session.persona ?? `You are the assistant for tenant ${scope.tenantId}.`;
    const hooks = {
      onEvent: (event: SessionEvent, source: Session) => {if (source.id === scope.sessionId) run.emit(run.encoder.onSessionEvent(event));},
      onFrame: ((frame, agent) => {if (agent.id === scope.sessionId) run.emit(run.encoder.onAssistantFrame(frame));}) satisfies NonNullable<RuntimeOptions['onFrame']>,
      onInterruptRaised: (interrupt: PendingInterrupt) => {run.emit(run.encoder.onInterruptRaised(interrupt)); run.interrupt(interrupt);},
      onStateChange: (name: string, args: unknown[]) => run.emit(run.encoder.onCustomEvent(`weft.${name}`, args)),
      clientInput: run.client,
      ...(run.parts ? {promptParts: run.parts} : {}),
    };
    try {
      while (this.nativeAdoption) await this.nativeAdoption.catch(() => undefined);
      const result = run.signal.aborted
        ? {ok: false as const, requestId: run.id, error: {code: 'TURN_CANCELLED', message: 'Run cancelled', status: 409}}
        : session.visibility === 'workbench' || this.hasRuntimeNativeAdoption()
          ? await this.executeWorkbenchRun(scope, run.text, run.id, hooks, undefined, session.sandboxId)
          : session.engine?.type === 'acp'
            ? await this.executeAcpRun(scope, run.id, [run.client.context(), run.text].filter(Boolean).join('\n\n'), persona, session.sandboxId, session.engine,
                {agUi: run.encoder, onAgUiEvents: run.emit, onInterruptRaised: hooks.onInterruptRaised}, session.cwd)
            : await this.execute(scope, run.text, persona, run.id, session.sandboxId, session.agent, {
                ...hooks,
                mountBridge: ctx => {void ctx.plugin(WeftRuntimeEventBridge, {runId: run.id, interrupts: this.interrupts, onInterruptRaised: run.interrupt, onStateChange: hooks.onStateChange});},
              }, true, undefined, session.cwd);
      return (await this.finalizeRuntimeRun(scope, run.id, result, undefined, session.engine?.type === 'acp')).terminalEvent;
    } catch (error) {
      return (await this.finalizeRuntimeRun(scope, run.id, {ok: false, requestId: run.id, error: turnFailure(error)}, undefined, session.engine?.type === 'acp')).terminalEvent;
    } finally {
      run.signal.removeEventListener('abort', onAbort);
      this.interruptListeners.delete(run.id);
      this.interrupts.cancelRun(run.id);
    }
  }

  /** Start a headless or workbench Runtime API run asynchronously in this SessionDO. */
  async runtimeStartRunAsync(input: {
    scope: SessionScope;
    runId: string;
    text: string;
    persona: string;
    visibility?: SessionVisibility;
    cwd?: string;
    engine?: RuntimeEngineConfig;
    workspaceId?: string;
    agent?: AgentBinding;
    model?: RunModelOverride;
    callbackUrl?: string;
  }): Promise<void> {
    const scope = this.assertScope(input.scope);
    while (this.nativeAdoption) await this.nativeAdoption.catch(() => undefined);
    const notifyInterruptCallback = (interrupt: PendingInterrupt) => {
      if (!input.callbackUrl) return;
      const owner = controlScope(scope.tenantId, scope.environmentId);
      this.ctx.waitUntil(
        controlFor(this.env, owner)
          .capabilitySigningKey(owner)
          .then(async signingSecret => {
            const outbox = new DurableCallbackOutbox(this.ctx.storage);
            outbox.enqueue({
              id: `cb_int_${interrupt.id}`,
              url: input.callbackUrl!,
              signingSecret,
              payload: {
                event: interrupt.kind === 'approval' ? 'approval.required' : 'question.asked',
                runId: input.runId,
                sessionId: scope.sessionId,
                environmentId: scope.environmentId ?? 'default',
                timestamp: interrupt.createdAt,
                data: interrupt,
              },
            });
            await this.ctx.storage.sync();
            await outbox.drainDue();
          })
          .catch(() => {}),
      );
    };

    const operation = input.visibility === 'workbench' || this.hasRuntimeNativeAdoption()
      ? this.executeWorkbenchRun(
          scope,
          input.text,
          input.runId,
          {onInterruptRaised: notifyInterruptCallback},
          input.model,
          input.workspaceId,
        ).then(result => this.finalizeRuntimeRun(scope, input.runId, result, input.callbackUrl))
      : input.engine?.type === 'acp'
        ? this.executeAcpRun(
            scope,
            input.runId,
            input.text,
            input.persona,
            input.workspaceId,
            input.engine,
            { onInterruptRaised: notifyInterruptCallback },
            input.cwd,
          ).then(result => this.finalizeRuntimeRun(scope, input.runId, result, input.callbackUrl, true))
        : this.execute(
            scope,
            input.text,
            input.persona,
            input.runId,
            input.workspaceId,
            input.agent,
            {
              mountBridge: ctx => {
                void ctx.plugin(WeftRuntimeEventBridge, {
                  runId: input.runId,
                  interrupts: this.interrupts,
                  onInterruptRaised: notifyInterruptCallback,
                });
              },
            },
            true,
            input.model,
            input.cwd,
          ).then(result => this.finalizeRuntimeRun(scope, input.runId, result, input.callbackUrl));
    this.ctx.waitUntil(operation);
  }

  /** Read persisted SessionEvents (DSH or ACP) translated to stable RuntimeEvent v1 entries. */
  async runtimeEvents(input: SessionScope, afterSeq = -1, limit = 200): Promise<Response> {
    const scope = this.assertScope(input);
    const events = await this.events(scope);
    if (!events || events.length === 0) {
      return Response.json(this.readAcpEvents(afterSeq, limit));
    }
    const translated: RuntimeEvent[] = [];
    let lastSeq = afterSeq;
    for (const event of events) {
      if (event.seq <= afterSeq) continue;
      lastSeq = Math.max(lastSeq, event.seq);
      for (const item of translateSessionEvent(event)) {
        translated.push(item);
        if (translated.length >= limit) return Response.json({ events: translated, lastSeq });
      }
    }
    return Response.json({ events: translated, lastSeq });
  }

  /** Schedule reminders wake the native root; the original runtime delivers what is due. */
  override async alarm(): Promise<void> {
    if(this.lifecycle.mode!=='active')return;
    return this.lifecycle.run(async()=>{
      const outbox = new DurableCallbackOutbox(this.ctx.storage);
      const nextOutbox = await outbox.drainDue();
      const row = this.ctx.storage.sql.exec<{name: string}>("SELECT name FROM sqlite_master WHERE type='table' AND name='weft_alarm_scope'").toArray().length
        ? this.ctx.storage.sql.exec<{scope: string}>('SELECT scope FROM weft_alarm_scope WHERE id=1').toArray()[0] : undefined;
      if (row) {
        await this.lifecycleAdmit(JSON.parse(row.scope));
        const scope = this.assertScope(JSON.parse(row.scope) as SessionScope);
        const host = await this.getNativeHost(scope);
        await drainDueReminders(host.ctx);
      }
      if (nextOutbox !== undefined) {
        const currentAlarm = await this.ctx.storage.getAlarm();
        if (currentAlarm === null || nextOutbox < currentAlarm) {
          await this.ctx.storage.setAlarm(nextOutbox);
        }
      }
    });
  }

  /** Quiesce only the scheduler, keeping the Session's Agent and history intact. */
  private async scheduleMaintenance<T>(work: () => Promise<T>): Promise<T> {
    const host = this.nativeHostPromise ? await this.nativeHostPromise : undefined;
    if (host?.ctx.agents.list().some(agent => agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length)) transferError('请等待执行会话和自动化空闲后，再更换执行会话。');
    return host ? host.ctx.weftScheduleMaintenance.run(async () => {
      if (host.ctx.agents.list().some(agent => agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length)) transferError('请等待执行会话和自动化空闲后，再更换执行会话。');
      return work();
    }) : work();
  }
  private async scheduleTransferGate<T>(work: () => Promise<T>): Promise<T> {
    // Throwing inside blockConcurrencyWhile resets the DO and interrupts active
    // streams. Refusals must leave the gate as values and be thrown afterwards.
    const outcome = await this.ctx.blockConcurrencyWhile(async () => {
      try {return {ok: true as const, value: await this.scheduleMaintenance(work)};}
      catch (error) {return {ok: false as const, error};}
    });
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
  async nativeScheduleTransferReady(input: SessionScope): Promise<void> {
    this.assertScope(input);
    const row = this.ctx.storage.sql.exec<{agent_document: string}>('SELECT agent_document FROM weft_session_config WHERE id=1 AND presentation=1').toArray()[0];
    if (!row || !supportsAgentRuntime((JSON.parse(row.agent_document) as AgentRevision).upstream)) transferError('请选择当前运行时的新会话作为自动化执行会话。');
    const host = this.nativeHostPromise ? await this.nativeHostPromise : undefined;
    if (host?.ctx.agents.list().some(agent => agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length)) transferError('目标执行会话仍在运行或有排队输入，请处理后重试。');
  }
  async nativeScheduleTransferPrepare(input: SessionScope, request: ScheduleEditRequest, target: string): Promise<ScheduleTransfer | {id: string; code: string}> {
    this.assertScope(input);
    return this.scheduleTransferGate(async () => {
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_schedule_transfers (id TEXT PRIMARY KEY, document TEXT NOT NULL) STRICT');
      const pending = this.ctx.storage.sql.exec<{document: string}>('SELECT document FROM weft_schedule_transfers WHERE id=?', request.id).toArray()[0];
      if (pending) {
        const transfer = JSON.parse(pending.document) as ScheduleTransfer;
        if (JSON.stringify(transfer.request) !== JSON.stringify(request)) transferError('该任务正在迁移，请重试原来的更改。');
        return transfer;
      }
      const exists = readScheduleCatalog(this.ctx.storage).some(task => task.id === request.id);
      if (!exists) return {id: request.id, code: 'schedule_not_found'};
      const row = this.ctx.storage.sql.exec<{value: string}>('SELECT value FROM weft_kv_u_schedule_tasks WHERE key=?', request.id).one();
      const profile = JSON.parse(this.ctx.storage.sql.exec<{agent_document: string}>('SELECT agent_document FROM weft_session_config WHERE id=1').one().agent_document) as AgentRevision;
      if (supportsAgentRuntime(profile.upstream)) {
        const projections = sessionRemote.methods['session/projections'].result.create().parse(await (await this.nativeProjections(input)).json());
        if (projections?.kind === 'sequenced') {
          const inbox = projections.values.inbox;
          const boundary = projections.values.turnBoundary;
          const open = boundary && typeof boundary === 'object' && !Array.isArray(boundary) && boundary.openTurnStartSeq != null;
          if (open || (inbox?.['next-turn'].length ?? 0) || (inbox?.['next-step'].length ?? 0)) transferError('此执行会话仍有未完成或排队的输入，请处理后再更换执行会话。');
        }
      }
      const transfer = prepareScheduleTransfer(JSON.parse(row.value), request, target);
      if (!('token' in transfer)) return transfer;
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('INSERT INTO weft_schedule_transfers VALUES (?,?)', request.id, JSON.stringify(transfer));
        this.ctx.storage.sql.exec('DELETE FROM weft_kv_u_schedule_tasks WHERE key=?', request.id);
        this.ctx.storage.sql.exec("UPDATE weft_kv_units SET version=2 WHERE name='schedule'");
      });
      // Other tasks retain their alarm; the transferred task can no longer fire here.
      const due = readScheduleCatalog(this.ctx.storage).filter(task => task.status === 'active').map(task => Date.parse(task.scheduledAt));
      if (due.length) await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(...due))); else await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.sync();
      return transfer;
    });
  }
  async nativeScheduleTransferImport(input: SessionScope, transfer: ScheduleTransfer): Promise<void> {
    this.assertScope(input);
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_schedule_imports (token TEXT PRIMARY KEY) STRICT');
    if (this.ctx.storage.sql.exec('SELECT token FROM weft_schedule_imports WHERE token=?', transfer.token).toArray().length) return;
    return this.scheduleTransferGate(async () => {
      if (this.ctx.storage.sql.exec('SELECT token FROM weft_schedule_imports WHERE token=?', transfer.token).toArray().length) return;
      await this.nativeScheduleTransferReady(input);
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_kv_units (name TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT');
        this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_kv_u_schedule_tasks (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
        if (this.ctx.storage.sql.exec('SELECT key FROM weft_kv_u_schedule_tasks WHERE key=?', transfer.task.record.id).toArray().length) transferError('目标会话中存在同 ID 的任务，迁移未覆盖它。');
        this.ctx.storage.sql.exec("INSERT INTO weft_kv_units VALUES ('schedule',2) ON CONFLICT(name) DO UPDATE SET version=2");
        this.ctx.storage.sql.exec('INSERT INTO weft_kv_u_schedule_tasks VALUES (?,?)', transfer.task.record.id, JSON.stringify(transfer.task));
        this.ctx.storage.sql.exec('INSERT INTO weft_schedule_imports VALUES (?)', transfer.token);
        this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS weft_alarm_scope (id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL) STRICT');
        this.ctx.storage.sql.exec('INSERT INTO weft_alarm_scope VALUES (1,?) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope', JSON.stringify(input));
      });
      const due = readScheduleCatalog(this.ctx.storage).filter(task => task.status === 'active').map(task => Date.parse(task.scheduledAt));
      if (due.length) await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(...due)));
      await this.ctx.storage.sync();
    });
  }
  async nativeScheduleTransferCommit(input: SessionScope, id: string, token: string): Promise<void> {
    this.assertScope(input);
    const row = this.ctx.storage.sql.exec<{document: string}>('SELECT document FROM weft_schedule_transfers WHERE id=?', id).toArray()[0];
    if (row && (JSON.parse(row.document) as ScheduleTransfer).token === token) this.ctx.storage.sql.exec('DELETE FROM weft_schedule_transfers WHERE id=?', id);
  }

  /** Retired execution runtimes must not prevent deleting their durable tasks. */
  async nativeScheduleDelete(input: SessionScope, endpoint: 'schedule/edit' | 'schedule/deleteInactive', raw: unknown): Promise<Response> {
    this.assertScope(input);
    const method = scheduleRemote.methods[endpoint];
    const args = method.input({strict: true}).create().parse(raw);
    const request = 'request' in args ? args.request as ScheduleEditRequest : undefined;
    if (request && request.action !== 'delete') throw new RemoteError('gateway/bad-request', 'Expected a Schedule deletion', {});
    const profile = this.ctx.storage.sql.exec<{agent_document: string}>('SELECT agent_document FROM weft_session_config WHERE id=1').toArray()[0];
    // Live and current-runtime stores keep the original service's FIFO and notifications.
    if (!profile || supportsAgentRuntime((JSON.parse(profile.agent_document) as AgentRevision).upstream) || this.nativeHost) return this.nativeAgentRemote(input, endpoint, raw);
    const outcome = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        const {value, changed} = deleteStoredSchedules(this.ctx.storage, request as Extract<ScheduleEditRequest, {action: 'delete'}> | undefined);
        if (changed && request) {
          const due = readScheduleCatalog(this.ctx.storage).filter(task => task.status === 'active').map(task => Date.parse(task.scheduledAt));
          if (due.length) await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(...due))); else await this.ctx.storage.deleteAlarm();
        }
        await this.ctx.storage.sync();
        return {ok: true as const, value: method.result.create().parse(value)};
      } catch (error) {return {ok: false as const, error};}
    });
    if (!outcome.ok) throw outcome.error;
    return Response.json({ok: true, value: outcome.value});
  }

  async nativeScheduleRead(input: SessionScope, endpoint: 'schedule/view' | 'schedule/history', raw: unknown): Promise<Response> {
    this.assertScope(input);
    const method = scheduleRemote.methods[endpoint];
    const {request} = method.input({strict: true}).create().parse(raw);
    if (endpoint === 'schedule/history') {
      const {limit} = z.object({limit: z.number()}).parse(request);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) transferError('Delivery history limit must be a safe integer from 1 through 100.');
    }
    const live = this.nativeHost?.ctx.get('schedule');
    const value = endpoint === 'schedule/view'
      ? (await this.nativeScheduleCatalog(input)).find(entry => (entry as {id: string}).id === request.id) ?? {id: request.id, code: 'schedule_not_found'}
      : live ? await live.history(request as import('@deepseek-ai/dsh-schedule').ScheduleDeliveryHistoryRequest) : readScheduleHistory(this.ctx.storage, request as import('@deepseek-ai/dsh-schedule').ScheduleDeliveryHistoryRequest);
    return Response.json({ok: true, value: method.result.create().parse(value)});
  }
  async nativeScheduleCatalog(input: SessionScope): Promise<unknown[]> {
    this.assertScope(input);
    const live = this.nativeHost?.ctx.get('schedule');
    return live ? live.catalog() : readScheduleCatalog(this.ctx.storage);
  }

  private readonly uplinks = new Map<string, UplinkQueue>();
  private uplink(streamId: string): UplinkQueue {
    let queue = this.uplinks.get(streamId);
    if (!queue) {
      if (this.uplinks.size >= 64) throw new RemoteError('gateway/bad-request', 'Too many open stream uplinks', {});
      queue = new UplinkQueue(() => { this.uplinks.delete(streamId); });
      this.uplinks.set(streamId, queue);
    }
    return queue;
  }
  /** Ordered client messages for one open bidirectional Remote stream on this object. */
  async nativeStreamInput(input: SessionScope, streamId: string, items: unknown[], end: boolean): Promise<void> {
    this.assertScope(input);
    z.uuid().parse(streamId);
    this.uplink(streamId).push(z.array(z.unknown()).max(64).parse(items), z.boolean().parse(end));
  }

  /** Official Agent-scoped Remote methods run on this DO's native root with the gateway's direct binding. */
  async nativeAgentRemote(input: SessionScope, endpoint: string, raw: unknown): Promise<Response> {
    const scope = this.assertScope(input);
    try {
      const info = agentRemoteFor(endpoint);
      if (!info) throw new RemoteError('gateway/method-unavailable', 'Remote method is not connected yet', {endpoint});
      if (!readSessionSnapshot(this.ctx.storage, SessionId(scope.sessionId))) throw new RemoteError('session/not-found', 'Session not found', {sessionId: SessionId(scope.sessionId)});
      const host = await this.getNativeHost(scope);
      const value = await invokeAgentRemote(host.ctx, info, endpoint, raw, new AbortController().signal);
      await host.ctx.sessionPersistence.flush();
      await this.ctx.storage.sync();
      return Response.json({ok: true, ...(value === undefined ? {} : {value})});
    } catch (error) {
      const failure = remoteErrorOf(error);
      if (!failure) throw error;
      return Response.json({ok: false, error: failure});
    }
  }
  async nativePluginManifest(input: SessionScope, providers: unknown): Promise<void> {
    this.assertScope(input);
    const args = nativePluginRemote.methods['dynamicCordisRunner/syncInspectManifest'].input({strict: true}).create().parse({providers});
    const ctx = this.nativeHost?.ctx ?? this.retiredPluginHost?.ctx;
    if (ctx) nativePlugins(ctx)?.runner.syncInspectManifest(args.providers);
  }
  async nativePluginNetwork(input: SessionScope, pluginId: string, runId: string): Promise<void> {
    const scope = this.assertScope(input);
    const installation = this.installedPackages?.permission(pluginId, runId);
    if (!installation?.permissions.network) throw new Error('Plugin network permission denied');
    const owner = controlScope(scope.tenantId, scope.environmentId);
    const current = ((await (await controlFor(this.env, owner).nativePackageList(owner)).json()) as {installations: Installation[]}).installations.find(row => row.name === installation.name);
    if (!current?.enabled || !current.approved || current.digest !== installation.digest || current.activationId !== installation.activationId || !current.permissions.network) throw new Error('Plugin network capability was revoked');
  }
  async nativePluginFs(input: SessionScope, pluginId: string, runId: string, method: string, args: unknown[]): Promise<unknown> {
    const scope = this.assertScope(input);
    const host = this.nativeHost ?? this.retiredPluginHost ?? await this.getPluginHost(scope);
    const installation = this.installedPackages?.permission(pluginId, runId);
    if (installation) {
      const owner = controlScope(scope.tenantId, scope.environmentId);
      const current = ((await (await controlFor(this.env, owner).nativePackageList(owner)).json()) as {installations: Installation[]}).installations.find(row => row.name === installation.name);
      if (!current?.enabled || !current.approved || current.digest !== installation.digest || current.activationId !== installation.activationId) throw new Error('Package capability was revoked');
      if (installation.permissions.files === 'none' || (installation.permissions.files === 'read' && ['writeText', 'editText'].includes(method))) throw new Error('Package filesystem permission denied');
    } else if (!nativePlugins(host.ctx)?.hasRun(pluginId, runId)) throw new Error('Plugin activation no longer owns this capability');
    if (!(nativePluginFsMethods as readonly string[]).includes(method)) throw new Error('Filesystem method is not bridged');
    const fs = host.ctx.get('fs');
    if (!fs) throw new Error('No filesystem is mounted');
    const fn = Reflect.get(fs, method);
    if (typeof fn !== 'function') throw new Error('Filesystem method is unavailable');
    return Reflect.apply(fn, fs, z.array(z.unknown()).max(5).parse(args));
  }

  override webSocketMessage(socket: WebSocket): void {this.nativeSockets.message(socket);}
  override webSocketClose(socket: WebSocket): void {this.nativeSockets.closed(socket);}
  override webSocketError(socket: WebSocket): void {this.nativeSockets.closed(socket);}

  /** Internal binding transport; external requests are authenticated by the entry Worker. */
  override async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname === SESSION_LOG_EXPORT_PATH) {
      this.assertScope(scopeSchema.parse(JSON.parse(request.headers.get('x-weft-session-scope') ?? 'null')));
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, {status: 405, headers: {allow: 'GET, HEAD'}});
      const id = new URL(request.url).searchParams.get('sessionId');
      if (!id || !readSessionMetadata(this.ctx.storage, SessionId(id))) return new Response(null, {status: 404});
      // Export from the read world. Resuming an Agent here could replay pending input.
      return (await this.getReader()).ctx.weftConnectionRoutes.dispatch(request);
    }
    if (pathname === FILE_UPLOAD_PATH || pathname === CHANGED_FILES_PATH || pathname === CHANGES_DIFF_PATH) {
      const scope = this.assertScope(scopeSchema.parse(JSON.parse(request.headers.get('x-weft-session-scope') ?? 'null')));
      if (new URL(request.url).searchParams.get('sessionId') !== scope.sessionId) throw new RemoteError('gateway/bad-request', 'Session route scope mismatch', {});
      // A change summary lives in the running Session's recorder; a Session that is not running has none to serve.
      if (pathname !== FILE_UPLOAD_PATH && !this.nativeHost) return new Response('Change summary unavailable.', {status: 404, headers: {'cache-control': 'no-store'}});
      const host = await this.getNativeHost(scope);
      const response = await host.ctx.weftConnectionRoutes.dispatch(request);
      if (pathname === FILE_UPLOAD_PATH) await this.ctx.storage.sync();
      return response;
    }
    if (pathname === SESSION_RESUME_PATH && request.method === 'GET') {
      const scope = this.assertScope(scopeSchema.parse(JSON.parse(request.headers.get('x-weft-session-scope') ?? 'null')));
      return this.resumeTurns(scope, Number(request.headers.get('last-event-id') ?? '-1'));
    }
    if (pathname === '/standard-ag-ui' && request.method === 'POST') {
      const payload = z.object({scope: scopeSchema, input: standardAgUiInputSchema, canApprove: z.boolean()}).strict().parse(await request.json());
      const scope = this.assertScope(payload.scope);
      const owner = controlScope(scope.tenantId, scope.environmentId);
      const session = await controlFor(this.env, owner).runtimeSessionGet(owner, scope.sessionId);
      if (!session) return Response.json({error: {code: 'SESSION_NOT_FOUND', message: 'Session not found'}}, {status: 404});
      if (session.engine?.type === 'acp' && payload.input.tools?.length) return Response.json({error: {code: 'CLIENT_TOOLS_UNSUPPORTED', message: 'Client tools require the built-in DSH engine'}}, {status: 400});
      this.standardAgUi ??= new StandardAgUiSession(this.ctx.storage);
      return this.standardAgUi.connect(payload.input, {
        start: run => this.startStandardAgUiRun(scope, session, run),
        cancel: runId => this.cancel(scope, runId),
        resolve: (runId, interruptId, resolution) => {
          if (!resolution) {this.interrupts.cancel(interruptId); return true;}
          const result = this.interrupts.resolve(interruptId, resolution, runId);
          if (result.ok) this.interruptListeners.get(runId)?.(interruptId, result.resolvedValue);
          return result.ok;
        },
        waitUntil: work => this.ctx.waitUntil(work),
      }, payload.canApprove);
    }
    if (pathname === '/runtime-run' && request.method === 'POST') {
      const payload = z.object({
        scope: scopeSchema,
        runId: id,
        text: z.string().min(1).max(32_768),
        persona: z.string().max(4000),
        visibility: sessionVisibilitySchema.optional(),
        cwd: z.string().min(1).max(2048).optional(),
        engine: runtimeEngineConfigSchema.optional(),
        workspaceId: workspaceIdSchema.optional(),
        agent: agentBindingSchema.optional(),
        model: z.object({
          provider: z.string().trim().min(1).max(128),
          model: z.string().trim().min(1).max(128),
          reasoningEffort: z.string().trim().min(1).max(64).optional(),
        }).strict().optional(),
        protocol: z.enum(['weft-v1', 'ag-ui']).default('weft-v1'),
        callbackUrl: z.string().url().max(2048).optional(),
      }).strict().parse(await request.json());
      const scope = this.assertScope(payload.scope);
      while (this.nativeAdoption) await this.nativeAdoption.catch(() => undefined);
      const isAgUi = payload.protocol === 'ag-ui';
      const agUi = isAgUi ? new AgUiRunEncoder(scope.sessionId, payload.runId) : undefined;
      let cancelled = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start: controller => {
          const enqueueFrame = (eventName: string, data: unknown, seq?: number) => {
            if (cancelled) return;
            if ((controller.desiredSize ?? 0) < -1_048_576) {
              cancelled = true;
              void this.cancel(scope, payload.runId);
              controller.error(new Error('Stream consumer is too slow'));
              return;
            }
            const idLine = seq === undefined ? '' : `id: ${seq}\n`;
            controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n${idLine}\n`));
          };
          const publishWeft = (event: RuntimeEvent) => enqueueFrame(event.type, event, event.seq);
          const publishAgUi = (events: AgUiEvent[], seq?: number) => {
            for (const event of events) enqueueFrame(event.type, event, seq);
          };
          const handleInterruptRaised = (interrupt: PendingInterrupt) => {
            if (agUi) {
              publishAgUi(agUi.onInterruptRaised(interrupt));
            } else if (interrupt.kind === 'approval') {
              publishWeft({
                type: 'approval.required',
                runId: payload.runId,
                approvalId: interrupt.id,
                action: interrupt.event,
                summary: interrupt.summary,
                details: interrupt.payload,
              });
            } else {
              publishWeft({
                type: 'question.asked',
                runId: payload.runId,
                questionId: interrupt.id,
                prompt: interrupt.summary,
              });
            }
          };

          if (agUi) {
            publishAgUi(agUi.start());
            this.interruptListeners.set(payload.runId, (interruptId, resolution) => {
              publishAgUi(agUi.onInterruptResolved(interruptId, resolution));
            });
          } else {
            publishWeft({
              type: 'run.started',
              runId: payload.runId,
              sessionId: scope.sessionId,
              timestamp: new Date().toISOString(),
            });
          }

          heartbeat = setInterval(() => {
            if (!cancelled) controller.enqueue(encoder.encode(`: ping ${payload.runId}\n\n`));
          }, 5000);

          const runPromise = payload.visibility === 'workbench' || this.hasRuntimeNativeAdoption()
            ? this.executeWorkbenchRun(
                scope,
                payload.text,
                payload.runId,
                {
                  onInterruptRaised: handleInterruptRaised,
                  onStateChange: (name, args) => {if (agUi) publishAgUi(agUi.onCustomEvent(`weft.${name}`, args));},
                  onEvent: (event, session) => {
                    if (session.id !== scope.sessionId) return;
                    if (agUi) {
                      publishAgUi(agUi.onSessionEvent(event), event.seq);
                    } else {
                      for (const item of translateSessionEvent(event, payload.runId)) {
                        publishWeft(item);
                      }
                    }
                  },
                  onFrame: (frame, agent) => {
                    if (agent && agent.id !== scope.sessionId) return;
                    if (agUi) {
                      publishAgUi(agUi.onAssistantFrame(frame));
                    } else {
                      const delta = translateAssistantFrame(frame, payload.runId);
                      if (delta) publishWeft(delta);
                    }
                  },
                },
                payload.model,
                payload.workspaceId,
              )
            : payload.engine?.type === 'acp'
              ? this.executeAcpRun(
                  scope,
                  payload.runId,
                  payload.text,
                  payload.persona,
                  payload.workspaceId,
                  payload.engine,
                  {
                    ...(agUi ? { agUi, onAgUiEvents: events => publishAgUi(events) } : { onWeftEvent: publishWeft }),
                    onInterruptRaised: handleInterruptRaised,
                  },
                  payload.cwd,
                )
              : this.execute(
                  scope,
                  payload.text,
                  payload.persona,
                  payload.runId,
                  payload.workspaceId,
                  payload.agent,
                  {
                    mountBridge: ctx => {
                      void ctx.plugin(WeftRuntimeEventBridge, {
                        runId: payload.runId,
                        interrupts: this.interrupts,
                        onInterruptRaised: handleInterruptRaised,
                        onStateChange: (name, args) => {
                          if (agUi) publishAgUi(agUi.onCustomEvent(`weft.${name}`, args));
                        },
                      });
                    },
                    onEvent: (event, session) => {
                      if (session.id !== scope.sessionId) return;
                      if (agUi) {
                        publishAgUi(agUi.onSessionEvent(event), event.seq);
                      } else {
                        for (const item of translateSessionEvent(event, payload.runId)) {
                          publishWeft(item);
                        }
                      }
                    },
                    onFrame: frame => {
                      if (agUi) {
                        publishAgUi(agUi.onAssistantFrame(frame));
                      } else {
                        const delta = translateAssistantFrame(frame, payload.runId);
                        if (delta) publishWeft(delta);
                      }
                    },
                  },
                  true,
                  payload.model,
                  payload.cwd,
                );

          const operation = runPromise.then(async result => {
            const { terminalEvent } = await this.finalizeRuntimeRun(
              scope,
              payload.runId,
              result,
              payload.callbackUrl,
              payload.engine?.type === 'acp',
            );
            if (agUi) publishAgUi(agUi.finish(terminalEvent));
            else publishWeft(terminalEvent);
          }).finally(() => {
            this.interruptListeners.delete(payload.runId);
            clearInterval(heartbeat);
            if (!cancelled) controller.close();
          });
          this.ctx.waitUntil(operation);
        },
        cancel: () => {
          cancelled = true;
          this.interruptListeners.delete(payload.runId);
          clearInterval(heartbeat);
          void this.cancel(scope, payload.runId);
        },
      }, { highWaterMark: 65_536, size: chunk => chunk.byteLength });
      return new Response(body, {
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-weft-run-id': payload.runId,
          'x-weft-protocol': payload.protocol,
        },
      });
    }
    const raw: unknown = request.headers.get('upgrade')?.toLowerCase() === 'websocket'
      ? JSON.parse(new URL(request.url).searchParams.get('subscription') ?? 'null') : await request.json();
    if (typeof raw === 'object' && raw !== null && 'operation' in raw && raw.operation === 'native-subagent') {
      const body = z.object({scope: scopeSchema, operation: z.literal('native-subagent'), endpoint: z.enum(['subagents/prompt', 'subagents/interruptByUser']), args: z.unknown()}).strict().parse(raw);
      this.assertScope(body.scope);
      try {return Response.json({ok: true, value: await this.invokeSubagent(body.scope, body.endpoint, body.args, request.signal)});}
      catch (error) {
        const failure = request.signal.aborted ? {code: 'gateway/cancelled', message: 'Subagent request cancelled', details: {}} : remoteErrorOf(error) ?? {code: 'gateway/internal', message: 'Subagent operation failed', details: {}};
        return Response.json({ok: false, error: {isDSHRemoteError: true, code: failure.code, message: failure.message, details: failure.details}});
      }
    }
    if (typeof raw === 'object' && raw !== null && 'operation' in raw && (raw.operation === 'native-search-metadata' || raw.operation === 'native-reference-metadata' || raw.operation === 'native-search-page')) {
      const envelope = z.discriminatedUnion('operation', [
        z.object({scope: scopeSchema, sessionId: id.optional(), operation: z.literal('native-search-metadata')}).strict(),
        z.object({scope: scopeSchema, sessionId: id.optional(), operation: z.literal('native-reference-metadata')}).strict(),
        z.object({scope: scopeSchema, sessionId: id.optional(), operation: z.literal('native-search-page'), offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), end: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)}).strict(),
      ]).parse(raw);
      this.assertScope(envelope.scope);
      request.signal.throwIfAborted();
      if (envelope.operation === 'native-reference-metadata') {
        const sessionId = envelope.sessionId ?? envelope.scope.sessionId;
        const metadata = await this.nativeSearchMetadata(envelope.scope, sessionId);
        return Response.json({value: metadata ? await readSessionReferenceMetadata(this.ctx.storage, sessionId, request.signal) : undefined});
      }
      return envelope.operation === 'native-search-metadata'
        ? Response.json({value: await this.nativeSearchMetadata(envelope.scope, envelope.sessionId ?? envelope.scope.sessionId)})
        : this.nativeSearchPage(envelope.scope, envelope.offset, envelope.end, envelope.sessionId ?? envelope.scope.sessionId);
    }
    if (typeof raw === 'object' && raw !== null && 'operation' in raw && raw.operation === 'native-file-changes') {
      const envelope = z.object({scope: scopeSchema, operation: z.literal('native-file-changes'), observerId: z.uuid(), args: z.unknown()}).strict().parse(raw);
      this.assertScope(envelope.scope);
      const cancelledUntil = this.cancelledFileObservers.get(envelope.observerId) ?? 0;
      this.cancelledFileObservers.delete(envelope.observerId);
      if (cancelledUntil > Date.now()) throw new RemoteError('gateway/bad-request', 'File observer was cancelled', {});
      if (this.fileObservers.size >= 32 || this.fileObservers.has(envelope.observerId)) throw new RemoteError('gateway/bad-request', 'File observer limit or duplicate identity', {});
      const abort = new AbortController();
      if (request.signal.aborted) abort.abort();
      else request.signal.addEventListener('abort', () => abort.abort(), {once: true});
      const pending = this.fileHost(envelope.scope);
      let closing: Promise<void> | undefined;
      let lease: ReturnType<typeof setTimeout> | undefined;
      const stop = () => closing ??= (async () => {
        clearTimeout(lease);
        abort.abort();
        try {await (await pending).dispose();}
        finally {this.fileObservers.delete(envelope.observerId);}
      })();
      this.fileObservers.set(envelope.observerId, stop);
      // The native stream supervisor reconnects with a fresh ready baseline.
      // Bound orphan lifetime even if a disconnected carrier loses cancellation.
      lease = setTimeout(() => this.ctx.waitUntil(stop()), 120_000);
      const host = await pending.catch(error => {clearTimeout(lease); this.fileObservers.delete(envelope.observerId); throw error;});
      try { return await host.changes(envelope.args, abort, stop); }
      catch (error) {await stop(); throw error;}
    }
    if (typeof raw === 'object' && raw !== null && 'operation' in raw && raw.operation === 'native-agent-stream') {
      const envelope = z.object({scope: scopeSchema, operation: z.literal('native-agent-stream'), endpoint: z.string(), args: z.unknown(), streamId: z.uuid().optional()}).strict().parse(raw);
      const scope = this.assertScope(envelope.scope);
      const info = agentRemoteFor(envelope.endpoint);
      if (!info) throw new RemoteError('gateway/method-unavailable', 'Remote stream is not connected yet', {endpoint: envelope.endpoint});
      const abort = new AbortController();
      const socket = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
      if (!socket) {
        if (request.signal.aborted) abort.abort(request.signal.reason);
        request.signal.addEventListener('abort', () => abort.abort(), {once: true});
      }
      const host = await this.getNativeHost(scope);
      const uplink = envelope.streamId ? this.uplink(envelope.streamId) : undefined;
      uplink?.claim();
      abort.signal.addEventListener('abort', () => { if (envelope.streamId) {uplink?.end(); this.uplinks.delete(envelope.streamId);} }, {once: true});
      const stream = openRemoteStream(host.ctx, info, envelope.endpoint, envelope.args, abort.signal, uplink);
      if (socket) return this.nativeSockets.open(stream.items, abort, stream.parse);
      return remoteStream(stream.items, abort, stream.parse, () => { if (envelope.streamId) {uplink?.end(); this.uplinks.delete(envelope.streamId);} });
    }
    if (typeof raw === 'object' && raw !== null && 'operation' in raw && raw.operation === 'native-question-wait') {
      const envelope = z.object({scope: scopeSchema, operation: z.literal('native-question-wait'), args: z.unknown()}).strict().parse(raw);
      const scope = this.assertScope(envelope.scope);
      const method = questionRemote.methods['userQuestions/attachWait'];
      const args = method.input({strict: true}).create().parse(envelope.args);
      const abort = new AbortController();
      if (request.signal.aborted) abort.abort(request.signal.reason);
      request.signal.addEventListener('abort', () => abort.abort(), {once: true});
      const host = await this.getNativeHost(scope);
      const agent = host.ctx.agents.get(SessionId(args.agentId));
      if (!agent) throw new RemoteError('session/not-found', 'Session not found', {sessionId: SessionId(args.agentId)});
      const codec = method.result.create();
      return remoteStream(host.ctx.userQuestions.attachWait(agent, args.callId, abort.signal), abort, value => codec.parse(value));
    }
    if (typeof raw === 'object' && raw !== null && 'operation' in raw && raw.operation === 'native-follow') {
      const envelope = z.object({
        scope: scopeSchema,
        operation: z.literal('native-follow'),
        args: z.unknown(),
        filter: z.object({view: z.enum(['turns']).optional(), afterSeq: z.number().int().min(-1).optional()}).strict().optional(),
      }).strict().parse(raw);
      const scope = this.assertScope(envelope.scope);
      const args = sessionRemote.methods['session/follow'].input({strict: true}).create().parse(envelope.args);
      await this.assertNativeHistoryOwner(scope, args.request.address);
      const abort = new AbortController();
      const socket = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
      if (!socket) {
        if (request.signal.aborted) abort.abort(request.signal.reason);
        request.signal.addEventListener('abort', () => abort.abort(), {once: true});
      }
      const reader = await this.getReader();
      const codec = sessionRemote.methods['session/follow'].result.create();
      const source = reader.history.follow(args.request, abort.signal);
      if (socket) return this.nativeSockets.open(source, abort, value => codec.parse(value));
      if (envelope.filter) return remoteStream(compactNativeFollow(source, envelope.filter, value => codec.parse(value)), abort);
      return remoteStream(source, abort, value => codec.parse(value));
    }
    const payload = z.object({ scope: scopeSchema, text: z.string().min(1).max(8000), persona: z.string().max(4000), requestId: z.uuid(), workspaceId: workspaceIdSchema.optional(), agent: agentBindingSchema.optional() }).strict().parse(raw);
    this.assertScope(payload.scope);
    let cancelled = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const publish = (event: string, data: unknown, id?: number) => {
          if (cancelled) return;
          if ((controller.desiredSize ?? 0) < -1_048_576) {
            cancelled = true;
            void this.cancel(payload.scope, payload.requestId);
            controller.error(new Error('Stream consumer is too slow'));
            return;
          }
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n${id === undefined ? '' : `id: ${id}\n`}\n`));
        };
        publish('session', { ...payload.scope, requestId: payload.requestId });
        heartbeat = setInterval(() => { publish('ping', { requestId: payload.requestId }); }, 5000);
        const operation = this.execute(payload.scope, payload.text, payload.persona, payload.requestId, payload.workspaceId, payload.agent, {
          // Root events carry their seq as the SSE id; GET .../events resumes from Last-Event-ID.
          onEvent: (event, session) => { publish('session-event', event, session.id === payload.scope.sessionId ? event.seq : undefined); },
          onFrame: frame => { publish('assistant-stream', frame); },
        }).then(result => {
          if (result.ok) publish('done', { requestId: result.requestId, model: result.model });
          else publish('error', { requestId: result.requestId, ...result.error });
        }).finally(() => { clearInterval(heartbeat); if (!cancelled) controller.close(); });
        this.ctx.waitUntil(operation);
      },
      cancel: () => { cancelled = true; clearInterval(heartbeat); void this.cancel(payload.scope, payload.requestId); },
    }, { highWaterMark: 65_536, size: chunk => chunk.byteLength });
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'private, no-store', 'x-weft-request-id': payload.requestId } });
  }

  async events(input: SessionScope): Promise<readonly SessionEvent[] | undefined> {
    const scope = this.assertScope(input);
    const native = await this.nativeHostPromise?.catch(() => undefined);
    await native?.whenIdle();
    return this.exclusive(async () => {
      const ctx = new Context();
      try {
        await ctx.plugin(SqliteSessionPersistence, { storage: this.ctx.storage });
        const id = SessionId(scope.sessionId);
        if (!await ctx.sessionPersistence.stat(id)) return undefined;
        const handle = await ctx.sessionPersistence.open(id, 'read');
        try { return (await handle.read()).events; } finally { await handle.close(); }
      } finally { await ctx.fiber.dispose(); }
    });
  }
}
guardLifecycle(SessionDO,(owner,args)=>owner.lifecycleAdmit(args[0]));

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      request = applyPublicOrigin(request, env.WEFT_PUBLIC_ORIGIN);
      let pathname = new URL(request.url).pathname;
      const hook = /^\/v1\/plugin-hooks\/([a-zA-Z0-9_-]{1,80})\/([a-zA-Z0-9_-]{1,80})\/([^/]{1,250})(\/.*)$/.exec(pathname);
      if (hook) {
        // This separately enabled ingress is authenticated by the plugin's provider signature.
        // Never turn an external event into a browser/owner identity.
        const registered = await env.CONFIG_DB.prepare('SELECT 1 FROM environments WHERE tenant_id=? AND environment_id=?').bind(hook[1]!,hook[2]!).first();
        if (!registered) return new Response(null,{status:404});
        let name: string; try {name = decodeURIComponent(hook[3]!);} catch {return new Response(null,{status:404});}
        const target = new URL(request.url); target.pathname = hook[4]!;
        const headers = new Headers(request.headers);
        for(const key of ['cookie','cf-access-jwt-assertion','cf-access-client-id','cf-access-client-secret'])headers.delete(key);
        if (Number(headers.get('content-length') ?? 0) > 65536) return new Response(null,{status:413});
        try {
          const response = await controlFor(env, controlScope(hook[1]!,hook[2]!)).nativePackageHook(controlScope(hook[1]!,hook[2]!),name,new Request(target,{method:request.method,headers,body:request.body,signal:request.signal}));
          const reply = new Headers(response.headers);
          reply.delete('set-cookie');
          reply.set('content-security-policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
          reply.set('x-content-type-options','nosniff');reply.set('cache-control','no-store');
          return new Response(response.body,{status:response.status,headers:reply});
        } catch (error) {console.warn('weft.plugin.endpoint.failed', error);return new Response('Plugin endpoint unavailable',{status:503,headers:{'cache-control':'no-store'}});}
      }
      const device=/^\/v1\/local-hosts\/([a-zA-Z0-9_-]{1,80})\/([a-zA-Z0-9_-]{1,80})\/(pair|connect)$/.exec(pathname);
      if(device){
        if(request.headers.has('origin'))return new Response('Device endpoint',{status:403});
        if(!/^Bearer [a-f0-9]{64}$/.test(request.headers.get('authorization')??''))return new Response('Unauthorized',{status:401});
        // Unknown device addresses must not allocate arbitrary TenantDOs.
        // This platform lookup happens only during pairing/reconnection.
        const registered=await env.CONFIG_DB.prepare('SELECT 1 FROM environments WHERE tenant_id=? AND environment_id=?').bind(device[1]!,device[2]!).first();
        if(!registered)return new Response('Unauthorized',{status:401});
        return env.TENANTS.getByName(tenantAddress(device[1]!)).fetch(request);
      }
      if (pathname === '/api/v1' || pathname.startsWith('/api/v1/')) {
        return handlePublicApiRequest(request, env, ctx);
      }
      const accessDenied = (code: string) => {
        console.warn('weft.access.denied', {path: pathname, code});
        return Response.json({error: 'Cloudflare Access user login required', code}, {status: 401, headers: {'cache-control': 'private, no-store'}});
      };
      if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) return accessDenied('ACCESS_NOT_CONFIGURED');
      if (ctx.access && ctx.access.aud !== env.ACCESS_AUD) return accessDenied('ACCESS_AUDIENCE_MISMATCH');
      let assertionPrincipal;
      if (!ctx.access) {
        try {assertionPrincipal = await authenticateAccessAssertion(request, env.ACCESS_AUD, env.ACCESS_TEAM_DOMAIN, {issuer: env.ACCESS_ISSUER, certsUrl: env.ACCESS_CERTS_URL, jwks: env.ACCESS_JWKS as never});}
        catch (error) {
          if (!(error instanceof AccessAssertionUnavailable)) throw error;
          console.warn('weft.access.assertion.unavailable', {path: pathname});
          return Response.json({error: 'Cloudflare Access verification is temporarily unavailable', code: 'ACCESS_ASSERTION_UNAVAILABLE'}, {status: 503, headers: {'cache-control': 'private, no-store'}});
        }
        if (!assertionPrincipal) return accessDenied('ACCESS_CONTEXT_MISSING');
        console.info('weft.access.assertion.accepted', {path: pathname});
      }
      // Assets contain no tenant state. Access already authenticated this invocation;
      // avoid an identity lookup for every concurrent module and font request.
      const ui = serveUi(request, env.UI);
      if (ui) {
        const response = await ui;
        if (response.status >= 400) console.warn('weft.ui.asset.failed', {path: pathname, status: response.status});
        return response;
      }
      let principal;
      try {principal = assertionPrincipal ?? await authenticateAccess(ctx.access, env.ACCESS_AUD, env.ACCESS_TEAM_DOMAIN);}
      catch {
        console.warn('weft.access.identity.unavailable', {path: pathname});
        return Response.json({error: 'Cloudflare Access identity is temporarily unavailable', code: 'ACCESS_IDENTITY_UNAVAILABLE'}, {status: 503, headers: {'cache-control': 'private, no-store'}});
      }
      if (!principal) return accessDenied('ACCESS_USER_IDENTITY_MISSING');
      if (pathname === '/v1/me' && request.method === 'GET') {
        return Response.json({ user: { id: principal.userId, email: principal.email }, tenantId: principal.tenantId }, {
          headers: { 'cache-control': 'private, no-store' },
        });
      }
      if (pathname === '/health' && request.method === 'GET') {
        return Response.json({ status: 'ok', mode: 'harness', backend: 'deepseek' });
      }
      const environment = await resolveEnvironmentRequest(request, env, principal);
      if (environment.response) return environment.response;
      request = environment.request;
      pathname = new URL(request.url).pathname;
      const nativeStarted = Date.now();
      const nativeResponse = await handleNativeRequest(request, env, principal, environment.environmentId);
      // Slow native calls name their method, so a latency report maps to the server step behind it.
      const nativeMs = Date.now() - nativeStarted;
      if (nativeMs >= 1000 && pathname.includes('/native/api/')) console.info('weft.native.slow', {method: pathname.replace(/^.*\/native\/api\//, ''), ms: nativeMs});
      if (nativeResponse) return nativeResponse;
      const workspaceResponse = await handleWorkspaceRequest(request, env, principal, environment.environmentId);
      if (workspaceResponse) return workspaceResponse;
      const controlResponse = await handleControlRequest(request, env, principal, environment.environmentId);
      if (controlResponse) return controlResponse;
      const apiKeysResponse = await handleApiKeysConsoleRequest(request, env, principal, environment.environmentId);
      if (apiKeysResponse) return apiKeysResponse;
      const match = /^\/v1\/tenants\/([^/]+)\/sessions\/([^/]+)\/(messages|events|cancel)$/.exec(pathname);
      if (!match) throw new HttpError(404, 'Not found');
      const parsed = scopeSchema.safeParse({ tenantId: match[1], sessionId: match[2], ...(environment.environmentId ? { environmentId: environment.environmentId } : {}) });
      if (!parsed.success) throw new HttpError(400, 'Invalid session identity');
      const scope = parsed.data;
      if (scope.tenantId !== principal.tenantId) throw new HttpError(403, 'Tenant access denied');
      const session = env.SESSIONS.getByName(sessionAddress(scope));
      if ((match[3] === 'messages' || match[3] === 'cancel') && request.method === 'POST') {
        assertSameOrigin(request);
        const raw = await readJson(request);
        if (match[3] === 'cancel') {
          const parsed = cancelSchema.safeParse(raw);
          if (!parsed.success) throw new HttpError(400, 'Invalid cancellation body');
          return Response.json({ requestId: parsed.data.requestId, cancelled: await session.cancel(scope, parsed.data.requestId) });
        }
        const parsed = messageSchema.safeParse(raw);
        if (!parsed.success) throw new HttpError(400, 'Invalid message body');
        const { text } = parsed.data;
        const requestId = parsed.data.requestId ?? crypto.randomUUID();
        const persona = `You are the assistant for tenant ${principal.tenantId}.`;
        if (request.headers.get('accept')?.split(',').some(type => type.trim().split(';')[0] === 'text/event-stream')) {
          const stop = () => { ctx.waitUntil(session.cancel(scope, requestId).then(() => {})); };
          request.signal.addEventListener('abort', stop, { once: true });
          const response = await session.fetch(new Request('https://session.internal/turn', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ scope, text, persona, requestId, workspaceId: parsed.data.workspaceId, agent: parsed.data.agent }),
          }));
          if (request.signal.aborted) stop();
          return response;
        }
        return await session.send(scope, text, persona, requestId, parsed.data.workspaceId, parsed.data.agent);
      }
      if (match[3] === 'events' && request.method === 'GET' && request.headers.get('accept')?.split(',').some(type => type.trim().split(';')[0] === 'text/event-stream')) {
        const cursor = request.headers.get('last-event-id') ?? '-1';
        if (!/^(-1|0|[1-9]\d{0,15})$/.test(cursor)) throw new HttpError(400, 'Last-Event-ID must be a session event seq');
        return session.fetch(new Request(`https://session.internal${SESSION_RESUME_PATH}`, {headers: {'x-weft-session-scope': JSON.stringify(scope), 'last-event-id': cursor}}));
      }
      if (match[3] === 'events' && request.method === 'GET') {
        const events = await session.events(scope);
        if (!events) throw new HttpError(404, 'Session not found');
        return Response.json({ ...scope, events });
      }
      return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { allow: match[3] === 'events' ? 'GET' : 'POST' } });
    } catch (error) {
      if (error instanceof HttpError) return Response.json({ error: error.message }, { status: error.status });
      console.error('Weft validation request failed', error);
      return Response.json({ error: 'Internal validation failure' }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
