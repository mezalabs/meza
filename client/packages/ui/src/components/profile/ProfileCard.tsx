import {
  getMediaURL,
  type StoredUser,
  useMemberStore,
  usePresenceStore,
  useRoleStore,
  useServerStore,
} from '@meza/core';
import { LockSimpleIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { useDisplayColor } from '../../hooks/useDisplayColor.ts';
import { ObjectMenu } from '../../menus/ObjectMenu.tsx';
import { roleColorHex } from '../../utils/color.ts';
import { RoleMenu } from '../chat/ContentMenus.tsx';
import { Avatar } from '../shared/Avatar.tsx';
import { MarkdownRenderer } from '../shared/MarkdownRenderer.tsx';
import { PresenceDot } from '../shared/PresenceDot.tsx';
import {
  bannerGradient,
  formatProfileDate,
  profileNames,
} from './profileModel.ts';

const NO_ROLE_IDS: readonly string[] = [];

/** A user's membership in one server, as the card shows it. */
export function useServerMembership(userId: string, serverId?: string) {
  const member = useMemberStore((s) =>
    serverId
      ? s.byServer[serverId]?.find((m) => m.userId === userId)
      : undefined,
  );
  const serverName = useServerStore((s) =>
    serverId ? s.servers[serverId]?.name : undefined,
  );
  const roleIds = member?.roleIds ?? NO_ROLE_IDS;
  const allRoles = useRoleStore((s) =>
    serverId ? s.byServer[serverId] : undefined,
  );
  // Highest first; @everyone (id === serverId) is everyone's, so left out.
  const roles = (allRoles ?? [])
    .filter((r) => r.id !== serverId && roleIds.includes(r.id))
    .sort((a, b) => b.position - a.position);
  const joinedAt = member?.joinedAt
    ? new Date(Number(member.joinedAt.seconds) * 1000)
    : undefined;
  return {
    isMember: !!member,
    nickname: member?.nickname || undefined,
    serverName,
    roles,
    joinedAt,
  };
}

function bannerSrc(bannerUrl: string): string {
  const match = bannerUrl.match(/^\/media\/([^/?]+)/);
  return match ? getMediaURL(match[1], false) : bannerUrl;
}

/**
 * The strip across the top: the banner image, else the theme colours, else
 * a plain surface. Always 3:1, the shape the banner is cropped to.
 */
export function ProfileBanner({
  profile,
  className = '',
}: {
  profile: Pick<
    StoredUser,
    'bannerUrl' | 'themeColorPrimary' | 'themeColorSecondary'
  >;
  className?: string;
}) {
  const gradient = bannerGradient(profile);
  return (
    <div
      className={`relative aspect-[3/1] w-full overflow-hidden bg-bg-surface ${className}`}
      style={
        gradient && !profile.bannerUrl ? { background: gradient } : undefined
      }
      data-testid="profile-banner"
    >
      {profile.bannerUrl && (
        <img
          src={bannerSrc(profile.bannerUrl)}
          alt=""
          className="h-full w-full object-cover"
        />
      )}
    </div>
  );
}

/** Avatar with presence, sitting over the bottom edge of the banner. */
export function ProfileAvatar({
  profile,
  userId,
  size,
  ringClass,
  showPresence = true,
}: {
  profile: StoredUser;
  userId: string;
  size: 'xl' | '2xl';
  ringClass: string;
  showPresence?: boolean;
}) {
  return (
    <div className="relative inline-block">
      <Avatar
        avatarUrl={profile.avatarUrl}
        displayName={profile.displayName || profile.username}
        size={size}
        className={`ring-4 ${ringClass}`}
      />
      {showPresence && (
        <PresenceDot
          userId={userId}
          size="lg"
          className={`absolute right-0.5 bottom-0.5 ring-4 ${ringClass}`}
        />
      )}
    </div>
  );
}

/** Name (or server nickname), pronouns, @username and status message. */
export function ProfileIdentity({
  profile,
  userId,
  serverId,
  nickname,
  large = false,
}: {
  profile: StoredUser;
  userId: string;
  serverId?: string;
  nickname?: string;
  large?: boolean;
}) {
  const color = useDisplayColor(userId, serverId);
  const statusText = usePresenceStore((s) => s.byUser[userId]?.statusText);
  const names = profileNames(profile, nickname);
  return (
    <div className="min-w-0">
      <h2
        className={`truncate font-semibold text-text ${large ? 'text-2xl' : 'text-lg'}`}
        style={color ? { color } : undefined}
        data-testid="profile-name"
      >
        {names.primary}
      </h2>
      <div className="flex flex-wrap items-baseline gap-x-1.5 text-sm text-text-muted">
        {names.secondary && (
          <span className="text-text">{names.secondary}</span>
        )}
        <span>@{profile.username}</span>
        {profile.pronouns && (
          <>
            <span aria-hidden="true" className="text-text-subtle">
              &middot;
            </span>
            <span data-testid="profile-pronouns">{profile.pronouns}</span>
          </>
        )}
      </div>
      {statusText && <p className="mt-1.5 text-sm text-text">{statusText}</p>}
    </div>
  );
}

/** A small uppercase heading over one part of a profile. */
export function ProfileSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section>
      <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-text-subtle">
        {title}
      </h3>
      {children}
    </section>
  );
}

/** The bio, as markdown. `clamp` cuts a long one short on the card. */
export function ProfileAbout({
  bio,
  clamp = false,
}: {
  bio: string;
  clamp?: boolean;
}) {
  if (!bio) return null;
  return (
    <ProfileSection title="About me">
      <div
        className={`text-sm text-text ${clamp ? 'line-clamp-6' : ''}`}
        data-testid="profile-bio"
      >
        <MarkdownRenderer content={bio} variant="full" />
      </div>
    </ProfileSection>
  );
}

/** The person's roles in this server, highest first. */
export function ProfileRoles({
  roles,
  userId,
  serverId,
}: {
  roles: ReturnType<typeof useServerMembership>['roles'];
  userId: string;
  serverId: string;
}) {
  if (roles.length === 0) return null;
  return (
    <ProfileSection title={roles.length === 1 ? 'Role' : 'Roles'}>
      <ul className="flex flex-wrap gap-1.5">
        {roles.map((role) => (
          <li key={role.id}>
            <ObjectMenu
              body={RoleMenu}
              props={{ roleId: role.id, serverId, memberId: userId }}
            >
              <span className="inline-flex items-center gap-1.5 rounded-md bg-bg-surface px-2 py-0.5 text-xs text-text">
                <span
                  aria-hidden="true"
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{
                    backgroundColor: role.color
                      ? roleColorHex(role.color)
                      : 'var(--color-text-subtle)',
                  }}
                />
                {role.name}
              </span>
            </ObjectMenu>
          </li>
        ))}
      </ul>
    </ProfileSection>
  );
}

/** "Meza member since" and, in a server, when they joined it. */
export function ProfileDates({
  createdAt,
  joinedAt,
  serverName,
}: {
  createdAt?: string;
  joinedAt?: Date;
  serverName?: string;
}) {
  const since = formatProfileDate(createdAt);
  const joined = formatProfileDate(joinedAt);
  if (!since && !joined) return null;
  return (
    <ProfileSection title="Member since">
      <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
        {since && (
          <div className="flex gap-1.5">
            <dt className="text-text-muted">Meza</dt>
            <dd className="text-text" data-testid="profile-member-since">
              {since}
            </dd>
          </div>
        )}
        {joined && (
          <div className="flex min-w-0 gap-1.5">
            <dt className="truncate text-text-muted">
              {serverName ?? 'This server'}
            </dt>
            <dd
              className="shrink-0 text-text"
              data-testid="profile-joined-server"
            >
              {joined}
            </dd>
          </div>
        )}
      </dl>
    </ProfileSection>
  );
}

/** Said when visibility or a block keeps the rest of the profile hidden. */
export function PrivateProfileNote() {
  return (
    <p className="flex items-center gap-2 rounded-md bg-bg-surface px-3 py-2 text-sm text-text-muted">
      <LockSimpleIcon size={14} aria-hidden="true" className="shrink-0" />
      The rest of this profile is private.
    </p>
  );
}

/**
 * The profile as the card shows it: banner, avatar, identity, about, roles
 * and dates. `children` go below (mutual servers, actions). The editor's
 * preview renders this too, so what you edit is what people see.
 */
export function ProfileCardBody({
  profile,
  userId,
  serverId,
  showPresence = true,
  children,
}: {
  profile: StoredUser;
  userId: string;
  serverId?: string;
  showPresence?: boolean;
  children?: ReactNode;
}) {
  const membership = useServerMembership(userId, serverId);
  return (
    <div className="flex flex-col">
      <ProfileBanner profile={profile} className="rounded-t-lg" />
      <div className="-mt-10 px-4">
        <ProfileAvatar
          profile={profile}
          userId={userId}
          size="xl"
          ringClass="ring-bg-overlay"
          showPresence={showPresence}
        />
      </div>
      <div className="space-y-3 px-4 pt-2 pb-4">
        <ProfileIdentity
          profile={profile}
          userId={userId}
          serverId={serverId}
          nickname={membership.nickname}
        />
        {profile.profileLimited ? (
          <PrivateProfileNote />
        ) : (
          <ProfileAbout bio={profile.bio} clamp />
        )}
        {serverId && membership.isMember && (
          <ProfileRoles
            roles={membership.roles}
            userId={userId}
            serverId={serverId}
          />
        )}
        <ProfileDates
          createdAt={profile.createdAt}
          joinedAt={membership.joinedAt}
          serverName={membership.serverName}
        />
        {children}
      </div>
    </div>
  );
}
