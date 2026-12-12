import { visibleUnreadCount } from '../notify/prefs.ts';
import { useNotificationPrefsStore } from '../store/notificationPrefs.ts';
import { useNotificationSettingsStore } from '../store/notificationSettings.ts';
import { useReadStateStore } from '../store/read-state.ts';

export interface BadgeAdapter {
  setBadgeCount(count: number): void;
}

let adapter: BadgeAdapter | null = null;
let unsubReadState: (() => void) | null = null;
let unsubSettings: (() => void) | null = null;
let unsubPrefs: (() => void) | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let syncGeneration = 0;

function computeBadgeCount(): number {
  const { badgeMode } = useNotificationSettingsStore.getState();
  if (badgeMode === 'off') return 0;

  const store = useReadStateStore.getState();
  if (badgeMode === 'mentions_dms') {
    return store.getTotalMentionOrDmCount();
  }
  // Muted channels count only the mentions that got through.
  let total = 0;
  for (const [channelId, data] of Object.entries(store.byChannel)) {
    total += visibleUnreadCount(channelId, data);
  }
  return total;
}

function scheduleBadgeUpdate(): void {
  clearTimeout(debounceTimer);
  const gen = syncGeneration;
  debounceTimer = setTimeout(() => {
    if (gen !== syncGeneration || !adapter) return;
    adapter.setBadgeCount(computeBadgeCount());
  }, 150);
}

export function startBadgeSync(badgeAdapter: BadgeAdapter): void {
  stopBadgeSync();
  syncGeneration++;
  adapter = badgeAdapter;

  // Set initial badge count immediately
  adapter.setBadgeCount(computeBadgeCount());

  // Subscribe to read state changes
  unsubReadState = useReadStateStore.subscribe(scheduleBadgeUpdate);

  // Muting or unmuting (or a mute ending) changes what counts.
  unsubPrefs = useNotificationPrefsStore.subscribe(scheduleBadgeUpdate);

  // Subscribe to badge mode changes so switching settings takes effect immediately
  unsubSettings = useNotificationSettingsStore.subscribe((state, prevState) => {
    if (state.badgeMode !== prevState.badgeMode) {
      scheduleBadgeUpdate();
    }
  });
}

export function stopBadgeSync(): void {
  clearTimeout(debounceTimer);
  unsubReadState?.();
  unsubSettings?.();
  unsubPrefs?.();
  unsubPrefs = null;
  unsubReadState = null;
  unsubSettings = null;
  adapter?.setBadgeCount(0);
  adapter = null;
}
