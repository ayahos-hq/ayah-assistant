import { getAuthTokenForRequest } from '@/utils/auth-session';
import { hasMockFallbackSignal, RuntimeStreamUnconfirmedError } from '@/lib/api/fallback';
import type { StreamChunk, TaskResponse } from '@/types/api';

type RuntimeStreamCallbacks = {
  onChunk: (chunk: StreamChunk) => void;
  onComplete?: ((response: TaskResponse) => void) | undefined;
};

type RuntimeStreamRequest = {
  conversationId: string;
  prompt: string;
  provider?: string | undefined;
  model?: string | undefined;
  goblin: string;
  signal?: AbortSignal;
};

const createStreamHeaders = (token: string | null): Record<string, string> => {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  return headers;
};

const createStreamBody = ({
  conversationId,
  prompt,
  provider,
  model,
  goblin,
}: RuntimeStreamRequest) =>
  JSON.stringify({
    conversation_id: conversationId,
    message: prompt,
    provider,
    model,
    metadata: { source: 'runtime-client', goblin },
  });

const INTERNAL_CHAT_STREAM_PATH = '/api/chat/stream';

const readResponseText = async (response: Response): Promise<string> => {
  try {
    return await response.text();
  } catch {
    return '';
  }
};

const parseStreamPayload = (line: string): Record<string, unknown> | null => {
  if (!line.startsWith('data:')) return null;

  try {
    const parsed: unknown = JSON.parse(line.slice(5).trimStart());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Report malformed data rather than silently allowing a later frame to
    // certify an incomplete or corrupt response.
  }
  throw new RuntimeStreamUnconfirmedError('Malformed runtime stream; outcome unconfirmed.');
};

const extractStreamError = (payload: Record<string, unknown>): string | null => {
  if (payload['type'] === 'error' || typeof payload['error'] === 'string') {
    return (
      (typeof payload['message'] === 'string' && payload['message']) ||
      (typeof payload['error'] === 'string' && payload['error']) ||
      'Streaming failed'
    );
  }

  return null;
};

const buildTaskResponse = (payload: Record<string, unknown>): TaskResponse => ({
  result: payload['result'],
  message_id: payload['message_id'],
  provider: payload['provider'],
  model: payload['model'],
  tokens: payload['tokens'],
  cost: payload['cost'],
  duration_ms: payload['duration_ms'],
  done: true,
});

const emitStreamChunk = (
  payload: Record<string, unknown>,
  onChunk: (chunk: StreamChunk) => void
) => {
  const chunkContent =
    typeof payload['content'] === 'string'
      ? payload['content']
      : typeof payload['result'] === 'string'
        ? payload['result']
        : undefined;

  onChunk({
    content: chunkContent,
    done: payload['done'] === true,
    token_count: Number(payload['token_count']) || undefined,
    cost_delta: Number(payload['cost_delta']) || undefined,
    result: payload['result'],
  });
};

const processRuntimeStreamLine = (
  line: string,
  onChunk: (chunk: StreamChunk) => void
): TaskResponse | null => {
  if (!line) return null;

  const payload = parseStreamPayload(line);
  if (!payload) return null;

  const error = extractStreamError(payload);
  const code = typeof payload['code'] === 'string' ? payload['code'] : undefined;
  const mockProvider =
    typeof payload['provider'] === 'string' && payload['provider'].trim().toLowerCase() === 'mock';
  if (mockProvider || hasMockFallbackSignal(error ?? undefined) || hasMockFallbackSignal(code)) {
    throw new RuntimeStreamUnconfirmedError('Real runtime unavailable. No confirmed answer.');
  }
  if (error || payload['type'] === 'warning') {
    // A generic server error may follow accepted work or generated text.
    // A storage warning likewise does not attest a durable completion.
    throw new RuntimeStreamUnconfirmedError('Runtime reported a failure; outcome unconfirmed.');
  }

  if (payload['done'] === true) {
    const result = payload['result'];
    if (result === undefined || result === null || (typeof result === 'string' && !result.trim())) {
      throw new RuntimeStreamUnconfirmedError('Runtime completion did not contain a confirmed result.');
    }
    emitStreamChunk(payload, onChunk);
    return buildTaskResponse(payload);
  }

  emitStreamChunk(payload, onChunk);

  return null;
};

const processRuntimeStreamBuffer = (
  buffer: string,
  onChunk: (chunk: StreamChunk) => void
): { buffer: string; finalResponse: TaskResponse | null } => {
  const lines = buffer.split('\n');
  let finalResponse: TaskResponse | null = null;

  for (let i = 0; i < lines.length - 1; i++) {
    const parsed = processRuntimeStreamLine(lines[i]?.trim() ?? '', onChunk);
    if (parsed) {
      finalResponse = parsed;
      break;
    }
  }

  return {
    buffer: lines[lines.length - 1] || '',
    finalResponse,
  };
};

const ensureNotCancelled = (signal?: AbortSignal): void => {
  if (signal?.aborted) {
    throw new RuntimeStreamUnconfirmedError('Runtime stream cancelled before completion.');
  }
};

const consumeRuntimeStream = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  callbacks: RuntimeStreamCallbacks,
  signal?: AbortSignal
): Promise<TaskResponse | null> => {
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read().catch(() => {
      throw new RuntimeStreamUnconfirmedError('Stream interrupted before completion.');
    });
    ensureNotCancelled(signal);
    if (done) return null;

    buffer += decoder.decode(value, { stream: true });
    const processed = processRuntimeStreamBuffer(buffer, (chunk) => {
      ensureNotCancelled(signal);
      callbacks.onChunk(chunk);
    });
    buffer = processed.buffer;

    if (processed.finalResponse) {
      ensureNotCancelled(signal);
      callbacks.onComplete?.(processed.finalResponse);
      return processed.finalResponse;
    }
  }
};

const readRuntimeStream = async (
  response: Response,
  { onChunk, onComplete }: RuntimeStreamCallbacks,
  signal?: AbortSignal
): Promise<void> => {
  if (!response.body) {
    throw new RuntimeStreamUnconfirmedError('Streaming response body is empty');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let cancellation: Promise<void> | undefined;
  const cancelReader = () => {
    cancellation ??= reader.cancel().catch(() => undefined);
    return cancellation;
  };
  const onAbort = () => { void cancelReader(); };

  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    ensureNotCancelled(signal);
    const finalResponse = await consumeRuntimeStream(reader, decoder, { onChunk, onComplete }, signal);
    if (!finalResponse) {
      throw new RuntimeStreamUnconfirmedError('Stream closed without completion event.');
    }
  } finally {
    // A terminal event or failure ends reader ownership even if the network
    // peer stays open. Cleanup must not replace the verified outcome.
    signal?.removeEventListener('abort', onAbort);
    // Reader cancellation sends the streaming disconnect immediately. Do not
    // let an unresponsive underlying cancel() promise wedge the caller.
    void cancelReader();
    reader.releaseLock();
  }
};

export const streamRuntimeTask = async (
  request: RuntimeStreamRequest,
  callbacks: RuntimeStreamCallbacks
): Promise<void> => {
  ensureNotCancelled(request.signal);
  const token = await getAuthTokenForRequest();
  ensureNotCancelled(request.signal);

  const response = await fetch(INTERNAL_CHAT_STREAM_PATH, {
    method: 'POST',
    headers: createStreamHeaders(token),
    body: createStreamBody(request),
    credentials: 'include',
    ...(request.signal ? { signal: request.signal } : {}),
  }).catch(() => {
    throw new RuntimeStreamUnconfirmedError('Runtime stream transport failed; outcome unavailable.');
  });

  if (request.signal?.aborted) {
    void response.body?.cancel().catch(() => undefined);
    ensureNotCancelled(request.signal);
  }

  if (!response.ok) {
    const errorText = await readResponseText(response);
    ensureNotCancelled(request.signal);

    if (hasMockFallbackSignal(errorText)) {
      // The real runtime treats unavailable or unauthorized providers as a
      // failed attempt, not a successful simulated answer.
      throw new RuntimeStreamUnconfirmedError('Real runtime unavailable. No confirmed answer.');
    }

    // A non-success response is not proof that the first dispatch had no
    // effects; never let this become a safe-to-repeat error.
    throw new RuntimeStreamUnconfirmedError(
      `Streaming request failed with HTTP ${response.status}; outcome unconfirmed.`,
    );
  }

  await readRuntimeStream(response, callbacks, request.signal);
};
