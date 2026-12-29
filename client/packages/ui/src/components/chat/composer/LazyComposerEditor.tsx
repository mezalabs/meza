import { LoadFailed, lazyWithRetry } from '../../shared/lazyWithRetry.tsx';

/** The ProseMirror editor, its own chunk (~50KB gzipped). */
export const ComposerEditor = lazyWithRetry(
  () =>
    import('./ComposerEditor.tsx').then((m) => ({ default: m.ComposerEditor })),
  (failure, { padClassName }) => (
    <div className={`${padClassName ?? ''} text-text-muted`}>
      <LoadFailed
        {...failure}
        what="The message box"
        buttonClassName="text-accent underline-offset-2 hover:underline"
      />
    </div>
  ),
);
