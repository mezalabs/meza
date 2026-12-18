import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown, { type ExtraProps } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeSanitize from 'rehype-sanitize';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import { codeBlockText, type HastLike } from './codeBlockText.ts';
import { MEZA_SANITIZE_SCHEMA } from './markdownSanitizeSchema.ts';

/**
 * Render a message through the same plugins as MarkdownRenderer's `message`
 * variant (highlighting with language detection on) and return what the
 * code block's Copy button would copy, one entry per block.
 */
function copiedBlocks(markdown: string): string[] {
  const copied: string[] = [];
  renderToStaticMarkup(
    createElement(
      Markdown,
      {
        remarkPlugins: [remarkGfm, remarkBreaks],
        rehypePlugins: [
          [rehypeSanitize, MEZA_SANITIZE_SCHEMA],
          [rehypeHighlight, { detect: true, ignoreMissing: true }],
        ],
        components: {
          pre: ({ node }: ExtraProps) => {
            copied.push(codeBlockText(node as HastLike | undefined));
            return null;
          },
        },
      },
      markdown,
    ),
  );
  return copied;
}

describe('codeBlockText', () => {
  it('copies a highlighted block exactly, tabs, spaces and blank lines included', () => {
    const source = [
      'def f(x):',
      '\tif x:',
      '\t\treturn 1',
      '',
      '    return 2  # four spaces',
    ].join('\n');
    // Highlighting turns the code's children into spans: the case that copied
    // an empty string.
    expect(copiedBlocks(`\`\`\`python\n${source}\n\`\`\``)).toEqual([source]);
  });

  it('copies a block whose language is detected, not tagged', () => {
    const source = 'const a = 1;\nfunction g() {\n  return a;\n}';
    expect(copiedBlocks(`\`\`\`\n${source}\n\`\`\``)).toEqual([source]);
  });

  it('copies an unhighlighted block without the trailing newline', () => {
    const source = 'plain line\n  two spaces\n\ttab\n\n\nafter two blanks';
    expect(copiedBlocks(`\`\`\`\n${source}\n\`\`\``)).toEqual([source]);
  });

  it('copies a long line whole', () => {
    const source = `${'x'.repeat(500)} END`;
    expect(copiedBlocks(`\`\`\`text\n${source}\n\`\`\``)).toEqual([source]);
  });

  it('keeps trailing blank lines that are in the source', () => {
    expect(copiedBlocks('```\na\n\n\n```')).toEqual(['a\n\n']);
  });

  it('copies a block inside a quote without the quote markers', () => {
    expect(copiedBlocks('> intro\n> ```js\n> const q = 1;\n> ```')).toEqual([
      'const q = 1;',
    ]);
  });

  it('copies each block of a message separately', () => {
    expect(
      copiedBlocks('one:\n```\nfirst\n```\ntwo:\n```js\nsecond();\n```'),
    ).toEqual(['first', 'second();']);
  });

  it('keeps characters markdown would otherwise interpret', () => {
    const source = '<b>not html</b> *not em* `tick` &amp; \\n';
    expect(copiedBlocks(`\`\`\`\n${source}\n\`\`\``)).toEqual([source]);
  });

  it('is empty for an empty block or a missing node', () => {
    expect(copiedBlocks('```\n```')).toEqual(['']);
    expect(codeBlockText(undefined)).toBe('');
  });
});
