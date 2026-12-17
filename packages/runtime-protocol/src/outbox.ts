import { destination } from '../../native-plugins/src/network.ts';

export const MAX_CALLBACK_ATTEMPTS = 5;

export type CallbackOutboxRow = {
  id: string;
  url: string;
  payload_json: string;
  signing_secret: string;
  attempts: number;
  next_attempt_at: number;
  created_at: string;
};

const encoder = new TextEncoder();

export function assertValidCallbackUrl(raw: string): URL {
  return destination(raw);
}

export async function signCallbackPayload(payloadJson: string, signingSecret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(signingSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payloadJson)));
  return 'sha256=' + Array.from(sig, byte => byte.toString(16).padStart(2, '0')).join('');
}

export class DurableCallbackOutbox {
  constructor(private readonly storage: DurableObjectStorage) {}

  private ensureTable(): void {
    this.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS weft_callback_outbox (id TEXT PRIMARY KEY, url TEXT NOT NULL, payload_json TEXT NOT NULL, signing_secret TEXT NOT NULL, attempts INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL, created_at TEXT NOT NULL) STRICT',
    );
  }

  enqueue(input: { id: string; url: string; payload: unknown; signingSecret: string }): void {
    assertValidCallbackUrl(input.url);
    this.ensureTable();
    this.storage.sql.exec(
      'INSERT OR IGNORE INTO weft_callback_outbox VALUES (?, ?, ?, ?, 0, ?, ?)',
      input.id,
      input.url,
      JSON.stringify(input.payload),
      input.signingSecret,
      Date.now(),
      new Date().toISOString(),
    );
  }

  nextDueAt(): number | undefined {
    const exists = this.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='weft_callback_outbox'")
      .toArray().length > 0;
    if (!exists) return undefined;
    const row = this.storage.sql
      .exec<{ next: number | null }>('SELECT MIN(next_attempt_at) AS next FROM weft_callback_outbox')
      .one();
    return row.next ?? undefined;
  }

  async drainDue(nowMs = Date.now()): Promise<number | undefined> {
    const exists = this.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='weft_callback_outbox'")
      .toArray().length > 0;
    if (!exists) return undefined;

    const due = this.storage.sql
      .exec<CallbackOutboxRow>(
        'SELECT id, url, payload_json, signing_secret, attempts, next_attempt_at, created_at FROM weft_callback_outbox WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT 8',
        nowMs,
      )
      .toArray();

    for (const row of due) {
      const delivered = await this.deliverOnce(row);
      if (delivered || row.attempts + 1 >= MAX_CALLBACK_ATTEMPTS) {
        this.storage.sql.exec('DELETE FROM weft_callback_outbox WHERE id=?', row.id);
      } else {
        const nextAttempts = row.attempts + 1;
        const backoffMs = Math.min(60_000, 1000 * Math.pow(2, nextAttempts));
        this.storage.sql.exec(
          'UPDATE weft_callback_outbox SET attempts=?, next_attempt_at=? WHERE id=?',
          nextAttempts,
          Date.now() + backoffMs,
          row.id,
        );
      }
    }
    await this.storage.sync();
    return this.nextDueAt();
  }

  private async deliverOnce(row: CallbackOutboxRow): Promise<boolean> {
    try {
      const target = assertValidCallbackUrl(row.url);
      const signature = await signCallbackPayload(row.payload_json, row.signing_secret);
      const response = await fetch(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-weft-signature': signature,
          'x-weft-delivery-id': row.id,
        },
        body: row.payload_json,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel().catch(() => {});
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    }
  }
}
