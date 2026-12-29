import { useRetrySignal } from '@meza/core';
import { useCallback, useEffect, useState } from 'react';

/**
 * For a download made in an effect, which useMediaImage can't try again.
 * Call `begin` when the download starts, and the function it returns if it
 * fails. `attempt` goes up when a failed one is worth another try (see
 * useRetrySignal): put it in the effect's dependencies.
 */
export function useRetryAttempt(): {
  attempt: number;
  failed: boolean;
  begin: () => () => void;
} {
  const [attempt, setAttempt] = useState(0);
  // The signal's `tries` when the failed download began. Not when it failed:
  // one cut off in the background may only report it once the app is back,
  // after the signal.
  const [failedAt, setFailedAt] = useState<number | null>(null);

  useEffect(() => {
    if (failedAt === null) return;
    const retry = () => setAttempt((a) => a + 1);
    if (useRetrySignal.getState().tries !== failedAt) {
      retry();
      return;
    }
    return useRetrySignal.subscribe(retry);
  }, [failedAt]);

  const begin = useCallback(() => {
    setFailedAt(null);
    const { tries } = useRetrySignal.getState();
    return () => setFailedAt(tries);
  }, []);

  return { attempt, failed: failedAt !== null, begin };
}
