export type PaneId = string;

export type SplitDirection = 'horizontal' | 'vertical';

export type TreePath = ('first' | 'second')[];

export type PaneContent =
  | { type: 'channel'; channelId: string }
  | { type: 'dm'; conversationId: string }
  | { type: 'voice'; channelId: string }
  | {
      type: 'screenShare';
      channelId: string;
      participantIdentity: string;
      participantName?: string;
      /**
       * The share this pane shows, by LiveKit track SID: the first it
       * found, unless opened for a given one. Once it ends the pane stays
       * ended, even if the same person shares again.
       */
      trackSid?: string;
    }
  | { type: 'settings'; section?: string }
  /** serverId: where the profile was opened from, for roles and join date. */
  | { type: 'profile'; userId: string; serverId?: string }
  | { type: 'serverSettings'; serverId: string; section?: string }
  | { type: 'channelSettings'; serverId: string; channelId: string }
  | { type: 'space'; channelId: string; folderId?: string }
  | { type: 'categorySettings'; serverId: string; channelGroupId: string }
  | { type: 'serverOnboarding'; serverId: string }
  | { type: 'getStarted' }
  | { type: 'createServer' }
  | { type: 'messageRequests' }
  | { type: 'friends'; tab?: 'all' | 'pending' | 'add' }
  | { type: 'dmsHome' }
  | { type: 'empty' };

export interface PaneLeaf {
  type: 'pane';
  id: PaneId;
}

export interface PaneSplit {
  type: 'split';
  direction: SplitDirection;
  /** Proportion of the first child's size (0.1 – 0.9) */
  ratio: number;
  first: TilingNode;
  second: TilingNode;
}

export type TilingNode = PaneLeaf | PaneSplit;

export type DropPosition = 'center' | 'left' | 'right' | 'top' | 'bottom';
