import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET, POST } from '../../../app/api/[...path]/route';

describe('/api/[...path] route', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('forwards auth prefix requests to the backend auth namespace', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ access_token: 'jwt-token' }), { status: 200 })
      );
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'test@example.com', password: 'secret' }),
      }),
      {
        params: Promise.resolve({ path: ['auth', 'login'] }),
      }
    );

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/auth/login'),
      expect.objectContaining({ method: 'POST' })
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ access_token: 'jwt-token' });
  });

  it('preserves no-store on passkey mitigation responses', async () => {
    const detail = 'Passkey authentication is temporarily unavailable. Use another sign-in method.';
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await POST(
      new Request('http://localhost/api/auth/passkey/challenge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'test@example.com' }),
      }),
      { params: Promise.resolve({ path: ['auth', 'passkey', 'challenge'] }) }
    );

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/auth/passkey/challenge'),
      expect.objectContaining({ method: 'POST' })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ detail });
  });

  it('forwards costs prefix requests to the routing costs backend namespace', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ total_cost: 123.45 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(new Request('http://localhost/api/costs/summary'), {
      params: Promise.resolve({ path: ['costs', 'summary'] }),
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/routing/costs/summary'),
      expect.objectContaining({ method: 'GET' })
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ total_cost: 123.45 });
  });

  it('forwards metrics requests to the raw Prometheus endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('# HELP foo_total Count\nfoo_total 1\n', {
        status: 200,
        headers: {
          'content-type': 'text/plain; version=0.0.4',
          'x-correlation-id': 'cid-metrics',
        },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(new Request('http://localhost/api/metrics'), {
      params: Promise.resolve({ path: ['metrics'] }),
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/metrics'),
      expect.objectContaining({ method: 'GET' })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/plain');
    expect(response.headers.get('X-Correlation-ID')).toBe('cid-metrics');
    await expect(response.text()).resolves.toContain('foo_total 1');
  });

  it('returns 404 for unknown proxy paths', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await GET(new Request('http://localhost/api/unknown'), {
      params: Promise.resolve({ path: ['unknown'] }),
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ detail: 'Not found' });
  });

  it('forwards the live chat SSE route before upstream EOF and propagates cancellation', async () => {
    const encoder = new TextEncoder();
    const cancel = vi.fn();
    let terminate: (() => void) | undefined;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"content":"first"}\n\n'));
        terminate = () => controller.close();
      },
      cancel,
    });
    const requestAbort = new AbortController();
    const fetchMock = vi.fn().mockResolvedValue(new Response(upstream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'X-Correlation-ID': 'cid-stream' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const pending = POST(new Request('http://localhost/api/chat/stream', {
      method: 'POST',
      body: JSON.stringify({ conversation_id: 'demo', message: 'Hello' }),
      signal: requestAbort.signal,
    }), { params: Promise.resolve({ path: ['chat', 'stream'] }) });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let returned = false;
    try {
      const result = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('chat proxy buffered SSE through EOF')), 500);
        }),
      ]);
      returned = true;
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/chat/stream'),
        expect.objectContaining({ method: 'POST' }),
      );
      expect(result.status).toBe(200);
      expect(result.headers.get('Content-Type')).toContain('text/event-stream');
      expect(result.headers.get('X-Correlation-ID')).toBe('cid-stream');
      expect(result.headers.get('Cache-Control')).toBe('no-store, no-transform');
      expect(result.headers.get('X-Accel-Buffering')).toBe('no');
      const reader = result.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('"first"');
      await reader.cancel('visitor stopped');
      expect(cancel).toHaveBeenCalledTimes(1);
      requestAbort.abort();
      expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal?.aborted).toBe(true);
    } finally {
      clearTimeout(timeout);
      if (!returned) {
        terminate?.();
        await pending;
      }
    }
  });
});
