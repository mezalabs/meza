/**
 * Owns when the voice E2EE key is set and cleared.
 *
 * Clearing means setting an empty key, and LiveKit still derives a working AES
 * key from that, one anybody could compute. Cleared while the room is
 * connected, the last frames we send are encrypted with it, and the last ones
 * we receive fail to decrypt. So the key is only cleared once the room has
 * hung up, and not if another join has set its own key by then.
 */
export function createVoiceKey(setKey: (key: ArrayBuffer) => Promise<unknown>) {
  let joins = 0;

  return {
    /** Use `key` for the call being joined. */
    async set(key: ArrayBuffer): Promise<void> {
      joins++;
      await setKey(key);
    },

    /** Clear the key once `hungUp` settles (at once if there is no room). */
    async clearAfter(hungUp?: Promise<unknown>): Promise<void> {
      const leaving = joins;
      try {
        await hungUp;
      } catch {
        // A failed hang-up still ends the call.
      }
      if (leaving === joins) await setKey(new ArrayBuffer(0));
    },
  };
}
