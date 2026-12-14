import { describe, expect, it } from 'vitest';
import { MediaPriority, makeMediaQueue } from './media-queue.ts';

/** A task that records when it starts and finishes when told to. */
function deferredTask(started: string[], name: string) {
  let finish: (v: string) => void = () => {};
  const fn = () => {
    started.push(name);
    return new Promise<string>((r) => {
      finish = r;
    });
  };
  return { fn, finish: () => finish(name) };
}

/** Let queued microtasks and promise callbacks run. */
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('makeMediaQueue', () => {
  it('runs at most `max` tasks at once', async () => {
    const queue = makeMediaQueue(2);
    const started: string[] = [];
    const tasks = ['a', 'b', 'c'].map((n) => deferredTask(started, n));
    const results = tasks.map((t) => queue(t.fn));
    await tick();
    expect(started).toEqual(['a', 'b']);
    tasks[0].finish();
    await expect(results[0]).resolves.toBe('a');
    await tick();
    expect(started).toEqual(['a', 'b', 'c']);
    tasks[1].finish();
    tasks[2].finish();
    await expect(Promise.all(results)).resolves.toEqual(['a', 'b', 'c']);
  });

  it('sorts tasks queued in the same turn before starting any', async () => {
    // Free slots, but the on-screen task was queued last: it still goes first.
    const queue = makeMediaQueue(1);
    const started: string[] = [];
    const old = deferredTask(started, 'old-visible');
    const newest = deferredTask(started, 'new-user');
    queue(old.fn, { priority: MediaPriority.visible });
    queue(newest.fn);
    await tick();
    expect(started).toEqual(['new-user']);
  });

  it('starts waiting tasks by priority, then in queue order', async () => {
    const queue = makeMediaQueue(1);
    const started: string[] = [];
    const blocker = deferredTask(started, 'blocker');
    queue(blocker.fn);
    await tick();
    const visible2 = deferredTask(started, 'visible2');
    const visible1 = deferredTask(started, 'visible1');
    const user = deferredTask(started, 'user');
    const all = [
      queue(visible1.fn, { priority: MediaPriority.visible }),
      queue(visible2.fn, { priority: MediaPriority.visible }),
      queue(user.fn), // defaults to user
    ];
    for (const t of [blocker, user, visible1, visible2]) {
      t.finish();
      await tick();
    }
    await Promise.all(all);
    expect(started).toEqual(['blocker', 'user', 'visible1', 'visible2']);
  });

  it('holds background tasks while anything more urgent is running', async () => {
    const queue = makeMediaQueue(6);
    const started: string[] = [];
    const visible = deferredTask(started, 'visible');
    const near1 = deferredTask(started, 'near1');
    const near2 = deferredTask(started, 'near2');
    queue(near1.fn, { priority: MediaPriority.near });
    queue(visible.fn, { priority: MediaPriority.visible });
    queue(near2.fn, { priority: MediaPriority.near });
    await tick();
    // Slots are free, but the prefetches wait for the on-screen image.
    expect(started).toEqual(['visible']);
    visible.finish();
    await tick();
    expect(started).toEqual(['visible', 'near1', 'near2']);
    near1.finish();
    near2.finish();
  });

  it('lets foreground work start beside a running background task', async () => {
    const queue = makeMediaQueue(6);
    const started: string[] = [];
    const near = deferredTask(started, 'near');
    queue(near.fn, { priority: MediaPriority.near });
    await tick();
    const visible = deferredTask(started, 'visible');
    queue(visible.fn, { priority: MediaPriority.visible });
    await tick();
    expect(started).toEqual(['near', 'visible']);
    near.finish();
    visible.finish();
  });

  it('drops a waiting task whose signal aborts, without running it', async () => {
    const queue = makeMediaQueue(1);
    const started: string[] = [];
    const blocker = deferredTask(started, 'blocker');
    queue(blocker.fn);
    await tick();
    const dropped = deferredTask(started, 'dropped');
    const after = deferredTask(started, 'after');
    const controller = new AbortController();
    const droppedResult = queue(dropped.fn, { signal: controller.signal });
    const afterResult = queue(after.fn);
    controller.abort();
    await expect(droppedResult).rejects.toMatchObject({ name: 'AbortError' });
    blocker.finish();
    await tick();
    after.finish();
    await expect(afterResult).resolves.toBe('after');
    expect(started).toEqual(['blocker', 'after']);
  });

  it('rejects at once when the signal has already aborted', async () => {
    const queue = makeMediaQueue(1);
    const started: string[] = [];
    const t = deferredTask(started, 'a');
    await expect(
      queue(t.fn, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await tick();
    expect(started).toEqual([]);
  });

  it('frees the slot when a task fails or throws', async () => {
    const queue = makeMediaQueue(1);
    await expect(
      queue(() => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    await expect(
      queue(() => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    await expect(queue(() => Promise.resolve('ok'))).resolves.toBe('ok');
  });
});
