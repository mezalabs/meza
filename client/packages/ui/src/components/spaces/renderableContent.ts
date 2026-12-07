import { parseMessageContent, type SpaceRef } from '@meza/core';

/**
 * Text and Space references to render for a decrypted message. Generated
 * fallback text ("Shared from this channel's Space: …") is hidden when the
 * references themselves are rendered; a caption the sender typed is kept.
 */
export function parseRenderableContent(content: Uint8Array): {
  text: string;
  spaceRefs: SpaceRef[] | undefined;
} {
  try {
    const parsed = parseMessageContent(content);
    if (parsed.spaceRefs) {
      return {
        text: parsed.textIsFallback ? '' : parsed.text,
        spaceRefs: parsed.spaceRefs,
      };
    }
    return { text: parsed.text, spaceRefs: undefined };
  } catch {
    return { text: new TextDecoder().decode(content), spaceRefs: undefined };
  }
}
