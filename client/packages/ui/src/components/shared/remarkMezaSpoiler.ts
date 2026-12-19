import type {
  Code,
  Definition,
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
    const [original, { children }] = [source, tree];
    const isSeparated = reparse(separateFences(source));
    let text = readText(tree);
    let spoilers = findSpoilers(text, source);
    if (isSeparated && spoilers.length === 0) {
      source = original;
      tree.children = children;
      text = readText(tree);
      spoilers = findSpoilers(text, source);
    }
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
  /** The nodes around it that are hidden as a whole, if at all. */
  table?: Node;
  footnote?: Node;
}

interface MessageText {
  value: string;
  blocks: Block[];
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
  const blocks: Block[] = [];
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
    }
    const range: Range = [start, length];
    ranges.set(node, range);
    after = Math.max(after, node.position?.end.offset ?? 0);
    if (isBlock) blocks.push({ node, range, table, footnote });
  }
  for (const child of tree.children) {
    maxDepth = 0;
    read(child, 0, false);
    if (maxDepth > MAX_DEPTH) deep.push(ranges.get(child) as Range);
  }

  return {
    value: values.join(''),
    blocks,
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
  let hasMarker = false;
  let inList = false;
  let changed = false;

  function startLine(line: string) {
    const isIndented =
      /^( {4}|\t)/.test(line) && !inList && !lines.at(-1)?.trim();
    const text = maskCodeSpans(line);
    start = isIndented ? undefined : fenceStart(line, text, lines.length);
    hasMarker ||= text.slice(0, start?.before.length).includes('||');
    if (/^[ \t>]*([-*+]|\d{1,9}[.)])[ \t]/.test(line)) inList = true;
    else if (/^\S/.test(line)) inList = false;
    lines.push(line);
  }

  for (const line of input) {
    if (!start || endsContainer(line, start)) {
      startLine(line);
      continue;
    }
    // Code that ends on the last line of it is not a block but a code span.
    if (start.isAfterMarker && endsCodeSpan(line, start.fence)) {
      start = undefined;
      lines.push(line);
      continue;
    }
    const [, indent, fence, rest] = line.match(FENCE_END_REGEX) ?? [];
    // Otherwise, it is code that looks like this.
    const isMarker =
      start.isAfterMarker ||
      (hasMarker && /(`|~)(\|\|(?!\w)|[ \t]*\|\|$)/.test(line.trimEnd()));
    if (!fence?.startsWith(start.fence) || (rest && !isMarker)) {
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

/** Whether a line is after the quote or list item that a fence is in. */
function endsContainer(line: string, { container, isAfterMarker }: FenceStart) {
  const prefix = line.match(/^[ \t>]*/)?.[0] ?? '';
  const quotes = (text: string) => text.split('>').length;
  if (quotes(prefix) < quotes(container)) return true;
  const isInItem = /[^ \t>]/.test(container);
  const isBlank = prefix.length === line.length;
  // After a marker, the code may have been meant to be in the list.
  return (
    isInItem && !isAfterMarker && !isBlank && prefix.length < container.length
  );
}

/** Whether a line has code, then exactly `fence`, then a marker. */
function endsCodeSpan(line: string, fence: string): boolean {
  const match = line.match(/[^`~ \t>][ \t]*(`+|~+)[ \t]*\|\|/);
  return match?.[1] === fence;
}

/** Blanks out the code spans in a line, keeping its length. */
function maskCodeSpans(line: string): string {
  return line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, (span) =>
    'x'.repeat(span.length),
  );
}

/** `masked` is the text with its code spans blanked out. */
function fenceStart(
  text: string,
  masked: string,
  line: number,
): FenceStart | undefined {
  const [container] = text.match(CONTAINER_REGEX) as RegExpMatchArray;
  let at = container.length;
  const isAtStart = /^(```|~~~)/.test(text.slice(at, at + 3));
  if (!isAtStart) {
    at = Math.max(masked.lastIndexOf('```'), masked.lastIndexOf('~~~'));
    if (at < 0) return undefined;
    while (text[at - 1] === text[at]) at--;
  }
  const before = text.slice(0, at);
  const code = text.slice(at);
  const fence = code.match(/^(?:`+|~+)/)?.[0] ?? '';
  if (code.includes('`', fence.length)) return undefined;
  const shown = masked.slice(0, at).trimEnd();
  const isInSpoiler =
    shown.endsWith('||') || shown.split('||').length % 2 === 0;
  if (!isAtStart && !isInSpoiler) return undefined;
  return { line, container, before, isAfterMarker: !isAtStart, fence, code };
}

/** A spoiler in a message's text: with its markers, and without. */
interface Spoiler {
  outer: Range;
  inner: Range;
}

/**
 * A `||`, with what it costs to read it as each thing it could be. What is
 * next to it tells: `||a` opens a spoiler, `a||` closes one, and `a || b` is
 * more likely an operator.
 */
interface Marker {
  range: Range;
  block: Block;
  line: number;
  open: number;
  close: number;
  /** As written, outside of a spoiler. */
  literal: number;
  /** As written, inside of one: over several lines, or on one. */
  inside: number;
  insideLine: number;
  isOperator: boolean;
  /** Whether there is a space before and after it, on its line. */
  spaces: [boolean, boolean];
  /** Where the first thing after it starts that isn't a space. */
  next: number;
}

const LIKELY = 0;
const POSSIBLE = 1;
/** Beside punctuation, or at the end of a line that it isn't alone on. */
const LESS_LIKELY = 4;
const UNLIKELY = 5;
/** Not a marker in the text, but one may have been taken into the block. */
const GUESS = 3;
/** Two of these, on their own, still cost less than as written. */
const WRONG_SIDE = 9;
/** To leave a marker as written. */
const LITERAL = 11;
/** In a spoiler over several lines: when in doubt, more is hidden. */
const INSIDE = 9;
/** In a spoiler on one line, where the nearest marker ends it. */
const INSIDE_LINE = 12;
/** The same for an operator, which is most likely just that. */
const LITERAL_OPERATOR = 6;
const INSIDE_OPERATOR = 3;
/** The same without spaces: in `||a||b||c||`, two spoilers are more likely. */
const INSIDE_LINE_GLUED = 7;
/** At most this for two on a line with spaces inside, as in `a || b ||c`. */
const SPACED_PAIR = 4;
/** The same without a space before, as in `a|| b ||c`, or at a line's start. */
const SPACED_PAIR_GLUED = 8;
const SPACED_PAIR_AT_START = 6;
/** For a spoiler over several lines. */
const NEW_LINE = 3;
/** For an operator that opens or closes one of those. */
const OPERATOR_OVER_LINES = 8;

/** The kind of open spoiler that has a space inside, or may be an operator. */
const LOOSE = 1;

/** Letters of scripts that put no spaces around words, or so a marker. */
const UNSPACED_REGEX =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** What it costs to open a spoiler with these next to the marker, or close. */
function sideCosts(before: string, after: string): [number, number] {
  const starts = before === '\n';
  const ends = after === '\n';
  if (starts && ends) return [POSSIBLE, POSSIBLE];
  const isWord = (char: string) =>
    /[\p{L}\p{N}]/u.test(char) && !UNSPACED_REGEX.test(char);
  const spaceBefore = /\s/.test(before);
  const spaceAfter = /\s/.test(after);
  if (spaceBefore && spaceAfter) {
    if (starts) return [POSSIBLE, POSSIBLE];
    return ends ? [LESS_LIKELY, POSSIBLE] : [UNLIKELY, UNLIKELY];
  }
  if (spaceAfter) return [WRONG_SIDE, LIKELY];
  if (spaceBefore) {
    return /[,.;:!?)\]]/.test(after)
      ? [LESS_LIKELY, starts ? POSSIBLE : LESS_LIKELY]
      : [LIKELY, WRONG_SIDE];
  }
  if (isWord(before)) return [UNLIKELY, isWord(after) ? UNLIKELY : LIKELY];
  return isWord(after) ? [LIKELY, UNLIKELY] : [POSSIBLE, POSSIBLE];
}

function hasSpaceAt(text: string, index: number): boolean {
  return /[^\S\n]/.test(text[index] ?? '');
}

function findMarkers(text: MessageText, source: string): Marker[] {
  const markers: Marker[] = [];
  let line = 0;

  text.blocks.forEach((block, i) => {
    const { node, range } = block;
    const [start, end] = range;
    /** For a marker that the source has at the end of the block. */
    const addAtEnd = (close: number | undefined, open = Infinity) => {
      if (close === undefined) return;
      const isSure = close !== GUESS;
      markers.push({
        range: [end, end],
        block,
        line,
        open,
        close,
        literal: isSure ? LITERAL : 0,
        inside: isSure ? INSIDE : 0,
        insideLine: isSure ? INSIDE_LINE : 0,
        isOperator: false,
        spaces: [false, false],
        next: end,
      });
    };
    line++;
    addAtEnd(
      closingCost(node, source),
      node.type === 'html' ? GUESS : undefined,
    );

    const value = text.value.slice(start, end);
    let read = 0;
    for (const { index } of value.matchAll(/\|\|/g)) {
      line += value.slice(read, index).split('\n').length - 1;
      read = index;
      const [open, close] = sideCosts(
        value[index - 1] ?? '\n',
        value[index + 2] ?? '\n',
      );
      const isOperator = open === UNLIKELY && close === UNLIKELY;
      const spaces: Marker['spaces'] = [
        hasSpaceAt(value, index - 1),
        hasSpaceAt(value, index + 2),
      ];
      let next = index + 2;
      while (next < value.length && /\s/.test(value[next])) next++;
      markers.push({
        range: [start + index, start + index + 2],
        block,
        line,
        open,
        close,
        literal: isOperator ? LITERAL_OPERATOR : LITERAL,
        inside: isOperator ? INSIDE_OPERATOR : INSIDE,
        insideLine: !isOperator
          ? INSIDE_LINE
          : spaces[1]
            ? INSIDE_OPERATOR
            : INSIDE_LINE_GLUED,
        isOperator,
        spaces,
        next: start + next,
      });
    }
    line += value.slice(read).split('\n').length - 1;

    // After the last cell of a table.
    const { table } = block;
    if (table && text.blocks[i + 1]?.table !== table) {
      line++;
      addAtEnd(closingCost(table, source));
    }
  });
  return markers;
}

/**
 * Pairs the markers up, in the cheapest way to read the message. A spoiler can
 * run over several lines or blocks, and everything in between is hidden. One
 * that is never closed stays as written.
 */
function findSpoilers(text: MessageText, source: string): Spoiler[] {
  interface Pairs {
    last: [Marker, Marker];
    before?: Pairs;
  }
  interface Reading {
    cost: number;
    pairs?: Pairs;
  }
  type OpenReading = Reading & { marker: Marker };
  type OpenReadings = (OpenReading | undefined)[];
  const cheapest = <T extends Reading>(a: T | undefined, b: T): T =>
    a && a.cost <= b.cost ? a : b;

  // The cheapest way to read what came before a marker: with no spoiler open,
  // and with one. What comes next costs differently in the latter, so there is
  // one for each kind: on this line or an earlier one, and loose or not.
  let closed: Reading = { cost: 0 };
  const inLine: OpenReadings = [];
  const overLines: OpenReadings = [];
  let line = 0;
  for (const marker of findMarkers(text, source)) {
    if (marker.line !== line) {
      line = marker.line;
      for (const kind of [0, LOOSE]) {
        const open = inLine[kind];
        if (!open) continue;
        const extra = open.marker.isOperator ? OPERATOR_OVER_LINES : 0;
        const cost = open.cost + NEW_LINE + extra;
        overLines[kind] = cheapest(overLines[kind], { ...open, cost });
        inLine[kind] = undefined;
      }
    }
    let next: Reading = { ...closed, cost: closed.cost + marker.literal };
    for (const readings of [inLine, overLines]) {
      for (const kind of [0, LOOSE]) {
        const open = readings[kind];
        if (!open) continue;
        const isOver = readings === overLines;
        const [start, end] = open.marker.range;
        // Not around nothing, unless what it opens in has no text to search.
        if (start === end || open.marker.next < marker.range[0]) {
          let cost = open.cost + marker.close;
          if (isOver && marker.isOperator) cost += OPERATOR_OVER_LINES;
          const [before, after] = open.marker.spaces;
          if (!isOver && after && marker.spaces[0]) {
            const pair = before
              ? SPACED_PAIR
              : open.marker.open === POSSIBLE
                ? SPACED_PAIR_AT_START
                : SPACED_PAIR_GLUED;
            cost = Math.min(cost, open.cost - open.marker.open + pair);
          }
          const last: Pairs['last'] = [open.marker, marker];
          const reading = { cost, pairs: { last, before: open.pairs } };
          // When in doubt, the nearest ones on a line, and more over several.
          next = isOver ? cheapest(reading, next) : cheapest(next, reading);
        }
        const inside =
          marker.isOperator && kind === LOOSE
            ? marker.literal
            : isOver
              ? marker.inside
              : marker.insideLine;
        readings[kind] = { ...open, cost: open.cost + inside };
      }
    }
    const kind = marker.isOperator || marker.spaces[1] ? LOOSE : 0;
    inLine[kind] = cheapest(inLine[kind], {
      ...closed,
      cost: closed.cost + marker.open,
      marker,
    });
    closed = next;
  }

  const spoilers: Spoiler[] = [];
  for (let { pairs } = closed; pairs; pairs = pairs.before)
    spoilers.push(spoilerBetween(text, ...pairs.last));
  return mergeSpoilers(spoilers.reverse(), text.deep);
}

function spoilerBetween(
  { rangeOf }: MessageText,
  opening: Marker,
  closing: Marker,
): Spoiler {
  const start: Range = [...opening.range];
  const end: Range = [...closing.range];
  const [from, to] = [opening.block, closing.block];
  // Neither can be split: half a table makes no sense, and of two footnotes
  // with the same name only one shows.
  if (from !== to) {
    const outerFrom = from.footnote !== to.footnote ? from.footnote : undefined;
    const outerTo = from.footnote !== to.footnote ? to.footnote : undefined;
    const first = outerFrom ?? from.table;
    const last = outerTo ?? to.table;
    if (first) start.fill(rangeOf(first)[0]);
    if (last) end.fill(rangeOf(last)[1]);
  }
  return { outer: [start[0], end[1]], inner: [start[1], end[0]] };
}

/**
 * Makes one of spoilers that overlap, as ones around a table can. Of a node
 * that is nested too deep to split, all is hidden.
 */
function mergeSpoilers(spoilers: Spoiler[], deep: Range[]): Spoiler[] {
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
    for (let last = result.at(-1); last; last = result.at(-1)) {
      if (last.outer[1] <= outer[0]) break;
      const first = last.outer[0] < outer[0] ? last : { outer, inner };
      const end = last.outer[1] > outer[1] ? last : { outer, inner };
      outer = [first.outer[0], end.outer[1]];
      inner = [first.inner[0], end.inner[1]];
      result.pop();
    }
    result.push({ outer, inner });
  }
  return result;
}

/**
 * What it costs to close a spoiler at the end of a block that has no text to
 * search, or of a table, if it may have taken in the marker after it.
 */
function closingCost(node: Node, source: string): number | undefined {
  const { start, end } = node.position ?? {};
  const read = () => source.slice(start?.offset, end?.offset).trimEnd();
  switch (node.type) {
    case 'html': {
      const { value } = node as Text;
      if (value.trimEnd().endsWith('||')) return POSSIBLE;
      return value.includes('||') ? GUESS : undefined;
    }
    case 'definition':
      return read().endsWith('||') ? POSSIBLE : undefined;
    case 'table': {
      // A line right after a table is another row. A `||` can also be an empty
      // cell.
      const value = read();
      if (/(\n[ \t>]*|\|)\|\|$/.test(value)) return POSSIBLE;
      return /^[ \t>]*\|\||\|\|[^|\n]*$/m.test(value) ? GUESS : undefined;
    }
    case 'code': {
      const value = read();
      if (!value.includes('||')) return undefined;
      if ((node as Code).value.trimEnd().endsWith('||')) return POSSIBLE;
      // After a fence that nothing closes, the rest of the message is code.
      const isFenced = /^[ \t>]*(```|~~~)/.test(value);
      const isClosed = /\n[ \t>]*(```|~~~)[`~]*$/.test(value);
      if (isFenced && isClosed) return undefined;
      return /\n[ \t>]*(```|~~~)[`~]*[ \t]*\|\|/.test(value) ? POSSIBLE : GUESS;
    }
    default:
      return undefined;
  }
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
  if (block) {
    // A closing marker right after an address is not part of it.
    visit(spoiler as Node, 'definition', (node) => {
      const definition = node as Definition;
      definition.url = definition.url.replace(/\|\|$/, '');
    });
    // Footnotes show at the end of the message, so outside of the spoiler.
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
