import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { KickMemberDialog } from '../components/chat/KickMemberDialog.tsx';
import { MenuView } from './MenuView.tsx';
import { MenuDialogHost, openMenuDialog } from './menuDialogs.tsx';
import { MoreMenu, ObjectMenu } from './ObjectMenu.tsx';

// The page e2e/browser/menu-dialog.spec.ts drives: the app's own menus and
// dialog without the stores and servers behind them. Not part of the app.

function KickMenu() {
  return (
    <MenuView
      entries={[
        { kind: 'action', id: 'kick', group: 'danger', label: 'Kick alice' },
      ]}
      onSelect={() =>
        openMenuDialog((close) => (
          <KickMemberDialog
            serverId="server"
            userId="alice"
            displayName="alice"
            open
            onOpenChange={(o) => !o && close()}
          />
        ))
      }
    />
  );
}

function Fixture() {
  const [clicks, setClicks] = useState(0);
  return (
    <>
      <ObjectMenu body={KickMenu} props={{}}>
        <button type="button">alice</button>
      </ObjectMenu>
      <MoreMenu body={KickMenu} props={{}} label="More actions for alice" />
      <button type="button" onClick={() => setClicks((n) => n + 1)}>
        Page clicks: {clicks}
      </button>
      <MenuDialogHost />
    </>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Fixture />);
