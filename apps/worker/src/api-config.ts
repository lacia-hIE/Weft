import { z } from 'zod';
import type { Env } from './index.ts';
import { controlFor, controlScope } from '../../../packages/control-plane/src/object.ts';
import { id as resourceIdSchema, type TenantState } from '../../../packages/control-plane/src/contracts.ts';
import { pluginCatalog } from '../../../packages/plugin-runtime/src/catalog.ts';
import {
  LOOP_NAMESPACE,
  MODEL_NAMESPACE,
  PERMISSION_NAMESPACE,
  PI_AI_NAMESPACE,
  WORKSPACE_RUNTIME_NAMESPACE,
} from '../../../packages/control-plane/src/native-settings.ts';
import { MCP_NAMESPACE } from '../../../packages/native-mcp/src/index.ts';
import { GIT_NAMESPACE, GIT_PLUGIN_JSON_SCHEMA, validateGitConfig } from '../../../packages/native-git/src/index.ts';
import { DCR_BRIDGE_NAMESPACE, DCR_BRIDGE_PLUGIN_JSON_SCHEMA } from '../../../packages/runtime-protocol/src/dcr-bridge-schema.ts';
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';
import {
  hasScope,
  requireScope,
  type ApiAuthContext,
} from '../../../packages/api-auth/src/index.ts';
import { readJson } from './http.ts';
import upstream from '../../../upstream.lock.json';

const API_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function apiJson(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: extraHeaders ? { ...API_HEADERS, ...extraHeaders } : API_HEADERS,
  });
}

function apiError(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return apiJson({ error: { code, message } }, status, extraHeaders);
}

function mapRemoteError(error: unknown): Response {
  const remote = remoteErrorOf(error);
  if (remote) {
    const status = remote.code === 'settings/conflict' ? 409 : 400;
    const code = remote.code === 'settings/conflict'
      ? 'CONFIG_CONFLICT'
      : remote.code === 'credential/rejected'
        ? 'CREDENTIAL_REJECTED'
        : 'CONFIG_REJECTED';
    return apiError(status, code, remote.message);
  }
  const message = error instanceof Error ? error.message : 'Configuration operation failed';
  return apiError(400, 'CONFIG_REJECTED', message);
}

const namespaceIdSchema = z.string().regex(/^[a-zA-Z0-9_.:/@-]{1,160}$/);
const credentialRefParamSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);

const enableClientPluginBodySchema = z.object({
  revision: z.uuid(),
  enabled: z.boolean(),
}).strict();

const namespacePatchBodySchema = z.object({
  patch: z.record(z.string(), z.unknown()),
  expectedRevision: z.number().int().nonnegative().optional(),
}).strict();

const namespaceReplaceBodySchema = z.object({
  section: z.record(z.string(), z.unknown()),
  expectedRevision: z.number().int().nonnegative().optional(),
}).strict();

const updateModelsBodySchema = z.object({
  default: z.object({
    provider: z.string().trim().min(1).max(128),
    model: z.string().trim().min(1).max(128),
    reasoningEffort: z.string().trim().min(1).max(64).optional(),
  }).strict().optional(),
  deepseek: z.record(z.string(), z.unknown()).optional(),
  providers: z.record(z.string(), z.unknown()).optional(),
}).strict();

const setMcpServersBodySchema = z.object({
  servers: z.array(z.object({
    name: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
    url: z.string().url().max(2048),
    headers: z.record(z.string().min(1).max(128), z.string().max(4096)).default({}),
    toolCallTimeoutMs: z.number().int().min(1000).max(600_000).default(60_000),
    enabled: z.boolean().default(true),
  }).strict()).max(32),
}).strict();

const updateRuntimeBodySchema = z.object({
  shell: z.enum(['auto', 'worker', 'container']).optional(),
  containerInstance: z.enum(['basic', 'standard-1', 'standard-2']).optional(),
  maxParallelToolCalls: z.number().int().min(1).max(64).optional(),
  defaultPermissionPreset: z.string().trim().min(1).max(80).optional(),
  pluginEnablement: z.record(z.string().min(1).max(128), z.boolean()).optional(),
}).strict();

const setCredentialBodySchema = z.object({
  value: z.string().min(1).max(16_384),
}).strict();

const BUILTIN_CONFIG_SCHEMAS: Record<string, {
  namespace: string;
  title: string;
  description: string;
  schema: Record<string, unknown>;
}> = {
  [GIT_NAMESPACE]: {
    namespace: GIT_NAMESPACE,
    title: 'Git Permissions',
    description: 'Scoped HTTPS Git authorization rules with host-side write-only credentials.',
    schema: GIT_PLUGIN_JSON_SCHEMA as unknown as Record<string, unknown>,
  },
  [DCR_BRIDGE_NAMESPACE]: {
    namespace: DCR_BRIDGE_NAMESPACE,
    title: 'DCR External Bridge',
    description: 'Per-environment opt-in encrypted async Bridge for Dynamic Context Runtime (DCR v0.7).',
    schema: DCR_BRIDGE_PLUGIN_JSON_SCHEMA as unknown as Record<string, unknown>,
  },
  [WORKSPACE_RUNTIME_NAMESPACE]: {
    namespace: WORKSPACE_RUNTIME_NAMESPACE,
    title: 'Workspace Runtime',
    description: 'Choose whether shell commands run in Worker shell, Linux container, or auto.',
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://weft.local/schemas/workspace-runtime.json',
      title: 'Workspace Runtime',
      type: 'object',
      additionalProperties: false,
      properties: {
        shell: { type: 'string', enum: ['auto', 'worker', 'container'], default: 'auto' },
        containerInstance: { type: 'string', enum: ['basic', 'standard-1', 'standard-2'], default: 'basic' },
      },
    },
  },
  [MCP_NAMESPACE]: {
    namespace: MCP_NAMESPACE,
    title: 'Remote MCP Servers',
    description: 'Remote Streamable HTTP MCP servers with write-only secret headers.',
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://weft.local/schemas/mcp-servers.json',
      title: 'Remote MCP Servers',
      type: 'object',
      additionalProperties: false,
      properties: {
        servers: {
          type: 'array',
          maxItems: 32,
          default: [],
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'url'],
            properties: {
              name: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$' },
              url: { type: 'string', format: 'uri', maxLength: 2048 },
              headers: { type: 'object', additionalProperties: { type: 'string', writeOnly: true } },
              toolCallTimeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, default: 60000 },
              enabled: { type: 'boolean', default: true },
            },
          },
        },
      },
    },
  },
};

async function handlePluginsEndpoints(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
  pathname: string,
): Promise<Response | undefined> {
  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const environment = controlFor(env, envScope);

  if (pathname === '/api/v1/plugins') {
    if (request.method !== 'GET') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
    }
    if (!hasScope(auth, 'agents:read') && !hasScope(auth, 'config:read')) {
      requireScope(auth, 'agents:read');
    }
    const state = (await environment.state(envScope)) as unknown as TenantState;
    return apiJson({
      upstream: upstream.commit,
      plugins: pluginCatalog,
      clientPlugins: state.clientPlugins,
      builtinConfigPlugins: Object.values(BUILTIN_CONFIG_SCHEMAS),
    });
  }

  if (pathname === '/api/v1/plugins/client') {
    if (request.method === 'GET') {
      if (!hasScope(auth, 'agents:read') && !hasScope(auth, 'config:read')) {
        requireScope(auth, 'agents:read');
      }
      const state = (await environment.state(envScope)) as unknown as TenantState;
      return apiJson({ clientPlugins: state.clientPlugins });
    }
    if (request.method === 'POST') {
      requireScope(auth, 'agents:write');
      const raw = await readJson(request, 150_000);
      const res = await environment.publishClient(envScope, raw);
      const payload = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!res.ok) {
        return apiError(res.status, 'INVALID_CLIENT_PLUGIN', String(payload.error ?? 'Failed to publish client plugin'));
      }
      return apiJson({ clientPlugin: payload }, 201);
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, POST' });
  }

  const enableMatch = /^\/api\/v1\/plugins\/client\/([^/]+)\/enable$/.exec(pathname);
  if (enableMatch) {
    if (request.method !== 'POST') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'POST' });
    }
    requireScope(auth, 'agents:write');
    const pluginId = enableMatch[1]!;
    if (!resourceIdSchema.safeParse(pluginId).success) {
      return apiError(400, 'INVALID_REQUEST', 'Invalid client plugin id');
    }
    const raw = await readJson(request, 8192);
    const parsed = enableClientPluginBodySchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(400, 'INVALID_REQUEST', 'Expected { revision, enabled }');
    }
    const res = await environment.enableClient(envScope, pluginId, parsed.data.revision, parsed.data.enabled);
    const payload = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok) {
      return apiError(res.status, 'CLIENT_PLUGIN_ERROR', String(payload.error ?? 'Failed to update client plugin'));
    }
    return apiJson({ clientPlugin: payload });
  }

  return undefined;
}

export async function handleConfigApiRequest(
  request: Request,
  env: Env,
  auth: ApiAuthContext,
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname;

  if (pathname === '/api/v1/plugins' || pathname.startsWith('/api/v1/plugins/')) {
    return handlePluginsEndpoints(request, env, auth, pathname);
  }

  if (pathname !== '/api/v1/config' && !pathname.startsWith('/api/v1/config/')) {
    return undefined;
  }

  const envScope = controlScope(auth.tenantId, auth.environmentId);
  const environment = controlFor(env, envScope);

  if (pathname === '/api/v1/config') {
    if (request.method !== 'GET') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
    }
    requireScope(auth, 'config:read');
    const res = await environment.runtimeConfigDescribe(envScope);
    return apiJson(await res.json(), res.status);
  }

  const nsMatch = /^\/api\/v1\/config\/namespaces\/([^/]+)$/.exec(pathname);
  if (nsMatch) {
    const ns = decodeURIComponent(nsMatch[1]!);
    if (!namespaceIdSchema.safeParse(ns).success) {
      return apiError(400, 'INVALID_REQUEST', 'Invalid settings namespace id');
    }
    if (request.method === 'GET') {
      requireScope(auth, 'config:read');
      const res = await environment.runtimeConfigDescribe(envScope);
      const data = (await res.json()) as { namespaces: Array<{ ns: string }> };
      const found = data.namespaces.find(item => item.ns === ns);
      if (!found) {
        return apiError(404, 'NAMESPACE_NOT_FOUND', `Settings namespace "${ns}" not found`);
      }
      return apiJson({ namespace: found });
    }
    if (request.method === 'PATCH') {
      requireScope(auth, 'config:write');
      const raw = await readJson(request, 65_536);
      const parsed = namespacePatchBodySchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Expected { patch, expectedRevision? }');
      }
      try {
        const res = await environment.nativeSettingsRequest(envScope, 'settings/update', {
          ns,
          patch: parsed.data.patch,
          ...(parsed.data.expectedRevision !== undefined ? { expectedRevision: parsed.data.expectedRevision } : {}),
        });
        const body = (await res.json()) as { value: unknown };
        return apiJson({ namespace: body.value });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    if (request.method === 'PUT') {
      requireScope(auth, 'config:write');
      const raw = await readJson(request, 65_536);
      const parsed = namespaceReplaceBodySchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Expected { section, expectedRevision? }');
      }
      try {
        const res = await environment.nativeSettingsRequest(envScope, 'settings/replace', {
          ns,
          section: parsed.data.section,
          ...(parsed.data.expectedRevision !== undefined ? { expectedRevision: parsed.data.expectedRevision } : {}),
        });
        const body = (await res.json()) as { value: unknown };
        return apiJson({ namespace: body.value });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, PATCH, PUT' });
  }

  if (pathname === '/api/v1/config/models') {
    if (request.method === 'GET') {
      requireScope(auth, 'config:read');
      const res = await environment.runtimeConfigDescribe(envScope);
      const data = (await res.json()) as { models: unknown; revision: number };
      return apiJson({ models: data.models, revision: data.revision });
    }
    if (request.method === 'PATCH') {
      requireScope(auth, 'config:write');
      const raw = await readJson(request, 65_536);
      const parsed = updateModelsBodySchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid models update');
      }
      try {
        if (parsed.data.deepseek) {
          await environment.nativeSettingsRequest(envScope, 'settings/update', {
            ns: MODEL_NAMESPACE,
            patch: parsed.data.deepseek,
          });
        }
        if (parsed.data.providers) {
          await environment.nativeSettingsRequest(envScope, 'settings/update', {
            ns: PI_AI_NAMESPACE,
            patch: { providers: parsed.data.providers },
          });
        }
        if (parsed.data.default) {
          const saveRes = await environment.runtimeSaveDefaultModel(envScope, {
            provider: parsed.data.default.provider === 'deepseek' ? 'deepseek-official' : parsed.data.default.provider,
            model: parsed.data.default.model,
            ...(parsed.data.default.reasoningEffort ? { reasoningEffort: parsed.data.default.reasoningEffort } : {}),
          });
          if (!saveRes.ok) {
            const err = (await saveRes.json().catch(() => ({}))) as { error?: string };
            return apiError(400, 'CONFIG_REJECTED', err.error ?? 'Failed to save default model');
          }
        }
        const refreshed = (await (await environment.runtimeConfigDescribe(envScope)).json()) as { models: unknown; revision: number };
        return apiJson({ models: refreshed.models, revision: refreshed.revision });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, PATCH' });
  }

  if (pathname === '/api/v1/config/schemas') {
    if (request.method !== 'GET') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
    }
    requireScope(auth, 'config:read');
    return apiJson({ schemas: Object.values(BUILTIN_CONFIG_SCHEMAS) });
  }

  const schemaMatch = /^\/api\/v1\/config\/schemas\/([^/]+)$/.exec(pathname);
  if (schemaMatch) {
    if (request.method !== 'GET') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
    }
    requireScope(auth, 'config:read');
    const ns = decodeURIComponent(schemaMatch[1]!);
    const entry = BUILTIN_CONFIG_SCHEMAS[ns];
    if (!entry) {
      return apiError(404, 'SCHEMA_NOT_FOUND', `JSON Schema for namespace "${ns}" not found`);
    }
    return apiJson(entry);
  }

  if (pathname === '/api/v1/config/git') {
    if (request.method === 'GET') {
      requireScope(auth, 'config:read');
      const data = (await (await environment.runtimeConfigDescribe(envScope)).json()) as { git: unknown; revision: number };
      return apiJson({ git: data.git, revision: data.revision, schema: GIT_PLUGIN_JSON_SCHEMA });
    }
    if (request.method === 'PUT') {
      requireScope(auth, 'config:write');
      const raw = await readJson(request, 65_536);
      try {
        const validated = validateGitConfig(raw);
        await environment.nativeSettingsRequest(envScope, 'settings/replace', {
          ns: GIT_NAMESPACE,
          section: validated as unknown as Record<string, unknown>,
        });
        const data = (await (await environment.runtimeConfigDescribe(envScope)).json()) as { git: unknown; revision: number };
        return apiJson({ git: data.git, revision: data.revision });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, PUT' });
  }

  if (pathname === '/api/v1/config/mcp-servers') {
    if (request.method === 'GET') {
      requireScope(auth, 'config:read');
      const data = (await (await environment.runtimeConfigDescribe(envScope)).json()) as { mcpServers: unknown; revision: number };
      return apiJson({ servers: data.mcpServers, revision: data.revision });
    }
    if (request.method === 'PUT') {
      requireScope(auth, 'config:write');
      const raw = await readJson(request, 65_536);
      const parsed = setMcpServersBodySchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Expected { servers: [...] }');
      }
      try {
        await environment.nativeSettingsRequest(envScope, 'settings/replace', {
          ns: MCP_NAMESPACE,
          section: { servers: parsed.data.servers },
        });
        const data = (await (await environment.runtimeConfigDescribe(envScope)).json()) as { mcpServers: unknown; revision: number };
        return apiJson({ servers: data.mcpServers, revision: data.revision });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, PUT' });
  }

  if (pathname === '/api/v1/config/runtime') {
    if (request.method === 'GET') {
      requireScope(auth, 'config:read');
      const data = (await (await environment.runtimeConfigDescribe(envScope)).json()) as {
        workspaceRuntime: unknown;
        permissions: unknown;
        loop: unknown;
        subagents: unknown;
        profileEnablement: unknown;
        revision: number;
      };
      return apiJson({
        workspaceRuntime: data.workspaceRuntime,
        permissions: data.permissions,
        loop: data.loop,
        subagents: data.subagents,
        profileEnablement: data.profileEnablement,
        revision: data.revision,
      });
    }
    if (request.method === 'PATCH') {
      requireScope(auth, 'config:write');
      const raw = await readJson(request, 32_768);
      const parsed = updateRuntimeBodySchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', parsed.error.issues[0]?.message ?? 'Invalid runtime policy update');
      }
      try {
        if (parsed.data.shell !== undefined || parsed.data.containerInstance !== undefined) {
          await environment.nativeSettingsRequest(envScope, 'settings/update', {
            ns: WORKSPACE_RUNTIME_NAMESPACE,
            patch: {
              ...(parsed.data.shell !== undefined ? { shell: parsed.data.shell } : {}),
              ...(parsed.data.containerInstance !== undefined ? { containerInstance: parsed.data.containerInstance } : {}),
            },
          });
        }
        if (parsed.data.maxParallelToolCalls !== undefined) {
          await environment.nativeSettingsRequest(envScope, 'settings/update', {
            ns: LOOP_NAMESPACE,
            patch: { maxParallelToolCalls: parsed.data.maxParallelToolCalls },
          });
        }
        if (parsed.data.defaultPermissionPreset !== undefined) {
          await environment.nativeSettingsRequest(envScope, 'settings/update', {
            ns: PERMISSION_NAMESPACE,
            patch: { defaultPreset: parsed.data.defaultPermissionPreset },
          });
        }
        if (parsed.data.pluginEnablement) {
          for (const [pluginId, enabled] of Object.entries(parsed.data.pluginEnablement)) {
            const toggleRes = await environment.runtimeSetProfilePluginEnabled(envScope, pluginId, enabled);
            if (!toggleRes.ok) {
              const err = (await toggleRes.json().catch(() => ({}))) as { error?: string };
              return apiError(400, 'CONFIG_REJECTED', err.error ?? `Cannot toggle plugin "${pluginId}"`);
            }
          }
        }
        const data = (await (await environment.runtimeConfigDescribe(envScope)).json()) as {
          workspaceRuntime: unknown;
          permissions: unknown;
          loop: unknown;
          subagents: unknown;
          profileEnablement: unknown;
          revision: number;
        };
        return apiJson({
          workspaceRuntime: data.workspaceRuntime,
          permissions: data.permissions,
          loop: data.loop,
          subagents: data.subagents,
          profileEnablement: data.profileEnablement,
          revision: data.revision,
        });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET, PATCH' });
  }

  if (pathname === '/api/v1/config/credentials') {
    if (request.method !== 'GET') {
      return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'GET' });
    }
    requireScope(auth, 'config:read');
    const refsQuery = new URL(request.url).searchParams.get('refs');
    if (refsQuery) {
      const refs = refsQuery.split(',').map(s => s.trim()).filter(Boolean);
      if (refs.length === 0 || refs.length > 64 || refs.some(r => !credentialRefParamSchema.safeParse(r).success)) {
        return apiError(400, 'INVALID_REQUEST', 'Invalid refs query parameter');
      }
      try {
        const res = await environment.nativeSettingsRequest(envScope, 'credentials/describe', { refs });
        const body = (await res.json()) as { value: Record<string, { configured: boolean; source?: string; writable: boolean }> };
        return apiJson({
          credentials: Object.entries(body.value).map(([ref, status]) => ({
            ref,
            configured: status.configured,
            ...(status.source ? { source: status.source } : {}),
            writable: status.writable,
          })),
        });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    const refs = await environment.runtimeCredentialRefs(envScope);
    return apiJson({
      credentials: refs.map(ref => ({ ref, configured: true, source: 'environment', writable: true })),
    });
  }

  const credMatch = /^\/api\/v1\/config\/credentials\/([^/]+)$/.exec(pathname);
  if (credMatch) {
    const ref = decodeURIComponent(credMatch[1]!);
    if (!credentialRefParamSchema.safeParse(ref).success) {
      return apiError(400, 'INVALID_REQUEST', 'Invalid credential reference');
    }
    if (request.method === 'PUT') {
      requireScope(auth, 'config:write');
      const raw = await readJson(request, 20_480);
      const parsed = setCredentialBodySchema.safeParse(raw);
      if (!parsed.success) {
        return apiError(400, 'INVALID_REQUEST', 'Expected { value: string } (non-empty, max 16 KiB)');
      }
      try {
        await environment.nativeSettingsRequest(envScope, 'credentials/set', { ref, value: parsed.data.value });
        return apiJson({ ref, configured: true, source: 'environment' });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    if (request.method === 'DELETE') {
      requireScope(auth, 'config:write');
      try {
        await environment.nativeSettingsRequest(envScope, 'credentials/unset', { ref });
        return apiJson({ ref, configured: false });
      } catch (error) {
        return mapRemoteError(error);
      }
    }
    return apiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed', { allow: 'PUT, DELETE' });
  }

  return undefined;
}
