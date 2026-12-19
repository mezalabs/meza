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

/** What GFM leaves out of the end of a bare URL. */
const URL_TRAIL_REGEX = /[!"'),.:;?\]*_~]+$/;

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
        node.type !== 'paragraph' &&
        node.type !== 'heading' &&
        node.type !== 'tableCell'
      )
        return;

      // A cut on each side of every marker: the parts are then, in turn, text,
      // marker, spoiler, marker and text again.
      const nodes = exposeMarkers(node.children);
      const text = nodes.map(searchText).join('');
      const cuts = [...text.matchAll(SPOILER_REGEX)].flatMap((match) => {
        const start = match.index + 2;
        const end = start + match[1].length;
        return [match.index, start, end, end + 2];
      });
      if (cuts.length === 0) return;
      const children = cutAt(nodes, cuts).flatMap(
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
  function read(text: string) {
    const line = (open + text)
      .slice((open + text).lastIndexOf('\n') + 1)
      .replace(SPOILER_REGEX, ' ');
    const at = line.indexOf('||');
    if (at >= 0) open = `||${line.slice(at + 2).slice(-2)}`;
    else open = line.endsWith('|') ? '|' : '';
  }

  function expose(nodes: Node[]): Node[] {
    const result: Node[] = [];
    // Text already used, at the start of the next node.
    let used = 0;
    nodes.forEach((node, i) => {
      if (used > 0) {
        const value = (node as Text).value.slice(used);
        used = 0;
        read(value);
        result.push({ type: 'text', value } as Text);
      } else if (
        open.startsWith('||') &&
        isBareUrl(node) &&
        searchText(node).includes('||')
      ) {
        // GFM leaves punctuation after a URL out of it, such as the end of
        // `**bold**`, whose start it took in.
        const next = nodes[i + 1];
        const trail =
          next?.type === 'text' ? leadingTrail((next as Text).value) : '';
        used = trail.length;
        const pieces = splitBareUrl(node, trail);
        for (const piece of pieces) read(searchText(piece));
        result.push(...pieces);
      } else {
        const shown = imageAsLink(node);
        if (isParent(shown)) {
          const children = expose(shown.children);
          result.push({ ...shown, children } as Parent);
        } else {
          read(searchText(shown));
          result.push(shown);
        }
      }
    });
    return result;
  }
  return expose(nodes) as PhrasingContent[];
}

function leadingTrail(text: string): string {
  return text.match(/^[!"'),.:;?\]*_~]+/)?.[0] ?? '';
}

function imageAsLink(node: Node): Node {
  if (node.type !== 'image' && node.type !== 'imageReference') return node;
  const { alt, ...image } = node as Image;
  if (!alt?.includes('||')) return node;
  const type = node.type === 'image' ? 'link' : 'linkReference';
  return { ...image, type, children: [{ type: 'text', value: alt }] } as Node;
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
 * Ends a bare URL at its first marker. What GFM took into it after that, and
 * the `trail` it left behind it, are parsed as they would have been on their
 * own, between one marker and the next.
 */
function splitBareUrl(link: Link, trail: string): PhrasingContent[] {
  const text = (value: string): Text => ({ type: 'text', value });
  const value = searchText(link);
  const [first, ...rest] = (value + trail).split('||');
  const end = urlLength(first);
  const shown = first.slice(0, end);
  const url = link.url.slice(0, -value.length) + shown;
  return [
    { type: 'link', url, children: [text(shown)] },
    text(first.slice(end)),
    ...parseInline(rest).flatMap((part) => [text('||'), ...part]),
  ];
}

/**
 * Parses texts without spaces, each on its own. They go through the parser
 * together, as paragraphs, since it is slow to start.
 */
function parseInline(texts: string[]): PhrasingContent[][] {
  const result = texts.map((value): PhrasingContent[] => [
    { type: 'text', value },
  ]);
  const marked = texts.flatMap((t, i) => (MARKDOWN_REGEX.test(t) ? [i] : []));
  if (marked.length === 0) return result;
  const source = marked.map((i) => texts[i]).join('\n\n');
  const blocks = inlineParser.parse(source).children;
  // One line is never two blocks, so as many blocks means one for each. Fewer,
  // and some ran together, as a code fence does: they all stay text.
  if (blocks.length === marked.length) {
    blocks.forEach((block, i) => {
      if (block.type === 'paragraph') result[marked[i]] = block.children;
    });
  }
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
    if (isParent(node)) {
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
    const text = searchText(node);
    const end = start + text.length;
    while (offset < end) {
      while (cuts[part] <= offset) part++;
      const to = Math.min(end, cuts[part] ?? end);
      const value = text.slice(offset - start, to - start);
      // Only text is long enough to be cut.
      const whole = value.length === text.length;
      pieces.push([part, whole ? node : ({ type: 'text', value } as Text)]);
      offset = to;
    }
    return pieces;
  }

  for (const node of nodes)
    for (const [at, piece] of cut(node))
      parts[at].push(piece as PhrasingContent);
  return parts;
}
