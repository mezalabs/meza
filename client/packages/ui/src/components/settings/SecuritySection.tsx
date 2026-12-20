import {
  aesGcmEncrypt,
  boundOwner,
  changePassword,
  currentAuth,
  deriveKeys,
  deriveRecoveryKey,
  deriveRecoveryVerifier,
  encryptRecoveryBundle,
  generateRecoveryPhrase,
  getIdentity,
  type OtherDevices,
  replaceIdentityMaterial,
  serializeIdentity,
  useAuthStore,
} from '@meza/core';
import { EyeIcon, EyeSlashIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { RecoveryPhraseDisplay } from '../shared/RecoveryPhraseDisplay.tsx';
import {
  buttonStyles,
  Callout,
  SettingsGroup,
  SettingsPage,
} from './SettingsPrimitives.tsx';

/** Shown once the password has changed, by what happened to other devices. */
const CHANGED: Record<OtherDevices, string> = {
  'signed-out': 'Your other devices are signed out.',
  'signing-out':
    'Your other devices are being signed out. This can take a few minutes.',
  kept: 'Your other devices are still signed in. You can sign them out under Devices.',
};

type View = 'default' | 'change-password' | 'recovery-phrase';

export function SecuritySection() {
  const owner = useAuthStore((s) => (s.isAuthenticated ? s.owner : null));
  return owner ? <SessionSecurity key={owner} /> : null;
}
// A replacement (even the same account) never inherits the displayed words.
function SessionSecurity() {
  const user = useAuthStore((s) => s.user);
  const [localWarning, setLocalWarning] = useState(false);
  const [otherDevices, setOtherDevices] = useState<OtherDevices | null>(null);
  const [view, setView] = useState<View>('default');
  const [recoveryPhrase, setRecoveryPhrase] = useState<string | null>(null);

  if (!user) return null;

  // Show recovery phrase display after change password or regenerate
  if (recoveryPhrase) {
    return (
      <div className="max-w-md">
        {otherDevices && (
          <div className="mb-4">
            <Callout tone="info" title="Password changed">
              {CHANGED[otherDevices]}
            </Callout>
          </div>
        )}
        {localWarning && (
          <div className="mb-4">
            <Callout tone="warning" title="Sign in again after saving">
              Your new password is active, but this device couldn’t update its
              encryption data. Save the new phrase below, then sign in again
              with your new password.
            </Callout>
          </div>
        )}
        <RecoveryPhraseDisplay
          phrase={recoveryPhrase}
          onDone={() => {
            setLocalWarning(false);
            setOtherDevices(null);
            setRecoveryPhrase(null);
            setView('default');
          }}
          confirmLabel="Done"
        />
      </div>
    );
  }

  if (view === 'change-password') {
    return (
      <ChangePasswordForm
        onBack={() => setView('default')}
        onRecoveryPhrase={(phrase, localFailed, others) => {
          setOtherDevices(others);
          setLocalWarning(localFailed);
          setRecoveryPhrase(phrase);
        }}
      />
    );
  }

  if (view === 'recovery-phrase') {
    return (
      <RegenerateRecoveryForm
        onBack={() => setView('default')}
        onRecoveryPhrase={setRecoveryPhrase}
      />
    );
  }

  return (
    <SettingsPage
      title="Password & Recovery"
      description={
        <>
          Your messages are end-to-end encrypted: only you and the people you
          talk to can read them. Your password unlocks your encryption keys, and
          your recovery phrase is the only other way in. Meza can’t reset either
          of them for you.
        </>
      }
    >
      <SettingsGroup
        title="Password"
        description="Changing your password signs out your other devices and gives you a new recovery phrase. Your old phrase stops working, so have a safe place ready for the new one."
      >
        <div>
          <button
            type="button"
            className={buttonStyles.secondary}
            onClick={() => setView('change-password')}
          >
            Change Password
          </button>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="Recovery phrase"
        description="The 12 words you saved when you created your account. If you forget your password, they’re the only way back into your account and your encrypted messages."
      >
        <Callout tone="info">
          Only get a new phrase if you lost yours or think someone else has seen
          it. The 12 words you saved before will stop working.
        </Callout>
        <div>
          <button
            type="button"
            className={buttonStyles.secondary}
            onClick={() => setView('recovery-phrase')}
          >
            Get New Recovery Phrase
          </button>
        </div>
      </SettingsGroup>
    </SettingsPage>
  );
}

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-bg-surface px-3 py-2.5 text-sm text-text placeholder:text-text-muted focus:border-accent focus:outline-none disabled:opacity-50';

function ChangePasswordForm({
  onBack,
  onRecoveryPhrase,
}: {
  onBack: () => void;
  onRecoveryPhrase: (
    phrase: string,
    localFailed: boolean,
    otherDevices: OtherDevices,
  ) => void;
}) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const user = useAuthStore((s) => s.user);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || !user) return;

    if (newPassword.length < 8) {
      setError('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    setError(null);

    let oldMasterKey: Uint8Array | undefined;
    let oldAuthKey: Uint8Array | undefined;
    let newMasterKey: Uint8Array | undefined;
    let newAuthKey: Uint8Array | undefined;
    let identityBytes: Uint8Array | undefined;
    let recoveryKey: Uint8Array | undefined;
    let recoveryVerifier: Uint8Array | undefined;

    try {
      // Get current identity keypair from session
      const owner = boundOwner();
      const identity = getIdentity();
      if (!identity) {
        setError('Session expired. Please log out and back in.');
        return;
      }
      identityBytes = serializeIdentity(identity);

      // Derive old keys to authenticate
      const oldSalt = await fetchSalt(user.username);
      const oldDerived = await deriveKeys(currentPassword, oldSalt);
      oldMasterKey = oldDerived.masterKey;
      oldAuthKey = oldDerived.authKey;

      // Derive new keys
      const newSalt = crypto.getRandomValues(new Uint8Array(16));
      const newDerived = await deriveKeys(newPassword, newSalt);
      newMasterKey = newDerived.masterKey;
      newAuthKey = newDerived.authKey;

      // Re-encrypt identity with new master key
      const { ciphertext, iv } = await aesGcmEncrypt(
        newMasterKey,
        identityBytes,
      );

      // Generate new recovery phrase
      const phrase = await generateRecoveryPhrase();
      recoveryKey = await deriveRecoveryKey(phrase);
      const recovery = await encryptRecoveryBundle(recoveryKey, identityBytes);
      recoveryVerifier = await deriveRecoveryVerifier(recoveryKey);

      await currentAuth(owner);
      if (
        useAuthStore.getState().owner !== owner ||
        !useAuthStore.getState().isAuthenticated
      )
        throw new Error('Session changed. Sign in again.');
      const otherDevices = await changePassword({
        oldAuthKey,
        newAuthKey,
        newSalt,
        newEncryptedKeyBundle: ciphertext,
        newKeyBundleIv: iv,
        newRecoveryEncryptedKeyBundle: recovery.ciphertext,
        newRecoveryKeyBundleIv: recovery.iv,
        newRecoveryVerifier: recoveryVerifier,
      });

      // The remote password AND recovery verifier have now changed. A local
      // failure cannot roll them back and is not a reason to retry the RPC.
      let localFailed = false;
      try {
        await replaceIdentityMaterial(owner, newMasterKey, iv, ciphertext);
      } catch {
        localFailed = true;
      }
      try {
        await currentAuth(owner);
        if (
          !mounted.current ||
          !useAuthStore.getState().isAuthenticated ||
          useAuthStore.getState().owner !== owner
        )
          throw new Error('Session changed');
      } catch {
        // The submitting form may no longer exist. Give this tab a non-secret
        // receipt without storing any phrase or changing the next login.
        window.alert(
          'The password change succeeded. To get a recovery phrase, sign in to the original account with the new password, then choose Settings → Password & Recovery → Get New Recovery Phrase. The old phrase no longer works.' +
            (otherDevices === 'kept' ? '' : ` ${CHANGED[otherDevices]}`),
        );
        return;
      }
      onRecoveryPhrase(phrase, localFailed, otherDevices);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to change password.',
      );
    } finally {
      setSubmitting(false);
      oldMasterKey?.fill(0);
      oldAuthKey?.fill(0);
      newMasterKey?.fill(0);
      newAuthKey?.fill(0);
      identityBytes?.fill(0);
      recoveryKey?.fill(0);
      recoveryVerifier?.fill(0);
    }
  }

  return (
    <div className="max-w-md space-y-5">
      <SubpageHeader onBack={onBack} title="Change Password">
        This signs out all your other devices. You’ll also get a new 12-word
        recovery phrase, and your old one stops working.
      </SubpageHeader>

      <form onSubmit={handleSubmit} className="space-y-3">
        {/* Current password */}
        <div className="relative">
          <input
            type={showCurrent ? 'text' : 'password'}
            className={INPUT_CLASS}
            placeholder="Current password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            disabled={submitting}
            autoComplete="current-password"
          />
          <button
            type="button"
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text"
            onClick={() => setShowCurrent(!showCurrent)}
            aria-label={showCurrent ? 'Hide password' : 'Show password'}
          >
            {showCurrent ? <EyeSlashIcon size={16} /> : <EyeIcon size={16} />}
          </button>
        </div>

        {/* New password */}
        <div className="relative">
          <input
            type={showNew ? 'text' : 'password'}
            className={INPUT_CLASS}
            placeholder="New password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            disabled={submitting}
            autoComplete="new-password"
          />
          <button
            type="button"
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text"
            onClick={() => setShowNew(!showNew)}
            aria-label={showNew ? 'Hide new password' : 'Show new password'}
          >
            {showNew ? <EyeSlashIcon size={16} /> : <EyeIcon size={16} />}
          </button>
        </div>

        {/* Confirm new password */}
        <input
          type={showNew ? 'text' : 'password'}
          className={INPUT_CLASS}
          placeholder="Confirm new password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          disabled={submitting}
          autoComplete="new-password"
        />

        {error && (
          <div className="rounded-lg bg-error/10 px-4 py-2.5 text-xs text-error">
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={
            submitting || !currentPassword || !newPassword || !confirmPassword
          }
          className="w-full rounded-lg bg-accent px-5 py-3 text-sm font-medium text-black transition-colors hover:bg-accent-hover disabled:opacity-50"
        >
          {submitting ? 'Changing…' : 'Change Password'}
        </button>
      </form>
    </div>
  );
}

function RegenerateRecoveryForm({
  onBack,
  onRecoveryPhrase,
}: {
  onBack: () => void;
  onRecoveryPhrase: (phrase: string) => void;
}) {
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const user = useAuthStore((s) => s.user);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || !user) return;

    setSubmitting(true);
    setError(null);

    let masterKey: Uint8Array | undefined;
    let authKey: Uint8Array | undefined;
    let identityBytes: Uint8Array | undefined;
    let recoveryKey: Uint8Array | undefined;
    let recoveryVerifier: Uint8Array | undefined;

    try {
      // Get current identity keypair from session
      const identity = getIdentity();
      if (!identity) {
        setError('Session expired. Please log out and back in.');
        return;
      }
      identityBytes = serializeIdentity(identity);

      // Derive keys from password to authenticate
      const salt = await fetchSalt(user.username);
      const derived = await deriveKeys(password, salt);
      masterKey = derived.masterKey;
      authKey = derived.authKey;

      // Re-encrypt identity with same master key (unchanged)
      const { ciphertext, iv } = await aesGcmEncrypt(masterKey, identityBytes);

      // Generate new recovery phrase
      const phrase = await generateRecoveryPhrase();
      recoveryKey = await deriveRecoveryKey(phrase);
      const recovery = await encryptRecoveryBundle(recoveryKey, identityBytes);
      recoveryVerifier = await deriveRecoveryVerifier(recoveryKey);

      // The same key and salt update only the recovery bundle, and the server
      // leaves other devices signed in.
      await changePassword({
        oldAuthKey: authKey,
        newAuthKey: authKey,
        newSalt: salt,
        newEncryptedKeyBundle: ciphertext,
        newKeyBundleIv: iv,
        newRecoveryEncryptedKeyBundle: recovery.ciphertext,
        newRecoveryKeyBundleIv: recovery.iv,
        newRecoveryVerifier: recoveryVerifier,
      });

      onRecoveryPhrase(phrase);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to regenerate recovery phrase.',
      );
    } finally {
      setSubmitting(false);
      masterKey?.fill(0);
      authKey?.fill(0);
      identityBytes?.fill(0);
      recoveryKey?.fill(0);
      recoveryVerifier?.fill(0);
    }
  }

  return (
    <div className="max-w-md space-y-5">
      <SubpageHeader onBack={onBack} title="Get a New Recovery Phrase">
        Enter your password to continue. The 12 words you saved before stop
        working as soon as the new ones are shown.
      </SubpageHeader>

      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="relative">
          <input
            type={showPassword ? 'text' : 'password'}
            className={INPUT_CLASS}
            placeholder="Current password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={submitting}
            autoComplete="current-password"
          />
          <button
            type="button"
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text"
            onClick={() => setShowPassword(!showPassword)}
            aria-label={showPassword ? 'Hide password' : 'Show password'}
          >
            {showPassword ? <EyeSlashIcon size={16} /> : <EyeIcon size={16} />}
          </button>
        </div>

        {error && (
          <div className="rounded-lg bg-error/10 px-4 py-2.5 text-xs text-error">
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={submitting || !password}
          className="w-full rounded-lg bg-accent px-5 py-3 text-sm font-medium text-black transition-colors hover:bg-accent-hover disabled:opacity-50"
        >
          {submitting ? 'Creating…' : 'Get New Recovery Phrase'}
        </button>
      </form>
    </div>
  );
}

async function fetchSalt(identifier: string): Promise<Uint8Array> {
  const { getSalt } = await import('@meza/core');
  return getSalt(identifier);
}

/** Back link to the Password & Recovery page, then the sub-page's title. */
function SubpageHeader({
  onBack,
  title,
  children,
}: {
  onBack: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          className="text-sm text-text-muted hover:text-text transition-colors"
        >
          &larr; Password & Recovery
        </button>
      </div>
      <div className="space-y-1">
        <h2 className="text-lg font-semibold text-text">{title}</h2>
        <p className="text-sm text-text-muted">{children}</p>
      </div>
    </>
  );
}
