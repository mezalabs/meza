import { isElectron } from '@meza/core';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useAppVersion } from '../../hooks/useAppVersion.ts';
import { useUpdateStore } from '../../stores/updates.ts';
import { copyText } from '../../utils/clipboard.ts';
import {
  PRIVACY_URL,
  RELEASES_URL,
  REPO_URL,
} from '../../utils/projectLinks.ts';
import {
  releaseNotes,
  type UpdateView,
  updateView,
  versionLabel,
} from './about.ts';
import { SettingsPage } from './SettingsPrimitives.tsx';

const textButtonClass =
  'rounded-sm underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
const linkClass = `${textButtonClass} text-accent`;

export function AboutSection() {
  const version = useAppVersion();
  const notes = releaseNotes(version, isElectron());

  return (
    <SettingsPage title="About">
      <div className="space-y-5 text-sm">
        <div className="space-y-1">
          <p className="text-text">
            Meza is end-to-end encrypted, real-time chat.
          </p>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <VersionButton version={version} />
            {isElectron() && <UpdateStatusText />}
          </div>
        </div>
        <dl className="grid grid-cols-[8rem_1fr] gap-y-1.5 max-md:gap-y-0">
          <LinkRow term="Source code" href={REPO_URL}>
            github.com/mezalabs/meza
          </LinkRow>
          <LinkRow term="Release notes" href={notes.href}>
            {notes.label}
          </LinkRow>
          <LinkRow term="Report a bug" href={`${REPO_URL}/issues`}>
            GitHub issues
          </LinkRow>
          <LinkRow term="Security" href="mailto:security@meza.chat">
            security@meza.chat
          </LinkRow>
          <LinkRow term="Privacy" href={PRIVACY_URL}>
            meza.chat/privacy
          </LinkRow>
          <LinkRow term="License" href={`${REPO_URL}/blob/main/LICENSE`}>
            AGPL-3.0
          </LinkRow>
        </dl>
      </div>
    </SettingsPage>
  );
}

function ExternalLink({
  href,
  className = '',
  children,
}: {
  href: string;
  className?: string;
  children: ReactNode;
}) {
  // A new tab for a mail link would stay behind, blank.
  const newTab = !href.startsWith('mailto:');
  return (
    <a
      href={href}
      target={newTab ? '_blank' : undefined}
      rel={newTab ? 'noopener noreferrer' : undefined}
      className={`${linkClass} ${className}`}
    >
      {children}
    </a>
  );
}

function LinkRow({
  term,
  href,
  children,
}: {
  term: string;
  href: string;
  children: ReactNode;
}) {
  return (
    <>
      <dt className="text-text-muted max-md:py-2">{term}</dt>
      <dd className="min-w-0">
        <ExternalLink
          href={href}
          className="inline-block break-words max-md:py-2"
        >
          {children}
        </ExternalLink>
      </dd>
    </>
  );
}

function VersionButton({ version }: { version: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = () => {
    void copyText(versionLabel(version)).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={copy}
        title="Copy version"
        // Both texts share one cell, so nothing moves when they swap.
        className={`${textButtonClass} inline-grid text-left font-mono text-text max-md:py-1.5`}
      >
        <span
          className={`col-start-1 row-start-1 ${copied ? 'opacity-0' : ''}`}
        >
          {versionLabel(version)}
        </span>
        {copied && (
          <span className="col-start-1 row-start-1" aria-hidden="true">
            Copied!
          </span>
        )}
      </button>
      <output className="sr-only">{copied ? 'Version copied' : ''}</output>
    </>
  );
}

function UpdateStatusText() {
  const status = useUpdateStore((s) => s.status);
  const userCheck = useUpdateStore((s) => s.userCheck);
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);
  const setAboutOpen = useUpdateStore((s) => s.setAboutOpen);

  useEffect(() => {
    setAboutOpen(true);
    return () => setAboutOpen(false);
  }, [setAboutOpen]);

  return (
    <UpdateLine
      view={updateView(
        status,
        userCheck,
        window.electronAPI?.app.getPlatform() === 'linux',
      )}
      onCheck={checkForUpdates}
      onInstall={() => window.electronAPI?.updates.install()}
    />
  );
}

/** The text after the version, and what can be done about it. */
export function UpdateLine({
  view,
  onCheck,
  onInstall,
}: {
  view: UpdateView;
  onCheck: () => void;
  onInstall: () => void;
}) {
  const line = useRef<HTMLDivElement>(null);
  const check = () => {
    // The button goes away while checking; keep keyboard focus here.
    line.current?.focus();
    onCheck();
  };

  return (
    <>
      <span className="text-text-subtle" aria-hidden="true">
        ·
      </span>
      <div
        ref={line}
        tabIndex={-1}
        className="flex flex-wrap items-baseline gap-x-1.5 outline-none max-md:py-1.5"
      >
        {/* Always mounted, so screen readers announce each change. */}
        <output
          className={`empty:-mr-1.5 ${view.kind === 'failed' ? 'text-error' : 'text-text-muted'}`}
        >
          {updateText(view)}
        </output>
        {/* Outside the live region: it changes several times a second. */}
        {view.kind === 'downloading' && view.percent !== null && (
          <span className="text-text-muted tabular-nums">{view.percent}%</span>
        )}
        {view.kind === 'idle' && (
          <button type="button" className={linkClass} onClick={check}>
            Check for updates
          </button>
        )}
        {view.kind === 'ready' && (
          <button type="button" className={linkClass} onClick={onInstall}>
            Restart to update
          </button>
        )}
        {view.kind === 'available' && (
          <ExternalLink href={view.releaseUrl}>View release</ExternalLink>
        )}
        {view.kind === 'failed' && (
          <button type="button" className={linkClass} onClick={check}>
            Try again
          </button>
        )}
        {view.kind === 'failed' && view.manual && (
          <ExternalLink href={`${RELEASES_URL}/latest`}>
            Download manually
          </ExternalLink>
        )}
      </div>
    </>
  );
}

function updateText(view: UpdateView): string {
  switch (view.kind) {
    case 'idle':
      return '';
    case 'checking':
      return 'Checking…';
    case 'current':
      return 'Up to date';
    case 'none-found':
      return 'No update found';
    case 'downloading':
      return `Downloading ${view.version}…`;
    case 'ready':
      return `${view.version} is ready.`;
    case 'available':
      return `${view.version} is available.`;
    case 'failed':
      return view.during === 'check'
        ? 'Couldn’t check for updates.'
        : 'Update failed.';
  }
}
