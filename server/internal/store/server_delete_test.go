package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

// upload inserts a finished upload of the given purpose.
func (f *fixture) upload(t *testing.T, uploaderID, purpose string) string {
	t.Helper()
	return f.completedUploadFor(t, uploaderID, "f", purpose)
}

func (f *fixture) count(t *testing.T, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatalf("count %q: %v", sql, err)
	}
	return n
}

// Deleting a server takes everything in it, frees its files, releases its
// Spaces, and keeps reports, with their evidence, for the platform.
func TestDeleteServerCascade(t *testing.T) {
	h := newSpaceHarness(t) // the server, with a Space on its channel
	f := h.fixture
	ctx := context.Background()
	member := f.addMember(t, "member")

	// A file in the Space, and one sent in a channel without one.
	inSpace := f.completedUpload(t, member, "space.png")
	h.send(t, member, inSpace)
	plainChannel := models.NewID()
	f.exec(t, `INSERT INTO channels (id, server_id, name, type) VALUES ($1, $2, 'plain', 1)`, plainChannel, f.serverID)
	sent := f.completedUpload(t, member, "sent.png")
	if err := h.media.LinkAttachments(ctx, []string{sent}, plainChannel); err != nil {
		t.Fatal(err)
	}
	evidence := f.completedUpload(t, member, "evidence.png")
	if err := h.media.LinkAttachments(ctx, []string{evidence}, plainChannel); err != nil {
		t.Fatal(err)
	}

	// The server's own files.
	icon, banner := f.upload(t, f.ownerID, "server_icon"), f.upload(t, f.ownerID, "server_banner")
	f.exec(t, `UPDATE servers SET icon_url = '/media/' || $2, banner_url = '/media/' || $3 WHERE id = $1`, f.serverID, icon, banner)
	emoji, sound := f.upload(t, f.ownerID, "server_emoji"), f.upload(t, f.ownerID, "soundboard")
	f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id) VALUES ($1, $2, 'wave', $3, $4, $4)`,
		models.NewID(), f.serverID, emoji, f.ownerID)
	f.exec(t, `INSERT INTO soundboard_sounds (id, user_id, server_id, name, attachment_id) VALUES ($1, $2, $3, 'boom', $4)`,
		models.NewID(), f.ownerID, f.serverID, sound)

	// Files this server uses but doesn't hold alone: another server's icon is
	// the same file, and a member's personal emoji is too.
	shared, sharedEmoji := f.upload(t, member, "server_icon"), f.upload(t, member, "server_emoji")
	other := models.NewID()
	f.exec(t, `INSERT INTO servers (id, name, owner_id, icon_url) VALUES ($1, 'other', $2, '/media/' || $3)`, other, member, shared)
	f.exec(t, `UPDATE servers SET icon_url = '/media/' || $2 WHERE id = $1`, f.serverID, shared)
	f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id) VALUES ($1, $2, 'mine', $3, $4, $4)`,
		models.NewID(), f.serverID, sharedEmoji, member)
	f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id) VALUES ($1, NULL, 'mine', $2, $3, $3)`,
		models.NewID(), sharedEmoji, member)
	// And one a member made their avatar.
	avatar := f.upload(t, f.ownerID, "server_emoji")
	f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id) VALUES ($1, $2, 'face', $3, $4, $4)`,
		models.NewID(), f.serverID, avatar, f.ownerID)
	f.exec(t, `UPDATE users SET avatar_url = '/media/' || $2 WHERE id = $1`, member, avatar)

	// A report on a message in the server, holding a file as evidence.
	report := models.NewID()
	f.exec(t, `INSERT INTO reports (id, reporter_id, target_user_id, target_message_id, target_channel_id, server_id, category, snapshot_attachments)
	           VALUES ($1, $2, $3, $4, $5, $6, 'spam', jsonb_build_array($7::text))`,
		report, f.ownerID, member, models.NewID(), plainChannel, f.serverID, evidence)

	// Notification settings for the server, a category and a channel, and a
	// global one.
	category := models.NewID()
	f.exec(t, `INSERT INTO channel_groups (id, server_id, name) VALUES ($1, $2, 'cat')`, category, f.serverID)
	f.exec(t, `INSERT INTO notification_preferences (user_id, scope_type, scope_id, level) VALUES
	           ($1, 'server', $2, 'nothing'), ($1, 'category', $4, 'nothing'), ($1, 'channel', $3, 'nothing'),
	           ($1, 'global', '', 'mentions_only')`,
		member, f.serverID, plainChannel, category)

	chat := NewChatStore(f.pool)
	if err := chat.DeleteServer(ctx, f.serverID, member); !errors.Is(err, ErrOwnershipChanged) {
		t.Fatalf("delete by a member: err = %v, want ErrOwnershipChanged", err)
	}
	if err := chat.DeleteServer(ctx, f.serverID, f.ownerID); err != nil {
		t.Fatalf("DeleteServer: %v", err)
	}

	for table, n := range map[string]int{
		"servers":       f.count(t, `SELECT count(*) FROM servers WHERE id = $1`, f.serverID),
		"members":       f.count(t, `SELECT count(*) FROM members WHERE server_id = $1`, f.serverID),
		"channels":      f.count(t, `SELECT count(*) FROM channels WHERE server_id = $1`, f.serverID),
		"roles":         f.count(t, `SELECT count(*) FROM roles WHERE server_id = $1`, f.serverID),
		"emoji":         f.count(t, `SELECT count(*) FROM server_emojis WHERE server_id = $1`, f.serverID),
		"sounds":        f.count(t, `SELECT count(*) FROM soundboard_sounds WHERE server_id = $1`, f.serverID),
		"spaces":        f.count(t, `SELECT count(*) FROM channel_spaces WHERE channel_id = $1`, f.channelID),
		"notifications": f.count(t, `SELECT count(*) FROM notification_preferences WHERE scope_type <> 'global'`),
	} {
		if n != 0 {
			t.Errorf("%s: %d rows left", table, n)
		}
	}
	if n := f.count(t, `SELECT count(*) FROM notification_preferences WHERE scope_type = 'global'`); n != 1 {
		t.Errorf("global notification settings: %d rows, want 1", n)
	}
	if n := f.count(t, `SELECT count(*) FROM servers WHERE id = $1`, other); n != 1 {
		t.Errorf("the other server is gone")
	}

	// Reports stay, unlinked from what was deleted.
	var serverID, channelID *string
	if err := f.pool.QueryRow(ctx, `SELECT server_id, target_channel_id FROM reports WHERE id = $1`, report).Scan(&serverID, &channelID); err != nil {
		t.Fatalf("report: %v", err)
	}
	if serverID != nil || channelID != nil {
		t.Errorf("report still points at server %v, channel %v", serverID, channelID)
	}

	for name, c := range map[string]struct {
		id   string
		want string
	}{
		"sent in a channel": {sent, models.AttachmentStatusDeleting},
		"report evidence":   {evidence, models.AttachmentStatusDeleting}, // held back from deletion by the report, see below
		"banner":            {banner, models.AttachmentStatusDeleting},
		"emoji":             {emoji, models.AttachmentStatusDeleting},
		"sound":             {sound, models.AttachmentStatusDeleting},
		"shared icon":       {shared, models.AttachmentStatusCompleted},
		"shared emoji":      {sharedEmoji, models.AttachmentStatusCompleted},
		"someone's avatar":  {avatar, models.AttachmentStatusCompleted},
		"icon set nowhere":  {icon, models.AttachmentStatusCompleted}, // not the server's any more
	} {
		if got := f.attachment(t, c.id).Status; got != c.want {
			t.Errorf("%s: status %q, want %q", name, got, c.want)
		}
	}
	if f.releasedAt(t, inSpace) == nil {
		t.Error("the Space's file was not released")
	}

	// Cleanup deletes the claimed files, except the report's evidence.
	claimed, err := h.media.FindStaleDeletingAttachments(ctx, time.Now().Add(time.Hour), 100)
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range claimed {
		if a.ID == evidence {
			t.Error("cleanup would delete a report's evidence")
		}
		if err := h.media.DeleteClaimedAttachment(ctx, a.ID); err != nil {
			t.Errorf("delete claimed %s: %v", a.ID, err)
		}
	}
}

// Ownership moves only from the owner, only to a local member, at once.
func TestTransferServerOwnershipStore(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	chat := NewChatStore(f.pool)
	member, stranger := f.addMember(t, "member"), f.addUser(t, "stranger")
	remote := f.addMember(t, "remote")
	f.exec(t, `UPDATE users SET email = NULL, is_federated = true, home_server = 'https://home.example', remote_user_id = $1 WHERE id = $1`, remote)

	for name, c := range map[string]struct{ from, to string }{
		"from a member":           {member, member},
		"to someone not a member": {f.ownerID, stranger},
		"to a federated member":   {f.ownerID, remote},
	} {
		if _, err := chat.TransferServerOwnership(ctx, f.serverID, c.from, c.to); !errors.Is(err, ErrOwnershipChanged) {
			t.Errorf("%s: err = %v, want ErrOwnershipChanged", name, err)
		}
	}
	srv, err := chat.TransferServerOwnership(ctx, f.serverID, f.ownerID, member)
	if err != nil {
		t.Fatalf("transfer: %v", err)
	}
	if srv.OwnerID != member || srv.Name != "srv" {
		t.Errorf("server = %+v, want owned by the member", srv)
	}
	if _, err := chat.TransferServerOwnership(ctx, f.serverID, f.ownerID, member); !errors.Is(err, ErrOwnershipChanged) {
		t.Errorf("transfer by the old owner: err = %v", err)
	}
	if err := chat.DeleteServer(ctx, f.serverID, f.ownerID); !errors.Is(err, ErrOwnershipChanged) {
		t.Errorf("delete by the old owner: err = %v", err)
	}
}

// A removal can't leave a server owned by someone with no membership: one
// that checked ownership before a transfer finds the new owner and refuses,
// and a transfer racing a removal of its new owner fails if the removal wins.
func TestRemovingNewOwnerRacesTransfer(t *testing.T) {
	ctx := context.Background()
	pool := newTestPool(t)
	chat, bans := NewChatStore(pool), NewBanStore(pool)

	for name, remove := range map[string]func(f *fixture, userID string) error{
		"leave or kick": func(f *fixture, userID string) error { return chat.RemoveMember(ctx, userID, f.serverID) },
		"ban": func(f *fixture, userID string) error {
			return bans.CreateBanAndRemoveMember(ctx, &models.Ban{ServerID: f.serverID, UserID: userID, CreatedAt: time.Now()}, 1<<30)
		},
	} {
		t.Run(name+" after the transfer", func(t *testing.T) {
			f := newFixture(t, pool)
			member := f.addMember(t, "member")
			if _, err := chat.TransferServerOwnership(ctx, f.serverID, f.ownerID, member); err != nil {
				t.Fatal(err)
			}
			if err := remove(f, member); !errors.Is(err, ErrMemberIsOwner) {
				t.Errorf("removing the new owner: err = %v, want ErrMemberIsOwner", err)
			}
			if n := f.count(t, `SELECT count(*) FROM members WHERE user_id = $1 AND server_id = $2`, member, f.serverID); n != 1 {
				t.Error("the new owner's membership is gone")
			}
		})

		t.Run(name+" at once", func(t *testing.T) {
			for i := 0; i < 20; i++ {
				f := newFixture(t, pool)
				member := f.addMember(t, "member")
				errs := make(chan error, 2)
				go func() {
					_, err := chat.TransferServerOwnership(ctx, f.serverID, f.ownerID, member)
					if errors.Is(err, ErrOwnershipChanged) {
						err = nil
					}
					errs <- err
				}()
				go func() {
					err := remove(f, member)
					if errors.Is(err, ErrMemberIsOwner) {
						err = nil
					}
					errs <- err
				}()
				for range 2 {
					if err := <-errs; err != nil {
						t.Fatal(err)
					}
				}
				if n := f.count(t, `SELECT count(*) FROM servers s JOIN members m ON m.server_id = s.id AND m.user_id = s.owner_id WHERE s.id = $1`, f.serverID); n != 1 {
					t.Fatalf("round %d: the server's owner has no membership", i)
				}
			}
		})
	}
}

// Transferring a server to someone deleting their account doesn't deadlock:
// the transfer takes their users row before their membership, as the
// deletion does, so it waits, then finds them gone.
func TestTransferDuringAccountDelete(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	member := f.addMember(t, "member")

	// As DeleteAccount: the users row, then the memberships.
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE`, member); err != nil {
		t.Fatal(err)
	}
	transferred := make(chan error, 1)
	go func() {
		_, err := NewChatStore(f.pool).TransferServerOwnership(ctx, f.serverID, f.ownerID, member)
		transferred <- err
	}()
	for waiting := false; !waiting; {
		if err := f.pool.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
			                 WHERE datname = current_database() AND wait_event_type = 'Lock')`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-transferred:
			t.Fatalf("transfer didn't wait for the account deletion: %v", err)
		case <-time.After(10 * time.Millisecond):
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM members WHERE user_id = $1`, member); err != nil {
		t.Fatalf("account deletion: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("account deletion: %v", err)
	}
	if err := <-transferred; !errors.Is(err, ErrOwnershipChanged) {
		t.Errorf("transfer: err = %v, want ErrOwnershipChanged", err)
	}
}
