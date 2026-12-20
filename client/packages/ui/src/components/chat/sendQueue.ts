/**
 * Sends a composer's messages one at a time, in the order they were entered.
 *
 * The composer clears as soon as a text message is entered, so the next one
 * can be typed and entered while that one is still on its way, and waits its
 * turn. One that fails doesn't hold back those behind it.
 */
export class SendQueue {
  private last: Promise<void> = Promise.resolve();

  /**
   * Join the queue. Resolves when every send before this one has finished,
   * with the function to call, once, when this one has, however it ended.
   */
  async turn(): Promise<() => void> {
    const before = this.last;
    let next = () => {};
    this.last = new Promise((resolve) => {
      next = resolve;
    });
    await before;
    return next;
  }
}
