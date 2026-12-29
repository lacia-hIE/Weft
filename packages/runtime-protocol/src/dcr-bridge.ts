import { assertValidCallbackUrl } from './outbox.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const MAX_DCR_BRIDGE_ATTEMPTS = 5;

export interface DcrBridgeKeySlot {
  kid: string;
  secret: string;
}

export interface DcrBridgeEncryptedEnvelope {
  alg: 'A256GCM';
  kid: string;
  iv: string;
  ciphertext: string;
}

export interface DcrBridgeStoredConfig {
  enabled: boolean;
  bridgeId: string;
  dcrOrigin: string;
  webhookPath: string;
  currentKid: string;
  currentSecret: string;
  previousKid: string | null;
  previousSecret: string | null;
  encryptPayload: boolean;
  defaultAgentId: string | null;
  defaultSandboxId: string | null;
  progressIntervalMs: number;
  maxSkewSec: number;
  updatedAt: string;
}

export interface DcrBridgePublicConfig {
  enabled: boolean;
  bridgeId: string;
  dcrOrigin: string;
  webhookPath: string;
  currentKid: string;
  previousKid: string | null;
  secretConfigured: boolean;
  previousSecretConfigured: boolean;
  encryptPayload: boolean;
  defaultAgentId: string | null;
  defaultSandboxId: string | null;
  progressIntervalMs: number;
  maxSkewSec: number;
  updatedAt: string;
}

export interface DcrBridgeRunCallback {
  callbackUrl: string;
  bridgeId: string;
  kid: string;
  secret: string;
  encryptPayload: boolean;
  invocationId: string;
  correlationId: string;
  progressIntervalMs: number;
}

export function redactDcrBridgeConfig(stored: DcrBridgeStoredConfig): DcrBridgePublicConfig {
  return {
    enabled: stored.enabled,
    bridgeId: stored.bridgeId,
    dcrOrigin: stored.dcrOrigin,
    webhookPath: stored.webhookPath,
    currentKid: stored.currentKid,
    previousKid: stored.previousKid,
    secretConfigured: stored.currentSecret.length > 0,
    previousSecretConfigured: Boolean(stored.previousSecret && stored.previousSecret.length > 0),
    encryptPayload: stored.encryptPayload,
    defaultAgentId: stored.defaultAgentId,
    defaultSandboxId: stored.defaultSandboxId,
    progressIntervalMs: stored.progressIntervalMs,
    maxSkewSec: stored.maxSkewSec,
    updatedAt: stored.updatedAt,
  };
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function computeHmacHex(secret: string, message: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, toArrayBuffer(message));
  return toHex(new Uint8Array(mac));
}

async function deriveAesKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  const material = await crypto.subtle.digest(
    'SHA-256',
    toArrayBuffer(encoder.encode('dcr-bridge-enc-v1:' + secret)),
  );
  return crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, usage);
}

function buildSignatureInput(timestamp: string, deliveryId: string, rawBody: Uint8Array | string): Uint8Array {
  const prefix = encoder.encode(`${timestamp}.${deliveryId}.`);
  const bodyBytes = typeof rawBody === 'string' ? encoder.encode(rawBody) : rawBody;
  const combined = new Uint8Array(prefix.byteLength + bodyBytes.byteLength);
  combined.set(prefix, 0);
  combined.set(bodyBytes, prefix.byteLength);
  return combined;
}

function buildAad(bridgeId: string, timestamp: string, deliveryId: string): ArrayBuffer {
  return toArrayBuffer(encoder.encode(JSON.stringify([bridgeId, timestamp, deliveryId])));
}

export async function signDcrBridgeRequest(input: {
  bridgeId: string;
  timestamp: string;
  deliveryId: string;
  kid: string;
  secret: string;
  rawBody: Uint8Array | string;
}): Promise<{ signature: string; headers: Record<string, string> }> {
  const macHex = await computeHmacHex(
    input.secret,
    buildSignatureInput(input.timestamp, input.deliveryId, input.rawBody),
  );
  const signature = 'v1=' + macHex;
  return {
    signature,
    headers: {
      'DCR-Bridge-Id': input.bridgeId,
      'DCR-Timestamp': input.timestamp,
      'Idempotency-Key': input.deliveryId,
      'DCR-Key-Id': input.kid,
      'DCR-Signature': signature,
    },
  };
}

export async function verifyDcrBridgeSignature(input: {
  timestamp: string | null;
  deliveryId: string | null;
  kid: string | null;
  signature: string | null;
  rawBody: Uint8Array | string;
  keys: DcrBridgeKeySlot[];
  nowMs?: number;
  maxSkewSec?: number;
}): Promise<{ ok: true; matchedKid: string } | { ok: false; reason: string }> {
  const { timestamp, deliveryId, kid, signature, rawBody, keys, nowMs = Date.now(), maxSkewSec = 300 } = input;
  if (!timestamp || !/^\d{9,12}$/.test(timestamp)) return { ok: false, reason: 'invalid_timestamp' };
  const tsSec = Number(timestamp);
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - tsSec) > maxSkewSec) return { ok: false, reason: 'timestamp_expired' };
  if (!deliveryId || deliveryId.length > 128) return { ok: false, reason: 'missing_delivery_id' };
  if (!signature || !signature.startsWith('v1=')) return { ok: false, reason: 'invalid_signature_format' };
  const providedBytes = fromHex(signature.slice(3));
  if (!providedBytes || providedBytes.byteLength !== 32) return { ok: false, reason: 'invalid_signature_hex' };

  const candidates = kid ? keys.filter(k => k.kid === kid) : keys;
  if (!candidates.length) return { ok: false, reason: 'unknown_key_id' };

  const msg = buildSignatureInput(timestamp, deliveryId, rawBody);
  for (const candidate of candidates) {
    const expectedHex = await computeHmacHex(candidate.secret, msg);
    const expectedBytes = fromHex(expectedHex)!;
    if (constantTimeEqual(providedBytes, expectedBytes)) {
      return { ok: true, matchedKid: candidate.kid };
    }
  }
  return { ok: false, reason: 'signature_mismatch' };
}

export async function encryptDcrBridgePayload(input: {
  bridgeId: string;
  timestamp: string;
  deliveryId: string;
  kid: string;
  secret: string;
  plaintext: string;
}): Promise<DcrBridgeEncryptedEnvelope> {
  const key = await deriveAesKey(input.secret, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: buildAad(input.bridgeId, input.timestamp, input.deliveryId),
    },
    key,
    toArrayBuffer(encoder.encode(input.plaintext)),
  );
  return {
    alg: 'A256GCM',
    kid: input.kid,
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(new Uint8Array(ciphertext)),
  };
}

export async function decryptDcrBridgePayload(input: {
  bridgeId: string;
  timestamp: string;
  deliveryId: string;
  envelope: DcrBridgeEncryptedEnvelope;
  keys: DcrBridgeKeySlot[];
}): Promise<{ ok: true; plaintext: string } | { ok: false; reason: string }> {
  const { bridgeId, timestamp, deliveryId, envelope, keys } = input;
  if (!envelope || envelope.alg !== 'A256GCM' || typeof envelope.kid !== 'string') {
    return { ok: false, reason: 'invalid_encryption_envelope' };
  }
  const iv = fromBase64Url(envelope.iv);
  const ciphertext = fromBase64Url(envelope.ciphertext);
  if (!iv || iv.byteLength !== 12 || !ciphertext || ciphertext.byteLength < 16) {
    return { ok: false, reason: 'invalid_ciphertext' };
  }
  const candidates = keys.filter(k => k.kid === envelope.kid);
  if (!candidates.length) return { ok: false, reason: 'unknown_decryption_key' };

  const aad = buildAad(bridgeId, timestamp, deliveryId);
  for (const candidate of candidates) {
    try {
      const key = await deriveAesKey(candidate.secret, ['decrypt']);
      const plainBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: aad },
        key,
        toArrayBuffer(ciphertext),
      );
      return { ok: true, plaintext: decoder.decode(new Uint8Array(plainBuf)) };
    } catch {
      // Try next candidate if any.
    }
  }
  return { ok: false, reason: 'decryption_failed' };
}

export function isDcrBridgeEncryptedEnvelope(value: unknown): value is DcrBridgeEncryptedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return obj.alg === 'A256GCM'
    && typeof obj.kid === 'string'
    && typeof obj.iv === 'string'
    && typeof obj.ciphertext === 'string';
}

export async function deliverDcrBridgeEvent(input: {
  callbackUrl: string;
  bridgeId: string;
  kid: string;
  secret: string;
  encryptPayload: boolean;
  deliveryId: string;
  correlationId?: string;
  eventType: string;
  data: Record<string, unknown>;
}): Promise<boolean> {
  try {
    const target = assertValidCallbackUrl(input.callbackUrl);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const plaintext = JSON.stringify({ type: input.eventType, data: input.data });
    const rawBody = input.encryptPayload
      ? JSON.stringify(await encryptDcrBridgePayload({
          bridgeId: input.bridgeId,
          timestamp,
          deliveryId: input.deliveryId,
          kid: input.kid,
          secret: input.secret,
          plaintext,
        }))
      : plaintext;
    const signed = await signDcrBridgeRequest({
      bridgeId: input.bridgeId,
      timestamp,
      deliveryId: input.deliveryId,
      kid: input.kid,
      secret: input.secret,
      rawBody,
    });
    const response = await fetch(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signed.headers,
        ...(input.correlationId ? { 'DCR-Correlation-Id': input.correlationId } : {}),
      },
      body: rawBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel().catch(() => {});
    return response.status >= 200 && response.status < 300;
  } catch {
    return false;
  }
}

type DcrOutboxRow = {
  id: string;
  callback_url: string;
  bridge_id: string;
  kid: string;
  secret: string;
  encrypt_payload: number;
  correlation_id: string;
  event_type: string;
  data_json: string;
  attempts: number;
  next_attempt_at: number;
  created_at: string;
};

/**
 * Durable outbox for DCR Bridge callbacks in SessionDO.
 * Generates a fresh DCR-Timestamp, HMAC-SHA256 signature, and AES-256-GCM IV on every retry attempt.
 */
export class DcrBridgeOutbox {
  constructor(private readonly storage: DurableObjectStorage) {}

  private ensureTable(): void {
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS weft_dcr_bridge_outbox (
        id TEXT PRIMARY KEY,
        callback_url TEXT NOT NULL,
        bridge_id TEXT NOT NULL,
        kid TEXT NOT NULL,
        secret TEXT NOT NULL,
        encrypt_payload INTEGER NOT NULL,
        correlation_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        data_json TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT
    `);
  }

  enqueue(input: {
    deliveryId: string;
    callback: DcrBridgeRunCallback;
    eventType: string;
    data: Record<string, unknown>;
  }): void {
    assertValidCallbackUrl(input.callback.callbackUrl);
    this.ensureTable();
    this.storage.sql.exec(
      'INSERT OR IGNORE INTO weft_dcr_bridge_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
      input.deliveryId,
      input.callback.callbackUrl,
      input.callback.bridgeId,
      input.callback.kid,
      input.callback.secret,
      input.callback.encryptPayload ? 1 : 0,
      input.callback.correlationId,
      input.eventType,
      JSON.stringify(input.data),
      Date.now(),
      new Date().toISOString(),
    );
  }

  nextDueAt(): number | undefined {
    const exists = this.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='weft_dcr_bridge_outbox'")
      .toArray().length > 0;
    if (!exists) return undefined;
    const row = this.storage.sql
      .exec<{ next: number | null }>('SELECT MIN(next_attempt_at) AS next FROM weft_dcr_bridge_outbox')
      .one();
    return row.next ?? undefined;
  }

  async drainDue(nowMs = Date.now()): Promise<number | undefined> {
    const exists = this.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='weft_dcr_bridge_outbox'")
      .toArray().length > 0;
    if (!exists) return undefined;

    const due = this.storage.sql
      .exec<DcrOutboxRow>(
        'SELECT * FROM weft_dcr_bridge_outbox WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT 8',
        nowMs,
      )
      .toArray();

    for (const row of due) {
      const delivered = await deliverDcrBridgeEvent({
        callbackUrl: row.callback_url,
        bridgeId: row.bridge_id,
        kid: row.kid,
        secret: row.secret,
        encryptPayload: row.encrypt_payload === 1,
        deliveryId: row.id,
        correlationId: row.correlation_id,
        eventType: row.event_type,
        data: JSON.parse(row.data_json) as Record<string, unknown>,
      });
      if (delivered || row.attempts + 1 >= MAX_DCR_BRIDGE_ATTEMPTS) {
        this.storage.sql.exec('DELETE FROM weft_dcr_bridge_outbox WHERE id=?', row.id);
      } else {
        const nextAttempts = row.attempts + 1;
        const backoffMs = Math.min(60_000, 1000 * Math.pow(2, nextAttempts));
        this.storage.sql.exec(
          'UPDATE weft_dcr_bridge_outbox SET attempts=?, next_attempt_at=? WHERE id=?',
          nextAttempts,
          Date.now() + backoffMs,
          row.id,
        );
      }
    }
    await this.storage.sync();
    return this.nextDueAt();
  }
}
