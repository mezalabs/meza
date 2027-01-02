import type { Server } from '@meza/core';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeleteAccountPage, ownedServers } from './DeleteAccountSection.tsx';

const server = (id: string, name: string, ownerId: string) =>
  ({ id, name, ownerId }) as Server;

const text = (html: string) => html.replace(/<[^>]+>/g, '');

function render(servers: Server[]) {
  const all = Object.fromEntries(servers.map((s) => [s.id, s]));
  return renderToStaticMarkup(
    <DeleteAccountPage username="lee" owned={ownedServers(all, 'me')} />,
  );
}

describe('ownedServers', () => {
  it('lists the servers the user owns, by name', () => {
    const servers = {
      a: server('a', 'Zine club', 'me'),
      b: server('b', 'Climbing', 'someone'),
      c: server('c', 'Book club', 'me'),
    };
    expect(ownedServers(servers, 'me').map((s) => s.id)).toEqual(['c', 'a']);
    expect(ownedServers(servers, undefined)).toEqual([]);
  });
});

describe('DeleteAccountPage', () => {
  it('lists owned servers with a way to hand over or delete each, and no delete form', () => {
    const html = render([
      server('a', 'Book club', 'me'),
      server('b', 'Climbing', 'someone'),
    ]);
    expect(text(html)).toContain('You own a server.');
    expect(text(html)).toContain('Book club');
    expect(text(html)).not.toContain('Climbing');
    expect(text(html)).toContain('Transfer ownership');
    expect(text(html)).toContain('Delete server');
    expect(html).not.toContain('type="password"');
  });

  it('asks for the username and password once nothing is owned', () => {
    const html = render([server('b', 'Climbing', 'someone')]);
    expect(text(html)).toContain('Type lee to confirm');
    expect(html).toContain('type="password"');
    expect(text(html)).toContain('Deleted User');
    expect(text(html)).toContain('Delete account');
  });
});
