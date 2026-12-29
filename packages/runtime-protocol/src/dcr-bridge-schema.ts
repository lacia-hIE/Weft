import z from '@deepseek-ai/schemastery';
import type { DcrBridgeStoredConfig } from './dcr-bridge.ts';
import { assertValidCallbackUrl } from './outbox.ts';

/** Built-in Weft plugin settings namespace for DCR External Bridge integration. */
export const DCR_BRIDGE_NAMESPACE = 'dcr-bridge';

const ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
const WEBHOOK_PATH_RE = /^\/hooks\/bridges\/[a-zA-Z0-9_.:-]{1,128}$/;

export interface DcrBridgePluginSection {
  enabled: boolean;
  bridgeId: string;
  dcrOrigin: string;
  webhookPath: string;
  currentKid: string;
  currentSecret: string;
  previousKid: string;
  previousSecret: string;
  encryptPayload: boolean;
  defaultAgentId: string;
  defaultSandboxId: string;
  progressIntervalMs: number;
  maxSkewSec: number;
}

/**
 * Schemastery configuration schema registered in NativeSettings (autoGenerate: true).
 * Weft's native Web UI automatically renders a visual form with masked write-only secret inputs.
 */
export const DcrBridgePluginConfigSchema = z.object({
  enabled: z.boolean().default(false).volatile()
    .description('Enable per-environment DCR External Bridge ingress and async callbacks (disabled by default).'),
  bridgeId: z.string().default('').volatile()
    .description('DCR External Bridge ID (e.g. br_...).'),
  dcrOrigin: z.string().default('').volatile()
    .description('Public HTTPS origin of your DCR instance (e.g. https://dcr.luxuncang.com).'),
  webhookPath: z.string().default('').volatile()
    .description('Optional DCR callback path (defaults to /hooks/bridges/<bridgeId> when empty).'),
  currentKid: z.string().default('').volatile()
    .description('Active HMAC-SHA256 / AES-256-GCM key ID (kid) issued by DCR.'),
  currentSecret: z.string().role('secret').default('').volatile()
    .description('Write-only shared Bridge secret; stored host-side and never echoed back.'),
  previousKid: z.string().default('').volatile()
    .description('Optional previous key ID accepted during zero-downtime key rotation.'),
  previousSecret: z.string().role('secret').default('').volatile()
    .description('Optional write-only previous Bridge secret during key rotation.'),
  encryptPayload: z.boolean().default(true).volatile()
    .description('Require bidirectional AES-256-GCM payload encryption.'),
  defaultAgentId: z.string().default('').volatile()
    .description('Optional default agent/preset ID for DCR Bridge-triggered runs.'),
  defaultSandboxId: z.string().default('').volatile()
    .description('Optional default sandbox/workspace ID for DCR Bridge-triggered runs.'),
  progressIntervalMs: z.number().min(500).max(60_000).default(2_500).volatile()
    .description('Throttle interval in milliseconds for invocation.progress callbacks (500–60000).'),
  maxSkewSec: z.number().min(30).max(900).default(300).volatile()
    .description('Maximum allowed DCR-Timestamp clock skew in seconds (30–900).'),
});

/** Standard JSON Schema (Draft 2020-12) exposed via /api/v1/config/schemas. */
export const DCR_BRIDGE_PLUGIN_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://weft.local/schemas/dcr-bridge.json',
  title: 'DCR External Bridge',
  description: 'Per-environment opt-in bidirectional encrypted async Bridge for Dynamic Context Runtime (DCR v0.7).',
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: { type: 'boolean', default: false },
    bridgeId: { type: 'string', maxLength: 128, default: '' },
    dcrOrigin: { type: 'string', maxLength: 512, default: '' },
    webhookPath: { type: 'string', maxLength: 200, default: '' },
    currentKid: { type: 'string', maxLength: 128, default: '' },
    currentSecret: { type: 'string', maxLength: 512, writeOnly: true, default: '' },
    previousKid: { type: 'string', maxLength: 128, default: '' },
    previousSecret: { type: 'string', maxLength: 512, writeOnly: true, default: '' },
    encryptPayload: { type: 'boolean', default: true },
    defaultAgentId: { type: 'string', maxLength: 128, default: '' },
    defaultSandboxId: { type: 'string', maxLength: 128, default: '' },
    progressIntervalMs: { type: 'integer', minimum: 500, maximum: 60000, default: 2500 },
    maxSkewSec: { type: 'integer', minimum: 30, maximum: 900, default: 300 },
  },
} as const;

export function validateDcrBridgePluginConfig(raw: Record<string, unknown>): void {
  const enabled = raw.enabled === true;
  const bridgeId = typeof raw.bridgeId === 'string' ? raw.bridgeId.trim() : '';
  const dcrOrigin = typeof raw.dcrOrigin === 'string' ? raw.dcrOrigin.trim() : '';
  const webhookPath = typeof raw.webhookPath === 'string' ? raw.webhookPath.trim() : '';
  const currentKid = typeof raw.currentKid === 'string' ? raw.currentKid.trim() : '';
  const currentSecret = typeof raw.currentSecret === 'string' ? raw.currentSecret : '';
  const previousKid = typeof raw.previousKid === 'string' ? raw.previousKid.trim() : '';
  const defaultAgentId = typeof raw.defaultAgentId === 'string' ? raw.defaultAgentId.trim() : '';
  const defaultSandboxId = typeof raw.defaultSandboxId === 'string' ? raw.defaultSandboxId.trim() : '';

  if (bridgeId && !ID_RE.test(bridgeId)) throw new Error('Invalid DCR Bridge ID');
  if (dcrOrigin) assertValidCallbackUrl(dcrOrigin);
  if (webhookPath && !WEBHOOK_PATH_RE.test(webhookPath)) {
    throw new Error('webhookPath must match /hooks/bridges/<bridgeId>');
  }
  if (currentKid && !ID_RE.test(currentKid)) throw new Error('Invalid currentKid');
  if (previousKid && !ID_RE.test(previousKid)) throw new Error('Invalid previousKid');
  if (defaultAgentId && !ID_RE.test(defaultAgentId)) throw new Error('Invalid defaultAgentId');
  if (defaultSandboxId && !ID_RE.test(defaultSandboxId)) throw new Error('Invalid defaultSandboxId');

  if (enabled) {
    if (!bridgeId) throw new Error('bridgeId is required when DCR Bridge is enabled');
    if (!dcrOrigin) throw new Error('dcrOrigin is required when DCR Bridge is enabled');
    if (!currentKid) throw new Error('currentKid is required when DCR Bridge is enabled');
    if (!currentSecret || currentSecret.length < 8) {
      throw new Error('currentSecret (min 8 chars) is required when DCR Bridge is enabled');
    }
  }
}

export function storedConfigFromPluginSection(
  raw: Record<string, unknown>,
  updatedAt = new Date().toISOString(),
): DcrBridgeStoredConfig | null {
  const bridgeId = typeof raw.bridgeId === 'string' ? raw.bridgeId.trim() : '';
  const dcrOriginRaw = typeof raw.dcrOrigin === 'string' ? raw.dcrOrigin.trim() : '';
  const currentKid = typeof raw.currentKid === 'string' ? raw.currentKid.trim() : '';
  const currentSecret = typeof raw.currentSecret === 'string' ? raw.currentSecret : '';
  if (!bridgeId || !dcrOriginRaw || !currentKid) return null;
  let origin = dcrOriginRaw;
  try {
    origin = assertValidCallbackUrl(dcrOriginRaw).origin;
  } catch {
    return null;
  }
  const webhookPathRaw = typeof raw.webhookPath === 'string' ? raw.webhookPath.trim() : '';
  const previousKidRaw = typeof raw.previousKid === 'string' ? raw.previousKid.trim() : '';
  const previousSecretRaw = typeof raw.previousSecret === 'string' ? raw.previousSecret : '';
  const defaultAgentRaw = typeof raw.defaultAgentId === 'string' ? raw.defaultAgentId.trim() : '';
  const defaultSandboxRaw = typeof raw.defaultSandboxId === 'string' ? raw.defaultSandboxId.trim() : '';
  const progressMs = typeof raw.progressIntervalMs === 'number' && Number.isFinite(raw.progressIntervalMs)
    ? Math.min(Math.max(Math.trunc(raw.progressIntervalMs), 500), 60_000)
    : 2_500;
  const maxSkewSec = typeof raw.maxSkewSec === 'number' && Number.isFinite(raw.maxSkewSec)
    ? Math.min(Math.max(Math.trunc(raw.maxSkewSec), 30), 900)
    : 300;
  return {
    enabled: raw.enabled === true,
    bridgeId,
    dcrOrigin: origin,
    webhookPath: webhookPathRaw || `/hooks/bridges/${bridgeId}`,
    currentKid,
    currentSecret,
    previousKid: previousKidRaw || null,
    previousSecret: previousKidRaw && previousSecretRaw ? previousSecretRaw : null,
    encryptPayload: raw.encryptPayload !== false,
    defaultAgentId: defaultAgentRaw || null,
    defaultSandboxId: defaultSandboxRaw || null,
    progressIntervalMs: progressMs,
    maxSkewSec,
    updatedAt,
  };
}

export function pluginSectionFromStoredConfig(stored: DcrBridgeStoredConfig): DcrBridgePluginSection {
  return {
    enabled: stored.enabled,
    bridgeId: stored.bridgeId,
    dcrOrigin: stored.dcrOrigin,
    webhookPath: stored.webhookPath,
    currentKid: stored.currentKid,
    currentSecret: stored.currentSecret,
    previousKid: stored.previousKid ?? '',
    previousSecret: stored.previousSecret ?? '',
    encryptPayload: stored.encryptPayload,
    defaultAgentId: stored.defaultAgentId ?? '',
    defaultSandboxId: stored.defaultSandboxId ?? '',
    progressIntervalMs: stored.progressIntervalMs,
    maxSkewSec: stored.maxSkewSec,
  };
}
