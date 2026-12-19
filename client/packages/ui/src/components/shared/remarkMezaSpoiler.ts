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

/** In one line, around at least one character. */
const SPOILER_REGEX = /\|\|[^\n]+?\|\|/g;

/** Stands in for a node without text to search, such as a code span. */
const OPAQUE = '\uFFFC';

/** A marker in the source, also as written in a table cell. */
const SOURCE_MARKER_REGEX = /\|\||\\\|\\\|/g;

/** Ends a bare URL, as a space does. The second character is to find it by. */
const SEPARATOR = ' \u2028';

/** What quotes and lists put before a line. */
const CONTAINER_REGEX = /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*/;

/** A line that ends a fenced code block, or would without what follows it. */
const FENCE_END_REGEX = /^([ \t>]*)(`{3,}|~{3,})[ \t]*(\|\|[^\n]*)?$/;

/**
 * Nesting that no one writes by hand. Splitting it could overflow the stack,
 * so what is nested deeper is hidden as a whole.
 */
const MAX_DEPTH = 100;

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
    // Most messages have no spoiler. A `|` can also be written as an entity.
    if (!/[|&]/.test(source)) return;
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

/** A line of text, or a block that has none to search. */
interface Line {
  node: Node;
  range: Range;
  /** The nodes around it that are hidden as a whole, if at all. */
  table?: Node;
  footnote?: Node;
}

interface MessageText {
  value: string;
  lines: Line[];
  /**
   * Links that GFM made from a URL in the text, in order, and an offset in the
   * source that they come after.
   */
  urls: { link: Link; after: number }[];
  /** Top-level nodes that are nested too deep to split. */
  deep: Range[];
  rangeOf: (node: Node) => Range;
  setRange: (node: Node, range: Range) => void;
}

/** Reads a message's text, with where in it every node is. */
function readText(tree: Root): MessageText {
  const ranges = new Map<Node, Range>();
  const values: string[] = [];
  const blocks: Line[] = [];
  const urls: MessageText['urls'] = [];
  const deep: Range[] = [];
  let length = 0;
  let after = 0;
  let maxDepth = 0;

  function read(
    node: Node,
    depth: number,
    inBlock: boolean,
    table?: Node,
    footnote?: Node,
  ) {
    showImageAsLink(node);
    maxDepth = Math.max(maxDepth, depth);
    const start = length;
    const isBlock =
      !inBlock &&
      (!isParent(node) ||
        node.type === 'paragraph' ||
        node.type === 'heading' ||
        node.type === 'tableCell');
    if (isParent(node)) {
      if (isBareUrl(node)) urls.push({ link: node as Node as Link, after });
      for (const child of node.children)
        read(
          child,
          depth + 1,
          inBlock || isBlock,
          node.type === 'table' ? node : table,
          node.type === 'footnoteDefinition' ? node : footnote,
        );
    } else {
      const value =
        node.type === 'text'
          ? (node as Text).value
          : node.type === 'break'
            ? '\n'
            : OPAQUE;
      values.push(value);
      length += value.length;
      after = node.position?.end.offset ?? after;
    }
    const range: Range = [start, length];
    ranges.set(node, range);
    if (isBlock) blocks.push({ node, range, table, footnote });
  }
  for (const child of tree.children) {
    maxDepth = 0;
    read(child, 0, false);
    if (maxDepth > MAX_DEPTH) deep.push(ranges.get(child) as Range);
  }

  const value = values.join('');
  const lines = blocks.flatMap((block) => {
    let [start] = block.range;
    return value
      .slice(...block.range)
      .split('\n')
      .map((line): Line => {
        const range: Range = [start, start + line.length];
        start = range[1] + 1;
        return { ...block, range };
      });
  });
  return {
    value,
    lines,
    urls,
    deep,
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
  if (!source.includes('||') || !/```|~~~/.test(source)) return source;
  const input = source.split(/\r?\n/);
  const lines: string[] = [];
  let start: FenceStart | undefined;
  // Whether a spoiler is open before the code.
  let open = false;
  // Whether there is a marker before it that may be an operator.
  let maybeOpen = false;
  let changed = false;

  function startLine(line: string) {
    const isIndented = /^( {4}|\t)/.test(line) && !lines.at(-1)?.trim();
    start = isIndented ? undefined : fenceStart(line, lines.length);
    if (start?.isAfterMarker) {
      open = true;
    } else {
      const text = withoutCode(start ? start.before : line);
      const stray = strayMarker(text);
      const before = text[stray - 1] ?? '\n';
      if (stray >= 0) {
        if (isWeak([before, text[stray + 2] ?? '\n'])) maybeOpen = true;
        else open = !open;
      }
    }
    lines.push(line);
  }

  for (const line of input) {
    if (!start) {
      startLine(line);
      continue;
    }
    const [, indent, fence, rest] = line.match(FENCE_END_REGEX) ?? [];
    const closes = open || (maybeOpen && /(`|~)\|\|(?!\w)/.test(line));
    // Without an open spoiler, it is code that looks like this.
    if (!fence?.startsWith(start.fence) || (rest && !closes)) {
      lines.push(line);
      continue;
    }
    if (start.isAfterMarker) {
      // In a list, the lines after the first are indented. If these aren't,
      // the code is not in the list.
      const next = start.container.replace(/[^>\s]/g, ' ');
      const level = line.startsWith(next) ? next : indent;
      const info = start.code.slice(start.fence.length);
      // What isn't a language would be dropped, so it goes into the code.
      const code = /^[\w+#.-]*\s*$/.test(info)
        ? start.code
        : `${start.fence}\n${level}${info}`;
      lines[start.line] = `${start.before}\n${level}${code}`;
      changed = true;
    }
    start = undefined;
    if (rest) {
      lines.push(`${indent}${fence}`, `${indent}||`, indent);
      open = false;
      maybeOpen = false;
      // What comes after the marker may start another one.
      const next = rest.slice(2).trimStart();
      if (next) startLine(`${indent}${next}`);
      changed = true;
    } else {
      lines.push(line);
    }
  }
  return changed ? lines.join('\n') : source;
}

/** A line that starts a fenced code block, maybe in a spoiler it opens. */
interface FenceStart {
  line: number;
  /** What quotes and lists put before the line. */
  container: string;
  /** All that is before the fence. */
  before: string;
  isAfterMarker: boolean;
  fence: string;
  code: string;
}

function fenceStart(text: string, line: number): FenceStart | undefined {
  const [container] = text.match(CONTAINER_REGEX) as RegExpMatchArray;
  let at = container.length;
  const isAtStart = /^(```|~~~)/.test(text.slice(at, at + 3));
  if (!isAtStart) {
    at = Math.max(text.lastIndexOf('```'), text.lastIndexOf('~~~'));
    if (at < 0) return undefined;
    while (text[at - 1] === text[at]) at--;
  }
  const before = text.slice(0, at);
  const code = text.slice(at);
  const fence = code.match(/^(?:`+|~+)/)?.[0] ?? '';
  if (code.includes('`', fence.length)) return undefined;
  if (!isAtStart && strayMarker(withoutCode(before)) < 0) return undefined;
  return { line, container, before, isAfterMarker: !isAtStart, fence, code };
}

function withoutCode(line: string): string {
  return line.replace(/`[^`]*`/g, (code) => 'x'.repeat(code.length));
}

/** A spoiler in a message's text: with its markers, and without. */
interface Spoiler {
  outer: Range;
  inner: Range;
}

/**
 * Pairs the markers up. Those in one line go together first. One that is left
 * over there pairs with one left over in a later line, and everything in
 * between is hidden, whatever it is. So a stray `||` doesn't turn the spoilers
 * after it inside out, and one that is never closed stays as written.
 *
 * Where a line could be read both ways, more is hidden rather than less.
 */
function findSpoilers(text: MessageText, source: string): Spoiler[] {
  const spoilers: Spoiler[] = [];
  let open: { line: Line; outer: number; inner: number } | undefined;
  // Where the open spoiler ends if no marker is left over to close it.
  let lastResort: { marker: Range; line: Line } | undefined;
  let lastTable: Node | undefined;
  // The end of the last spoiler over several lines.
  let done = 0;

  /** Closes the open spoiler at a marker, or at the end of what it's in. */
  function close(marker: Range, line: Line) {
    if (!open) return;
    const opened = open.line;
    const start: Range = [open.outer, open.inner];
    const end: Range = [...marker];
    // Neither can be split: half a table makes no sense, and of two footnotes
    // with the same name only one shows.
    if (opened.footnote !== line.footnote) {
      if (opened.footnote) start.fill(text.rangeOf(opened.footnote)[0]);
      if (line.footnote) end.fill(text.rangeOf(line.footnote)[1]);
    }
    if (start[0] === open.outer && opened.table)
      start.fill(text.rangeOf(opened.table)[0]);
    if (end[1] === marker[1] && line.table)
      end.fill(text.rangeOf(line.table)[1]);

    if (text.value.slice(start[1], end[0]).trim() === '') {
      // Nothing in between: the second marker may be the one that opens it.
      open = { line, outer: marker[0], inner: marker[1] };
      return;
    }
    // It takes in the spoilers inside it. Others may come after it.
    let from = spoilers.length;
    while (from > 0 && spoilers[from - 1].outer[0] >= start[0]) from--;
    let to = from;
    while (to < spoilers.length && spoilers[to].outer[0] < end[1]) to++;
    spoilers.splice(from, to - from, {
      outer: [start[0], end[1]],
      inner: [start[1], end[0]],
    });
    open = undefined;
    lastResort = undefined;
    done = Math.max(done, end[1]);
  }

  const isOddLine = ({ node, range }: Line) =>
    strayMarker(
      node.type === 'html' ? (node as Text).value : text.value.slice(...range),
    ) >= 0;
  const oddLines = text.lines.map(isOddLine);
  // How many lines from here on have a marker left over.
  let oddLeft = oddLines.filter(Boolean).length;

  for (const [i, line] of text.lines.entries()) {
    if (oddLines[i - 1]) oddLeft--;
    const { node, table } = line;
    let [start] = line.range;
    const [, end] = line.range;
    if (start < done) continue;
    // Spaces on both sides, in a line: more likely an operator than a spoiler.
    // Whether a guess is enough to close it.
    const isSpoiler = open && !isWeak(sides(open.outer, open.line.range));

    // Code and HTML have no markers in them, unless the block took in one
    // that was meant to follow it.
    if (node.type === 'code') {
      if (isSpoiler && tookInMarker(node as Code, source))
        lastResort = { marker: [end, end], line };
      continue;
    }
    if (node.type === 'html') {
      if (!oddLines[i]) continue;
      if (open) close([end, end], line);
      else open = { line, outer: start, inner: start };
      continue;
    }
    if (
      isSpoiler &&
      table &&
      table !== open?.line.table &&
      table !== lastTable
    ) {
      lastTable = table;
      if (hasMarkerInRow(table, source))
        lastResort = { marker: [end, end], line };
    }

    let value = text.value.slice(start, end);
    const first = start + value.indexOf('||');
    let isOdd = oddLines[i];
    let staysOpen = false;
    if (open && first >= start) {
      const marker = sides(first, line.range);
      if (isOdd && !isSpoiler && (isOpener(marker) || oddLeft % 2 === 0)) {
        // The open one is the one without a partner.
        open = undefined;
      } else if (isOdd && isOpener(marker)) {
        // One spoiler opens inside another.
        lastResort = { marker: [first, first + 2], line };
        staysOpen = true;
      } else if (isOdd || (isSpoiler && canClose(marker))) {
        close([first, first + 2], line);
        start = first + 2;
        // The rest of a table is hidden with it.
        if (start < done) continue;
        value = text.value.slice(start, end);
        isOdd = strayMarker(value) >= 0;
      } else if (isSpoiler && !isOpener(marker)) {
        const last = start + value.lastIndexOf('||');
        lastResort = { marker: [last, last + 2], line };
      }
    }

    for (let at = value.indexOf('||'); at >= 0; ) {
      const outer = start + at;
      const next = value.indexOf('||', at + 2);
      if (
        isOdd &&
        next >= 0 &&
        isWeak(sides(outer, line.range)) &&
        isOpener(sides(start + next, line.range))
      ) {
        // This is the one without a partner.
        isOdd = false;
        at = next;
        continue;
      }
      const end = value.indexOf('||', at + 3);
      if (end < 0) {
        if (!staysOpen) open = { line, outer, inner: outer + 2 };
        break;
      }
      spoilers.push({
        outer: [outer, start + end + 2],
        inner: [outer + 2, start + end],
      });
      at = value.indexOf('||', end + 2);
    }
  }
  if (lastResort) close(lastResort.marker, lastResort.line);
  return hideDeepNodes(spoilers, text.deep);

  function sides(marker: number, [start, end]: Range): Sides {
    return [
      marker > start ? text.value[marker - 1] : '\n',
      marker + 2 < end ? text.value[marker + 2] : '\n',
    ];
  }
}

/** The characters around a marker; a line break where its line ends. */
type Sides = [before: string, after: string];

const isWord = (char: string) => /[\p{L}\p{N}]/u.test(char);
const isSpace = (char: string) => /\s/.test(char);

const canClose = ([before, after]: Sides) => !isSpace(before) && !isWord(after);

/** `||a`, but not `a||b`, `a||` or `||, a`. */
const isOpener = (sides: Sides) =>
  !/[\s,.;:!?)\]|]/.test(sides[1]) && !isWord(sides[0]) && !canClose(sides);

/** `a || b` or `a||b`: an operator or part of a URL, unless it has a partner. */
const isWeak = ([before, after]: Sides) =>
  after !== '\n' &&
  before !== '\n' &&
  ((isSpace(before) && isSpace(after)) || (isWord(before) && isWord(after)));

/** Hides a whole node that is nested too deep, if a spoiler is in it. */
function hideDeepNodes(spoilers: Spoiler[], deep: Range[]): Spoiler[] {
  if (deep.length === 0) return spoilers;
  const result: Spoiler[] = [];
  let next = 0;
  for (const spoiler of spoilers) {
    let { outer, inner } = spoiler;
    while (deep[next]?.[1] <= outer[0]) next++;
    for (let i = next; deep[i]?.[0] < outer[1]; i++) {
      const [start, end] = deep[i];
      if (start <= outer[0]) inner = [start, inner[1]];
      if (end >= outer[1]) inner = [inner[0], end];
      outer = [Math.min(start, outer[0]), Math.max(end, outer[1])];
    }
    const last = result.at(-1);
    if (last && outer[0] < last.outer[1]) {
      if (outer[1] > last.outer[1]) {
        last.outer = [last.outer[0], outer[1]];
        last.inner = [last.inner[0], inner[1]];
      }
    } else {
      result.push({ outer, inner });
    }
  }
  return result;
}

/**
 * Whether code holds a marker that may have been meant to come after it: at its
 * end, in text that is only indented, or after a fence that nothing closes,
 * which makes code of the rest of the message.
 */
function tookInMarker(code: Code, source: string): boolean {
  if (code.value.trimEnd().endsWith('||')) return true;
  const { start, end } = code.position ?? {};
  const lines = source.slice(start?.offset, end?.offset).split('\n');
  const isClosed =
    lines.length > 1 && /^[ \t>]*(```|~~~)[`~\s]*$/.test(lines.at(-1) ?? '');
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
  for (const { link, after } of text.urls) {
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
    // A URL found in text that was already parsed has no position. Its domain
    // is as written; the rest may have escapes.
    searched = Math.max(searched, after);
    const domain = value.replace(/^https?:\/\//i, '').match(/^[\w.-]+/)?.[0];
    const at =
      link.position?.start.offset ?? source.indexOf(domain ?? value, searched);
    if (at >= 0) searched = at + 1;
    if (!separate.includes(true)) continue;
    if (at < 0) {
      // Better no link than one to the wrong address.
      Object.assign(link, { type: 'text', value, children: [] });
      continue;
    }
    SOURCE_MARKER_REGEX.lastIndex = at;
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
        const { outer, inner: content } = spoilers[next];
        const isAround = content[0] <= start && content[1] >= end;
        const isInner = isParent(node) && outer[1] <= end && !isAround;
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
