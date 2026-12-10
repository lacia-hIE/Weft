import type {Context, Fiber, Plugin} from '@deepseek-ai/cordis';
import type {Agent} from '@deepseek-ai/dsh-agent';
import {scopeParentOf} from '@deepseek-ai/dsh-scope';
import {registerRemoteTool, toolDescriptions, type ToolTransport} from '../../native-plugins/src/tool-bridge.ts';
import type {ManagedSessionConfig} from '../../native-plugins/src/managed-sessions.ts';
import {NativePluginPlatform} from '../../native-plugins/src/platform.ts';
import type {Artifact, Installation} from './contracts.ts';

interface Active {
  installation: Installation; runId: string; fiber?: Fiber; dispose?:()=>void; toolSignature?:string;
}
/** A package's hold on this Session, set through `weftManagedSessions`. */
export interface ManagedSession extends ManagedSessionConfig {readonly package: string}
function authority(row: Installation): string {
  const p = row.permissions;
  return JSON.stringify([row.digest, row.activationId, p.files, p.tools, p.timer, p.client, p.network, p.storage, p.sessions, p.credentials, row.config ?? {}]);
}
/** Per-Session activations; declarations, grants and module authority remain in EnvironmentDO. */
export class InstalledPackageRuntime {
  private readonly active = new Map<string, Active>();
  private readonly failed = new Map<string, string>();
  private readonly platform: NativePluginPlatform;
  private tail: Promise<unknown> = Promise.resolve();
  private managed: ManagedSession | undefined;
  private instructions: {text: string; dispose: () => void} | undefined;
  private readonly limits = new Map<Agent, {signature: string; dispose: () => void}>();
  constructor(private readonly ctx: Context, private readonly state: DurableObjectState, loader: WorkerLoader | undefined, scope: object,
    private readonly source: {list(): Promise<Installation[]>; artifact(name: string, digest: string): Promise<Artifact>; capability(pluginId: string, runId: string): Fetcher; environmentTools?(row:Installation):Promise<unknown>; environmentTransport?(row:Installation):ToolTransport; managed?():Promise<ManagedSession|undefined>; sessionId?:string; failed?(name: string, digest: string, activationId?: string): Promise<boolean>}) {
    this.platform = new NativePluginPlatform(state, loader, scope, source.capability);
    this.platform.onFault((runId) => {const entry = [...this.active.values()].find(row => row.runId === runId); if (entry) state.waitUntil(this.stop(entry.installation.name));});
    ctx.effect(() => () => {this.instructions?.dispose();}, 'weft.managed-session');
    ctx.effect(() => ctx.on('agent/created', ({agent}) => {this.limit(agent); return undefined;}, {global: true}), 'weft.managed-session-tools');
    ctx.effect(() => ctx.on('agent/disposed', ({agent}) => {this.limits.delete(agent);}, {global: true}), 'weft.managed-session-tools');
    ctx.effect(() => () => Promise.all([...this.active.keys()].map(name => this.stop(name))).then(() => {}), 'weft.installed-packages');
  }
  /**
   * Keeps an Agent to what the managing package allows and denies, read from the view above it, as an allow restriction
   * may name only tools it inherits and refuses an unknown one. Its subagents keep the same masks without the package's
   * own scoped tools.
   */
  private limit(agent: Agent): void {
    const allow = this.managed?.allow;
    const deny = this.managed?.deny;
    const previous = this.limits.get(agent);
    if (!allow && !deny?.length) {previous?.dispose(); this.limits.delete(agent); return;}
    const own = agent.id === this.source.sessionId ? this.managed!.tools : [];
    const matches = (patterns: readonly string[], name: string) => patterns.some(pattern => pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern);
    const inherited = agent.ctx.tools.schemas(scopeParentOf(agent)).map(tool => tool.name);
    const filter: {allow?: string[]; deny?: string[]} = {};
    if (allow) {
      filter.allow = inherited.filter(name => own.includes(name) || matches(allow, name));
    }
    if (deny?.length) {
      const denied = new Set<string>();
      for (const pattern of deny) {
        if (pattern.endsWith('*')) {
          for (const name of inherited) if (name !== 'run_code' && !own.includes(name) && matches([pattern], name)) denied.add(name);
        } else if (pattern !== 'run_code' && !own.includes(pattern)) {
          denied.add(pattern);
        }
      }
      if (denied.size) filter.deny = [...denied];
    }
    if (!filter.allow && !filter.deny) {previous?.dispose(); this.limits.delete(agent); return;}
    const signature = JSON.stringify(filter);
    if (previous?.signature === signature) return;
    previous?.dispose();
    this.limits.set(agent, {signature, dispose: agent.ctx.tools.restrict(filter)});
  }
  /** Registering a section is what tells the Session's prompt to reassemble. */
  private applyInstructions(text: string): void {
    if (text === (this.instructions?.text ?? '')) return;
    this.instructions?.dispose();
    this.instructions = text ? {text, dispose: this.ctx.systemPrompt.section({name: 'weft:managed-session', order: 9000, interpolate: false, text})} : undefined;
  }
  reconcile(): Promise<void> {
    const operation = this.tail.catch(() => {}).then(async () => {
      const installations = await this.source.list();
      const selected = installations.filter(row => row.enabled && row.approved && (row.hostScope !== 'environment' || row.permissions.tools));
      this.managed = installations.some(row => row.enabled && row.approved && row.hostScope === 'environment' && row.permissions.sessions) ? await this.source.managed?.() : undefined;
      this.applyInstructions(this.managed?.instructions ?? '');
      for (const name of this.failed.keys()) if (!selected.some(row => row.name === name && authority(row) === this.failed.get(name))) this.failed.delete(name);
      for (const [name, row] of this.active) if (!selected.some(next => next.name === name && authority(next) === authority(row.installation))) await this.stopNow(name);
      for (const installation of selected) {
        const existing=this.active.get(installation.name);
        if(existing && installation.hostScope!=='environment' || this.failed.get(installation.name) === authority(installation))continue;
        const runId = 'installed-' + crypto.randomUUID();
        const row: Active = existing??{installation, runId};
        this.active.set(installation.name, row);
        try {
          if(installation.hostScope==='environment') {
            if(!this.source.environmentTools || !this.source.environmentTransport)throw new Error('Environment tool bridge is unavailable');
            const tools=toolDescriptions.parse(await this.source.environmentTools(installation)).filter(tool=>!tool.scoped||(this.managed?.package===installation.name&&this.managed.tools.includes(tool.name)));
            const signature=JSON.stringify(tools);if(row.toolSignature===signature)continue;row.dispose?.();
            const transport=this.source.environmentTransport(installation);
            const disposers:(()=>void)[]=[];row.dispose=()=>{for(const dispose of disposers.splice(0).reverse())dispose();};
            for(const tool of tools)disposers.push(registerRemoteTool(this.ctx,tool,transport));row.toolSignature=signature;
            continue;
          }
          const artifact = await this.source.artifact(installation.name, installation.digest);
          if (artifact.host) {
            const p = installation.permissions;
            const services = [...(p.files !== 'none' ? ['fs'] : []), ...(p.tools ? ['tools'] : []), ...(p.timer ? ['timer'] : [])];
            const plugin = await this.platform.evaluate(this.ctx, `installed:${installation.name}`, runId, '', () => {throw new Error('Bundle handlers use native Cordis services');}, {module: artifact.host, services, version: installation.version, network: p.network === true, ...(installation.config ? {config: installation.config} : {})});
            row.fiber = this.ctx.plugin(plugin as Plugin);
            await row.fiber.await();
          }
        } catch (error) {
          await this.stopNow(installation.name);
          this.failed.set(installation.name, authority(installation));
          // A broken optional package must not make a Session or its built-in tools unavailable.
          console.warn('weft.package.activation.failed', {name: installation.name, message: error instanceof Error ? error.message : String(error)});
          // Do not hold Session reconciliation while reporting to its owner:
          // the owner may be waiting for this Session to stop an old version.
          if (this.source.failed) this.state.waitUntil(this.source.failed(installation.name, installation.digest, installation.activationId).catch(() => {}));
        }
      }
      for (const agent of this.ctx.agents.list()) this.limit(agent);
    });
    this.tail = operation; return operation;
  }
  async stop(name: string): Promise<void> {
    const next = this.tail.catch(() => {}).then(async () => {this.failed.delete(name); await this.stopNow(name);});
    this.tail = next; await next;
  }
  private async stopNow(name: string): Promise<void> {
    const row = this.active.get(name); if (!row) return;
    this.active.delete(name);
    row.dispose?.(); await row.fiber?.dispose(); await this.platform.release(row.runId);
  }
  permission(pluginId: string, runId: string): Installation | undefined {
    const name = pluginId.startsWith('installed:') ? pluginId.slice('installed:'.length) : '';
    const row = this.active.get(name); return row?.runId === runId ? row.installation : undefined;
  }
}
