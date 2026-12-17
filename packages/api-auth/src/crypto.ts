import { capabilityPayloadSchema, type CapabilityTokenPayload } from './contracts.ts';

const API_KEY_PATTERN = /^weft_sk_([a-f0-9]{16})_([a-f0-9]{48})$/;
const CAPABILITY_PREFIX = 'weft_cap_';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function generateSigningSecret(): string {
  return randomHex(32);
}

export async function generateApiKey(): Promise<{
  keyId: string;
  keyPrefix: string;
  token: string;
  keyHash: string;
}> {
  const keyId = randomHex(8);
  const secret = randomHex(24);
  const keyPrefix = `weft_sk_${keyId}`;
  const token = `${keyPrefix}_${secret}`;
  const keyHash = await sha256Hex(secret);
  return { keyId, keyPrefix, token, keyHash };
}

export function parseApiKeyToken(token: string): { keyId: string; secret: string } | undefined {
  const match = API_KEY_PATTERN.exec(token);
  if (!match) return undefined;
  return { keyId: match[1]!, secret: match[2]! };
}

async function importHmacKey(signingSecret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(signingSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signCapabilityToken(
  payload: CapabilityTokenPayload,
  signingSecret: string,
): Promise<string> {
  const validated = capabilityPayloadSchema.parse(payload);
  const body = toBase64Url(encoder.encode(JSON.stringify(validated)));
  const key = await importHmacKey(signingSecret);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)));
  return `${CAPABILITY_PREFIX}${body}.${toBase64Url(signature)}`;
}

export function decodeCapabilityTokenUnverified(token: string): {
  body: string;
  signature: Uint8Array;
  payload: CapabilityTokenPayload;
} | undefined {
  if (!token.startsWith(CAPABILITY_PREFIX)) return undefined;
  const rest = token.slice(CAPABILITY_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot !== rest.lastIndexOf('.')) return undefined;
  const body = rest.slice(0, dot);
  const sigPart = rest.slice(dot + 1);
  if (!sigPart || body.length > 4096) return undefined;
  const bodyBytes = fromBase64Url(body);
  const signature = fromBase64Url(sigPart);
  if (!bodyBytes || !signature || signature.byteLength !== 32) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decoder.decode(bodyBytes));
  } catch {
    return undefined;
  }
  const parsed = capabilityPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) return undefined;
  return { body, signature, payload: parsed.data };
}

export async function verifyCapabilityToken(
  token: string,
  signingSecret: string,
): Promise<CapabilityTokenPayload | undefined> {
  const decoded = decodeCapabilityTokenUnverified(token);
  if (!decoded) return undefined;
  const key = await importHmacKey(signingSecret);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    decoded.signature.buffer as ArrayBuffer,
    encoder.encode(decoded.body),
  );
  return valid ? decoded.payload : undefined;
}
