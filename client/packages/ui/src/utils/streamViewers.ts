/**
 * "Someone started/stopped watching your stream" notices.
 *
 * A viewer's stream pane sends the streamer a LiveKit data message on
 * STREAM_VIEWER_TOPIC when it starts and stops showing their screen
 * share. The server never sees these; only the two clients do. Each message
 * names the share it is about by its track SID, which LiveKit assigns per
 * publication, so a new share from the same person has a new SID. A notice
 * about a share that has ended, or about any other share, is never shown.
 *
 * Older clients send no `trackSid`. The streamer still counts their join
 * while it is sharing, and their leave only if they joined the share that
 * is live now.
 */

export const STREAM_VIEWER_TOPIC = 'meza:stream-viewer';

export type StreamViewerNotice = 'join' | 'leave';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The message a viewer sends about watching the share `trackSid`. */
export function encodeViewerNotice(
  type: StreamViewerNotice,
  trackSid: string,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(JSON.stringify({ type, trackSid }));
}

const LEAVE_DEFER_MS = 100;

/**
 * The viewer-side record of what each stream pane has told its streamer.
 * Closing a pane defers its leave briefly, so moving a pane (unmount, then
 * mount in the same commit) cancels it instead of sounding a leave and a join.
 */
export function createViewerNotices(opts: {
  send: (to: string, type: StreamViewerNotice, trackSid: string) => void;
  /** Whether `streamer` still publishes the share `trackSid`. */
  isLive: (streamer: string, trackSid: string) => boolean;
}) {
  /** Deferred leaves, by `streamer:trackSid`. */
  const pendingLeaves = new Map<string, ReturnType<typeof setTimeout>>();

  return {
    /** A pane began showing `streamer`'s share `trackSid`. */
    watch(streamer: string, trackSid: string) {
      const key = `${streamer}:${trackSid}`;
      const pending = pendingLeaves.get(key);
      if (pending) {
        // The same share, remounted: they were told already.
        clearTimeout(pending);
        pendingLeaves.delete(key);
        return;
      }
      opts.send(streamer, 'join', trackSid);
    },

    /**
     * A pane stopped showing `streamer`'s share `trackSid`: it closed, or
     * the share ended. Only a share still live hears about it, so a viewer
     * on an ended stream can close its pane without a word to the streamer.
     */
    unwatch(streamer: string, trackSid: string) {
      const key = `${streamer}:${trackSid}`;
      const timer = setTimeout(() => {
        pendingLeaves.delete(key);
        if (opts.isLive(streamer, trackSid)) {
          opts.send(streamer, 'leave', trackSid);
        }
      }, LEAVE_DEFER_MS);
      pendingLeaves.set(key, timer);
    },
  };
}

/**
 * The streamer's side: who is watching the share that is live now. Viewers
 * belong to one share; when it ends they are forgotten, and no later notice
 * about it sounds.
 */
export function createViewerTracker() {
  let liveSid: string | undefined;
  const viewers = new Set<string>();

  return {
    /**
     * A notice `payload` from `viewer`, while your live share is `ownSid`
     * (undefined when you are not sharing). Returns the notice to sound,
     * or null for one to ignore.
     */
    receive(
      payload: Uint8Array,
      viewer: string | undefined,
      ownSid: string | undefined,
    ): StreamViewerNotice | null {
      if (ownSid !== liveSid) {
        liveSid = ownSid;
        viewers.clear();
      }
      if (!viewer || !ownSid) return null;
      let msg: unknown;
      try {
        msg = JSON.parse(decoder.decode(payload));
      } catch {
        return null;
      }
      if (typeof msg !== 'object' || msg === null) return null;
      const { type, trackSid } = msg as { type?: unknown; trackSid?: unknown };
      // Without a trackSid it is from a client that doesn't send one.
      if (trackSid !== undefined && trackSid !== ownSid) return null;
      if (type === 'join') {
        if (viewers.has(viewer)) return null;
        viewers.add(viewer);
        return 'join';
      }
      if (type === 'leave') {
        return viewers.delete(viewer) ? 'leave' : null;
      }
      return null;
    },

    /** `viewer` left the call. They are no longer watching; nothing sounds. */
    forget(viewer: string) {
      viewers.delete(viewer);
    },
  };
}
