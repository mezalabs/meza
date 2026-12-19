import type { Nodes } from 'mdast';
import { remark } from 'remark';
import remarkGfm from 'remark-gfm';
import stripMarkdownPlugin from 'strip-markdown';
import type { TextPart } from '../../utils/mezaTokens.ts';
import {
  type MezaSpoilerNode,
  remarkMezaSpoiler,
} from './remarkMezaSpoiler.ts';
import { type MezaTokenNode, remarkMezaTokens } from './remarkMezaTokens.ts';

const processor = remark()
  .use(remarkGfm)
  // In the message renderer's order, so a preview hides what a message hides.
  .use(remarkMezaSpoiler)
  .use(remarkMezaTokens)
  .use(stripMarkdownPlugin);

/**
 * A message's markdown as plain text and tokens, formatting removed, for
 * preview contexts (reply bars, pinned message snippets). joinParts puts the
 * names in; usePlainText does both and keeps the names current.
 * Spoiler content is replaced with [spoiler] to avoid leaking hidden text.
 */
export function markdownParts(text: string): TextPart[] {
  const tree = processor.runSync(processor.parse(text));
  const parts: TextPart[] = [];
  // Stripping leaves paragraphs of text, tokens and spoilers.
  for (const block of tree.children) {
    const inline = inlineParts(block);
    if (inline.length === 0) continue;
    if (parts.length > 0) parts.push('\n\n');
    parts.push(...inline);
  }
  return parts;
}

function inlineParts(
  node: Nodes | MezaTokenNode | MezaSpoilerNode,
): TextPart[] {
  if (node.type === 'mezaSpoiler') return ['[spoiler]'];
  if (node.type === 'mezaToken') return [node.token];
  if ('value' in node) return node.value ? [node.value] : [];
  if ('children' in node) return node.children.flatMap(inlineParts);
  return [];
}
