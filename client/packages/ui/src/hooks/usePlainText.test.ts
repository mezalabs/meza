import { type Channel, useChannelStore } from '@meza/core';
import { afterEach, describe, expect, it } from 'vitest';
import { joinParts, splitTokens } from '../utils/mezaTokens.ts';
import { storeTokenNames } from './usePlainText.ts';

const ID = '01HWXYZ26CHARABCDEFGHJKMNP';
const channel = (name: string) =>
  ({ id: ID, serverId: 's1', name, position: 0 }) as Channel;
const text = () => joinParts(splitTokens(`<#${ID}>`), storeTokenNames('s1'));

afterEach(() => useChannelStore.getState().reset());

describe('storeTokenNames', () => {
  it('follows renames, and hides a channel the reader lacks', () => {
    const store = useChannelStore.getState();
    expect(text()).toBe('#unknown');
    store.setChannels('s1', [channel('general')]);
    expect(text()).toBe('#general');
    store.updateChannel(channel('lounge'));
    expect(text()).toBe('#lounge');
    store.removeChannel(ID);
    expect(text()).toBe('#unknown');
  });

  it('finds a channel from another server or a DM', () => {
    useChannelStore.getState().setChannels('s1', [channel('general')]);
    const parts = splitTokens(`<#${ID}>`);
    expect(joinParts(parts, storeTokenNames(undefined))).toBe('#general');
  });
});
