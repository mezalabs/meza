import type {
  Code,
  FootnoteDefinition,
  Image,
  Link,
  List,
  Node,
  Parent,
  Root,
  RootContent,
  Text,
} from 'mdast';
import { SKIP, visit } from 'unist-util-visit';

/**
 * Custom MDAST node representing a spoiler.
 *
 * It holds whatever was between the markers, formatting and links included.
 * Plugins that run later (mentions, emoji) apply inside the spoiler too.
 */
export interface MezaSpoilerNode {
  type: 'mezaSpoiler';
  data: {
    hName: 'meza-spoiler';
    /** Whether it holds blocks (paragraphs, lists) rather than inline content. */
    hProperties: { block: boolean };
  };
  children: RootContent[];
}

/** Around at least one character. */
const SPOILER_REGEX = /\|\|[\s\S]+?\|\|/g;

/** Stands in for a node without text to search, such as a code span. */
const OPAQUE = '\uFFFC';

/** A marker in the source, also as written in a table cell. */
const SOURCE_MARKER_REGEX = /\|\||\\\|\\\|/g;

/** Ends a bare URL, as a space does. The second character is to find it by. */
const SEPARATOR = ' \u2028';

/** What quotes and lists put before a line. */
const CONTAINER_REGEX = /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*/;

/** The start of a fenced code block at the end of a line, after a marker. */
const FENCE_START_REGEX = /(?:^|\|\|[ \t]*)((`{3,}|~{3,})[^`|]*)$/;

/** A line that ends one, or would without the marker after it. */
const FENCE_END_REGEX = /^([ \t>]*)(`{3,}|~{3,})[ \t]*(\|\|.*)?$/;

/**
 * Remark plugin that turns Discord-style spoiler syntax (||text||) into
 * custom MDAST nodes rendered as click-to-reveal elements.
 *
 * Markers are matched over the message's text, as formatting splits it into
 * many nodes (see findSpoilers). A marker may sit inside a node that the other
 * one is outside of (`**||a** b||`): that node is then split in two, so that
 * nothing between the markers is left out of the spoiler.
 *
 * Runs on a file, not only a tree: it may have to parse the source again.
 */
export function remarkMezaSpoiler(this: { parse: (source: string) => Node }) {
  return (tree: Root, file: unknown) => {
    let source = String(file);
    const reparse = (changed: string) => {
      if (changed === source) return false;
      source = changed;
      tree.children = (this.parse(source) as Root).children;
      return true;
    };
    reparse(separateFences(source));
    let text = readText(tree);
    let spoilers = findSpoilers(text, source);
    if (reparse(endUrls(text, spoilers, source))) {
      visit(tree, removeSeparators);
      text = readText(tree);
      spoilers = findSpoilers(text, source);
    }
    if (spoilers.length > 0) hideSpoilers(tree, text, spoilers);
  };
}

function textNode(value: string): Text {
  return { type: 'text', value };
}

function isParent(node: Node): node is Parent {
  return 'children' in node && (node as Parent).children.length > 0;
}

/** Where something starts and ends in a message's text. */
type Range = [start: number, end: number];

/** A block that holds text, or that has none to search. */
interface Block {
  node: Node;
  range: Range;
  table: Node | undefined;
}

interface MessageText {
  value: string;
  blocks: Block[];
  /** Links that GFM made from a URL in the text, in order. */
  urls: { link: Link; block: Node }[];
  rangeOf: (node: Node) => Range;
  setRange: (node: Node, range: Range) => void;
}

/** Reads a message's text, with where in it every node is. */
function readText(tree: Root): MessageText {
  const ranges = new Map<Node, Range>();
  const values: string[] = [];
  const blocks: Block[] = [];
  const urls: MessageText['urls'] = [];
  let length = 0;

  function read(node: Node, block?: Node, table?: Node) {
    showImageAsLink(node);
    const start = length;
    const isBlock =
      !block &&
      (!isParent(node) ||
        node.type === 'paragraph' ||
        node.type === 'heading' ||
        node.type === 'tableCell');
    if (isParent(node)) {
      if (isBareUrl(node))
        urls.push({ link: node as Node as Link, block: block ?? node });
      const inTable = node.type === 'table' ? node : table;
      for (const child of node.children)
        read(child, block ?? (isBlock ? node : undefined), inTable);
    } else {
      const value =
        node.type === 'text'
          ? (node as Text).value
          : node.type === 'break'
            ? '\n'
            : OPAQUE;
      values.push(value);
      length += value.length;
    }
    const range: Range = [start, length];
    ranges.set(node, range);
    if (isBlock) blocks.push({ node, range, table });
  }
  for (const child of tree.children) read(child);

  return {
    value: values.join(''),
    blocks,
    urls,
    rangeOf: (node) => ranges.get(node) as Range,
    setRange: (node, range) => ranges.set(node, range),
  };
}

/**
 * An image shows as a link with its alt text. One with a marker in that text
 * becomes such a link, for the marker to be found.
 */
function showImageAsLink(node: Node) {
  if (node.type !== 'image' && node.type !== 'imageReference') return;
  const { alt } = node as Image;
  if (!alt?.includes('||')) return;
  const type = node.type === 'image' ? 'link' : 'linkReference';
  Object.assign(node, { type, children: [textNode(alt)] });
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
 * A fence has a line of its own, so a marker next to one makes it plain text,
 * or part of the code. Puts such markers on their own lines.
 */
function separateFences(source: string): string {
  if (!/\|\|[ \t]*(```|~~~)|(```|~~~)[ \t]*\|\|/.test(source)) return source;
  const lines = source.split('\n');
  let start: { line: number; container: string; code: string } | undefined;
  for (const [i, line] of lines.entries()) {
    if (!start) {
      const [container] = line.match(CONTAINER_REGEX) as RegExpMatchArray;
      const code = line.slice(container.length).match(FENCE_START_REGEX)?.[1];
      if (code) start = { line: i, container, code };
      continue;
    }
    const [, indent, fence, after] = line.match(FENCE_END_REGEX) ?? [];
    const [startFence] = start.code.match(/^(`+|~+)/) as RegExpMatchArray;
    if (!fence?.startsWith(startFence)) continue;
    if (after) lines[i] = `${indent}${fence}\n${indent}${after}`;
    const before = lines[start.line].slice(0, -start.code.length);
    if (before !== start.container) {
      // In a list, the lines after the first are indented.
      const next = start.container.replace(/[^>\s]/g, ' ');
      lines[start.line] = `${before}\n${next}${start.code}`;
    }
    start = undefined;
  }
  return lines.join('\n');
}

/** A spoiler in a message's text: with its markers, and without. */
interface Spoiler {
  outer: Range;
  inner: Range;
}

/**
 * Pairs the markers up, in order. Those in one block (a paragraph, a heading,
 * a table cell) go together first. One that is left over there pairs with one
 * left over in a later block, and everything in between is hidden, whatever it
 * is. So a stray `||` doesn't turn the spoilers after it inside out, and one
 * that is never closed stays as written.
 */
function findSpoilers(text: MessageText, source: string): Spoiler[] {
  const spoilers: Spoiler[] = [];
  let open: { outer: number; inner: number; table?: Node } | undefined;
  // Where the open spoiler ends if no marker closes it.
  let lastResort: number | undefined;
  let lastTable: Node | undefined;
  // The end of the last spoiler over several blocks.
  let done = 0;

  function add(outer: Range, inner: Range) {
    // It takes in the ones inside it.
    while ((spoilers.at(-1)?.outer[0] ?? -1) >= outer[0]) spoilers.pop();
    spoilers.push({ outer, inner });
    open = undefined;
    lastResort = undefined;
    done = outer[1];
  }

  /** Closes the open spoiler at a marker. A table is hidden as a whole. */
  function close(inner: number, outer: number, table?: Node) {
    if (!open) return;
    const start: Range = [open.outer, open.inner];
    const end: Range = [inner, outer];
    if (open.table) start.fill(text.rangeOf(open.table)[0]);
    if (table) end.fill(text.rangeOf(table)[1]);
    if (start[1] === end[0]) {
      // Nothing in between: the second marker may be the one that opens it.
      open = { outer: inner, inner: outer, table };
      return;
    }
    add([start[0], end[1]], [start[1], end[0]]);
  }

  for (const { node, range, table } of text.blocks) {
    let [start] = range;
    const [, end] = range;
    if (start < done) continue;

    // Code and HTML have no markers in them, unless the block took in one
    // that was meant to follow it.
    if (node.type === 'code') {
      if (open && tookInMarker(node as Code, source)) lastResort = end;
      continue;
    }
    if (node.type === 'html') {
      if (strayMarker((node as Text).value) < 0) continue;
      if (open) close(end, end, table);
      else open = { outer: start, inner: start, table };
      continue;
    }
    if (open && table && table !== open.table && table !== lastTable) {
      lastTable = table;
      if (hasMarkerInRow(table, source)) lastResort = text.rangeOf(table)[1];
    }

    let value = text.value.slice(start, end);
    let stray = strayMarker(value);
    if (open && stray >= 0) {
      const marker = start + value.indexOf('||');
      close(marker, marker + 2, table);
      start = marker + 2;
      // The rest of a table is hidden with it.
      if (start < done) continue;
      value = text.value.slice(start, end);
      stray = strayMarker(value);
    }
    for (const match of value.matchAll(SPOILER_REGEX)) {
      const from = start + match.index;
      const to = from + match[0].length;
      spoilers.push({ outer: [from, to], inner: [from + 2, to - 2] });
    }
    if (stray >= 0)
      open = { outer: start + stray, inner: start + stray + 2, table };
  }
  if (lastResort !== undefined) close(lastResort, lastResort);
  return spoilers;
}

/**
 * Whether code holds a marker that may have been meant to come after it: in
 * text that is only indented, or after a fence that nothing closes, which
 * makes code of the rest of the message.
 */
function tookInMarker(code: Code, source: string): boolean {
  const { start, end } = code.position ?? {};
  const lines = source.slice(start?.offset, end?.offset).split('\n');
  const isClosed =
    lines.length > 1 && /^[ \t>]*(```|~~~)[`~ \t]*$/.test(lines.at(-1) ?? '');
  return !isClosed && lines.join('\n').includes('||');
}

/** Where a block's text has a marker without a partner in it, or -1. */
function strayMarker(text: string): number {
  return text
    .replace(SPOILER_REGEX, (spoiler) => ' '.repeat(spoiler.length))
    .indexOf('||');
}

/**
 * Whether a table's source has a `||`. That is an empty cell, or the marker of
 * a spoiler around the table: a line right after a table is another row.
 */
function hasMarkerInRow(table: Node, source: string): boolean {
  const { start, end } = table.position ?? {};
  return source.slice(start?.offset, end?.offset).includes('||');
}

/**
 * GFM reads a bare URL up to the next space, with any `||` on the way. Puts a
 * separator in the source before one that closes a spoiler opened before the
 * URL, and before those after it. Others may well be part of the URL.
 */
function endUrls(
  text: MessageText,
  spoilers: Spoiler[],
  source: string,
): string {
  const result: string[] = [];
  let written = 0;
  let searched = 0;
  let next = 0;
  for (const { link, block } of text.urls) {
    const [start, end] = text.rangeOf(link);
    while (next < spoilers.length && spoilers[next].outer[1] <= start) next++;
    const spoiler = spoilers[next];
    const closes =
      spoiler && spoiler.outer[0] < start && spoiler.inner[1] < end;
    const from = closes ? spoiler.inner[1] - start : end;
    const value = (link.children[0] as Text).value;
    // A backslash is never part of a URL.
    const separate = [...value.matchAll(SOURCE_MARKER_REGEX)].map(
      (marker) => marker.index >= from || marker[0] !== '||',
    );
    if (!separate.includes(true)) continue;

    // A URL found in text that was already parsed has no position.
    searched = Math.max(searched, block.position?.start.offset ?? 0);
    SOURCE_MARKER_REGEX.lastIndex =
      link.position?.start.offset ??
      source.indexOf(value.match(/^[\w.:/-]+/)?.[0] ?? value, searched);
    for (const isSeparate of separate) {
      const marker = SOURCE_MARKER_REGEX.exec(source);
      if (!marker) break;
      searched = SOURCE_MARKER_REGEX.lastIndex;
      if (!isSeparate) continue;
      result.push(source.slice(written, marker.index), SEPARATOR);
      written = marker.index;
    }
    SOURCE_MARKER_REGEX.lastIndex = 0;
  }
  return result.join('') + source.slice(written);
}

function removeSeparators(node: Node) {
  const fields = node as unknown as Record<string, unknown>;
  for (const key of ['value', 'alt', 'url', 'title']) {
    const value = fields[key];
    if (typeof value === 'string')
      fields[key] = value.replaceAll(SEPARATOR, '');
  }
}

/** Nodes whose children can't be a spoiler: it goes around them instead. */
const NO_SPOILER_IN = ['list', 'table', 'tableRow'];

/** Nodes that hold blocks. */
const BLOCK_PARENTS = ['root', 'blockquote', 'listItem', 'footnoteDefinition'];

/**
 * Puts the spoilers in the tree, each in the deepest node that can hold all
 * of it. Only nodes that a spoiler starts or ends inside are split, so the
 * result is never much larger than the message.
 */
function hideSpoilers(
  tree: Root,
  { rangeOf, setRange }: MessageText,
  spoilers: Spoiler[],
) {
  /**
   * Hides `spoilers`, which are all in `parent` and in order. Returns the ones
   * it can't hold, for the node around it to.
   */
  function hide(parent: Parent, spoilers: Spoiler[]): Spoiler[] {
    let next = 0;
    const own: Spoiler[] = [];
    const children = parent.children.map((node): Node => {
      const [start, end] = rangeOf(node);
      const inner: Spoiler[] = [];
      const crossing: Spoiler[] = [];
      for (; spoilers[next]?.outer[0] < end; next++) {
        const isInner = isParent(node) && spoilers[next].outer[1] <= end;
        (isInner ? inner : crossing).push(spoilers[next]);
      }
      let result = node;
      if (inner.length > 0) {
        result = { ...node };
        setRange(result, [start, end]);
        for (const spoiler of hide(result as Parent, inner)) own.push(spoiler);
      }
      for (const spoiler of crossing) own.push(spoiler);
      return result;
    });
    parent.children = children as RootContent[];
    if (own.length === 0 || NO_SPOILER_IN.includes(parent.type)) return own;

    // Four cuts for each: the parts are then, in turn, what is before it, its
    // marker, the spoiler, its marker, and what is after it.
    const cuts = own.flatMap(({ outer, inner }) => [
      outer[0],
      ...inner,
      outer[1],
    ]);
    const block = BLOCK_PARENTS.includes(parent.type);
    parent.children = cutAt(children, cuts).flatMap((part, i): Node[] => {
      if (i % 2 === 1) return [];
      if (i % 4 === 0) return part;
      const spoiler = spoilerNode(part, block);
      setRange(spoiler, own[(i - 2) / 4].outer);
      return [spoiler];
    }) as RootContent[];
    return [];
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
        node.children.forEach((child, i) => {
          cut(child, (piece) => {
            const [pieceStart, pieceEnd] = rangeOf(piece);
            if (!copy || copyPart !== part) {
              copy = { ...node, children: [] } as Parent;
              copyPart = part;
              if (isOrderedList(copy)) copy.start = (copy.start ?? 1) + i;
              setRange(copy, [pieceStart, pieceEnd]);
              add(copy);
            }
            rangeOf(copy)[1] = pieceEnd;
            (copy.children as Node[]).push(piece);
          });
        });
      } else {
        // Only text is long enough to be cut.
        const { value } = node as Text;
        for (let from = start; from < end; ) {
          while (cuts[part] <= from) part++;
          const to = Math.min(cuts[part] ?? end, end);
          const piece = textNode(value.slice(from - start, to - start));
          setRange(piece, [from, to]);
          add(piece);
          from = to;
        }
      }
    }

    for (const node of nodes) cut(node, (piece) => parts[part].push(piece));
    return parts;
  }

  hide(tree, spoilers);
}

function isOrderedList(node: Node): node is List {
  return node.type === 'list' && !!(node as List).ordered;
}

function spoilerNode(children: Node[], block: boolean): MezaSpoilerNode {
  const spoiler: MezaSpoilerNode = {
    type: 'mezaSpoiler',
    data: { hName: 'meza-spoiler', hProperties: { block } },
    children: children as RootContent[],
  };
  // Footnotes show at the end of the message, so outside of the spoiler.
  if (block) {
    visit(spoiler as Node, 'footnoteDefinition', (node) => {
      const footnote = node as FootnoteDefinition;
      footnote.children = [
        spoilerNode(footnote.children, true) as Node as Text as never,
      ];
      return SKIP;
    });
  }
  return spoiler;
}
