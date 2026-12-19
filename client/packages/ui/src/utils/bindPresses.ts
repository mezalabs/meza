/**
 * The desktop app reports a press later than the DOM does, which may be after
 * the window lost focus. Within this time it is the press the DOM had.
 */
const SAME_PRESS_MS = 500;

/**
 * Presses of keybinds whose keys are seen in two places: DOM events while the
 * window has focus, and the desktop app's global key events. Each press acts
 * once, and a hold (push-to-mute, push-to-deafen) that starts in one place
 * carries on in the other when the focus changes.
 */
export class BindPresses<Id extends string> {
  /** Holds that were pressed and not yet released. */
  private readonly active = new Set<Id>();
  /** The physical key (KeyboardEvent.code) that holds each bind in the DOM. */
  private readonly domCodes = new Map<Id, string>();
  private readonly globalDown = new Set<Id>();
  /** When the DOM last had a press that a late global one could repeat. */
  private readonly domPressedAt = new Map<Id, number>();

  constructor(
    private readonly isHold: (id: Id) => boolean,
    private readonly onPress: (id: Id) => void,
    private readonly onRelease: (id: Id) => void,
  ) {}

  domDown(id: Id, code: string): void {
    this.domPressedAt.set(id, performance.now());
    if (this.isHold(id)) this.domCodes.set(id, code);
    this.press(id);
  }

  /** By code: key changes when a modifier is let go first ('?' to '/'). */
  domUp(code: string): void {
    for (const [id, heldBy] of this.domCodes) {
      if (heldBy === code) this.release(id);
    }
  }

  /** The window lost focus, so it gets no key-up. The global keys may. */
  blur(): void {
    for (const id of this.domCodes.keys()) {
      if (this.globalDown.has(id)) {
        this.domCodes.delete(id);
      } else {
        this.release(id);
        // If its global press is still to come, that one resumes the hold.
        this.domPressedAt.delete(id);
      }
    }
  }

  /** While focused the DOM acts, so then only remember the key. */
  globalPress(id: Id, focused: boolean): void {
    this.globalDown.add(id);
    const sinceDom =
      performance.now() - (this.domPressedAt.get(id) ?? -Infinity);
    if (!focused && sinceDom > SAME_PRESS_MS) this.press(id);
  }

  /**
   * While the DOM holds the bind this can be the late release of an earlier
   * tap. The key-up or blur ends the hold then.
   */
  globalRelease(id: Id): void {
    if (this.domCodes.has(id)) this.globalDown.delete(id);
    else this.release(id);
  }

  releaseAll(): void {
    for (const id of this.active) this.release(id);
    this.globalDown.clear();
  }

  private press(id: Id): void {
    if (this.active.has(id)) return;
    if (this.isHold(id)) this.active.add(id);
    this.onPress(id);
  }

  private release(id: Id): void {
    this.domCodes.delete(id);
    this.globalDown.delete(id);
    if (this.active.delete(id)) this.onRelease(id);
  }
}
