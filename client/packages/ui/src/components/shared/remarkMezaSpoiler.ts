import type {
  Image,
  Link,
  Node,
  Parent,
  PhrasingContent,
  Root,
  Text,
} from 'mdast';
import { remark } from 'remark';
import remarkGfm from 'remark-gfm';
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

/** Punctuation GFM leaves out of the end of a bare URL, as a text's start. */
const URL_TRAIL_REGEX = /^[!"'),.:;?\]*_~]+/;

/** What makes text worth parsing: formatting, a link, or an address. */
const MARKDOWN_REGEX = /[*_~`[@]|https?:|www\./i;

const inlineParser = remark().use(remarkGfm);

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
        node.type === 'paragraph' ||
        node.type === 'heading' ||
        node.type === 'tableCell'
      )
        node.children = hideSpoilers(exposeMarkers(node.children));
    });
  };
}

function textNode(value: string): Text {
  return { type: 'text', value };
}

function isParent(node: Node): node is Parent {
  return 'children' in node && (node as Parent).children.length > 0;
}

/** A node's text, as SPOILER_REGEX sees it. */
function searchText(node: Node): string {
  if (node.type === 'text') return (node as Text).value;
  if (node.type === 'break') return '\n';
  if (isParent(node)) return node.children.map(searchText).join('');
  return OPAQUE;
}

/**
 * Puts markers that the parser took for something else into text of their own:
 * - GFM reads a bare URL up to the next space, with any `||` on the way. One
 *   that closes a spoiler opened before the URL ends the URL. Others may well
 *   be part of it, so it keeps its address.
 * - An image shows as a link with its alt text, so one with a marker in that
 *   text becomes such a link.
 */
function exposeMarkers(nodes: PhrasingContent[]): PhrasingContent[] {
  // The unclosed spoiler at this point of the line, if any: its marker and up
  // to two characters after it, enough to tell whether the next `||` closes it.
  let open = '';
  function read(node: Node) {
    const text = open + searchText(node);
    const line = text
      .slice(text.lastIndexOf('\n') + 1)
      .replace(SPOILER_REGEX, ' ');
    const at = line.indexOf('||');
    if (at >= 0) open = `||${line.slice(at + 2).slice(-2)}`;
    else open = line.endsWith('|') ? '|' : '';
  }

  function expose(nodes: Node[]): Node[] {
    const queue = [...nodes];
    return queue.flatMap((node, i) => {
      if (
        open.startsWith('||') &&
        isBareUrl(node) &&
        searchText(node).includes('||')
      ) {
        // The punctuation after a URL may be the end of formatting that it
        // took the start of, as in `||https://x.test||**bold**`.
        let trail = '';
        const next = queue[i + 1];
        if (next?.type === 'text') {
          const { value } = next as Text;
          trail = value.match(URL_TRAIL_REGEX)?.[0] ?? '';
          queue[i + 1] = textNode(value.slice(trail.length));
        }
        const pieces = splitAtMarkers(searchText(node) + trail);
        pieces.forEach(read);
        return pieces;
      }
      const shown = imageAsLink(node);
      if (isParent(shown))
        return { ...shown, children: expose(shown.children) } as Parent;
      read(shown);
      return shown;
    });
  }
  return expose(nodes) as PhrasingContent[];
}

function imageAsLink(node: Node): Node {
  if (node.type !== 'image' && node.type !== 'imageReference') return node;
  const { alt, ...image } = node as Image;
  if (!alt?.includes('||')) return node;
  const type = node.type === 'image' ? 'link' : 'linkReference';
  return { ...image, type, children: [textNode(alt)] } as Node;
}

/** Whether GFM made the link from a URL in the text; not `[a](b)` or `<b>`. */
function isBareUrl(node: Node): boolean {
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
 * Parses text without spaces as if each `||` in it ended what came before.
 * The parts go through the parser together, as paragraphs, since it is slow
 * to start.
 */
function splitAtMarkers(value: string): PhrasingContent[] {
  const parts = value
    .split('||')
    .map((text): PhrasingContent[] => [textNode(text)]);
  const marked = [...parts.keys()].filter((i) =>
    MARKDOWN_REGEX.test(searchText(parts[i][0])),
  );
  const source = marked.map((i) => searchText(parts[i][0])).join('\n\n');
  const blocks = inlineParser.parse(source).children;
  // One line is never two blocks, so as many blocks means one for each. Fewer,
  // and some ran together, as a code fence does: they all stay text.
  if (blocks.length === marked.length) {
    blocks.forEach((block, i) => {
      if (block.type === 'paragraph') parts[marked[i]] = block.children;
    });
  }
  return parts.flatMap((part, i) => (i > 0 ? [textNode('||'), ...part] : part));
}

/** Where something starts and ends in a block's text. */
type Range = [start: number, end: number];

/**
 * Puts what is between each pair of markers in a spoiler, inside the deepest
 * node that holds both. Only formatting that a spoiler starts or ends inside
 * is split, so the result is never much larger than the message.
 */
function hideSpoilers(nodes: PhrasingContent[]): PhrasingContent[] {
  const ranges = new Map<Node, Range>();
  const rangeOf = (node: Node) => ranges.get(node) as Range;
  const texts: string[] = [];
  let length = 0;
  function measure(node: Node) {
    const start = length;
    if (isParent(node)) {
      node.children.forEach(measure);
    } else {
      const text = searchText(node);
      texts.push(text);
      length += text.length;
    }
    ranges.set(node, [start, length]);
  }

  /** `spoilers` are all in `nodes`, markers included, and in order. */
  function hide(nodes: Node[], spoilers: Range[]): Node[] {
    let next = 0;
    const own: Range[] = [];
    const children = nodes.map((node) => {
      const range = rangeOf(node);
      const inner: Range[] = [];
      for (; next < spoilers.length && spoilers[next][0] < range[1]; next++) {
        const isInner = isParent(node) && spoilers[next][1] <= range[1];
        (isInner ? inner : own).push(spoilers[next]);
      }
      if (inner.length === 0) return node;
      const copy = {
        ...node,
        children: hide((node as Parent).children, inner),
      };
      ranges.set(copy, range);
      return copy;
    });
    if (own.length === 0) return children;

    // A cut on each side of every marker: the parts are then, in turn, text,
    // marker, spoiler, marker and text again.
    const cuts = own.flatMap(([start, end]) => [
      start,
      start + 2,
      end - 2,
      end,
    ]);
    return cutAt(children, cuts).flatMap((part, i) => {
      if (i % 2 === 1) return [];
      if (i % 4 === 0) return part;
      const spoiler = {
        type: 'mezaSpoiler',
        data: { hName: 'meza-spoiler' },
        children: part as PhrasingContent[],
      } satisfies MezaSpoilerNode;
      ranges.set(spoiler, own[(i - 2) / 4]);
      return [spoiler];
    });
  }

  /** Splits `nodes` at ascending offsets, into one list more than those. */
  function cutAt(nodes: Node[], cuts: number[]): Node[][] {
    const parts: Node[][] = Array.from({ length: cuts.length + 1 }, () => []);
    let part = 0;

    function cut(node: Node, add: (piece: Node) => void) {
      const [start, end] = rangeOf(node);
      while (cuts[part] <= start) part++;
      if (cuts[part] === undefined || cuts[part] >= end) {
        add(node);
      } else if (isParent(node)) {
        let copy: Parent | undefined;
        let copyPart = -1;
        for (const child of node.children) {
          cut(child, (piece) => {
            const [pieceStart, pieceEnd] = rangeOf(piece);
            if (!copy || copyPart !== part) {
              copy = { ...node, children: [] } as Parent;
              copyPart = part;
              ranges.set(copy, [pieceStart, pieceEnd]);
              add(copy);
            }
            rangeOf(copy)[1] = pieceEnd;
            (copy.children as Node[]).push(piece);
          });
        }
      } else {
        // Only text is long enough to be cut.
        const { value } = node as Text;
        for (let from = start; from < end; ) {
          while (cuts[part] <= from) part++;
          const to = Math.min(cuts[part] ?? end, end);
          const piece = textNode(value.slice(from - start, to - start));
          ranges.set(piece, [from, to]);
          add(piece);
          from = to;
        }
      }
    }

    for (const node of nodes) cut(node, (piece) => parts[part].push(piece));
    return parts;
  }

  nodes.forEach(measure);
  const spoilers = [...texts.join('').matchAll(SPOILER_REGEX)].map(
    (match): Range => [match.index, match.index + match[0].length],
  );
  return hide(nodes, spoilers) as PhrasingContent[];
}
