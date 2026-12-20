import { describe, expect, it } from 'vitest';
import { SendQueue } from './sendQueue.ts';

/** A send that takes until `done` is called, as over a slow connection. */
function slowSend(queue: SendQueue, text: string, sent: string[]) {
  let done = () => {};
  const network = new Promise<void>((resolve) => {
    done = resolve;
  });
  const result = (async () => {
    const finished = await queue.turn();
    try {
      await network;
      sent.push(text);
    } finally {
      finished();
    }
  })();
  return { done, result };
}

describe('SendQueue', () => {
  it('sends a message entered while the last one is still on its way', async () => {
    const queue = new SendQueue();
    const sent: string[] = [];
    const one = slowSend(queue, 'one', sent);
    const two = slowSend(queue, 'two', sent);
    const three = slowSend(queue, 'three', sent);
    expect(queue.busy).toBe(true);

    // The later ones are ready first; they still go in the order entered.
    three.done();
    two.done();
    await Promise.resolve();
    expect(sent).toEqual([]);
    one.done();
    await Promise.all([one.result, two.result, three.result]);
    expect(sent).toEqual(['one', 'two', 'three']);
    expect(queue.busy).toBe(false);
  });

  it('goes on after a send that failed', async () => {
    const queue = new SendQueue();
    const failed = (async () => {
      const finished = await queue.turn();
      try {
        throw new Error('offline');
      } finally {
        finished();
      }
    })();
    const sent: string[] = [];
    const next = slowSend(queue, 'next', sent);
    next.done();
    await expect(failed).rejects.toThrow('offline');
    await next.result;
    expect(sent).toEqual(['next']);
    expect(queue.busy).toBe(false);
  });
});
