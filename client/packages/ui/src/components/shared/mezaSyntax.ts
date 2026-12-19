import { remarkMezaSpoiler } from './remarkMezaSpoiler.ts';
import { remarkMezaTokens } from './remarkMezaTokens.ts';

/**
 * Meza's additions to Markdown, for messages and for previews of them, so a
 * preview hides what its message hides. Spoilers come first: tokens split up
 * the text that their markers are looked for in. For the same reason, and as
 * spoilers may parse the source again, plugins that change the tree go after.
 */
export const MEZA_SYNTAX = [remarkMezaSpoiler, remarkMezaTokens];
