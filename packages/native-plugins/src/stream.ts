const MAX_FRAME_CHARS = 8_388_608;

/** Decode the existing native Remote SSE carrier; cancellation closes its observer. */
export async function* pluginSessionStream(response: Response, signal?: AbortSignal): AsyncIterable<unknown> {
  if (!response.ok || !response.body) throw new Error('Session stream could not be opened');
  const reader = response.body.getReader(), decoder = new TextDecoder(); let pending = '', scanFrom = 0;
  const cancel = () => {void reader.cancel().catch(() => {});};
  signal?.addEventListener('abort', cancel, {once: true});
  try {
    for (;;) {
      signal?.throwIfAborted();
      const part = await reader.read(); if (part.done) return;
      const chunk = decoder.decode(part.value, {stream: true});
      if (!chunk) continue;
      const searchAt = Math.max(scanFrom, pending.length - 1);
      pending += chunk;
      let consumed = 0;
      for (let boundary = pending.indexOf('\n\n', searchAt); boundary >= 0; boundary = pending.indexOf('\n\n', consumed)) {
        const frame = pending.slice(consumed, boundary);
        consumed = boundary + 2;
        const data = frame.split('\n').find(line => line.startsWith('data: '))?.slice(6);
        if (!data) continue;
        if (frame.startsWith('event: error')) throw new Error('Session stream failed');
        if (frame.startsWith('event: item')) yield JSON.parse(data);
      }
      if (consumed > 0) {pending = pending.slice(consumed); scanFrom = 0;}
      else scanFrom = Math.max(0, pending.length - 1);
      if (pending.length > MAX_FRAME_CHARS) throw new Error('Session stream frame exceeds 8 MiB');
    }
  } finally {signal?.removeEventListener('abort', cancel); await reader.cancel().catch(() => {}); reader.releaseLock();}
}
