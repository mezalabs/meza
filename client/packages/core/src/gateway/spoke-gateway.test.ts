import { describe, expect, it } from 'vitest';
import { stillMember } from './spoke-gateway.ts';

const ready = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));

describe('stillMember', () => {
  it('is true when the host lists the server', () => {
    expect(stillMember(ready({ server_ids: ['s1', 's2'] }), 's1')).toBe(true);
  });

  it('is false when the host no longer lists it: deleted, or removed', () => {
    expect(stillMember(ready({ server_ids: ['s2'] }), 's1')).toBe(false);
    expect(stillMember(ready({ server_ids: [] }), 's1')).toBe(false);
  });

  it('trusts a host that does not list servers, or an unreadable READY', () => {
    expect(stillMember(ready({ user_id: 'u' }), 's1')).toBe(true);
    expect(stillMember(new TextEncoder().encode('{'), 's1')).toBe(true);
  });
});
