// search/types.ts — shared between main thread and worker

export interface IndexableMessage {
  readonly id: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly content: string;
  readonly createdAt: number; // unix ms
  readonly hasAttachment: boolean;
  readonly hasMention: boolean;
}

export interface SearchOpts {
  readonly channelId?: string;
  readonly authorId?: string;
  readonly before?: number; // unix ms
  readonly after?: number;
  readonly hasAttachment?: boolean;
  readonly limit?: number;
}

export interface SearchHit {
  readonly id: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly createdAt: number;
  readonly hasAttachment: boolean;
  readonly hasMention: boolean;
  /**
   * The message's decrypted text, as the index stores it on the device
   * (see docs/ENCRYPTION.md, Local search index). Empty for an entry
   * written before the text was stored.
   */
  readonly content: string;
}

/**
 * The channel's server, '' for a DM or group DM, or null when the caller
 * doesn't know. Recorded with the index so it can be reconciled.
 */
export type IndexServerId = string | null;

// Worker RPC protocol
export type WorkerRequest =
  | { id: number; method: 'initChannel'; args: [string, IndexServerId] }
  | {
      id: number;
      method: 'addMessages';
      args: [string, IndexableMessage[], IndexServerId];
    }
  | { id: number; method: 'removeMessages'; args: [string, string[]] }
  | { id: number; method: 'search'; args: [string, SearchOpts] }
  | { id: number; method: 'flush'; args: [] }
  | { id: number; method: 'getNewestIndexed'; args: [string] }
  | { id: number; method: 'setNewestIndexed'; args: [string, string] }
  | { id: number; method: 'clearChannels'; args: [string[]] }
  | { id: number; method: 'reconcileReady'; args: [string[], string[]] }
  | { id: number; method: 'reconcileServer'; args: [string, string[]] };

export type WorkerResponse =
  | { id: number; result: unknown }
  | { id: number; error: string };
