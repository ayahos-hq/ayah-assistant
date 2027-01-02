import { beforeEach, describe, expect, it, vi } from 'vitest';
import { streamRuntimeTask } from '../runtime-stream';
import { RuntimeStreamUnconfirmedError } from '@/lib/api/fallback';

const task = { conversationId: 'conv-1', prompt: 'hi', goblin: 'docs' };

describe('streamRuntimeTask', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as typeof globalThis & { fetch: typeof fetch }).fetch = vi.fn();
  });

  it.each([
    [503, 'no-configured-providers'],
    [403, 'provider-access-denied'],
    [502, 'Backend unreachable'],
  ])('does not report completion for HTTP %i: %s', async (status, detail) => {
    const onChunk = vi.fn();
    const onComplete = vi.fn();
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(detail, { status }));
    await expect(streamRuntimeTask(task, { onChunk, onComplete })).rejects.toThrow(
      'Real runtime unavailable',
    );
    expect(onChunk).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });


  it.each([
    [500, 'Internal server error'],
    [502, 'Gateway failed after dispatch'],
  ])('marks ambiguous HTTP %i as unconfirmed rather than safe to retry', async (status, text) => {
    const onComplete = vi.fn();
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(text, { status }));
    await expect(streamRuntimeTask(task, { onChunk: vi.fn(), onComplete }))
      .rejects.toBeInstanceOf(RuntimeStreamUnconfirmedError);
    expect(onComplete).not.toHaveBeenCalled();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('marks a generic error frame after emitted content as unconfirmed', async () => {
    const onChunk = vi.fn();
    const onComplete = vi.fn();
    const response = new Response(
      'event: content\ndata: {"content":"partial","done":false}\n\n' +
      'event: error\ndata: {"type":"error","code":"internal-error","message":"storage failed","done":true}\n\n',
    );
    vi.mocked(globalThis.fetch).mockResolvedValue(response);
    await expect(streamRuntimeTask(task, { onChunk, onComplete }))
      .rejects.toBeInstanceOf(RuntimeStreamUnconfirmedError);
    expect(onChunk).toHaveBeenCalledWith(expect.objectContaining({ content: 'partial' }));
    expect(onComplete).not.toHaveBeenCalled();
    expect(response.body?.locked).toBe(false);
  });

  it.each([
    ['response-storage-failed', 'event: warning\ndata: {"type":"warning","code":"response-storage-failed","message":"Unable to save assistant response","done":true}\n\n'],
    ['malformed data', 'data: invalid json\n\ndata: {"result":"late","done":true}\n\n'],
    ['simulated completion', 'data: {"result":"fake","provider":"mock","done":true}\n\n'],
    ['missing result', 'data: {"done":true}\n\n'],
  ])('does not confirm %s', async (_name, body) => {
    const onComplete = vi.fn();
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(body));
    await expect(streamRuntimeTask(task, { onChunk: vi.fn(), onComplete }))
      .rejects.toBeInstanceOf(RuntimeStreamUnconfirmedError);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('does not block a confirmed result on a stuck reader cancellation promise', async () => {
    const onComplete = vi.fn();
    let finishCancel!: () => void;
    const cancel = vi.fn(() => new Promise<void>((resolve) => { finishCancel = resolve; }));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"result":"answer","done":true}\n\n'));
      },
      cancel,
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(body));
    const pending = streamRuntimeTask(task, { onChunk: vi.fn(), onComplete });
    try {
      await expect(Promise.race([
        pending.then(() => 'complete'),
        new Promise<string>((resolve) => setTimeout(() => resolve('stalled'), 100)),
      ])).resolves.toBe('complete');
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(body.locked).toBe(false);
    } finally {
      finishCancel?.();
      await pending;
    }
  });

  it('does not report completion when the upstream ends without a terminal event', async () => {
    const onChunk = vi.fn();
    const onComplete = vi.fn();
    const response = new Response('data: {"content":"partial","done":false}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(response);
    await expect(streamRuntimeTask(task, { onChunk, onComplete })).rejects.toThrow(
      'Stream closed without completion event',
    );
    expect(onChunk).toHaveBeenCalledWith(expect.objectContaining({ content: 'partial' }));
    expect(onComplete).not.toHaveBeenCalled();
    expect(response.body?.locked).toBe(false);
  });

  it('rejects provider-denial SSE and releases the response reader', async () => {
    const onChunk = vi.fn();
    const onComplete = vi.fn();
    const response = new Response('data: {"type":"error","error":"provider-access-denied","done":true}\n\n');
    vi.mocked(globalThis.fetch).mockResolvedValue(response);
    await expect(streamRuntimeTask(task, { onChunk, onComplete })).rejects.toThrow('Real runtime unavailable');
    expect(onChunk).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(response.body?.locked).toBe(false);
  });

  it('does not confirm or retry a failed stream transport', async () => {
    const onChunk = vi.fn();
    const onComplete = vi.fn();
    vi.mocked(globalThis.fetch).mockRejectedValue(new Error('network interruption'));
    await expect(streamRuntimeTask(task, { onChunk, onComplete })).rejects.toThrow('outcome unavailable');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(onChunk).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('passes the caller abort signal to the network request and emits no success', async () => {
    const controller = new AbortController();
    const onChunk = vi.fn();
    const onComplete = vi.fn();
    vi.mocked(globalThis.fetch).mockImplementation((_url, init) =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    );
    const pending = streamRuntimeTask({ ...task, signal: controller.signal }, { onChunk, onComplete });
    const rejected = expect(pending).rejects.toThrow('outcome unavailable');
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    expect(vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    controller.abort();
    await rejected;
    expect(onChunk).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('cancels an open response body on caller abort, even if fetch has already resolved', async () => {
    const controller = new AbortController();
    const onChunk = vi.fn();
    const onComplete = vi.fn();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(body));
    const pending = streamRuntimeTask({ ...task, signal: controller.signal }, { onChunk, onComplete });
    const rejected = expect(pending).rejects.toThrow('cancelled before completion');
    await vi.waitFor(() => expect(body.locked).toBe(true));
    controller.abort();
    await rejected;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(onChunk).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('completes a real terminal response once and releases the stream', async () => {
    const onChunk = vi.fn();
    const onComplete = vi.fn();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"content":"answer","done":false}\n\n' +
          'data: {"result":"answer","provider":"local","done":true}\n\n',
        ));
      },
      cancel,
    });
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(stream));
    await streamRuntimeTask(task, { onChunk, onComplete });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ provider: 'local', done: true }));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });
});
