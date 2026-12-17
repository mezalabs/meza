/** The parts of a hast node this reads; react-markdown passes the real one. */
export interface HastLike {
  type: string;
  value?: string;
  children?: HastLike[];
}

function textOf(node: HastLike): string {
  if (node.type === 'text') return node.value ?? '';
  return node.children?.map(textOf).join('') ?? '';
}

/**
 * The source text of a fenced code block, from its `<pre>` hast node: what
 * the code block's Copy button puts on the clipboard.
 *
 * Read from the tree, not from React children: rehype-highlight splits the
 * code into `<span>`s, so the children are an array of elements whenever a
 * language is set or detected. Markdown-to-hast ends every non-empty block
 * with one `\n` that isn't part of the source, so that one is dropped.
 * Tabs, spaces and blank lines are kept as written.
 */
export function codeBlockText(pre: HastLike | undefined): string {
  if (!pre) return '';
  const text = textOf(pre);
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}
