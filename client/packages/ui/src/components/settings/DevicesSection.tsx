import {
  type Device,
  listDevices,
  revokeAllOtherDevices,
  revokeDevice,
} from '@meza/core';
import {
  Browser as BrowserIcon,
  Desktop as DesktopIcon,
  DeviceMobile as MobileIcon,
  SignOut as SignOutIcon,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import {
  buttonStyles,
  ConfirmDialog,
  SettingsGroup,
  SettingsNotice,
  SettingsPage,
} from './SettingsPrimitives.tsx';
import { settingsErrorMessage } from './settingsErrors.ts';
import { deviceLastSeen, sortOtherDevices } from './settingsLists.ts';

/** Other devices shown before "Show all". */
const COLLAPSED_COUNT = 10;

const SIGN_OUT_EFFECT =
  "It will need to sign in again, and it stops getting notifications. Your messages and encryption keys aren't deleted.";

export function DevicesSection() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmDevice, setConfirmDevice] = useState<Device | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    listDevices()
      .then(setDevices)
      .catch((err) =>
        setLoadError(
          settingsErrorMessage(err, "Couldn't load your devices. Try again."),
        ),
      )
      .finally(() => setLoading(false));
  }, []);

  async function handleRevoke(deviceId: string) {
    await revokeDevice(deviceId);
    setDevices((prev) => prev.filter((d) => d.id !== deviceId));
  }

  async function handleRevokeAllOther() {
    try {
      await revokeAllOtherDevices();
    } catch (err) {
      // Some may have signed out: show the real state behind the dialog.
      listDevices()
        .then(setDevices)
        .catch(() => {});
      throw new Error(
        settingsErrorMessage(
          err,
          "Couldn't sign out your other devices. Try again.",
        ),
      );
    }
    setDevices((prev) => prev.filter((d) => d.isCurrent));
  }

  if (loading) return <SettingsNotice>Loading devices…</SettingsNotice>;

  const now = Date.now();
  const currentDevice = devices.find((d) => d.isCurrent);
  const otherDevices = sortOtherDevices(devices);
  const shownDevices = showAll
    ? otherDevices
    : otherDevices.slice(0, COLLAPSED_COUNT);

  return (
    <SettingsPage
      title="Devices"
      description="Everywhere you're signed in to Meza. Sign out of any device you don't recognize or no longer use."
      actions={
        otherDevices.length > 1 && (
          <button
            type="button"
            onClick={() => setConfirmAll(true)}
            className={buttonStyles.dangerGhost}
          >
            <SignOutIcon size={14} weight="bold" aria-hidden="true" />
            Sign Out All Other Devices
          </button>
        )
      }
    >
      {loadError && (
        <p role="alert" className="text-sm text-error">
          {loadError}
        </p>
      )}

      {currentDevice && (
        <SettingsGroup title="This device">
          <div className="flex items-center gap-3 rounded-lg border border-accent/30 bg-accent/5 px-3.5 py-3">
            <DeviceIcon device={currentDevice} />
            <div className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-text">
                {deviceDisplayName(currentDevice)}
              </span>
              <span className="text-xs text-text-subtle">Active now</span>
            </div>
          </div>
        </SettingsGroup>
      )}

      {!loadError && (
        <SettingsGroup
          title={`Other devices (${otherDevices.length})`}
          description={
            otherDevices.length === 0
              ? "You aren't signed in anywhere else."
              : undefined
          }
        >
          {otherDevices.length > 0 && (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {shownDevices.map((device) => (
                <li
                  key={device.id}
                  className="flex items-center gap-3 px-3.5 py-2.5"
                >
                  <DeviceIcon device={device} />
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-text">
                      {deviceDisplayName(device)}
                    </span>
                    <span className="text-xs text-text-subtle">
                      {deviceLastSeen(device, now)}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setConfirmDevice(device)}
                    aria-label={`Sign out ${deviceDisplayName(device)}`}
                    className={`${buttonStyles.dangerGhost} ${buttonStyles.small}`}
                  >
                    Sign Out
                  </button>
                </li>
              ))}
            </ul>
          )}
          {otherDevices.length > COLLAPSED_COUNT && (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              className={`${buttonStyles.ghost} ${buttonStyles.small}`}
            >
              {showAll
                ? 'Show Fewer'
                : `Show All ${otherDevices.length} Devices`}
            </button>
          )}
        </SettingsGroup>
      )}

      <ConfirmDialog
        open={confirmDevice !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDevice(null);
        }}
        title={`Sign out ${confirmDevice ? deviceDisplayName(confirmDevice) : 'device'}?`}
        description={SIGN_OUT_EFFECT}
        errorFallback="Couldn't sign out this device. Try again."
        confirmLabel="Sign Out"
        onConfirm={() =>
          confirmDevice ? handleRevoke(confirmDevice.id) : undefined
        }
      />
      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title={`Sign out ${otherDevices.length} other devices?`}
        description="Only this device stays signed in. The others will need to sign in again and stop getting notifications. Your messages and encryption keys aren't deleted."
        confirmLabel="Sign Out All"
        onConfirm={handleRevokeAllOther}
      />
    </SettingsPage>
  );
}

function DeviceIcon({ device }: { device: Device }) {
  const className = 'shrink-0 text-text-subtle';
  switch (device.platform) {
    case 'android':
    case 'ios':
      return <MobileIcon size={20} weight="regular" className={className} />;
    case 'electron':
      return <DesktopIcon size={20} weight="regular" className={className} />;
    default:
      return <BrowserIcon size={20} weight="regular" className={className} />;
  }
}

/** Build a readable display name, falling back to platform if no name is set. */
function deviceDisplayName(device: Device): string {
  if (device.name) return device.name;
  switch (device.platform) {
    case 'android':
      return 'Android';
    case 'ios':
      return 'iOS';
    case 'electron':
      return 'Desktop';
    default:
      return 'Web';
  }
}
