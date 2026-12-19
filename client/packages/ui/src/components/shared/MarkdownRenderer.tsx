import { getMediaURL, useAuthStore, useEmojiStore } from '@meza/core';
import {
  Children,
  type ComponentPropsWithoutRef,
  isValidElement,
  memo,
  type ReactNode,
  useCallback,
  useMemo,
  useState,
} from 'react';
import Markdown, { type ExtraProps } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import rehypeSanitize from 'rehype-sanitize';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { nativeMenuFacts } from '../../menus/nativeMenu.ts';
import { copyText } from '../../utils/clipboard.ts';
import { ChannelBadge } from '../chat/ChannelBadge.tsx';
import { EmojiMenu, InnerMenu, LinkMenu } from '../chat/ContentMenus.tsx';
import { MentionBadge } from '../chat/MentionBadge.tsx';
import { codeBlockText } from './codeBlockText.ts';
import { EMOJI_BASE_SIZE_PX } from './emojiConstants.ts';
import { markdownListComponents } from './markdownListComponents.tsx';
import { MEZA_SANITIZE_SCHEMA } from './markdownSanitizeSchema.ts';
import { MEZA_SYNTAX } from './mezaSyntax.ts';
import { remarkUnicodeEmoji } from './remarkUnicodeEmoji.ts';
import { TwemojiImg } from './TwemojiImg.tsx';

// `document` is a Markdown file in the viewer: standard Markdown only (no
// soft line breaks, mentions, emoji shortcodes or spoilers) and no language
// guessing for unlabelled code blocks, which is slow on large files.
type MarkdownVariant = 'message' | 'full' | 'embed' | 'document';

/** Elements disallowed per variant. */
const DISALLOWED_ELEMENTS: Record<MarkdownVariant, string[]> = {
  message: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr'],
  full: [],
  // Webhook embeds keep headings (release notes, PR templates), at the
  // embed's own scale.
  embed: ['hr'],
  document: [],
};

/** Heading classes for h1–h6; embeds use a compact scale. */
const HEADING_CLASSES: Record<'default' | 'embed', string[]> = {
  default: [
    'text-lg font-bold text-text mt-2 mb-1',
    'text-base font-bold text-text mt-2 mb-1',
    'text-sm font-bold text-text mt-1.5 mb-0.5',
    'text-sm font-semibold text-text mt-1 mb-0.5',
    'text-sm font-semibold text-text-muted mt-1 mb-0.5',
    'text-sm font-medium text-text-muted mt-1 mb-0.5',
  ],
  embed: [
    'text-[15px] font-semibold text-text mt-2 mb-0.5 first:mt-0',
    'text-sm font-semibold text-text mt-2 mb-0.5 first:mt-0',
    'text-sm font-semibold text-text mt-1.5 mb-0.5 first:mt-0',
    'text-[13px] font-semibold text-text mt-1.5 mb-0.5 first:mt-0',
    'text-[13px] font-semibold text-text-muted mt-1 mb-0.5 first:mt-0',
    'text-[13px] font-medium text-text-muted mt-1 mb-0.5 first:mt-0',
  ],
};

interface MarkdownRendererProps {
  content: string;
  serverId?: string;
  className?: string;
  variant?: MarkdownVariant;
}

/** Recursively extract text content from React children. */
function extractText(node: ReactNode): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (!node) return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node))
    return extractText((node.props as { children?: ReactNode }).children);
  // Children.toArray handles iterables
  return Children.toArray(node).map(extractText).join('');
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  serverId,
  className,
  variant = 'message',
}: MarkdownRendererProps) {
  const serverEmojis = useEmojiStore((s) =>
    serverId ? s.byServer[serverId] : undefined,
  );
  const personalEmojis = useEmojiStore((s) => s.personal);
  const emojiScale = useAuthStore((s) => s.user?.emojiScale ?? 1);
  const [emojiRetries, setEmojiRetries] = useState<Record<string, number>>({});

  const handleEmojiError = useCallback((id: string) => {
    setEmojiRetries((prev) => ({
      ...prev,
      [id]: (prev[id] ?? 0) + 1,
    }));
  }, []);

  const isDocument = variant === 'document';

  const remarkPlugins = useMemo(
    () =>
      isDocument
        ? [remarkGfm]
        : [remarkGfm, ...MEZA_SYNTAX, remarkBreaks, remarkUnicodeEmoji],
    [isDocument],
  );

  const rehypePlugins = useMemo(() => {
    // biome-ignore lint/suspicious/noExplicitAny: rehype plugin typing requires mutable tuple
    const plugins: any[] = [
      [rehypeSanitize, MEZA_SANITIZE_SCHEMA],
      [rehypeHighlight, { detect: !isDocument, ignoreMissing: true }],
    ];
    return plugins;
  }, [isDocument]);

  const headings = HEADING_CLASSES[variant === 'embed' ? 'embed' : 'default'];

  const components = useMemo(
    () => ({
      // Links open in a new tab (on desktop, the system browser). target and
      // rel come after the spread so attributes from the message can't
      // override them.
      a: ({ href, children, ...props }: ComponentPropsWithoutRef<'a'>) => (
        <InnerMenu body={LinkMenu} props={{ href: href ?? '' }}>
          <a
            {...props}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent hover:underline"
          >
            {children}
          </a>
        </InnerMenu>
      ),

      // Convert images to links (prevent tracking pixels, bypass media proxy)
      img: ({ alt, src }: ComponentPropsWithoutRef<'img'>) => (
        <InnerMenu
          body={LinkMenu}
          props={{ href: typeof src === 'string' ? src : '' }}
        >
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent hover:underline"
          >
            {alt || src}
          </a>
        </InnerMenu>
      ),

      // Headings as styled divs (not semantic h1-h6 inside messages)
      h1: ({ children }: ComponentPropsWithoutRef<'h1'>) => (
        <div className={headings[0]}>{children}</div>
      ),
      h2: ({ children }: ComponentPropsWithoutRef<'h2'>) => (
        <div className={headings[1]}>{children}</div>
      ),
      h3: ({ children }: ComponentPropsWithoutRef<'h3'>) => (
        <div className={headings[2]}>{children}</div>
      ),
      h4: ({ children }: ComponentPropsWithoutRef<'h4'>) => (
        <div className={headings[3]}>{children}</div>
      ),
      h5: ({ children }: ComponentPropsWithoutRef<'h5'>) => (
        <div className={headings[4]}>{children}</div>
      ),
      h6: ({ children }: ComponentPropsWithoutRef<'h6'>) => (
        <div className={headings[5]}>{children}</div>
      ),

      // Code blocks with max-height and copy button
      pre: ({
        children,
        node,
      }: ComponentPropsWithoutRef<'pre'> & ExtraProps) => (
        <CodeBlock text={codeBlockText(node)}>{children}</CodeBlock>
      ),

      // Inline code
      code: ({
        children,
        className,
        ...props
      }: ComponentPropsWithoutRef<'code'>) => {
        // If inside a <pre> (code block), className will have language-* class
        // The parent <pre> handler (CodeBlock) handles the block styling
        if (className) {
          return (
            <code className={className} {...props}>
              {children}
            </code>
          );
        }
        return (
          <code
            className="rounded bg-bg-elevated px-1 py-0.5 font-mono text-[0.85em]"
            {...props}
          >
            {children}
          </code>
        );
      },

      // Tables with horizontal scroll
      table: ({ children }: ComponentPropsWithoutRef<'table'>) => (
        <div className="my-1 max-w-full overflow-x-auto">
          <table className="min-w-full border-collapse text-sm">
            {children}
          </table>
        </div>
      ),
      th: ({ children, style }: ComponentPropsWithoutRef<'th'>) => (
        <th
          className="border border-border bg-bg-surface px-2 py-1 text-left text-xs font-semibold text-text"
          style={style}
        >
          {children}
        </th>
      ),
      td: ({ children, style }: ComponentPropsWithoutRef<'td'>) => (
        <td className="border border-border px-2 py-1 text-sm" style={style}>
          {children}
        </td>
      ),

      // Blockquotes
      blockquote: ({ children }: ComponentPropsWithoutRef<'blockquote'>) => (
        <blockquote className="border-l-2 border-accent-muted pl-3 italic text-text-muted my-1">
          {children}
        </blockquote>
      ),

      // Lists (extracted so the numbering contract can be unit-tested)
      ...markdownListComponents,

      // Horizontal rules
      hr: () => <hr className="my-2 border-border" />,

      // Paragraphs
      p: ({ children }: ComponentPropsWithoutRef<'p'>) => (
        <p className="my-0.5">{children}</p>
      ),

      // Custom Meza emoji elements
      'meza-emoji': ({
        emojiId,
        emojiName,
        animated: _animated,
      }: {
        emojiId: string;
        emojiName: string;
        animated: boolean;
      }) => {
        const emoji =
          serverEmojis?.find((e) => e.id === emojiId) ??
          personalEmojis?.find((e) => e.id === emojiId);
        const retryCount = emojiRetries[emojiId] ?? 0;
        if (!emoji || retryCount >= 2) {
          return <span>:{emojiName}:</span>;
        }
        const attachmentId = emoji.imageUrl.replace('/media/', '');
        const url =
          getMediaURL(attachmentId) +
          (retryCount > 0 ? `&_r=${retryCount}` : '');
        const size = EMOJI_BASE_SIZE_PX * emojiScale;
        return (
          <InnerMenu body={EmojiMenu} props={{ emojiId, name: emojiName }}>
            <img
              src={url}
              alt={`:${emojiName}:`}
              title={`:${emojiName}:`}
              className="inline-block align-text-bottom"
              style={{ width: size, height: size }}
              loading="lazy"
              onError={() => handleEmojiError(emojiId)}
            />
          </InnerMenu>
        );
      },
      // Native Unicode emoji → Twemoji SVG
      'meza-unicode-emoji': ({
        children,
      }: ComponentPropsWithoutRef<'span'>) => {
        const size = EMOJI_BASE_SIZE_PX * emojiScale;
        // Extract the raw emoji string — children may be a string, an array,
        // or nested React elements depending on the react-markdown version.
        const emoji = extractText(children);
        return <TwemojiImg emoji={emoji} size={size} />;
      },
      // Custom Meza mention elements
      'meza-mention': ({
        mentionType,
        mentionId,
      }: {
        mentionType: 'user' | 'role' | 'everyone' | 'channel';
        mentionId: string;
      }) => {
        if (mentionType === 'channel')
          return <ChannelBadge channelId={mentionId} />;
        return (
          <MentionBadge
            type={mentionType}
            userId={mentionId || undefined}
            serverId={serverId}
          />
        );
      },
      // Spoiler text — click to reveal/hide
      'meza-spoiler': SpoilerText,
    }),
    [
      serverEmojis,
      personalEmojis,
      emojiScale,
      emojiRetries,
      handleEmojiError,
      serverId,
      headings,
    ],
  );

  const disallowed = DISALLOWED_ELEMENTS[variant];

  return (
    <div className={`markdown-body text-base text-text ${className ?? ''}`}>
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
        disallowedElements={disallowed.length > 0 ? disallowed : undefined}
        unwrapDisallowed
      >
        {content}
      </Markdown>
    </div>
  );
});

/**
 * Fenced code block with max-height scroll and a Copy button that copies
 * `text`, the block's source as written (see codeBlockText).
 */
function CodeBlock({
  children,
  text,
}: {
  children: React.ReactNode;
  text: string;
}) {
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  return (
    <div className="group/code relative my-1">
      <pre className="max-h-[400px] overflow-auto rounded-md bg-bg-elevated p-3 font-mono text-[0.8125rem] leading-relaxed">
        {children}
      </pre>
      {/* select-none, here and on the status: selecting the whole message
          and copying it picks up neither label. */}
      <button
        type="button"
        onClick={handleCopy}
        aria-label="Copy code"
        className="absolute right-2 top-2 select-none rounded bg-bg-surface/80 px-1.5 py-0.5 text-xs text-text-muted opacity-0 transition-opacity hover:text-text focus-visible:opacity-100 group-hover/code:opacity-100"
      >
        {copied ? 'Copied!' : 'Copy'}
      </button>
      <output aria-live="polite" className="sr-only select-none">
        {copied ? 'Copied' : ''}
      </output>
    </div>
  );
}

/**
 * A spoiler, inline or around blocks, with click-to-toggle reveal. Until then
 * its content is inert: it can't be clicked, focused, selected, found or read aloud.
 */
function SpoilerText({
  block,
  children,
}: {
  block?: boolean;
  children: React.ReactNode;
}) {
  // Not a <button>: it can hold links, which don't work inside one.
  const Tag = block ? 'div' : 'span';
  const [revealed, setRevealed] = useState(false);
  const toggle = () => setRevealed((r) => !r);
  return (
    <Tag
      role="button"
      tabIndex={0}
      className={`spoiler ${block ? 'spoiler-block' : ''} ${revealed ? 'spoiler-revealed' : ''}`}
      onClick={(e) => {
        // A menu opened on something in it is a portal: its clicks arrive
        // here, but aren't inside.
        const target = e.target as HTMLElement;
        if (!e.currentTarget.contains(target)) return;
        if (!revealed) {
          // Not also the link around it.
          e.preventDefault();
        } else if (
          target.closest('a, button') ||
          nativeMenuFacts(e.currentTarget).selectionUnderPointer
        ) {
          // Opening a link, copying code or selecting text doesn't hide it again.
          return;
        }
        toggle();
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        toggle();
      }}
      aria-label={revealed ? undefined : 'Spoiler — click to reveal'}
      aria-expanded={revealed}
    >
      <Tag inert={!revealed}>{children}</Tag>
    </Tag>
  );
}
