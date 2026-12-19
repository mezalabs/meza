/**
 * Voice keybinds that work while another app has focus.
 *
 * The renderer sends the voice binds while it is in a call. Keys are matched
 * here, in the main process, and the renderer only hears which bind was
 * pressed or released, never a key. How keys are read is up to the KeySource.
 *
 * No Electron imports: this is the part the tests cover. The wiring is in
 * voiceHotkeysIpc.ts.
 */

/**
 * The only binds that may be global. SYNC: the keybinds marked `global` in
 * client/packages/core/src/keybinds/keybinds.ts (@meza/desktop does not depend
 * on @meza/core).
 */
const GLOBAL_IDS: ReadonlySet<string> = new Set([
  'toggle-mute',
  'toggle-deafen',
  'push-to-mute',
  'push-to-deafen',
]);

/** A Windows virtual-key code. */
type VirtualKey = number;

export interface VoiceHotkeyBind {
  id: string;
  /** Hotkey string as stored by the renderer: 'ctrl+shift+m', 'f9'. */
  keys: string;
}

export interface VoiceHotkeyEvent {
  id: string;
  phase: 'press' | 'release';
}

/** Modifier bits. The first three are VkKeyScanEx's shift state. */
const SHIFT = 1;
const CTRL = 2;
const ALT = 4;
const META = 8;

export interface CharKey {
  /** 0 when only the number pad types the character, or nothing does. */
  vk: VirtualKey;
  /** Modifier bits the keyboard layout needs to type the character. */
  modifiers: number;
  /** Whether the number pad's decimal key types it: '.' or ','. */
  decimal: boolean;
}

/** Reads the state of keys system-wide. */
export interface KeySource {
  /**
   * Watch exactly these keys until stop(). Report only changes to them: a
   * modifier as its generic code (VK_SHIFT, not VK_LSHIFT), and before the key
   * it goes with. A key that can no longer be seen (lock screen, an app
   * running as administrator) must be reported as up. onLost says that no more
   * keys will come; it is not called after stop().
   */
  start(
    watch: readonly VirtualKey[],
    onKey: (vk: VirtualKey, down: boolean) => void,
    onLost: () => void,
  ): void;
  /** Stop reading keys, and drop lookups still under way. */
  stop(): void;
  /** The key that types a character in the current layout. Null if unknown. */
  charToKey(char: string): Promise<CharKey | null>;
}

const VK_DECIMAL = 0x6e;

/** Modifier keys, by generic code, and their bits. */
const MODIFIER_KEYS: ReadonlyMap<VirtualKey, number> = new Map([
  [0x10, SHIFT],
  [0x11, CTRL],
  [0x12, ALT],
  [0x5b, META], // left and right Windows key
  [0x5c, META],
]);

const MODIFIER_NAMES: ReadonlyMap<string, number> = new Map([
  ['shift', SHIFT],
  ['ctrl', CTRL],
  ['mod', CTRL],
  ['alt', ALT],
  ['meta', META],
]);

/** Names the renderer stores (KeyboardEvent.key, lowercased) to their keys. */
const NAMED_KEYS: Record<string, VirtualKey> = {
  backspace: 0x08,
  tab: 0x09,
  enter: 0x0d,
  pause: 0x13,
  capslock: 0x14,
  escape: 0x1b,
  space: 0x20,
  pageup: 0x21,
  pagedown: 0x22,
  end: 0x23,
  home: 0x24,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  printscreen: 0x2c,
  insert: 0x2d,
  delete: 0x2e,
  contextmenu: 0x5d,
  numlock: 0x90,
  scrolllock: 0x91,
  audiovolumemute: 0xad,
  audiovolumedown: 0xae,
  audiovolumeup: 0xaf,
  mediatracknext: 0xb0,
  mediatrackprevious: 0xb1,
  mediastop: 0xb2,
  mediaplaypause: 0xb3,
};

/** Characters the number pad types too; KeyboardEvent.key doesn't say which. */
const NUMPAD_KEYS: Record<string, VirtualKey> = {
  '*': 0x6a,
  '-': 0x6d,
  '/': 0x6f,
};

interface ResolvedBind {
  id: string;
  vks: VirtualKey[];
  modifiers: number;
}

async function resolveBind(
  { id, keys }: VoiceHotkeyBind,
  source: KeySource,
): Promise<ResolvedBind | null> {
  const parts = keys.toLowerCase().split('+');
  const key = parts.pop() ?? '';
  let modifiers = 0;
  for (const name of parts) modifiers |= MODIFIER_NAMES.get(name) ?? 0;

  const vks: VirtualKey[] = [];
  const fn = /^f([1-9]|1\d|2[0-4])$/.exec(key);
  if (fn) {
    vks.push(0x6f + Number(fn[1]));
  } else if (Object.hasOwn(NAMED_KEYS, key)) {
    vks.push(NAMED_KEYS[key]);
  } else if (/^[a-z]$/.test(key)) {
    // By code, so that a layout without Latin letters still has the defaults.
    vks.push(key.toUpperCase().charCodeAt(0));
  } else if ([...key].length === 1) {
    const typed = await source.charToKey(key);
    // Without the layout's own modifiers in the bind, the character came from
    // another key (the number pad): binding this one would fire on, say, 8
    // for a bind recorded as *.
    if (typed?.vk && (typed.modifiers & ~modifiers) === 0) vks.push(typed.vk);
    if (typed?.decimal) vks.push(VK_DECIMAL);
    if (/^\d$/.test(key)) vks.push(0x60 + Number(key));
    else if (Object.hasOwn(NUMPAD_KEYS, key)) vks.push(NUMPAD_KEYS[key]);
  }
  return vks.length > 0 ? { id, vks, modifiers } : null;
}

/** Checks what the renderer sent. Null when it is not a list of voice binds. */
export function parseBinds(input: unknown): VoiceHotkeyBind[] | null {
  if (!Array.isArray(input) || input.length > GLOBAL_IDS.size) return null;
  const binds = new Map<string, VoiceHotkeyBind>();
  for (const item of input as unknown[]) {
    if (typeof item !== 'object' || item === null) return null;
    const { id, keys } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !GLOBAL_IDS.has(id) || binds.has(id)) {
      return null;
    }
    if (typeof keys !== 'string' || keys.length > 64) return null;
    binds.set(id, { id, keys });
  }
  return [...binds.values()];
}

export class VoiceHotkeys {
  private binds: ResolvedBind[] = [];
  private readonly down = new Set<VirtualKey>();
  /** Pressed binds, and the key that holds each one. */
  private readonly held = new Map<string, VirtualKey>();
  /** Counts setBinds and stop calls, so a lookup that is overtaken is dropped. */
  private turn = 0;

  constructor(
    private readonly source: KeySource,
    private readonly emit: (event: VoiceHotkeyEvent) => void,
  ) {}

  /** Replace the binds. With none, no key is read at all. */
  async setBinds(binds: readonly VoiceHotkeyBind[]): Promise<void> {
    this.stop();
    const turn = this.turn;
    const resolved = await Promise.all(
      binds.map((bind) => resolveBind(bind, this.source)),
    );
    if (turn !== this.turn) return;
    this.binds = resolved.filter((bind) => bind !== null);
    if (this.binds.length === 0) {
      this.source.stop(); // it may have been started for the lookups
      return;
    }
    const watch = new Set([
      ...MODIFIER_KEYS.keys(),
      ...this.binds.flatMap((bind) => bind.vks),
    ]);
    this.source.start(
      [...watch],
      (vk, down) => this.onKey(vk, down),
      () => this.stop(),
    );
  }

  stop(): void {
    this.turn++;
    this.source.stop();
    this.binds = [];
    this.releaseAll();
  }

  /** Let go of every held bind, for when key-ups may have been missed. */
  releaseAll(): void {
    this.down.clear();
    const ids = [...this.held.keys()];
    this.held.clear();
    for (const id of ids) this.emit({ id, phase: 'release' });
  }

  private onKey(vk: VirtualKey, down: boolean): void {
    if (down === this.down.has(vk)) return; // auto-repeat
    if (!down) {
      this.down.delete(vk);
      // The key alone ends a hold: its modifiers may be let go in any order.
      for (const [id, heldBy] of this.held) {
        if (heldBy !== vk) continue;
        this.held.delete(id);
        this.emit({ id, phase: 'release' });
      }
      return;
    }
    this.down.add(vk);
    const bind = this.match(vk);
    if (!bind || this.held.has(bind.id)) return;
    this.held.set(bind.id, vk);
    this.emit({ id: bind.id, phase: 'press' });
  }

  private match(vk: VirtualKey): ResolvedBind | undefined {
    let modifiers = 0;
    for (const key of this.down) modifiers |= MODIFIER_KEYS.get(key) ?? 0;
    const candidates = this.binds.filter((bind) => bind.vks.includes(vk));
    const exact = candidates.find((bind) => bind.modifiers === modifiers);
    if (exact || modifiers & META) return exact;
    // A bind of one key also works with modifiers held: in a game those are
    // sprint and crouch, and voice has to keep working meanwhile.
    return candidates.find((bind) => bind.modifiers === 0);
  }
}
