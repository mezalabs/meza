package store

import (
	"context"
	"io/fs"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/migrations"
)

const voiceTextMigration = "1776600000_voice_text_access"

// voiceFixture is a server with a public voice channel, its text chat, and
// members who should always be able to see both or neither.
type voiceFixture struct {
	*fixture
	chat            *ChatStore
	overrides       *PermissionOverrideStore
	access          *ChannelPermissionStore
	voiceID, textID string
	alice, bob      string
}

func newVoiceFixture(t *testing.T) *voiceFixture {
	t.Helper()
	pool := newTestPool(t)
	f := &voiceFixture{
		fixture:   newFixture(t, pool),
		chat:      NewChatStore(pool),
		overrides: NewPermissionOverrideStore(pool),
		access:    NewChannelPermissionStore(pool),
	}
	f.alice, f.bob = f.addMember(t, "alice"), f.addMember(t, "bob")
	voice, text, err := f.chat.CreateVoiceChannelWithCompanion(context.Background(), f.serverID, "lounge", false, "")
	if err != nil {
		t.Fatalf("create voice channel: %v", err)
	}
	f.voiceID, f.textID = voice.ID, text.ID
	return f
}

func (f *voiceFixture) setPrivate(t *testing.T, private bool) {
	t.Helper()
	// What UpdateChannel runs for a request that only sets is_private.
	if _, err := f.chat.UpdateChannelPrivacy(context.Background(), f.voiceID, nil, nil, nil, &private, nil, nil, nil, nil,
		!private, f.serverID, permissions.ViewChannel); err != nil {
		t.Fatalf("set private=%v: %v", private, err)
	}
}

func (f *voiceFixture) migrate(t *testing.T, direction string) {
	t.Helper()
	sql, err := fs.ReadFile(migrations.PostgresFS, voiceTextMigration+direction)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(context.Background(), string(sql)); err != nil {
		t.Fatalf("%s: %v", direction, err)
	}
}

// requireAccess checks that exactly want can see the voice channel and its
// text chat, and that every row access is decided from is the same for both.
func (f *voiceFixture) requireAccess(t *testing.T, step string, want ...string) {
	t.Helper()
	ctx := context.Background()
	wanted := map[string]bool{f.ownerID: true}
	for _, id := range want {
		wanted[id] = true
	}
	for name, ch := range map[string]string{"voice channel": f.voiceID, "text chat": f.textID} {
		for who, id := range map[string]string{"owner": f.ownerID, "alice": f.alice, "bob": f.bob} {
			got, err := f.access.HasChannelAccess(ctx, id, ch)
			if err != nil {
				t.Fatalf("%s: %v", step, err)
			}
			if got != wanted[id] {
				t.Errorf("%s: %s access to the %s = %v, want %v", step, who, name, got, wanted[id])
			}
		}
	}
	f.requireSameRows(t, step)
}

func (f *voiceFixture) requireSameRows(t *testing.T, step string) {
	t.Helper()
	rows := func(id string) (out []string) {
		res, err := f.pool.Query(context.Background(),
			`SELECT concat_ws(' ', 'channel', is_private, channel_group_id, permissions_synced) FROM channels WHERE id = $1
			 UNION ALL SELECT concat_ws(' ', 'override', role_id, user_id, allow, deny) FROM permission_overrides WHERE channel_id = $1
			 UNION ALL SELECT concat_ws(' ', 'member', user_id) FROM channel_members WHERE channel_id = $1
			 ORDER BY 1`, id)
		if err != nil {
			t.Fatal(err)
		}
		out, err = pgx.CollectRows(res, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	voice, text := rows(f.voiceID), rows(f.textID)
	if len(voice) != len(text) {
		t.Errorf("%s: rows differ\nvoice %q\ntext  %q", step, voice, text)
		return
	}
	for i := range voice {
		if voice[i] != text[i] {
			t.Errorf("%s: rows differ\nvoice %q\ntext  %q", step, voice, text)
			return
		}
	}
}

func TestVoiceTextAccess_FollowsVoiceChannel(t *testing.T) {
	f := newVoiceFixture(t)
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	f.requireAccess(t, "public", f.alice, f.bob)

	f.setPrivate(t, true)
	f.requireAccess(t, "made private")

	must(f.chat.AddChannelMember(ctx, f.voiceID, f.alice))
	f.requireAccess(t, "member added", f.alice)
	must(f.chat.RemoveChannelMember(ctx, f.voiceID, f.alice))
	f.requireAccess(t, "member removed")

	f.setPrivate(t, false)
	f.requireAccess(t, "made public", f.alice, f.bob)

	// Overrides on the voice channel, set, changed and deleted.
	hide := func(target, role, user string, deny int64) {
		t.Helper()
		o := &models.PermissionOverride{ID: models.NewID(), RoleID: role, UserID: user, Deny: deny}
		if target == f.voiceID {
			o.ChannelID = target
		} else {
			o.ChannelGroupID = target
		}
		_, err := f.overrides.SetOverride(ctx, o)
		must(err)
	}
	hide(f.voiceID, "", f.bob, permissions.ViewChannel)
	f.requireAccess(t, "user override", f.alice)
	hide(f.voiceID, "", f.bob, permissions.SendMessages)
	f.requireAccess(t, "user override changed", f.alice, f.bob)
	must(f.overrides.DeleteOverrideByUser(ctx, f.voiceID, f.bob))
	role := models.NewID()
	f.exec(t, `INSERT INTO roles (id, server_id, name, permissions, position) VALUES ($1, $2, 'r', 0, 1)`, role, f.serverID)
	f.exec(t, `INSERT INTO member_roles (user_id, server_id, role_id) VALUES ($1, $2, $3)`, f.alice, f.serverID, role)
	hide(f.voiceID, role, "", permissions.ViewChannel)
	f.requireAccess(t, "role override", f.bob)

	// Categories: into one that hides channels from bob, synced, out again.
	group := models.NewID()
	f.exec(t, `INSERT INTO channel_groups (id, server_id, name, position) VALUES ($1, $2, 'cat', 0)`, group, f.serverID)
	hide(group, "", f.bob, permissions.ViewChannel)
	_, err := f.chat.MoveChannel(ctx, f.serverID, f.voiceID, group, "", true)
	must(err)
	f.requireAccess(t, "moved into category")
	must(f.chat.SyncChannelToCategory(ctx, f.voiceID))
	f.requireAccess(t, "synced", f.alice)
	_, err = f.chat.MoveChannel(ctx, f.serverID, f.voiceID, "", "", true)
	must(err)
	f.requireAccess(t, "moved out of category", f.alice)

	// UpdateChannel can move it too.
	_, err = f.chat.UpdateChannel(ctx, f.voiceID, nil, nil, nil, nil, nil, nil, &group, nil)
	must(err)
	must(f.chat.SyncChannelToCategory(ctx, f.voiceID))
	f.requireAccess(t, "back in and synced", f.alice)

	// Deleting the category copies its overrides onto its channels.
	must(f.chat.DeleteChannelGroupWithSnapshot(ctx, group))
	f.requireAccess(t, "category deleted", f.alice)

	// Deleting a role or a user takes their rows along.
	hide(f.voiceID, role, "", permissions.SendMessages)
	f.exec(t, `DELETE FROM roles WHERE id = $1`, role)
	f.requireAccess(t, "role deleted", f.alice)
}

// Nothing may give a user the text chat without the voice channel.
func TestVoiceTextAccess_WritesToChatAloneAreUndone(t *testing.T) {
	f := newVoiceFixture(t)
	ctx := context.Background()
	f.setPrivate(t, true)

	if err := f.chat.AddChannelMember(ctx, f.textID, f.alice); err != nil {
		t.Fatal(err)
	}
	f.requireAccess(t, "member added to chat")
	f.exec(t, `DELETE FROM permission_overrides WHERE channel_id = $1`, f.textID)
	f.requireAccess(t, "override deleted from chat")
	f.exec(t, `UPDATE channels SET is_private = false WHERE id = $1`, f.textID)
	f.requireAccess(t, "chat made public")
}

func TestVoiceTextAccess_Creation(t *testing.T) {
	f := newVoiceFixture(t)
	voice, text, err := f.chat.CreateVoiceChannelWithCompanion(context.Background(), f.serverID, "secret", true, "")
	if err != nil {
		t.Fatal(err)
	}
	f.voiceID, f.textID = voice.ID, text.ID
	f.requireAccess(t, "created private")
}

func TestVoiceTextAccess_Deletion(t *testing.T) {
	f := newVoiceFixture(t)
	ctx := context.Background()
	f.setPrivate(t, true)
	if err := f.chat.AddChannelMember(ctx, f.voiceID, f.alice); err != nil {
		t.Fatal(err)
	}
	if err := f.chat.DeleteChannelWithCompanion(ctx, f.voiceID, f.textID); err != nil {
		t.Fatalf("delete voice channel: %v", err)
	}

	f2 := newVoiceFixture(t)
	f2.setPrivate(t, true)
	if err := f2.chat.AddChannelMember(ctx, f2.voiceID, f2.alice); err != nil {
		t.Fatal(err)
	}
	if err := f2.chat.RemoveChannelMembersForServer(ctx, f2.alice, f2.serverID); err != nil {
		t.Fatalf("remove from server: %v", err)
	}
	f2.requireAccess(t, "left the server's channels")
	f2.exec(t, `DELETE FROM servers WHERE id = $1`, f2.serverID)
}

func TestRemoveChannelMember_DropsPrivateChatKeys(t *testing.T) {
	f := newVoiceFixture(t)
	ctx := context.Background()
	f.setPrivate(t, true)
	if err := f.chat.AddChannelMember(ctx, f.voiceID, f.alice); err != nil {
		t.Fatal(err)
	}
	for _, ch := range []string{f.voiceID, f.textID} {
		f.exec(t, `INSERT INTO channel_key_envelopes (channel_id, user_id, key_version, envelope) VALUES ($1, $2, 1, decode(repeat('00', 93), 'hex'))`, ch, f.alice)
	}
	if err := f.chat.RemoveChannelMember(ctx, f.voiceID, f.alice); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM channel_key_envelopes WHERE user_id = $1`, f.alice).Scan(&left); err != nil || left != 0 {
		t.Errorf("envelopes left = %d, err %v; want 0", left, err)
	}
}

// Voice channels made private before the migration have open chats; it closes
// them, and gives the chat to members added since.
func TestVoiceTextAccess_MigrationRepairsOpenChats(t *testing.T) {
	f := newVoiceFixture(t)
	ctx := context.Background()
	f.migrate(t, ".down.sql")
	f.setPrivate(t, true)
	if err := f.chat.AddChannelMember(ctx, f.voiceID, f.alice); err != nil {
		t.Fatal(err)
	}
	// The leak itself: without the migration bob still reads the chat.
	if ok, err := f.access.HasChannelAccess(ctx, f.bob, f.textID); err != nil || !ok {
		t.Fatalf("bob's access before the migration = %v, err %v; the leak is not reproduced", ok, err)
	}
	f.migrate(t, ".up.sql")
	f.requireAccess(t, "migrated", f.alice)
	f.migrate(t, ".up.sql") // idempotent
	f.requireAccess(t, "migrated twice", f.alice)
}

// Changes to one voice channel at the same time leave both with the same rows.
func TestVoiceTextAccess_ConcurrentChanges(t *testing.T) {
	f := newVoiceFixture(t)
	ctx := context.Background()
	var wg sync.WaitGroup
	run := func(op func(i int) error) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range 40 {
				if err := op(i); err != nil {
					t.Error(err)
				}
			}
		}()
	}
	for _, user := range []string{f.alice, f.bob} {
		for range 2 {
			run(func(i int) error {
				if i%2 == 0 {
					return f.chat.AddChannelMember(ctx, f.voiceID, user)
				}
				return f.chat.RemoveChannelMember(ctx, f.voiceID, user)
			})
			run(func(i int) error {
				_, err := f.overrides.SetOverride(ctx, &models.PermissionOverride{
					ID: models.NewID(), ChannelID: f.voiceID, UserID: user, Deny: int64(1) << (12 + i%3),
				})
				return err
			})
		}
	}
	run(func(i int) error {
		private := i%2 == 0
		_, err := f.chat.UpdateChannelPrivacy(ctx, f.voiceID, nil, nil, nil, &private, nil, nil, nil, nil,
			!private, f.serverID, permissions.ViewChannel)
		return err
	})
	wg.Wait()
	f.requireSameRows(t, "after concurrent changes")
}
