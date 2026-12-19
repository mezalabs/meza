import type {
  Fragment,
  Node as ProseMirrorNode,
  Schema,
} from 'prosemirror-model';
import { type MezaToken, splitTokens } from '../../../utils/mezaTokens.ts';
import type {
  ChannelLinkAttrs,
  CustomEmojiAttrs,
  MentionAttrs,
} from './schema.ts';

/* ------------------------------------------------------------------ */
/*  serializeDoc                                                      */
/* ------------------------------------------------------------------ */

/** One inline node in the wire format; `null` for a node that isn't inline. */
function inlineText(node: ProseMirrorNode): string | null {
  if (node.isText) return node.text ?? '';
  switch (node.type.name) {
    case 'mention': {
      const { id, type } = node.attrs as MentionAttrs;
      if (type === 'everyone') return '@everyone';
      if (type === 'role') return `<@&${id}>`;
      return `<@${id}>`;
    }
    case 'customEmoji': {
      const { id, name, animated } = node.attrs as CustomEmojiAttrs;
      return animated ? `<a:${name}:${id}>` : `<:${name}:${id}>`;
    }
    case 'channelLink': {
      const { id } = node.attrs as ChannelLinkAttrs;
      return `<#${id}>`;
    }
    default:
      return null;
  }
}

function paragraphText(para: ProseMirrorNode): string {
  let text = '';
  para.descendants((node) => {
    const t = inlineText(node);
    if (t === null) return true;
    text += t;
    return false;
  });
  return text;
}

export function serializeDoc(doc: ProseMirrorNode): string {
  const paragraphs: string[] = [];
  for (let i = 0; i < doc.childCount; i++) {
    paragraphs.push(paragraphText(doc.child(i)));
  }
  return paragraphs.join('\n');
}

/**
 * A fragment in the wire format, one line per paragraph. A slice of the
 * composer holds paragraphs, or bare inline nodes when a single mention or
 * emoji is selected.
 */
export function serializeFragment(fragment: Fragment): string {
  const lines: string[] = [];
  let inline: string | null = null;
  fragment.forEach((node) => {
    if (node.isBlock) {
      if (inline !== null) lines.push(inline);
      inline = null;
      lines.push(paragraphText(node));
    } else {
      inline = (inline ?? '') + (inlineText(node) ?? '');
    }
  });
  if (inline !== null) lines.push(inline);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/*  deserializeText                                                   */
/* ------------------------------------------------------------------ */

/** A backtick code span, whose tokens stay as typed. */
const CODE_SPAN_RE = /(`[^`]*`)/;

function tokenToNode(token: MezaToken, schema: Schema): ProseMirrorNode {
  switch (token.type) {
    case 'channel':
      return schema.nodes.channelLink.create({ id: token.id });
    case 'emoji': {
      const { id, name, animated } = token;
      return schema.nodes.customEmoji.create({ id, name, animated });
    }
    case 'everyone':
      return schema.nodes.mention.create({ id: '', type: 'everyone' });
    default:
      return schema.nodes.mention.create({ id: token.id, type: token.type });
  }
}

export function deserializeText(text: string, schema: Schema): ProseMirrorNode {
  const paragraphs = text.split('\n').map((line) => {
    // Splitting on a capture group puts the code spans at odd indexes.
    const parts = line
      .split(CODE_SPAN_RE)
      .flatMap((run, i) => (i % 2 ? [run] : splitTokens(run)));
    const children = parts.map((p) =>
      typeof p === 'string' ? schema.text(p) : tokenToNode(p, schema),
    );
    return schema.nodes.paragraph.create(null, children);
  });
  return schema.nodes.doc.create(null, paragraphs);
}

/* ------------------------------------------------------------------ */
/*  wireFormatLength                                                  */
/* ------------------------------------------------------------------ */

export function wireFormatLength(doc: ProseMirrorNode): number {
  let length = 0;

  doc.descendants((node) => {
    if (node.isText) {
      length += (node.text ?? '').length;
      return false;
    }

    switch (node.type.name) {
      case 'mention': {
        const { type } = node.attrs as MentionAttrs;
        if (type === 'everyone')
          length += 9; // @everyone
        else if (type === 'role')
          length += 30; // <@& (3) + 26 + > (1)
        else length += 29; // <@ (2) + 26 + > (1)
        return false;
      }
      case 'customEmoji': {
        const { id, name, animated } = node.attrs as CustomEmojiAttrs;
        // <:name:id> = 4 + name + id, <a:name:id> = 5 + name + id
        length += name.length + id.length + (animated ? 5 : 4);
        return false;
      }
      case 'channelLink': {
        const { id } = node.attrs as ChannelLinkAttrs;
        // <#id> = 3 + id
        length += id.length + 3;
        return false;
      }
      default:
        return true;
    }
  });

  // Newlines between paragraphs
  length += Math.max(0, doc.childCount - 1);

  return length;
}
