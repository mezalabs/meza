/**
 * Concurrency-limited media fetch queue.
 *
 * When a channel has many images, dozens of thumbnail requests fire at once,
 * overwhelming the server rate limiter (429). This queue limits concurrent
 * in-flight requests so the client stays within the server's rate budget.
 *
 * Concurrency of 6 is chosen to stay within the server's RPC rate limit
 * (10 req/s, burst 20) while keeping thumbnail loading responsive.
 *
 * Ordering, so what the user is looking at loads first:
 * - Waiting tasks start in priority order, then in the order they were
 *   queued. Tasks start in a microtask, so everything queued in the same
 *   turn (a channel's thumbnails, from one React commit) is sorted together
 *   rather than started in the order the components happened to mount.
 * - Background tasks (priority `near` or lower) start only while nothing
 *   more urgent is running or waiting, so a prefetch never shares bandwidth
 *   with an image on screen.
 * - A waiting task can be raised to a more urgent priority, by its key. It
 *   keeps its place among tasks of that priority, by when it was queued.
 * - A task whose signal aborts before it starts is dropped without running.
 */

/** Lower starts sooner. */
export const MediaPriority = {
  /** Something the user asked for: the viewer, a download, a video. */
  user: 0,
  /** A thumbnail on screen. */
  visible: 1,
  /** A thumbnail just off screen, loading ahead of a scroll (background). */
  near: 2,
} as const;

export interface MediaTaskOptions {
  priority?: number;
  signal?: AbortSignal;
}

interface QueueOptions extends MediaTaskOptions {
  /** Names the task for `raise`. */
  key?: string;
}

/**
 * Why `signal` aborted. `signal.reason` is undefined before Safari 15.4, so
 * an AbortError stands in.
 */
export function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

interface Waiting {
  key?: string;
  priority: number;
  seq: number;
  start: () => void;
}

export function makeMediaQueue(max: number) {
  let active = 0;
  /** Running tasks more urgent than background */
  let activeForeground = 0;
  let seq = 0;
  let scheduled = false;
  const waiting: Waiting[] = [];

  const isBackground = (priority: number) => priority >= MediaPriority.near;

  function mostUrgent(): number {
    let best = 0;
    for (let i = 1; i < waiting.length; i++) {
      const w = waiting[i];
      const b = waiting[best];
      if (
        w.priority < b.priority ||
        (w.priority === b.priority && w.seq < b.seq)
      )
        best = i;
    }
    return best;
  }

  function next() {
    scheduled = false;
    while (active < max && waiting.length > 0) {
      const i = mostUrgent();
      const task = waiting[i];
      // The most urgent task is background: wait for the foreground to go
      // quiet. Nothing more urgent is waiting, or it would have been picked.
      if (isBackground(task.priority) && activeForeground > 0) return;
      waiting.splice(i, 1);
      task.start();
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(next);
  }

  /**
   * Move the waiting tasks queued under `key` up to `priority`. Never lowers
   * a priority, and leaves tasks already running alone.
   */
  function raise(key: string, priority: number) {
    for (const task of waiting) {
      if (task.key === key && priority < task.priority) {
        task.priority = priority;
        schedule(); // it may have been held back as background
      }
    }
  }

  const enqueue = <T>(
    fn: () => Promise<T>,
    opts: QueueOptions = {},
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const { key, signal, priority = MediaPriority.user } = opts;
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      const onAbort = () => {
        const i = waiting.indexOf(entry);
        if (i >= 0) {
          waiting.splice(i, 1);
          reject(abortError(signal as AbortSignal));
          schedule(); // a background task may have been waiting behind it
        }
      };
      const entry: Waiting = {
        key,
        priority,
        seq: seq++,
        start: () => {
          signal?.removeEventListener('abort', onAbort);
          // Decided here, not when queued: the task may have been raised.
          const foreground = !isBackground(entry.priority);
          active++;
          if (foreground) activeForeground++;
          let run: Promise<T>;
          try {
            run = fn();
          } catch (err) {
            run = Promise.reject(err);
          }
          run.then(resolve, reject).finally(() => {
            active--;
            if (foreground) activeForeground--;
            schedule();
          });
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      waiting.push(entry);
      schedule();
    });

  return Object.assign(enqueue, { raise });
}

/** Singleton queue — limits concurrent media fetches across the app. */
export const enqueueMedia = makeMediaQueue(6);
