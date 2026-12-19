import type { Root } from 'mdast';
import { remark } from 'remark';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { visit } from 'unist-util-visit';
import { describe, expect, it, vi } from 'vitest';
import { remarkMezaSpoiler } from './remarkMezaSpoiler.ts';

/** Run the spoiler plugin and return the MDAST tree. */
function parse(input: string): Root {
  const processor = remark().use(remarkMezaSpoiler);
  return processor.runSync(processor.parse(input), input) as Root;
}

/** Extract node types from a paragraph's children. */
function childTypes(tree: Root) {
  const paragraph = tree.children[0];
  if (paragraph.type !== 'paragraph') return [];
  return (paragraph as { children: { type: string }[] }).children.map(
    (c) => c.type,
  );
}

/** Extract spoiler values from a paragraph's children. */
function spoilerValues(tree: Root) {
  const paragraph = tree.children[0];
  if (paragraph.type !== 'paragraph') return [];
  return (
    paragraph as {
      children: { type: string; children?: { value: string }[] }[];
    }
  ).children
    .filter((c) => c.type === 'mezaSpoiler')
    .map((c) => c.children?.[0]?.value);
}

describe('remarkMezaSpoiler', () => {
  it('parses a single spoiler', () => {
    const tree = parse('||hidden text||');
    expect(childTypes(tree)).toEqual(['mezaSpoiler']);
    expect(spoilerValues(tree)).toEqual(['hidden text']);
  });

  it('preserves surrounding text', () => {
    const tree = parse('before ||secret|| after');
    expect(childTypes(tree)).toEqual(['text', 'mezaSpoiler', 'text']);
    expect(spoilerValues(tree)).toEqual(['secret']);
  });

  it('handles multiple spoilers in one line', () => {
    const tree = parse('||one|| and ||two||');
    expect(childTypes(tree)).toEqual(['mezaSpoiler', 'text', 'mezaSpoiler']);
    expect(spoilerValues(tree)).toEqual(['one', 'two']);
  });

  it('handles adjacent spoilers', () => {
    const tree = parse('||one||||two||');
    expect(spoilerValues(tree)).toEqual(['one', 'two']);
  });

  it('does not match empty spoilers (||||)', () => {
    const tree = parse('||||');
    // .+? requires at least 1 character, so |||| should not produce a spoiler node
    expect(childTypes(tree)).toEqual(['text']);
  });

  it('handles spoilers with pipes inside', () => {
    const tree = parse('||foo | bar||');
    expect(spoilerValues(tree)).toEqual(['foo | bar']);
  });

  it('does not match unclosed spoilers', () => {
    const tree = parse('||unclosed text');
    expect(childTypes(tree)).toEqual(['text']);
  });

  it('does not match single pipes', () => {
    const tree = parse('a | b');
    expect(childTypes(tree)).toEqual(['text']);
  });

  it('produces correct hName for the custom element', () => {
    const tree = parse('||test||');
    const paragraph = tree.children[0] as {
      children: { data?: { hName?: string } }[];
    };
    expect(paragraph.children[0].data?.hName).toBe('meza-spoiler');
  });

  it('handles text with no spoilers unchanged', () => {
    const tree = parse('just normal text');
    expect(childTypes(tree)).toEqual(['text']);
  });
});

interface TestNode {
  type: string;
  value?: string;
  url?: string;
  start?: number | null;
  children?: TestNode[];
}

/** The tree in short: `<type …>` around children, text as written. */
function outline(input: string): string {
  const show = (node: TestNode): string => {
    if (node.type === 'text') return node.value ?? '';
    const name = { mezaSpoiler: 'SPOILER', paragraph: 'p' }[node.type];
    const inner = node.children?.map(show).join('') ?? node.value ?? '';
    const url = node.url || node.start ? `=${node.url ?? node.start}` : '';
    return `<${name ?? node.type}${url} ${inner}>`;
  };
  const processor = remark()
    .use(remarkGfm)
    .use(remarkMezaSpoiler)
    .use(remarkBreaks);
  const tree = processor.runSync(processor.parse(input), input) as Root;
  return tree.children.map((n) => show(n as TestNode)).join('');
}

describe('remarkMezaSpoiler with inline content', () => {
  it.each([
    ['||**bold**||', '<p <SPOILER <strong bold>>>'],
    ['||_it_||', '<p <SPOILER <emphasis it>>>'],
    ['||~~gone~~||', '<p <SPOILER <delete gone>>>'],
    ['||`code`||', '<p <SPOILER <inlineCode code>>>'],
    ['||[t](https://x.test)||', '<p <SPOILER <link=https://x.test t>>>'],
    [
      '||<https://x.test>||',
      '<p <SPOILER <link=https://x.test https://x.test>>>',
    ],
    ['||![](https://x.test/i)||', '<p <SPOILER <image=https://x.test/i >>>'],
    [
      'a ||b **c _d_** `e` f|| g',
      '<p a <SPOILER b <strong c <emphasis d>> <inlineCode e> f> g>',
    ],
    [
      '||**a**|| b ||_c_||||d||',
      '<p <SPOILER <strong a>> b <SPOILER <emphasis c>><SPOILER d>>',
    ],
    ['# ||**a**||', '<heading <SPOILER <strong a>>>'],
    ['- ||**a**||', '<list <listItem <p <SPOILER <strong a>>>>>'],
    ['> ||**a**||', '<blockquote <p <SPOILER <strong a>>>>'],
  ])('hides %s', (input, expected) => {
    expect(outline(input)).toBe(expected);
  });

  it('splits formatting that only one marker is inside', () => {
    expect(outline('**x ||a** b|| c')).toBe(
      '<p <strong x ><SPOILER <strong a> b> c>',
    );
    expect(outline('||a **b|| c**')).toBe(
      '<p <SPOILER a <strong b>><strong  c>>',
    );
  });

  it('ends a bare URL at the marker', () => {
    const x = '<link=https://x.test https://x.test>';
    expect(outline('||https://x.test||')).toBe(`<p <SPOILER ${x}>>`);
    expect(outline('||see https://x.test|| b')).toBe(
      `<p <SPOILER see ${x}> b>`,
    );
    expect(outline('||https://x.test||, ||b||')).toBe(
      `<p <SPOILER ${x}>, <SPOILER b>>`,
    );
    expect(outline('||**https://x.test**||')).toBe(
      `<p <SPOILER <strong ${x}>>>`,
    );
    expect(outline('||https://x.test/A_(b)|| c')).toBe(
      '<p <SPOILER <link=https://x.test/A_(b) https://x.test/A_(b)>> c>',
    );
    expect(outline('||www.x.test/a||')).toBe(
      '<p <SPOILER <link=http://www.x.test/a www.x.test/a>>>',
    );
    expect(outline('||me@x.test||')).toBe(
      '<p <SPOILER <link=mailto:me@x.test me@x.test>>>',
    );
  });

  it('stays inside formatting that both markers are in', () => {
    expect(outline('**a ||b|| _c ||d|| e_**')).toBe(
      '<p <strong a <SPOILER b> <emphasis c <SPOILER d> e>>>',
    );
  });

  it('ends a URL where GFM would without the marker', () => {
    for (const url of ['https://x.test/{id}', 'https://x.test/a&'])
      expect(outline(`||${url}||`)).toBe(`<p <SPOILER <link=${url} ${url}>>>`);
  });

  it('parses what follows the marker in a bare URL', () => {
    const a = '<link=https://a.test https://a.test>';
    const b = '<link=https://b.test https://b.test>';
    expect(outline('||https://a.test||https://b.test')).toBe(
      `<p <SPOILER ${a}>${b}>`,
    );
    expect(outline('||https://a.test||||https://b.test||')).toBe(
      `<p <SPOILER ${a}><SPOILER ${b}>>`,
    );
    expect(outline('||https://a.test||**bold**')).toBe(
      `<p <SPOILER ${a}><strong bold>>`,
    );
  });

  it('keeps the address of a URL with a whole spoiler in it', () => {
    const url = 'https://x.test/?q=a||b||c';
    expect(outline(url)).toBe(
      `<p <link=${url} https://x.test/?q=a<SPOILER b>c>>`,
    );
  });

  it('hides a spoiler in the alt text of an image, which shows as a link', () => {
    expect(outline('![a ||b||](https://x.test)')).toBe(
      '<p <link=https://x.test a <SPOILER b>>>',
    );
    expect(outline('![a](https://x.test)')).toBe('<p <image=https://x.test >>');
  });

  it('splits formatting that also has a whole spoiler in it', () => {
    expect(outline('**||a|| x ||b** c|| d')).toBe(
      '<p <strong <SPOILER a> x ><SPOILER <strong b> c> d>',
    );
  });

  it('does not multiply deep formatting by the spoilers in it', () => {
    const deep = `${'*a _b '.repeat(50)}${'||a||'.repeat(1000)}${' c_ d*'.repeat(50)}`;
    const tree = parse(deep);
    let count = 0;
    visit(tree, () => {
      count++;
    });
    expect(count).toBeLessThan(3000);
  });

  it('leaves a URL with a lone || in it whole', () => {
    expect(outline('https://x.test/a||b')).toBe(
      '<p <link=https://x.test/a||b https://x.test/a||b>>',
    );
  });

  it('keeps || in code literal', () => {
    expect(outline('`||a||`')).toBe('<p <inlineCode ||a||>>');
    expect(outline('```\n||a||\n```')).toBe('<code ||a||>');
    expect(outline('a || `b||`')).toBe('<p a || <inlineCode b||>>');
    expect(outline('||a `||` b||')).toBe('<p <SPOILER a <inlineCode ||> b>>');
  });

  it('keeps an unclosed or empty || literal', () => {
    expect(outline('||**a** b')).toBe('<p ||<strong a> b>');
    expect(outline('||a|| **b||**')).toBe('<p <SPOILER a> <strong b||>>');
    expect(outline('a |||| **b**')).toBe('<p a |||| <strong b>>');
  });

  it('hides what runs over a line break', () => {
    expect(outline('a ||**b**\nc|| d')).toBe(
      '<p a <SPOILER <strong b><break >c> d>',
    );
    expect(outline('||**a\nb** c||')).toBe(
      '<p <SPOILER <strong a<break >b> c>>',
    );
  });
});

describe('remarkMezaSpoiler over several blocks', () => {
  it.each([
    ['a ||b\n\nc|| d', '<p a ><SPOILER <p b><p c>><p  d>'],
    ['||a\n\n```\ncode\n```\n\nb||', '<SPOILER <p a><code code><p b>>'],
    ['||\n> a\n\n||', '<SPOILER <blockquote <p a>>>'],
    ['> ||a\n>\n> b||\n\nc', '<blockquote <SPOILER <p a><p b>>><p c>'],
    [
      '1. a\n2. ||b\n3. c|| d\n4. e',
      '<list=1 <listItem <p a>>><SPOILER <list=2 <listItem <p b>><listItem <p c>>>><list=3 <listItem <p  d>><listItem <p e>>>',
    ],
    [
      '||a\n\n| t |\n|---|\n| u |\n\nb||',
      '<SPOILER <p a><table <tableRow <tableCell t>><tableRow <tableCell u>>><p b>>',
    ],
  ])('hides %j', (input, expected) => {
    expect(outline(input)).toBe(expected);
  });

  it('hides spoilers in the same block on their own first', () => {
    // A stray marker doesn't turn the ones after it inside out.
    expect(outline('a || b\n\n||c||\n\nd')).toBe(
      '<p a || b><p <SPOILER c>><p d>',
    );
    // With a partner further on, everything up to there is hidden.
    expect(outline('||a\n\n||b||\n\nc|| d ||e||')).toBe(
      '<SPOILER <p a><p ||b||><p c>><p  d <SPOILER e>>',
    );
  });

  it('keeps an unclosed || literal, and what follows it shown', () => {
    expect(outline('||a\n\n- b\n\n`||`')).toBe(
      '<p ||a><list <listItem <p b>>><p <inlineCode ||>>',
    );
    expect(outline('||a\n\n```\nx || y\n```')).toBe('<p ||a><code x || y>');
  });

  it('hides blocks that took in the closing marker', () => {
    const hidden = /^<SPOILER [\s\S]*>$/;
    expect(outline('||\n```\ncode\n```||')).toMatch(hidden);
    expect(outline('||\n| a |\n|---|\n| b |\n||')).toMatch(hidden);
    expect(outline('||a\n\n| b | c |\n|---|---|\n| d | e |||')).toMatch(hidden);
    expect(outline('||a\n\n<div>\nb||')).toMatch(hidden);
  });

  it('hides a code block with the markers next to its fences', () => {
    const code = '<SPOILER <code SECRET>>';
    expect(outline('||```\nSECRET\n```||\n\nb')).toBe(`${code}<p b>`);
    expect(outline('a ||~~~js\nSECRET\n~~~|| b')).toBe(`<p a >${code}<p b>`);
    expect(outline('> ||```\n> SECRET\n> ```||\n\nb')).toBe(
      `<blockquote ${code}><p b>`,
    );
    expect(outline('- ||```\n  SECRET\n  ```||\n- b')).toBe(
      `<list <listItem ${code}><listItem <p b>>>`,
    );
    // The same inside a code block is code.
    expect(outline('````\n||```\na\n```||\n````')).toBe(
      '<code ||```\na\n```||>',
    );
  });

  it('hides a closing marker that became code, to the end of the code', () => {
    expect(outline('||\n\n    SECRET||')).toMatch(/^<SPOILER .*SECRET.*>$/s);
    expect(outline('||a\n\n```\nSECRET\n``` b||')).toMatch(/^<SPOILER .*>$/s);
  });

  it('pairs markers by line, then in the order they read in', () => {
    // Beside a stray operator, a whole spoiler on a later line stays one.
    expect(outline('a || b\n||c||')).toBe('<p a || b<break ><SPOILER c>>');
    // The first marker ends the open spoiler, though the line has two.
    expect(outline('||a\n\nb|| c ||d')).toBe('<SPOILER <p a><p b>><p  c ||d>');
    // It could end or start one: all of it is hidden.
    expect(outline('||a\n\nb||c||d')).toBe('<SPOILER <p a><p b||c>><p d>');
  });

  it('goes by the side a marker is on when one has no partner', () => {
    expect(outline('a || b\n\n||c\n\nd||')).toBe(
      '<p a || b><SPOILER <p c><p d>>',
    );
    expect(outline('a || b\n\n||\nc\n||')).toMatch(/^<p a \|\| b><p <SPOILER/);
    expect(outline('a ||  b\n\n||, c')).toBe('<p a ><SPOILER <p   b>><p , c>');
    expect(outline('a||b?\n||c\nd||')).toBe(
      '<p a||b?<break ><SPOILER c<break >d>>',
    );
    expect(outline('a || b ||c||')).toBe('<p a || b <SPOILER c>>');
    const [x, y] = ['https://x.test/a||b', 'https://y.test'];
    expect(outline(`${x} and ||${y}||`)).toBe(
      `<p <link=${x} ${x}> and <SPOILER <link=${y} ${y}>>>`,
    );
    // Either could be the stray one: all is hidden.
    expect(outline('||a\n\n||b\n\nc||')).toBe('<SPOILER <p a><p ||b><p c>>');
  });

  it.each([
    // An operator in a spoiler.
    '||The check is:\nif (S || S) return;\nso S||',
    '||S || S || S\nS||',
    '||see https://x.test/S||S\nS||',
    // A table takes in the line after it.
    '||\n| S |\n|---|\n| S |\n||\n\nP\n\n||\n| S |\n|---|\n| S |\n||',
    // A stray marker before a spoiler.
    'P ||\n\nP:||"S"||\n\nP',
    'P ||\n\nP:||`S`|| P',
    'P || P. ||S\nS|| P',
    'P || P ||```\nS\n```||\n\nP',
    'P ||\n||S:\n```\nS\n```||\nP',
    'P ||\nP:\n||\nS\n||\n\nP',
    '<!-- || -->\n\n||\nS\n||\n\nP',
    // Code in a list is indented.
    '- P\n  - P\n\n    ||```\n    S\n    ```||\n\nP',
    '10. P\n\n    ||```\n    S\n    ```||\n\nP',
    // Code spans with the marker of a fence.
    '||```S```||\n\n```js\nP\n```\nP',
    '||S ```S``` S||\n\n```\nP\n```\nP',
    // Letters right outside of a spoiler.
    '他是||S。||真的\nP是||S||吧',
    '他是||S凶手。||真的\n死者P是||张S三||吧',
    'P||S!||P\n\nP || P',
    // Markers against the text outside, over several lines.
    'P:||\nS\n||P',
    'P||\n- S\n- S\n||P',
    'P:||\n```\nS\n```\n||P',
    // Between two operators.
    'P || P\n\n||\nS\n|| P || P',
    'P || P ||\nS || S\n||\n\nP',
    'P || P ||\n**S**\n||\n\nP || P',
    // A code span that looks like the start of a block.
    '||```js\nS```||\nP\n```sh\nP\n```\n||S||',
    '||```js\nS```||\n\n```\nP\n```\n\n||S||',
    // Spaces inside the markers.
    'P: || S || P: || S ||',
    '|| S || P || S ||',
    'P || S ||P, || S ||',
    'P|| S ||P|| S ||',
    'P||S||P: || S ||',
    'P|| S! ||P',
    // Next to an operator.
    'P||S|| P || P',
    'P || S ||P, || P',
    // A quote or list ends the code in it.
    '> ```\n> P\n\n||```\nS\n```||\n\nP',
    '- ```\n  P\n\n||```\nS\n```||\n\nP',
    // A link reference took in the marker.
    '||S\n\n[1]: https://x.test/S||\n\nP',
  ])('hides all of the secret, and nothing else, in %j', (input) => {
    const shown: string[] = [];
    const hidden: string[] = [];
    const read = (node: TestNode, isHidden: boolean) => {
      const inSpoiler = isHidden || node.type === 'mezaSpoiler';
      if (node.value) (inSpoiler ? hidden : shown).push(node.value);
      for (const child of node.children ?? []) read(child, inSpoiler);
    };
    const processor = remark().use(remarkGfm).use(remarkMezaSpoiler);
    read(
      processor.runSync(processor.parse(input), input) as TestNode as never,
      false,
    );
    expect(shown.join(' ')).not.toContain('S');
    expect(hidden.join(' ')).not.toContain('P');
    expect(hidden.join(' ')).toContain('S');
  });

  it.each([
    'make || true\nnpm i || true\nrm x || exit 1',
    'x = a || b\n\ny = a || b\n\nz = a || b\n\nz = a || b',
    'x||y\nx||y\nx||y',
    'If a || b, run ```x```\n\n```js\ncode\n```\nend',
    'Use `a || b` or ```x```\n\n```\ncode\n```\nend',
    'If a || b, run ```\nx\n```\nend',
    '||unclosed\n\n| a | b |\n|--|--|\n| x || y |\n\nend',
  ])('leaves %j as it is', (input) => {
    const processor = remark().use(remarkGfm).freeze();
    expect(
      processor().use(remarkMezaSpoiler).runSync(processor.parse(input), input),
    ).toEqual(processor.parse(input));
  });

  it('shows operators as written', () => {
    for (const text of ['a || b\n\nc || d', 'a||b\nc||d', '||a|| b\nc||'])
      expect(outline(text)).not.toMatch(/SPOILER [^a]/);
  });

  it('keeps the marker out of addresses before and after a URL', () => {
    expect(outline('[a](https://www.x.test/p) ||see (www.x.test/q||')).toBe(
      '<p <link=https://www.x.test/p a> <SPOILER see (<link=http://www.x.test/q www.x.test/q>>>',
    );
    const tree = outline('||a [b][1]\n\n[1]: https://x.test||');
    expect(tree).toContain('SPOILER');
    expect(tree).not.toContain('x.test||');
  });

  it('finds the code block of a spoiler', () => {
    const hidden = (code: string) => `<SPOILER <code ${code}>>`;
    expect(outline('a || b\n||```js\nc\n```||\nd')).toBe(
      `<p a || b<break >>${hidden('c')}<p d>`,
    );
    expect(outline('Use `||`:\n||```\na || b\n```||\nc')).toBe(
      `<p Use <inlineCode ||>:<break >>${hidden('a || b')}<p c>`,
    );
    expect(outline('||Answer: ```js\na || b\n```||\nc')).toBe(
      '<SPOILER <p Answer:><code a || b>><p c>',
    );
    expect(outline('||```a b\nc\n```||')).toBe(hidden('a b\nc'));
    expect(outline('||```js\na||\n```\nb')).toBe(`${hidden('a||')}<p b>`);
    expect(outline('1. ||```\na\n```||\n2. b')).toBe(
      `${hidden('a')}<list=2 <listItem <p b>>>`,
    );
  });

  it('keeps a spoiler after one that code or a table ends', () => {
    for (const block of ['    x||', '| a |\n|---|\n| b |||'])
      expect(outline(`||a\n\n${block}\n\n||c||`)).toMatch(
        /^<SPOILER .*><p <SPOILER c>>$/s,
      );
    // An operator in prose doesn't hide code after it.
    expect(outline('a || b\n\n    x || y\n\n||c||')).toBe(
      '<p a || b><code x || y><p <SPOILER c>>',
    );
  });

  it('separates fences only next to the markers of a spoiler', () => {
    expect(outline('||```\na\n```|| b ||```\nc\n```||')).toBe(
      '<SPOILER <code a>><p b ><SPOILER <code c>>',
    );
    expect(outline('||```\r\na\r\n```||\r\n\r\nb')).toBe(
      '<SPOILER <code a>><p b>',
    );
    const shell = '```sh\nmake\n``` || true\nx\n```\n\nend';
    expect(outline(shell)).toBe('<code make\n``` || true\nx><p end>');
    expect(outline('    ||```\n    a\n    ```||')).toBe(
      '<code ||```\na\n```||>',
    );
  });

  it('shows the right address for a URL that is there twice', () => {
    const x = '<link=http://www.x.test www.x.test>';
    expect(outline('www.x.test ||www.x.test||')).toBe(
      `<p ${x} <SPOILER ${x}>>`,
    );
    expect(outline('`www.x.test` ||www.x.test||')).toBe(
      `<p <inlineCode www.x.test> <SPOILER ${x}>>`,
    );
    expect(outline('||https\\://x.test||')).not.toContain('x.test||');
  });

  it('keeps all of a footnote that a spoiler starts in', () => {
    const html = outline('t[^1]\n\n[^1]: a ||b\n\nc|| d');
    expect(html.match(/footnoteDefinition/g)).toHaveLength(1);
    expect(html).toMatch(/<footnoteDefinition <SPOILER <p a .*b>>>/);
  });

  it('hides what is nested too deep to split as a whole', () => {
    const tree = parse(`${'> '.repeat(1500)}||a\n\nb||`);
    expect(tree.children.map((n) => n.type)).toEqual(['mezaSpoiler']);
    expect(parse(`${'> '.repeat(1500)}||a||\n\nb`).children).toHaveLength(2);
  });

  it('hides a whole table when one marker is in it', () => {
    expect(outline('| a |\n|---|\n| \\|\\|b |\n\nc|| d')).toBe(
      '<SPOILER <table <tableRow <tableCell a>><tableRow <tableCell ||b>>><p c>><p  d>',
    );
  });

  it('hides a footnote in it, which shows at the end of the message', () => {
    expect(outline('||a[^1]\n\n[^1]: b\n\nc||')).toContain(
      '<footnoteDefinition <SPOILER <p b>>>',
    );
  });

  it('splits no footnote or table that also has a whole spoiler in it', () => {
    const footnote = outline('t[^1]\n\n[^1]: x ||a|| y ||b\n\nc|| d');
    expect(footnote.match(/<footnoteDefinition/g)).toHaveLength(1);
    const table = outline(
      '| x | \\|\\|a\\|\\| | \\|\\|b |\n|---|---|---|\n| c | d |e|\n\ne|| f',
    );
    expect(table).toMatch(/^<SPOILER <table/);
    expect(table.match(/<table /g)).toHaveLength(1);
  });

  it('ends a URL in a later block or a table cell', () => {
    const x = '<link=https://x.test https://x.test>';
    expect(outline('||a\n\nhttps://x.test|| b')).toBe(
      `<SPOILER <p a><p ${x}>><p  b>`,
    );
    expect(outline('| a |\n|---|\n| \\|\\|https://x.test\\|\\| |')).toContain(
      `<tableCell <SPOILER ${x}>>`,
    );
  });
});

describe('remarkMezaSpoiler on a hostile message', () => {
  // Starting the parser is slow, and a message has room for thousands of URLs.
  it.each([
    ['hidden URLs', '||https://a.b|| '.repeat(4000)],
    ['hidden URLs without spaces', '||https://a.b||,'.repeat(4000)],
    ['formatting glued to a URL', `||https://a.b${'||*a*'.repeat(4000)}`],
  ])('parses %s once more, not once each', (_, input) => {
    const processor = remark().use(remarkGfm).use(remarkMezaSpoiler).freeze();
    const tree = processor.parse(input);
    const parse = vi.spyOn(processor, 'parse');
    const result = processor.runSync(tree, input);
    expect(parse).toHaveBeenCalledTimes(1);
    let spoilers = 0;
    let nodes = 0;
    visit(result, (node) => {
      nodes++;
      if ((node.type as string) === 'mezaSpoiler') spoilers++;
    });
    expect(spoilers).toBeGreaterThanOrEqual(2000);
    expect(nodes).toBeLessThan(25_000);
  });
});
