import { renderHook, act } from '@testing-library/react';

// Mock dependencies
const mockParseOrchestration = vi.fn();
const mockExecuteTaskStreaming = vi.fn();
const mockExecuteTask = vi.fn();

vi.mock('../streamingUtils', () => ({
  createStreamingHandlers: vi.fn(() => ({
    onChunk: vi.fn(),
    onComplete: vi.fn(),
    onError: vi.fn(),
  })),
  formatStepError: vi.fn((err) => String(err)),
}));
vi.mock('../../utils/debug', () => ({
  debugLog: vi.fn(),
  debugError: vi.fn(),
  debugWarn: vi.fn(),
}));

import { useOrchestrationExecution } from '../useOrchestrationExecution';
import { createStreamingHandlers } from '../streamingUtils';
import { RuntimeStreamUnconfirmedError } from '@/lib/api/fallback';

const mockDispatch = vi.fn();
const mockRuntimeClient = {
  parseOrchestration: mockParseOrchestration,
  executeTaskStreaming: mockExecuteTaskStreaming,
  executeTask: mockExecuteTask,
};

describe('useOrchestrationExecution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockParseOrchestration.mockReset();
    mockExecuteTaskStreaming.mockReset();
    mockExecuteTask.mockReset();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns executeOrchestration function and streamingTimeoutRef', () => {
    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
      })
    );
    expect(typeof result.current.executeOrchestration).toBe('function');
    expect(result.current.streamingTimeoutRef).toBeDefined();
    expect(result.current.streamingTimeoutRef.current).toBeNull();
  });

  it('dispatches RUNNING status on execute', async () => {
    mockParseOrchestration.mockResolvedValue({
      steps: [{ task: 'test', description: 'Test step' }],
    });
    mockExecuteTaskStreaming.mockResolvedValue({ result: 'ok' });

    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
      })
    );

    await act(async () => {
      await result.current.executeOrchestration('test orchestration', 'code');
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: expect.stringContaining('RUNNING') })
    );
  });

  it('calls parseOrchestration with orchestration text', async () => {
    mockParseOrchestration.mockResolvedValue({ steps: [] });

    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
      })
    );

    await act(async () => {
      await result.current.executeOrchestration('analyze code', 'print("hi")');
    });

    expect(mockParseOrchestration).toHaveBeenCalledWith('analyze code', expect.anything());
  });

  it('handles parse error gracefully', async () => {
    mockParseOrchestration.mockRejectedValue(new Error('Parse failed'));

    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
      })
    );

    await act(async () => {
      await result.current.executeOrchestration('bad input', 'code');
    });

    // A failed parser must not bypass the plan with a different execution.
    expect(mockDispatch).toHaveBeenCalled();
    expect(mockExecuteTask).not.toHaveBeenCalled();
  });

  it('handles empty steps list', async () => {
    mockParseOrchestration.mockResolvedValue({ steps: [] });

    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
      })
    );

    await act(async () => {
      await result.current.executeOrchestration('test', 'code');
    });

    // Should handle gracefully without calling executeTaskStreaming
    expect(mockExecuteTaskStreaming).not.toHaveBeenCalled();
  });

  it('passes provider and model to execution', async () => {
    mockParseOrchestration.mockResolvedValue({ steps: [{ task: 'test', description: 'step' }] });
    mockExecuteTaskStreaming.mockResolvedValue({ result: 'ok' });

    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
        provider: 'openai',
        model: 'gpt-4',
      })
    );

    await act(async () => {
      await result.current.executeOrchestration('test', 'code');
    });

    expect(mockExecuteTaskStreaming).toHaveBeenCalled();
  });

  it('marks an unconfirmed real-runtime step failed without automatically replaying it', async () => {
    mockParseOrchestration.mockResolvedValue({
      steps: [{ id: 'step-1', goblin: 'docs', task: 'test', description: 'step' }],
    });
    mockExecuteTaskStreaming.mockRejectedValueOnce(
      new RuntimeStreamUnconfirmedError('Real runtime unavailable. No confirmed answer.'),
    );
    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
      })
    );
    await act(async () => {
      await result.current.executeOrchestration('test', 'code');
    });
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'SET_STEP_STATUS',
      payload: { stepId: 'step-1', status: 'failed' },
    });
    expect(mockDispatch).not.toHaveBeenCalledWith({
      type: 'SET_STEP_STATUS',
      payload: { stepId: 'step-1', status: 'completed' },
    });
    expect(mockExecuteTask).not.toHaveBeenCalled();
    expect(result.current.streamingTimeoutRef.current).toBeNull();
  });


  it('halts on a generic post-dispatch error without replaying completed steps or alternate execution', async () => {
    mockParseOrchestration.mockResolvedValue({
      steps: [
        { id: 'first', goblin: 'docs', task: 'first' },
        { id: 'second', goblin: 'docs', task: 'second' },
        { id: 'third', goblin: 'docs', task: 'third' },
      ],
    });
    mockExecuteTaskStreaming
      .mockImplementationOnce(async (_goblin, _task, _onChunk, onComplete) => {
        onComplete({ result: 'first confirmed', done: true });
      })
      .mockImplementationOnce(async (_goblin, _task, onChunk) => {
        onChunk({ content: 'partial', done: false });
        throw new Error('generic HTTP 500 or storage failure');
      });
    const { result } = renderHook(() =>
      useOrchestrationExecution({ dispatch: mockDispatch, runtimeClient: mockRuntimeClient as never }),
    );
    await act(async () => { await result.current.executeOrchestration('whole plan', 'code'); });
    expect(mockExecuteTaskStreaming).toHaveBeenCalledTimes(2);
    expect(mockExecuteTask).not.toHaveBeenCalled();
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'SET_STEP_STATUS', payload: { stepId: 'first', status: 'completed' },
    });
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'SET_STEP_STATUS', payload: { stepId: 'second', status: 'failed' },
    });
    const stale = mockExecuteTaskStreaming.mock.calls[1];
    const signal = stale[7] as AbortSignal;
    expect(signal.aborted).toBe(true);
    const handlers = vi.mocked(createStreamingHandlers).mock.results[1].value;
    stale[2]({ content: 'late partial', done: false });
    stale[3]({ result: 'late completion', done: true });
    expect(handlers.onChunk).toHaveBeenCalledTimes(1);
    expect(handlers.onComplete).not.toHaveBeenCalled();
  });

  it('does not mark a resolved transport as complete without its terminal callback', async () => {
    mockParseOrchestration.mockResolvedValue({
      steps: [{ id: 'incomplete', goblin: 'docs', task: 'test' }],
    });
    mockExecuteTaskStreaming.mockImplementationOnce(async (_goblin, _task, onChunk) => {
      onChunk({ content: 'partial', done: false });
    });
    const { result } = renderHook(() =>
      useOrchestrationExecution({ dispatch: mockDispatch, runtimeClient: mockRuntimeClient as never }),
    );
    await act(async () => { await result.current.executeOrchestration('test', 'code'); });
    expect(mockDispatch).not.toHaveBeenCalledWith({
      type: 'SET_STEP_STATUS', payload: { stepId: 'incomplete', status: 'completed' },
    });
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'SET_STEP_STATUS', payload: { stepId: 'incomplete', status: 'failed' },
    });
    expect(mockExecuteTask).not.toHaveBeenCalled();
  });

  it('does not start execution when unmounted while parsing', async () => {
    let resolvePlan!: (plan: unknown) => void;
    mockParseOrchestration.mockReturnValueOnce(new Promise((resolve) => { resolvePlan = resolve; }));
    mockExecuteTaskStreaming.mockResolvedValueOnce(undefined);
    const { result, unmount } = renderHook(() =>
      useOrchestrationExecution({ dispatch: mockDispatch, runtimeClient: mockRuntimeClient as never }),
    );
    const pending = result.current.executeOrchestration('test', 'code');
    unmount();
    await act(async () => {
      resolvePlan({ steps: [{ id: 'abandoned', goblin: 'docs', task: 'test' }] });
      await pending;
    });
    expect(mockExecuteTaskStreaming).not.toHaveBeenCalled();
    expect(mockExecuteTask).not.toHaveBeenCalled();
  });

  it('aborts a stalled first response without replaying or accepting a late completion', async () => {
    mockParseOrchestration.mockResolvedValue({
      steps: [{ id: 'slow-step', goblin: 'docs', task: 'test' }],
    });
    mockExecuteTask.mockResolvedValue('unexpected fallback');
    let settleLate!: () => void;
    mockExecuteTaskStreaming.mockImplementationOnce(
      () => new Promise<void>((resolve) => { settleLate = resolve; }),
    );
    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
      }),
    );
    let execution!: Promise<void>;
    try {
      await act(async () => {
        execution = result.current.executeOrchestration('test', 'code');
        await Promise.resolve();
      });
      expect(mockExecuteTaskStreaming).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(mockExecuteTask).not.toHaveBeenCalled();
      const signal = mockExecuteTaskStreaming.mock.calls[0][7] as AbortSignal;
      expect(signal.aborted).toBe(true);
      await act(async () => { await execution; });
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_STEP_STATUS', payload: { stepId: 'slow-step', status: 'failed' },
      });
      const staleCall = mockExecuteTaskStreaming.mock.calls[0];
      const handlers = vi.mocked(createStreamingHandlers).mock.results[0].value;
      await act(async () => {
        staleCall[2]({ content: 'late data', done: false });
        staleCall[3]({ result: 'late result', done: true });
        settleLate();
      });
      expect(handlers.onChunk).not.toHaveBeenCalled();
      expect(handlers.onComplete).not.toHaveBeenCalled();
      expect(mockDispatch).not.toHaveBeenCalledWith({
        type: 'SET_STEP_STATUS', payload: { stepId: 'slow-step', status: 'completed' },
      });
      expect(result.current.streamingTimeoutRef.current).toBeNull();

      // An explicit new invocation is still possible; it owns a fresh signal.
      mockExecuteTaskStreaming.mockResolvedValueOnce(undefined);
      await act(async () => { await result.current.executeOrchestration('test', 'code'); });
      expect(mockExecuteTaskStreaming).toHaveBeenCalledTimes(2);
      expect(mockExecuteTaskStreaming.mock.calls[1][7]).not.toBe(signal);
      expect(mockExecuteTask).not.toHaveBeenCalled();
    } finally {
      settleLate?.();
      if (execution) await act(async () => { await execution; });
    }
  });

  it('does not time out a stream that has already made progress', async () => {
    mockParseOrchestration.mockResolvedValue({
      steps: [{ id: 'active-step', goblin: 'docs', task: 'test' }],
    });
    let finish!: () => void;
    mockExecuteTaskStreaming.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finish = resolve; }),
    );
    const { result } = renderHook(() =>
      useOrchestrationExecution({
        dispatch: mockDispatch,
        runtimeClient: mockRuntimeClient as never,
      }),
    );
    let execution!: Promise<void>;
    try {
      await act(async () => {
        execution = result.current.executeOrchestration('test', 'code');
        await Promise.resolve();
      });
      const call = mockExecuteTaskStreaming.mock.calls[0];
      const signal = call[7] as AbortSignal;
      await act(async () => { call[2]({ content: 'first', done: false }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
      expect(mockExecuteTask).not.toHaveBeenCalled();
      expect(signal.aborted).toBe(false);
      await act(async () => {
        call[3]({ result: 'confirmed answer', done: true });
        finish();
        await execution;
      });
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_STEP_STATUS', payload: { stepId: 'active-step', status: 'completed' },
      });
    } finally {
      finish?.();
      if (execution) await act(async () => { await execution; });
    }
  });

  it('starts a separate first-response watchdog for the next step', async () => {
    mockParseOrchestration.mockResolvedValue({
      steps: [
        { id: 'step-1', goblin: 'docs', task: 'first' },
        { id: 'step-2', goblin: 'docs', task: 'second' },
      ],
    });
    mockExecuteTaskStreaming
      .mockImplementationOnce(async (_goblin, _task, onChunk, onComplete) => {
        onChunk({ content: 'first answer', done: false });
        onComplete({ result: 'first answer', done: true });
      })
      .mockImplementationOnce(() => new Promise<void>(() => {}));
    const { result } = renderHook(() =>
      useOrchestrationExecution({ dispatch: mockDispatch, runtimeClient: mockRuntimeClient as never }),
    );
    let execution!: Promise<void>;
    await act(async () => {
      execution = result.current.executeOrchestration('test', 'code');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockExecuteTaskStreaming).toHaveBeenCalledTimes(2);
    const second = mockExecuteTaskStreaming.mock.calls[1][7] as AbortSignal;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); await execution; });
    expect(second.aborted).toBe(true);
    expect(mockExecuteTask).not.toHaveBeenCalled();
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'SET_STEP_STATUS', payload: { stepId: 'step-1', status: 'completed' },
    });
    expect(mockDispatch).toHaveBeenCalledWith({
      type: 'SET_STEP_STATUS', payload: { stepId: 'step-2', status: 'failed' },
    });
  });

  it('rejects duplicate run clicks and aborts the active stream on teardown', async () => {
    mockParseOrchestration.mockResolvedValue({
      steps: [{ id: 'active', goblin: 'docs', task: 'test' }],
    });
    mockExecuteTaskStreaming.mockImplementationOnce(() => new Promise<void>(() => {}));
    const { result, unmount } = renderHook(() =>
      useOrchestrationExecution({ dispatch: mockDispatch, runtimeClient: mockRuntimeClient as never }),
    );
    let execution!: Promise<void>;
    await act(async () => {
      execution = result.current.executeOrchestration('test', 'code');
      await Promise.resolve();
      await result.current.executeOrchestration('test', 'code');
    });
    expect(mockParseOrchestration).toHaveBeenCalledTimes(1);
    expect(mockExecuteTaskStreaming).toHaveBeenCalledTimes(1);
    const signal = mockExecuteTaskStreaming.mock.calls[0][7] as AbortSignal;
    unmount();
    await execution;
    expect(signal.aborted).toBe(true);
    expect(mockExecuteTask).not.toHaveBeenCalled();
  });
});
