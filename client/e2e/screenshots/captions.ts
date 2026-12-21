/**
 * Captions, from the landing page's feature list
 * (client/packages/landing/src/components/sections/Features.astro).
 * Keep them in step with it. Google Play allows no ranking words ("best",
 * "#1"), prices or calls to action ("download now"), and a caption may take
 * at most 20% of the image.
 */
export interface Caption {
  title: string;
  subtitle: string;
}

export const CAPTIONS = {
  encrypted: {
    title: 'Encrypted by Default',
    subtitle: 'Every channel, every message, every call.',
  },
  voice: {
    title: 'Voice, Video & Screen Share',
    subtitle: 'Hop into voice channels.',
  },
} satisfies Record<string, Caption>;
