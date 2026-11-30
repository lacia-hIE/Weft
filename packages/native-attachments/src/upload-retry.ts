export const interruptedUploadDetails = {weftUploadInterrupted: true} as const;

export function isRetryableWorkspaceFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const {message, retryable, overloaded} = error as {message?: unknown; retryable?: unknown; overloaded?: unknown};
  return overloaded !== true && (retryable === true || message === 'Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.');
}

function isInterruptedUpload(error: unknown): boolean {
  const failure = error as {code?: unknown; details?: {weftUploadInterrupted?: unknown}} | null | undefined;
  return failure?.code === 'gateway/internal' && failure.details?.weftUploadInterrupted === true;
}

export function isInterruptedUploadResponse(response: {status: number; body: string}): boolean {
  if (response.status !== 200) return false;
  try {
    const result = JSON.parse(response.body) as {ok?: unknown; error?: unknown} | null;
    return result?.ok === false && isInterruptedUpload(result.error);
  } catch {return false;}
}

function waitForUploadRetry(delay: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {clearTimeout(timer); reject(signal?.reason);};
    const timer = setTimeout(() => {signal?.removeEventListener('abort', abort); resolve();}, delay);
    signal?.addEventListener('abort', abort, {once: true});
  });
}

/** The caller supplies a fresh body for every attempt. Only failures before receipt issuance are replayed. */
export async function retryInterruptedUpload<T>(attempt: () => Promise<T>, signal?: AbortSignal, shouldRetryResult?: (result: T) => boolean): Promise<T> {
  for (const delay of [150, 500]) {
    signal?.throwIfAborted();
    try {
      const result = await attempt();
      if (!shouldRetryResult?.(result)) return result;
    } catch (error) {
      if (!isInterruptedUpload(error)) throw error;
    }
    await waitForUploadRetry(delay, signal);
  }
  signal?.throwIfAborted();
  return attempt();
}
