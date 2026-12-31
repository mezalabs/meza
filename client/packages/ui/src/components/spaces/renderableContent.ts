import {
  type AttachmentInfo,
  parseMessageContent,
  type SpaceRef,
} from '@meza/core';

/** What a decrypted message renders. */
export interface RenderableContent {
  text: string;
  spaceRefs: SpaceRef[] | undefined;
  /** What the sender's message says of each attachment, by ID */
  attachmentMeta: ReadonlyMap<string, AttachmentInfo> | undefined;
}

/**
 * Text, Space references and attachment details to render for a decrypted
 * message. Generated fallback text ("Shared from this channel's Space: …")
 * is hidden when the references themselves are rendered; a caption the
 * sender typed is kept.
 */
export function parseRenderableContent(content: Uint8Array): RenderableContent {
  try {
    const parsed = parseMessageContent(content);
    return {
      text: parsed.spaceRefs && parsed.textIsFallback ? '' : parsed.text,
      spaceRefs: parsed.spaceRefs,
      attachmentMeta: parsed.attachmentMeta,
    };
  } catch {
    return {
      text: new TextDecoder().decode(content),
      spaceRefs: undefined,
      attachmentMeta: undefined,
    };
  }
}
