import type { Context } from '@deepseek-ai/cordis';
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth';
import * as LlmDeepSeekApiKey from '@deepseek-ai/dsh-llm-deepseek-api-key';
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai';
import { LlmError, type BuiltinLlmFailureCode, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { createEntry, workerdLoader } from '../../native-profile/src/loader.ts';

/** Profile entry ids of the official model providers; each id is also its settings namespace. */
export const DEEPSEEK_ENTRY = 'llm-deepseek';
export const PI_AI_ENTRY = 'llm-pi-ai';

/** The effective settings sections the model entries run with. */
export interface ModelSections {
  deepseek: Record<string, unknown>;
  piAi: Record<string, unknown>;
}

const messages: Partial<Record<BuiltinLlmFailureCode, string>> = {
  AUTH: 'Model provider rejected its configured credential',
  QUOTA: 'Model provider quota is exhausted',
  RATE_LIMIT: 'Model provider rate limit reached',
  INVALID_REQUEST: 'Model provider rejected the request',
  CONTEXT_WINDOW_EXCEEDED: 'Model context window exceeded',
  CONTENT_REFUSED: 'Model provider refused to answer under its content safety review',
  TIMEOUT: 'Model provider stream timed out',
  ABORTED: 'Model request was cancelled',
  MALFORMED_RESPONSE: 'Model provider returned an invalid stream',
  EMPTY_RESPONSE: 'Model provider returned an empty response',
  STREAM_CLOSED: 'Model provider stream ended before completion',
  UNSUPPORTED_CONTENT: 'Model provider returned unsupported content',
  REQUEST_EXTENSION: 'Model request extension failed',
  MISSING_CREDENTIAL: 'Configure an API key in Settings → Models for this environment',
  SERVER: 'Model provider is unavailable',
  TRANSPORT: 'Model provider connection failed',
};

/** Remove provider-controlled messages and causes before the Harness persists a failure. */
export function safeProviderError(error: unknown): LlmError {
  // Every listed code is a built-in failure code; anything else is reported as UNKNOWN with fixed text.
  const code: BuiltinLlmFailureCode = error instanceof LlmError && Object.hasOwn(messages, error.code) ? error.code as BuiltinLlmFailureCode : 'UNKNOWN';
  return new LlmError(messages[code] ?? 'Model provider request failed', code);
}

/**
 * Replace provider-controlled failure text with a fixed description. The
 * original `llm` service turns adapter throws into terminal finish chunks, so
 * both those chunks and anything still thrown are rewritten; machine facts
 * (code, status, retry delay) stay for retry and offload policies.
 */
async function* redacted(stream: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
  try {
    for await (const chunk of stream) {
      if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
        const failure = chunk.reason.failure;
        yield {...chunk, reason: {...chunk.reason, failure: {...failure, message: (messages as Record<string, string>)[failure.code] ?? 'Model provider request failed'}}};
      } else yield chunk;
    }
  } catch (error) { throw safeProviderError(error); }
}

/**
 * Mount the official model providers as profile entries of the world's Loader,
 * so their settings namespaces, Volatile updates, directory entries and
 * discovery behave as in the original Host. Credentials resolve through the
 * world's `credentials` service. Provider failures are redacted for every route.
 * @returns a function that commits new effective settings sections to the running entries.
 */
/** Package name of the official DeepSeek API-key route, as the original profile names its entry. */
const DEEPSEEK_PACKAGE = '@deepseek-ai/dsh-llm-deepseek-api-key';
// Durable Objects cannot rely on timer.unref() to allow eviction; refresh model listings on demand only.
const deepseekConfig = (section: Record<string, unknown>) => ({...structuredClone(section), modelsMaxAgeMs: 0});

export async function mountNativeModels(ctx: Context, sections: ModelSections): Promise<(next: ModelSections) => Promise<void>> {
  if (!ctx.get('deepseekAuth')) await ctx.plugin(DeepSeekAuth);
  ctx.on('llm/stream', (_options, next) => redacted(next()));
  // DSH 0.2.2-rc.2's DeepSeek Search/Fetch API finds the API-key route's endpoint and key by this entry's id
  // and package name; under any other name it falls back to the official base and sends DEEPSEEK_API_KEY there.
  const loader = await workerdLoader(ctx, {[DEEPSEEK_PACKAGE]: LlmDeepSeekApiKey, 'llm-pi-ai': LlmPiAi});
  await createEntry(loader, {id: DEEPSEEK_ENTRY, name: DEEPSEEK_PACKAGE, config: deepseekConfig(sections.deepseek)});
  await createEntry(loader, {id: PI_AI_ENTRY, name: 'cordis:llm-pi-ai', config: structuredClone(sections.piAi)});
  let current = JSON.stringify(sections);
  return async next => {
    const serialized = JSON.stringify(next);
    if (serialized === current) return;
    current = serialized;
    await loader.update(DEEPSEEK_ENTRY, {config: deepseekConfig(next.deepseek)});
    await loader.update(PI_AI_ENTRY, {config: structuredClone(next.piAi)});
  };
}

/** The environment model state a Session world reads from its EnvironmentDO. */
export interface EnvironmentModels extends ModelSections {
  /** The environment's effective default, including its deployment base. */
  baseModel: {provider: string; model: string; reasoningEffort?: string};
  /** The default the user saved, when there is one. */
  defaultModel?: {provider: string; model: string; reasoningEffort?: string};
}

/** The credential reference a route authenticates with, or undefined when the route uses provider-native discovery. */
export function credentialRefFor(models: EnvironmentModels, provider: string): string | undefined {
  if (provider === 'deepseek-official') return String(models.deepseek.apiKeyEnv ?? 'DEEPSEEK_API_KEY');
  const providers = models.piAi.providers;
  const profile = providers !== null && typeof providers === 'object' ? (providers as Record<string, {apiKeyEnv?: unknown}>)[provider] : undefined;
  return typeof profile?.apiKeyEnv === 'string' ? profile.apiKeyEnv : undefined;
}

/**
 * The selection a Session starts from: the default the user saved, else the
 * Agent's model on the DeepSeek route, else the environment's effective default.
 */
export function defaultSelectionOf(models: EnvironmentModels, agentModel: string | undefined): {provider: string; model: string; reasoningEffort?: string} {
  if (models.defaultModel) return {...models.defaultModel};
  return agentModel ? {provider: 'deepseek-official', model: agentModel} : {...models.baseModel};
}

export interface AgentModelSpec {
  provider: string;
  name: string;
  reasoningEffort?: string | undefined;
}

export interface RunModelOverride {
  provider: string;
  model: string;
  reasoningEffort?: string | undefined;
}

function normalizeProvider(provider: string): string {
  return provider === 'deepseek' ? 'deepseek-official' : provider;
}

/**
 * Resolve the effective model selection across Run override, AgentSpec.model,
 * and Environment defaults (preserving native default precedence for legacy deepseek presets).
 */
export function resolveModelSelection(
  models: EnvironmentModels,
  agentModel: AgentModelSpec | undefined,
  runOverride?: RunModelOverride,
): { provider: string; model: string; reasoningEffort?: string } {
  if (runOverride) {
    return {
      provider: normalizeProvider(runOverride.provider),
      model: runOverride.model,
      ...(runOverride.reasoningEffort ? { reasoningEffort: runOverride.reasoningEffort } : {}),
    };
  }
  if (agentModel && (agentModel.provider !== 'deepseek' || !models.defaultModel)) {
    return {
      provider: normalizeProvider(agentModel.provider),
      model: agentModel.name,
      ...(agentModel.reasoningEffort ? { reasoningEffort: agentModel.reasoningEffort } : {}),
    };
  }
  return defaultSelectionOf(models, agentModel?.name);
}

/** Read the model sections an EnvironmentDO returned across the RPC boundary. */
export async function readModelSections(response: Response): Promise<EnvironmentModels> {
  if (!response.ok) throw new Error('Environment model settings are unavailable');
  return await response.json() as EnvironmentModels;
}
