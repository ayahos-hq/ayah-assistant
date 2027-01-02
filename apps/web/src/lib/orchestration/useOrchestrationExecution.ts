/**
 * Custom hook for orchestration execution logic
 */

import { useRef, useCallback, useEffect } from 'react';
import type { OrchestrationAction } from '@/lib/orchestration/orchestrationState';
import type { RuntimeClient } from '@/types/api';
import { createStreamingHandlers, formatStepError } from './streamingUtils';
import { RuntimeStreamUnconfirmedError } from '@/lib/api/fallback';
import { debugError, debugLog, debugWarn } from '@/lib/utils/debug';

const RESPONSE_START_TIMEOUT_MS = 10_000;

export interface UseOrchestrationExecutionOptions {
  dispatch: React.Dispatch<OrchestrationAction>;
  runtimeClient: RuntimeClient;
  provider?: string | null | undefined;
  model?: string | null | undefined;
}

export interface UseOrchestrationExecutionReturn {
  executeOrchestration: (orchestration: string, codeInput: string) => Promise<void>;
  streamingTimeoutRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>;
}

/* eslint-disable max-lines-per-function, complexity */
export function useOrchestrationExecution({
  dispatch,
  runtimeClient,
  provider,
  model,
}: UseOrchestrationExecutionOptions): UseOrchestrationExecutionReturn {
  const streamingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeStreamRef = useRef<AbortController | null>(null);
  const executionInProgressRef = useRef(false);

  const clearStreamingTimeout = useCallback(() => {
    if (streamingTimeoutRef.current) {
      clearTimeout(streamingTimeoutRef.current);
      streamingTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearStreamingTimeout();
    activeStreamRef.current?.abort(
      new RuntimeStreamUnconfirmedError('Runtime stream cancelled before completion.'),
    );
  }, [clearStreamingTimeout]);

  const fallbackToNonStreaming = useCallback(
    async (orchestration: string, codeInput: string) => {
      try {
        dispatch({
          type: 'SET_STREAMING_TEXT',
          payload: (s: string) => s + '\n--- FALLING BACK TO NON-STREAMING MODE ---\n',
        });

        const result = await runtimeClient.executeTask(
          'docs-writer',
          orchestration,
          false,
          codeInput,
          provider || undefined,
          model || undefined
        );

        dispatch({
          type: 'SET_STREAMING_TEXT',
          payload: (s: string) => s + `Fallback result: ${result}\n`,
        });
      } catch (fallbackError: unknown) {
        dispatch({
          type: 'SET_STREAMING_TEXT',
          payload: (s: string) =>
            s +
            `Fallback also failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}\n`,
        });
      }
    },
    [dispatch, runtimeClient, provider, model]
  );

  const executeOrchestration = useCallback(
    async (orchestration: string, codeInput: string) => {
      if (executionInProgressRef.current) return;
      executionInProgressRef.current = true;
      debugLog('🚀 [DEBUG] Starting execution:', {
        orchestration,
        codeLength: codeInput.length,
      });

      dispatch({ type: 'RESET_EXECUTION' });
      dispatch({ type: 'SET_RUNNING', payload: true });
      dispatch({ type: 'SET_IS_STREAMING', payload: true });
      dispatch({ type: 'SET_FALLBACK_TRIGGERED', payload: false });

      const goblin = 'demo';

      try {
        debugLog('🔄 [DEBUG] Parsing orchestration...');
        const parsed = await runtimeClient.parseOrchestration(orchestration, goblin);
        debugLog('✅ [DEBUG] Orchestration parsed:', {
          steps: parsed.steps?.length || 0,
          totalBatches: parsed.total_batches,
        });

        dispatch({ type: 'SET_PLAN', payload: parsed });

        if (!parsed?.steps || parsed.steps.length === 0) {
          debugWarn('⚠️ [DEBUG] No steps to run');
          dispatch({
            type: 'SET_STREAMING_TEXT',
            payload: (s: string) => s + 'No steps to run\n',
          });
          dispatch({ type: 'SET_RUNNING', payload: false });
          dispatch({ type: 'SET_IS_STREAMING', payload: false });
          return;
        }

        for (const step of parsed.steps) {
          debugLog('🎬 [DEBUG] Executing step:', {
            id: step.id,
            goblin: step.goblin,
            task: step.task.substring(0, 50) + '...',
          });

          dispatch({
            type: 'SET_STEP_STATUS',
            payload: { stepId: step.id, status: 'running' },
          });

          // A deadline limits first-response waiting, not authority to execute
          // the same task again. Abort the in-flight browser request instead.
          const controller = new AbortController();
          activeStreamRef.current = controller;
          const deadlineError = new RuntimeStreamUnconfirmedError(
            'Streaming response timed out; the previous outcome is unconfirmed. Retry manually if needed.',
          );
          let onAbort!: () => void;
          const aborted = new Promise<never>((resolve, reject) => {
            onAbort = () => reject(controller.signal.reason ?? deadlineError);
            controller.signal.addEventListener('abort', onAbort, { once: true });
          });
          streamingTimeoutRef.current = setTimeout(() => {
            debugWarn('Streaming response deadline exceeded; aborting without replay.');
            controller.abort(deadlineError);
          }, RESPONSE_START_TIMEOUT_MS);

          try {
            debugLog('Starting streaming execution for step:', step.id);
            const handlers = createStreamingHandlers(step.id, dispatch);
            await Promise.race([
              runtimeClient.executeTaskStreaming(
                step.goblin,
                step.task,
                (chunk) => {
                  if (!controller.signal.aborted) {
                    clearStreamingTimeout();
                    handlers.onChunk(chunk);
                  }
                },
                (final) => {
                  if (!controller.signal.aborted) {
                    clearStreamingTimeout();
                    handlers.onComplete(final);
                  }
                },
                codeInput,
                provider || undefined,
                model || undefined,
                controller.signal,
              ),
              aborted,
            ]);
            if (controller.signal.aborted) {
              throw controller.signal.reason ?? deadlineError;
            }

            dispatch({
              type: 'SET_STEP_STATUS',
              payload: { stepId: step.id, status: 'completed' },
            });
          } catch (stepError: unknown) {
            clearStreamingTimeout();
            debugError(`Step ${step.id} failed:`, stepError);
            dispatch({
              type: 'SET_STREAMING_TEXT',
              payload: (s: string) => s + formatStepError(step.id, stepError),
            });

            // Don't treat provider denial, runtime unavailability, or an
            // unknown terminal outcome as permission to resend the task.
            if (stepError instanceof RuntimeStreamUnconfirmedError) {
              dispatch({
                type: 'SET_STEP_STATUS',
                payload: { stepId: step.id, status: 'failed' },
              });
              break;
            }

            // If streaming fails, try fallback for this step
            const fallbackTriggered = false; // Get from state if needed
            if (!fallbackTriggered) {
              dispatch({ type: 'SET_FALLBACK_TRIGGERED', payload: true });
              dispatch({ type: 'SET_IS_STREAMING', payload: false });
              await fallbackToNonStreaming(orchestration, codeInput);
              break;
            }

            dispatch({
              type: 'SET_STEP_STATUS',
              payload: { stepId: step.id, status: 'failed' },
            });
          } finally {
            clearStreamingTimeout();
            controller.signal.removeEventListener('abort', onAbort);
            if (activeStreamRef.current === controller) activeStreamRef.current = null;
          }
        }
      } catch (err: unknown) {
        debugError('Orchestration failed:', err);
        dispatch({
          type: 'SET_STREAMING_TEXT',
          payload: (s: string) =>
            s + `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        });

        // If parsing fails, try non-streaming fallback
        const fallbackTriggered = false; // Get from state if needed
        if (!fallbackTriggered) {
          dispatch({ type: 'SET_FALLBACK_TRIGGERED', payload: true });
          dispatch({ type: 'SET_IS_STREAMING', payload: false });
          await fallbackToNonStreaming(orchestration, codeInput);
        }
      } finally {
        executionInProgressRef.current = false;
        dispatch({ type: 'SET_RUNNING', payload: false });
        dispatch({ type: 'SET_IS_STREAMING', payload: false });
        clearStreamingTimeout();
      }
    },
    [dispatch, runtimeClient, provider, model, clearStreamingTimeout, fallbackToNonStreaming]
  );

  return {
    executeOrchestration,
    streamingTimeoutRef,
  };
}
/* eslint-enable max-lines-per-function, complexity */
