import type { Root, RootContent, Text } from 'mdast';
import { visit } from 'unist-util-visit';
import { type MezaToken, splitTokens } from '../../utils/mezaTokens.ts';

/** Custom MDAST node for a mention, channel link or custom emoji. */
export interface MezaTokenNode {
  type: 'mezaToken';
  token: MezaToken;
  data: {
    hName: 'meza-mention' | 'meza-emoji';
    hProperties: Record<string, string | boolean>;
  };
}

function tokenNode(token: MezaToken): MezaTokenNode {
  return {
    type: 'mezaToken',
    token,
    data:
      token.type === 'emoji'
        ? {
            hName: 'meza-emoji',
            hProperties: {
              emojiId: token.id,
              emojiName: token.name,
              animated: token.animated,
            },
          }
        : {
            hName: 'meza-mention',
            hProperties: {
              mentionType: token.type,
              mentionId: token.type === 'everyone' ? '' : token.id,
            },
          },
  };
}

type State = (code: number | null) => State | undefined;
interface Effects {
  enter: (type: 'data') => void;
  exit: (type: 'data') => void;
  consume: (code: number | null) => void;
}

/** What may follow the `<` of a custom emoji, up to each prefix of it. */
const EMOJI_PREFIX_RE = /^a?(:([a-z0-9_]{0,32}(:[a-zA-Z0-9]*)?)?)?$/;
const EMOJI_BODY_RE = /^a?:[a-z0-9_]{2,32}:[a-zA-Z0-9]+$/;

/**
 * Micromark construct that reads a custom emoji as literal text, so the
 * underscores in a name like `_wave_` aren't taken for emphasis.
 */
function tokenizeEmoji(effects: Effects, ok: State, nok: State): State {
  let body = '';
  const inside: State = (code) => {
    if (code === 62 /* > */ && EMOJI_BODY_RE.test(body)) {
      effects.consume(code);
      effects.exit('data');
      return ok;
    }
    // Negative codes are line endings and tabs.
    if (code === null || code < 0) return nok(code);
    body += String.fromCharCode(code);
    if (!EMOJI_PREFIX_RE.test(body)) return nok(code);
    effects.consume(code);
    return inside;
  };
  return (code) => {
    effects.enter('data');
    effects.consume(code);
    return inside;
  };
}

const emojiSyntax = {
  text: { 60 /* < */: { name: 'mezaEmoji', tokenize: tokenizeEmoji } },
};

/**
 * Remark plugin that turns the tokens in text nodes (see splitTokens) into
 * custom nodes, before rehype processes them. Code spans and code blocks
 * aren't text nodes, so a token in one stays as written.
 */
export function remarkMezaTokens(this: { data: () => object }) {
  const data = this.data() as { micromarkExtensions?: unknown[] };
  data.micromarkExtensions ??= [];
  data.micromarkExtensions.push(emojiSyntax);

  return (tree: Root) => {
    visit(tree, 'text', (node: Text, index, parent) => {
      if (!parent || index === undefined) return;
      const parts = splitTokens(node.value);
      if (parts.every((p) => typeof p === 'string')) return;
      const children = parts.map((p) =>
        typeof p === 'string' ? { type: 'text', value: p } : tokenNode(p),
      );
      parent.children.splice(index, 1, ...(children as RootContent[]));
    });
  };
}
