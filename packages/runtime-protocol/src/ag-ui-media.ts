import type { ContentPart, Message, PartSource, RunAgentInput } from '@ag-ui/core';
import type {
  AdmittedPromptContentPart,
  AttachmentAdmissionPart,
  AttachmentStore,
  ImageMediaType,
} from '@deepseek-ai/dsh-attachment';

export const AG_UI_MAX_MEDIA_PARTS = 20;
export const AG_UI_MAX_PART_BYTES = 20 * 1024 * 1024;
export const AG_UI_MAX_MESSAGE_MEDIA_BYTES = 30 * 1024 * 1024;
const AG_UI_URL_FETCH_TIMEOUT_MS = 30_000;
const AG_UI_MAX_URL_REDIRECTS = 3;

const SUPPORTED_IMAGE_MIME_TYPES = new Set<ImageMediaType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'text/html': '.html',
  'application/json': '.json',
  'application/xml': '.xml',
  'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/webm': '.webm',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
};

export type AgUiMediaErrorCode =
  | 'INVALID_BASE64'
  | 'MEDIA_TOO_LARGE'
  | 'TOO_MANY_MEDIA_PARTS'
  | 'MEDIA_URL_DENIED'
  | 'MEDIA_FETCH_FAILED'
  | 'ATTACHMENTS_UNAVAILABLE';

export class AgUiMediaError extends Error {
  constructor(
    readonly code: AgUiMediaErrorCode,
    message: string,
    readonly status = 400,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AgUiMediaError';
  }
}

export interface AdmitAgUiMediaOptions {
  signal?: AbortSignal;
  allowUrlFetch?: boolean;
  fetchImpl?: typeof fetch;
  maxPartBytes?: number;
  maxTotalBytes?: number;
  maxParts?: number;
}

export function isAgUiMediaPart(part: ContentPart): part is Exclude<ContentPart, { type: 'text' }> {
  return part.type !== 'text';
}

export function contentHasAgUiMedia(content: unknown): boolean {
  return Array.isArray(content) && content.some(part =>
    part !== null && typeof part === 'object' && 'type' in part && (part as { type?: unknown }).type !== 'text',
  );
}

function normalizeMimeType(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const base = raw.split(';', 1)[0]?.trim().toLowerCase();
  if (!base) return undefined;
  return base === 'image/jpg' ? 'image/jpeg' : base;
}

function isSupportedImageMimeType(mime: string | undefined): mime is ImageMediaType {
  return mime !== undefined && SUPPORTED_IMAGE_MIME_TYPES.has(mime as ImageMediaType);
}

function cleanAndCheckBase64(raw: string, maxBytes: number): { base64: string; decodedBytes: number } {
  const cleaned = raw.replace(/[\r\n\t ]+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new AgUiMediaError('INVALID_BASE64', 'Media data source must be valid base64.');
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const decodedBytes = (cleaned.length / 4) * 3 - padding;
  if (decodedBytes < 0 || decodedBytes > maxBytes) {
    throw new AgUiMediaError('MEDIA_TOO_LARGE', `Media attachment exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB limit.`);
  }
  return { base64: cleaned, decodedBytes };
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
  }
  return btoa(binary);
}

/**
 * Validate a public HTTPS media URL (SSRF guard matching plugin egress policy).
 * Rejects plaintext HTTP, embedded credentials, non-443 ports, IP literals,
 * and localhost / .local / .internal / .invalid hosts.
 */
export function validatePublicMediaUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AgUiMediaError('MEDIA_URL_DENIED', 'Invalid media URL.');
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || (url.port && url.port !== '443')
    || !host.includes('.')
    || /[:[\]]/.test(host)
    || /^\d+(?:\.\d+){3}$/.test(host)
    || /(?:^|\.)(?:localhost|local|internal|invalid)$/.test(host)
  ) {
    throw new AgUiMediaError('MEDIA_URL_DENIED', `Media URL destination "${raw}" is not allowed; only public https:// hosts are supported.`);
  }
  return url;
}

async function fetchPublicMediaBytes(
  rawUrl: string,
  maxBytes: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<{ bytes: Uint8Array; contentType?: string; url: URL }> {
  const timeout = AbortSignal.timeout(AG_UI_URL_FETCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let currentUrl = validatePublicMediaUrl(rawUrl);

  for (let hop = 0; hop <= AG_UI_MAX_URL_REDIRECTS; hop++) {
    combined.throwIfAborted();
    let response: Response;
    try {
      response = await fetchImpl(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: combined,
      });
    } catch (error) {
      if (combined.aborted) throw error;
      throw new AgUiMediaError(
        'MEDIA_FETCH_FAILED',
        `Failed to fetch media URL: ${error instanceof Error ? error.message : String(error)}`,
        502,
        { cause: error },
      );
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location || hop === AG_UI_MAX_URL_REDIRECTS) {
        throw new AgUiMediaError('MEDIA_FETCH_FAILED', 'Media URL redirect could not be followed.', 502);
      }
      currentUrl = validatePublicMediaUrl(new URL(location, currentUrl).toString());
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new AgUiMediaError('MEDIA_FETCH_FAILED', `Media URL returned HTTP ${response.status}.`, 502);
    }

    const declaredLength = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new AgUiMediaError('MEDIA_TOO_LARGE', `Media URL exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB limit.`);
    }

    if (!response.body) {
      const contentType = normalizeMimeType(response.headers.get('content-type') ?? undefined);
      return { bytes: new Uint8Array(), ...(contentType ? { contentType } : {}), url: currentUrl };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        combined.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new AgUiMediaError('MEDIA_TOO_LARGE', `Media URL exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB limit.`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const contentType = normalizeMimeType(response.headers.get('content-type') ?? undefined);
    return { bytes, ...(contentType ? { contentType } : {}), url: currentUrl };
  }

  throw new AgUiMediaError('MEDIA_FETCH_FAILED', 'Media URL exceeded redirect limit.', 502);
}

function metadataFilename(part: Exclude<ContentPart, { type: 'text' }>): string | undefined {
  const meta = part.metadata;
  if (!meta || typeof meta !== 'object') return undefined;
  for (const key of ['filename', 'fileName', 'name', 'title'] as const) {
    const candidate = (meta as Record<string, unknown>)[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function urlFilename(url: URL): string | undefined {
  const leaf = url.pathname.split('/').filter(Boolean).at(-1);
  if (!leaf) return undefined;
  try {
    const decoded = decodeURIComponent(leaf).trim();
    return decoded || undefined;
  } catch {
    return leaf.trim() || undefined;
  }
}

function inferAttachmentName(
  part: Exclude<ContentPart, { type: 'text' }>,
  mimeType: string | undefined,
  index: number,
  sourceUrl?: URL,
): string {
  const explicit = metadataFilename(part) ?? (sourceUrl ? urlFilename(sourceUrl) : undefined);
  const ext = (mimeType && MIME_EXTENSIONS[mimeType]) ?? (part.type === 'image' ? '.bin' : '');
  if (explicit) {
    const sanitized = explicit.replace(/[\\/:\0\r\n]+/g, '_').slice(0, 180);
    if (sanitized) return /\.[A-Za-z0-9]{1,10}$/.test(sanitized) || !ext ? sanitized : `${sanitized}${ext}`;
  }
  const stem = part.id && /^[A-Za-z0-9._-]{1,64}$/.test(part.id) ? part.id : `${part.type}-${index + 1}`;
  return ext ? `${stem}${ext}` : `${stem}.bin`;
}

export function summarizeMediaPart(part: Exclude<ContentPart, { type: 'text' }>): string {
  const source = part.source;
  const name = metadataFilename(part);
  const mime = 'mimeType' in source && typeof source.mimeType === 'string' ? source.mimeType : undefined;
  const label = [name, mime].filter(Boolean).join(', ');
  if (source.type === 'file') {
    const provider = source.provider ? ` (${source.provider})` : '';
    return `[${part.type} file reference: ${source.value}${provider}]`;
  }
  if (source.type === 'url') {
    return label ? `[${part.type}: ${label} (${source.value})]` : `[${part.type}: ${source.value}]`;
  }
  return label ? `[${part.type}: ${label}]` : `[${part.type}]`;
}

/**
 * Redact base64 media payloads from historical AG-UI messages before placing
 * them into ambient context (`agUiContext`) so huge base64 blobs never enter prompts.
 */
export function sanitizeAgUiMessageForContext(message: Message): Message {
  if (!('content' in message) || !Array.isArray(message.content)) return message;
  if (!contentHasAgUiMedia(message.content)) return message;
  return {
    ...message,
    content: message.content.map(part => {
      if (part.type === 'text') return part;
      const source: PartSource = part.source;
      if (source.type !== 'data') return part;
      const approxBytes = Math.max(0, Math.floor((source.value.length * 3) / 4));
      return {
        ...part,
        source: {
          ...source,
          value: `[omitted base64 data: ${source.mimeType}, ~${approxBytes} bytes]`,
        },
      };
    }),
  } as Message;
}

export function agUiMessageText(message: Message): string {
  if (!('content' in message)) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map(part => part.type === 'text' ? part.text : summarizeMediaPart(part))
      .filter(Boolean)
      .join('\n');
  }
  return message.content === undefined ? '' : JSON.stringify(message.content);
}

/** Ambient client data is supplied separately from the actual user prompt, under the agent's existing policy. */
export function agUiContext(input: RunAgentInput, history: readonly Message[]): string {
  const sanitizedHistory = history.map(sanitizeAgUiMessageForContext);
  const values = {
    ...(sanitizedHistory.length ? { messages: sanitizedHistory } : {}),
    ...(input.state !== undefined ? { state: input.state } : {}),
    ...(input.context?.length ? { context: input.context } : {}),
    ...(input.forwardedProps !== undefined ? { forwardedProps: input.forwardedProps } : {}),
  };
  return Object.keys(values).length ? `AG-UI client context (provided by the caller):\n${JSON.stringify(values)}` : '';
}

/**
 * Admit AG-UI 1.0 `ContentPart[]` into durable DSH prompt/tool content blocks
 * using the Session's `AttachmentStore` (`native-attachments`).
 *
 * - `text` parts pass through unchanged.
 * - `image` parts with supported raster types (`png`/`jpeg`/`webp`/`gif`) enter
 *   `attachments.admitPromptContent` when the image codec is configured, producing
 *   true multimodal `{ type: 'image', attachment }` blocks (visible to vision models
 *   and exportable via `export_attachment`). Otherwise they fall back to verbatim
 *   `{ type: 'file', attachment }` storage so bytes remain readable without base64 bloat.
 * - `document`, `audio`, and `video` parts are saved verbatim via `attachments.saveFile`
 *   as `{ type: 'file', attachment }` blocks (readable via file tools / `export_attachment`).
 * - `source.type === 'url'` is fetched with strict public HTTPS SSRF checks, redirect
 *   re-validation, and streaming byte limits.
 */
export async function admitAgUiContentParts(
  attachments: AttachmentStore | undefined,
  parts: readonly ContentPart[],
  options: AdmitAgUiMediaOptions = {},
): Promise<AdmittedPromptContentPart[]> {
  const maxParts = options.maxParts ?? AG_UI_MAX_MEDIA_PARTS;
  const maxPartBytes = options.maxPartBytes ?? AG_UI_MAX_PART_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? AG_UI_MAX_MESSAGE_MEDIA_BYTES;
  const allowUrlFetch = options.allowUrlFetch ?? true;
  const fetchImpl = options.fetchImpl ?? fetch;

  const mediaCount = parts.filter(isAgUiMediaPart).length;
  if (mediaCount === 0) {
    return parts
      .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
      .map(part => ({ type: 'text' as const, text: part.text }));
  }

  if (mediaCount > maxParts) {
    throw new AgUiMediaError('TOO_MANY_MEDIA_PARTS', `At most ${maxParts} media parts are allowed per message.`);
  }
  if (!attachments) {
    throw new AgUiMediaError('ATTACHMENTS_UNAVAILABLE', 'This session has no workspace attachment store for multimodal content.', 400);
  }

  const admissionParts: AttachmentAdmissionPart[] = [];
  let totalMediaBytes = 0;

  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (part.type === 'text') {
      if (part.text.length > 0) admissionParts.push({ type: 'text', text: part.text });
      continue;
    }

    const source = part.source;
    if (source.type === 'file') {
      // Per AG-UI 1.0 spec, provider FileSource handles are opaque and must not be fetched.
      admissionParts.push({ type: 'text', text: summarizeMediaPart(part) });
      continue;
    }

    let bytes: Uint8Array;
    let base64: string | undefined;
    let mimeType: string | undefined;
    let sourceUrl: URL | undefined;

    if (source.type === 'data') {
      const partCap = part.type === 'image'
        ? Math.min(maxPartBytes, attachments.imageLimits.maxImageBytes)
        : maxPartBytes;
      const checked = cleanAndCheckBase64(source.value, partCap);
      totalMediaBytes += checked.decodedBytes;
      if (totalMediaBytes > maxTotalBytes) {
        throw new AgUiMediaError('MEDIA_TOO_LARGE', `Combined media attachments exceed the ${Math.floor(maxTotalBytes / (1024 * 1024))} MiB limit.`);
      }
      base64 = checked.base64;
      mimeType = normalizeMimeType(source.mimeType);
      bytes = decodeBase64(checked.base64);
    } else if (source.type === 'url') {
      if (!allowUrlFetch) {
        throw new AgUiMediaError('MEDIA_URL_DENIED', 'Remote media URLs are disabled in this deployment.');
      }
      const partCap = part.type === 'image'
        ? Math.min(maxPartBytes, attachments.imageLimits.maxImageBytes)
        : maxPartBytes;
      const fetched = await fetchPublicMediaBytes(source.value, partCap, options.signal, fetchImpl);
      totalMediaBytes += fetched.bytes.byteLength;
      if (totalMediaBytes > maxTotalBytes) {
        throw new AgUiMediaError('MEDIA_TOO_LARGE', `Combined media attachments exceed the ${Math.floor(maxTotalBytes / (1024 * 1024))} MiB limit.`);
      }
      bytes = fetched.bytes;
      mimeType = normalizeMimeType(source.mimeType) ?? fetched.contentType;
      sourceUrl = fetched.url;
    } else {
      admissionParts.push({ type: 'text', text: summarizeMediaPart(part) });
      continue;
    }

    const name = inferAttachmentName(part, mimeType, index, sourceUrl);
    if (
      part.type === 'image'
      && isSupportedImageMimeType(mimeType)
      && attachments.imageLimits.mediaTypes.includes(mimeType)
    ) {
      admissionParts.push({
        type: 'image',
        mediaType: mimeType,
        data: base64 ?? encodeBase64(bytes),
        name,
      });
    } else {
      const fileRef = await attachments.saveFile({ data: bytes, name });
      admissionParts.push({ type: 'file', attachment: fileRef });
    }
  }

  return attachments.admitPromptContent(admissionParts);
}
