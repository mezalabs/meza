import type { Link, Node, Parent, PhrasingContent, Root, Text } from 'mdast';
import { visit } from 'unist-util-visit';

/**
 * Custom MDAST node representing spoiler text.
 *
 * It holds whatever inline content was between the markers, formatting and
 * links included. Plugins that run later (mentions, emoji) apply inside the
 * spoiler too.
 */
export interface MezaSpoilerNode {
  type: 'mezaSpoiler';
  data: {
    hName: 'meza-spoiler';
  };
  children: PhrasingContent[];
}

/** Within one line, and around at least one character. */
const SPOILER_REGEX = /\|\|([^\n]+?)\|\|/g;

/** Stands in for a node without text to search, such as a code span. */
const OPAQUE = '\uFFFC';

/** What GFM leaves out of the end of a bare URL. */
const URL_TRAIL_REGEX = /[!"&'),.:;<>?\]}*_~]+$/;

/**
 * Remark plugin that turns Discord-style spoiler syntax (||text||) into
 * custom MDAST nodes rendered as click-to-reveal elements.
 *
 * Markers are matched over a block's whole inline content, as formatting
 * splits it into many nodes. A marker may sit inside formatting that the
 * other one is outside of (`**||a** b||`): the formatting is then split in
 * two, so that nothing between the markers is left out of the spoiler.
 * Code is never searched for markers.
 */
export function remarkMezaSpoiler() {
  return (tree: Root) => {
    visit(tree, (node) => {
      if (
        node.type !== 'paragraph' &&
        node.type !== 'heading' &&
        node.type !== 'tableCell'
      )
        return;

      const text = node.children.map(searchText).join('');
      const children: (PhrasingContent | MezaSpoilerNode)[] = [];
      let last = 0;
      for (const match of text.matchAll(SPOILER_REGEX)) {
        const start = match.index + 2;
        const end = start + match[1].length;
        children.push(...slice(node.children, last, match.index), {
          type: 'mezaSpoiler',
          data: { hName: 'meza-spoiler' },
          children: slice(node.children, start, end),
        });
        last = end + 2;
      }
      if (last === 0) return;
      children.push(...slice(node.children, last, text.length));
      node.children = children as PhrasingContent[];
    });
  };
}

function isParent(node: Node): node is Parent {
  return 'children' in node && (node as Parent).children.length > 0;
}

/** A node's text, as SPOILER_REGEX sees it; slice() counts in its offsets. */
function searchText(node: Node): string {
  if (node.type === 'text') return (node as Text).value;
  if (node.type === 'break') return '\n';
  if (isParent(node)) return node.children.map(searchText).join('');
  return OPAQUE;
}

/** The part of `nodes` between two offsets, splitting nodes at the edges. */
function slice<T extends Node>(nodes: T[], from: number, to: number): T[] {
  const result: Node[] = [];
  let offset = 0;
  for (const node of nodes) {
    const length = searchText(node).length;
    const start = Math.max(from - offset, 0);
    const end = Math.min(to - offset, length);
    offset += length;
    if (start >= end) continue;
    if (start === 0 && end === length) {
      result.push(node);
    } else if (node.type === 'text') {
      const { value } = node as Node as Text;
      result.push({ type: 'text', value: value.slice(start, end) } as Text);
    } else if (isBareUrl(node)) {
      result.push(...sliceBareUrl(node, start, end));
    } else if (isParent(node)) {
      result.push({
        ...node,
        children: slice(node.children, start, end),
      } as Parent);
    }
  }
  return result as T[];
}

/** A link GFM made from a URL in the text, not `[text](url)` or `<url>`. */
function isBareUrl(node: Node): node is Link {
  if (node.type !== 'link') return false;
  const link = node as Link;
  const [child] = link.children;
  return (
    link.children.length === 1 &&
    child.type === 'text' &&
    link.url.endsWith(child.value) &&
    link.position?.start.offset === child.position?.start.offset
  );
}

/**
 * GFM reads a bare URL up to the next space, taking a `||` and what follows
 * it into the link. Only the part before the first marker is the URL.
 */
function sliceBareUrl(link: Link, from: number, to: number): PhrasingContent[] {
  const { value } = link.children[0] as Text;
  const text = value.slice(from, to);
  if (from > 0) return [{ type: 'text', value: text }];
  const shown = text.replace(URL_TRAIL_REGEX, '');
  const prefix = link.url.slice(0, link.url.length - value.length);
  const result: PhrasingContent[] = [
    {
      type: 'link',
      url: prefix + shown,
      children: [{ type: 'text', value: shown }],
    },
  ];
  if (shown.length < text.length)
    result.push({ type: 'text', value: text.slice(shown.length) });
  return result;
}
