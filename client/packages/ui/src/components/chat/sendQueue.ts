/**
 * Sends a composer's messages one at a time, in the order they were entered.
 *
 * The composer clears as soon as a text message is entered, so the next one
 * can be typed and entered while that one is still on its way. It has to wait
 * its turn rather than be turned away: its text is nowhere else by then.
 */
export class SendQueue {
  private last: Promise<void> = Promise.resolve();
  private count = 0;

  /** Whether a send is under way or waiting. */
  get busy(): boolean {
    return this.count > 0;
  }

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
    this.count++;
    await before;
    return () => {
      this.count--;
      next();
    };
  }
}
