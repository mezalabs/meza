import {
  type ComponentPropsWithoutRef,
  forwardRef,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { ProfilePopoverCard } from '../profile/ProfilePopoverCard.tsx';

interface UserProfileTriggerProps extends ComponentPropsWithoutRef<'div'> {
  userId: string;
  serverId?: string;
  /** `span` inside running text, such as an @mention. */
  as?: 'div' | 'span';
  children: ReactNode;
}

/** Enter and Space open the card, as they would a button. */
function pressOnKey(e: KeyboardEvent<HTMLElement>) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    e.currentTarget.click();
  }
}

/**
 * Wraps any avatar or username with a profile popover card.
 * Left-click (or Enter) opens the card; right-click passes through to outer
 * context menus.
 *
 * Forwards ref and spreads extra props so Radix `asChild` parents
 * (e.g. ContextMenu.Trigger) can attach handlers to the underlying DOM element.
 */
export const UserProfileTrigger = forwardRef<
  HTMLDivElement,
  UserProfileTriggerProps
>(function UserProfileTrigger(
  { userId, serverId, as = 'div', children, onKeyDown, ...rest },
  ref,
) {
  const Tag = as;
  return (
    <ProfilePopoverCard userId={userId} serverId={serverId}>
      <Tag
        ref={ref}
        role="button"
        tabIndex={0}
        className="cursor-pointer"
        onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
          onKeyDown?.(e);
          if (!e.defaultPrevented) pressOnKey(e);
        }}
        {...rest}
      >
        {children}
      </Tag>
    </ProfilePopoverCard>
  );
});
