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

      // A cut on each side of every marker: the parts are then, in turn, text,
      // marker, spoiler, marker and text again.
      const text = node.children.map(searchText).join('');
      const cuts = [...text.matchAll(SPOILER_REGEX)].flatMap((match) => {
        const start = match.index + 2;
        const end = start + match[1].length;
        return [match.index, start, end, end + 2];
      });
      if (cuts.length === 0) return;
      const children = cutAt(node.children, cuts).flatMap(
        (part, i): (PhrasingContent | MezaSpoilerNode)[] => {
          if (i % 2 === 1) return [];
          if (i % 4 === 0) return part;
          return [
            {
              type: 'mezaSpoiler',
              data: { hName: 'meza-spoiler' },
              children: part,
            },
          ];
        },
      );
      node.children = children as PhrasingContent[];
    });
  };
}

function isParent(node: Node): node is Parent {
  return 'children' in node && (node as Parent).children.length > 0;
}

/** A node's text, as SPOILER_REGEX sees it; cutAt counts in its offsets. */
function searchText(node: Node): string {
  if (node.type === 'text') return (node as Text).value;
  if (node.type === 'break') return '\n';
  if (isParent(node)) return node.children.map(searchText).join('');
  return OPAQUE;
}

/**
 * Cuts `nodes` at ascending offsets into one list more than there are cuts,
 * splitting the nodes a cut falls inside. One pass, however many cuts: a
 * message can hold thousands of spoilers.
 */
function cutAt(
  nodes: PhrasingContent[],
  cuts: readonly number[],
): PhrasingContent[][] {
  const parts: PhrasingContent[][] = Array.from(
    { length: cuts.length + 1 },
    () => [],
  );
  let offset = 0;
  let part = 0;

  /** The node's pieces, each with the part it belongs to. */
  function cut(node: Node): [number, Node][] {
    const pieces: [number, Node][] = [];
    if (isParent(node) && !isBareUrl(node)) {
      const inner = node.children.flatMap(cut);
      for (let i = 0; i < inner.length; ) {
        const [at] = inner[i];
        const children: Node[] = [];
        for (; i < inner.length && inner[i][0] === at; i++)
          children.push(inner[i][1]);
        pieces.push([at, { ...node, children } as Parent]);
      }
      return pieces;
    }
    const start = offset;
    const { length } = searchText(node);
    const end = start + length;
    while (offset < end) {
      while (cuts[part] <= offset) part++;
      const to = Math.min(end, cuts[part] ?? end);
      for (const piece of sliceLeaf(node, offset - start, to - start, length))
        pieces.push([part, piece]);
      offset = to;
    }
    return pieces;
  }

  for (const node of nodes)
    for (const [at, piece] of cut(node))
      parts[at].push(piece as PhrasingContent);
  return parts;
}

/** Part of a text node or bare URL; any other leaf is one character long. */
function sliceLeaf(
  node: Node,
  from: number,
  to: number,
  length: number,
): Node[] {
  if (from === 0 && to === length) return [node];
  if (isBareUrl(node)) return sliceBareUrl(node, from, to);
  const value = (node as Text).value.slice(from, to);
  return [{ type: 'text', value } as Text];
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
  const end = urlLength(text);
  const shown = text.slice(0, end);
  const prefix = link.url.slice(0, -value.length);
  const result: PhrasingContent[] = [
    {
      type: 'link',
      url: prefix + shown,
      children: [{ type: 'text', value: shown }],
    },
  ];
  if (end < text.length) result.push({ type: 'text', value: text.slice(end) });
  return result;
}

/** Where GFM ends a URL: before its trail, but after a `)` it opened. */
function urlLength(text: string): number {
  let end = text.replace(URL_TRAIL_REGEX, '').length;
  let open = 0;
  for (const char of text.slice(0, end))
    open += char === '(' ? 1 : char === ')' ? -1 : 0;
  for (; open > 0; open--) {
    const close = text.indexOf(')', end);
    if (close < 0) break;
    end = close + 1;
  }
  return end;
}
