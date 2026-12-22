package store

import (
	"context"
	"errors"
	"io/fs"
	"slices"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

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
	roleID          string // set by withRole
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
		!private, f.serverID, permissions.ViewChannel, ""); err != nil {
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
	if err := f2.chat.RemoveMember(ctx, f2.alice, f2.serverID); err != nil {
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

// Leaving the server clears what the member's overrides on a voice channel
// allow, and the trigger does the same on its text chat.
func TestVoiceTextAccess_LeavingClearsChatOverrides(t *testing.T) {
	ctx := context.Background()
	for _, deny := range []int64{0, permissions.SendMessages} {
		f := newVoiceFixture(t)
		if _, err := f.overrides.SetOverride(ctx, &models.PermissionOverride{
			ID: models.NewID(), ChannelID: f.voiceID, UserID: f.alice, Allow: permissions.ViewChannel, Deny: deny,
		}); err != nil {
			t.Fatal(err)
		}
		if err := f.chat.RemoveMember(ctx, f.alice, f.serverID); err != nil {
			t.Fatal(err)
		}
		rows, err := f.pool.Query(ctx, `SELECT allow, deny FROM permission_overrides WHERE channel_id = $1 AND user_id = $2`, f.voiceID, f.alice)
		if err != nil {
			t.Fatal(err)
		}
		type override struct{ Allow, Deny int64 }
		got, err := pgx.CollectRows(rows, pgx.RowToStructByPos[override])
		if err != nil {
			t.Fatal(err)
		}
		var want []override
		if deny != 0 {
			want = []override{{0, deny}}
		}
		if !slices.Equal(got, want) {
			t.Errorf("alice's overrides on the voice channel after leaving = %v, want %v", got, want)
		}
		f.requireSameRows(t, "after leaving")
	}
}

// Leaving the server while an admin changes the member's overrides on voice
// channels. Without notTextChat in removeChannelAccess this deadlocks rarely,
// so each round races ten channels; that fails about 3 runs in 4 (~25s).
// Nor may a write that lands after the leave give the leaver back an allow,
// which rejoining would then grant again; without the membership check in
// SetOverride 5-10 rounds of every run did.
func TestVoiceTextAccess_LeavingWhileOverrideChanges(t *testing.T) {
	ctx := context.Background()
	f := newVoiceFixture(t)
	voices := []string{f.voiceID}
	for range 9 {
		voice, _, err := f.chat.CreateVoiceChannelWithCompanion(ctx, f.serverID, models.NewID(), false, "")
		if err != nil {
			t.Fatal(err)
		}
		voices = append(voices, voice.ID)
	}
	setOverride := func(channelID string, i int) error {
		_, err := f.overrides.SetOverride(ctx, &models.PermissionOverride{
			ID: models.NewID(), ChannelID: channelID, UserID: f.alice,
			Allow: permissions.ViewChannel, Deny: permissions.SendMessages * int64(i%2),
		})
		return err
	}
	leftAllows := 0
	checkLeaver := func() {
		member, err := f.chat.IsMember(ctx, f.alice, f.serverID)
		if err != nil {
			t.Fatal(err)
		}
		if !member && f.allowingOverrides(t, f.alice) > 0 {
			leftAllows++
		}
	}
	requireNoDeadlocks(t, 200, func(i int) []func() error {
		if i > 0 {
			checkLeaver()
		}
		f.exec(t, `INSERT INTO members (user_id, server_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, f.alice, f.serverID)
		ops := []func() error{func() error { return f.chat.RemoveMember(ctx, f.alice, f.serverID) }}
		for _, id := range voices {
			if err := setOverride(id, i+1); err != nil {
				t.Fatal(err)
			}
			ops = append(ops, func() error { return setOverride(id, i) })
		}
		return ops
	})
	checkLeaver()
	if leftAllows > 0 {
		t.Errorf("%d rounds left the leaver with an override that allows something", leftAllows)
	}
}

// requireNoDeadlocks runs rounds of changes: round prepares one and returns
// the changes, which then start at once. Any other error is one change
// finding the other's done, such as an override of a role that is gone.
func requireNoDeadlocks(t *testing.T, rounds int, round func(i int) []func() error) {
	t.Helper()
	deadlocks := 0
	for i := range rounds {
		ops := round(i)
		errs := make(chan error, len(ops))
		start := make(chan struct{})
		for _, op := range ops {
			go func() {
				<-start
				errs <- op()
			}()
		}
		close(start)
		for range ops {
			var pgErr *pgconn.PgError
			if err := <-errs; errors.As(err, &pgErr) && pgErr.Code == "40P01" {
				deadlocks++
			}
		}
		if deadlocks > 2 { // each takes a second to detect
			break
		}
	}
	if deadlocks > 0 {
		t.Errorf("%d deadlocks", deadlocks)
	}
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
			!private, f.serverID, permissions.ViewChannel, "")
		return err
	})
	wg.Wait()
	f.requireSameRows(t, "after concurrent changes")
}

// Pairs of changes that touch a voice channel's rows and its chat's must take
// them in one order, or two at nearly the same moment deadlock and one of the
// requests fails. The chat sorts before its voice channel here, which is the
// order a write to the voice channel doesn't follow by itself.
func TestVoiceTextAccess_NoDeadlocks(t *testing.T) {
	ctx := context.Background()
	for _, tt := range []struct {
		name  string
		setup func(f *voiceFixture, group string) error // before every round
		a, b  func(f *voiceFixture, group string, i int) error
	}{
		{"move and privacy", nil, moveOther, togglePrivate},
		{"move and update", nil, moveOther, func(f *voiceFixture, group string, i int) error {
			to := []string{group, ""}[i%2]
			_, err := f.chat.UpdateChannel(ctx, f.voiceID, nil, nil, nil, nil, nil, nil, &to, nil)
			return err
		}},
		{"move and override", nil, moveOther, setRoleOverride},
		{"move and member", nil, moveOther, toggleMember},
		{"move and unsync", intoCategory, moveOther, func(f *voiceFixture, _ string, _ int) error {
			return f.chat.SetPermissionsSynced(ctx, f.voiceID, false)
		}},
		{"move and sync", intoCategoryWithOverride, moveOther, syncToCategory},
		{"privacy and sync", intoCategoryWithOverride, togglePrivate, syncToCategory},
		{"category delete and override", intoCategory, deleteCategory, setRoleOverride},
		{"category delete and privacy", intoCategory, deleteCategory, togglePrivate},
		{"category delete and move", intoCategory, deleteCategory, func(f *voiceFixture, group string, _ int) error {
			_, err := f.chat.MoveChannel(ctx, f.serverID, f.channelID, group, "", true)
			return err
		}},
		{"leaving the server and member", addAlice, func(f *voiceFixture, _ string, _ int) error {
			return f.chat.RemoveMember(ctx, f.alice, f.serverID)
		}, func(f *voiceFixture, _ string, _ int) error {
			return f.chat.RemoveChannelMember(ctx, f.voiceID, f.alice)
		}},
		{"onboarding and member", func(f *voiceFixture, _ string) error {
			return f.chat.RemoveChannelMember(ctx, f.voiceID, f.alice)
		}, func(f *voiceFixture, _ string, _ int) error {
			_, _, _, err := f.chat.CompleteOnboarding(ctx, f.alice, f.serverID, []string{f.textID, f.voiceID}, nil)
			return err
		}, func(f *voiceFixture, _ string, _ int) error {
			return f.chat.AddChannelMember(ctx, f.voiceID, f.alice)
		}},
		{"role delete and override", withOverride, func(f *voiceFixture, _ string, _ int) error {
			return NewRoleStore(f.pool).DeleteRole(ctx, f.roleID)
		}, func(f *voiceFixture, _ string, i int) error {
			if i%2 == 0 {
				return f.overrides.DeleteOverride(ctx, f.voiceID, f.roleID)
			}
			return setRoleOverride(f, "", i)
		}},
		{"channel delete and privacy", freshVoiceChannel, deleteVoice, togglePrivate},
		{"channel delete and override", freshVoiceChannel, deleteVoice, setRoleOverride},
		{"channel delete and move", freshVoiceChannel, deleteVoice, moveOther},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := newVoiceFixture(t)
			f.exec(t, `UPDATE channels SET position = CASE id WHEN $1 THEN 0 WHEN $2 THEN 1 ELSE 2 END`, f.textID, f.channelID)
			requireNoDeadlocks(t, 40, func(i int) []func() error {
				if err := withRole(f); err != nil {
					t.Fatal(err)
				}
				group := models.NewID()
				f.exec(t, `INSERT INTO channel_groups (id, server_id, name, position) VALUES ($1, $2, 'cat', 0)`, group, f.serverID)
				f.exec(t, `INSERT INTO permission_overrides (id, channel_group_id, role_id, deny) VALUES ($1, $1, $2, 1)`, group, f.roleID)
				if tt.setup != nil {
					if err := tt.setup(f, group); err != nil {
						t.Fatalf("setup: %v", err)
					}
				}
				return []func() error{
					func() error { return tt.a(f, group, i) },
					func() error { return tt.b(f, group, i) },
				}
			})
		})
	}
}

// moveOther moves a channel that has nothing to do with the voice channel,
// which locks every channel in the server all the same.
func moveOther(f *voiceFixture, _ string, i int) error {
	before := []string{"", f.voiceID}[i%2]
	_, err := f.chat.MoveChannel(context.Background(), f.serverID, f.channelID, "", before, true)
	return err
}

func togglePrivate(f *voiceFixture, _ string, i int) error {
	private := i%2 == 0
	_, err := f.chat.UpdateChannelPrivacy(context.Background(), f.voiceID, nil, nil, nil, &private, nil, nil, nil, nil,
		!private, f.serverID, permissions.ViewChannel, "")
	return err
}

func setRoleOverride(f *voiceFixture, _ string, i int) error {
	_, err := f.overrides.SetOverride(context.Background(), &models.PermissionOverride{
		ID: models.NewID(), ChannelID: f.voiceID, RoleID: f.roleID, Deny: int64(2) << (i % 4),
	})
	return err
}

func toggleMember(f *voiceFixture, _ string, i int) error {
	if i%2 == 0 {
		return f.chat.AddChannelMember(context.Background(), f.voiceID, f.alice)
	}
	return f.chat.RemoveChannelMember(context.Background(), f.voiceID, f.alice)
}

func addAlice(f *voiceFixture, _ string) error {
	return f.chat.AddChannelMember(context.Background(), f.voiceID, f.alice)
}

func syncToCategory(f *voiceFixture, _ string, _ int) error {
	return f.chat.SyncChannelToCategory(context.Background(), f.voiceID)
}

func deleteCategory(f *voiceFixture, group string, _ int) error {
	return f.chat.DeleteChannelGroupWithSnapshot(context.Background(), group)
}

func deleteVoice(f *voiceFixture, _ string, _ int) error {
	return f.chat.DeleteChannelWithCompanion(context.Background(), f.voiceID, f.textID)
}

// intoCategory puts the voice channel in the category, synced, with no
// overrides of its own.
func intoCategory(f *voiceFixture, group string) error {
	ctx := context.Background()
	if _, err := f.pool.Exec(ctx, `DELETE FROM permission_overrides WHERE channel_id = $1`, f.voiceID); err != nil {
		return err
	}
	_, err := f.pool.Exec(ctx, `UPDATE channels SET channel_group_id = $2, permissions_synced = true WHERE id = $1`, f.voiceID, group)
	return err
}

func intoCategoryWithOverride(f *voiceFixture, group string) error {
	if err := intoCategory(f, group); err != nil {
		return err
	}
	return setRoleOverride(f, "", 0)
}

// withRole gives the fixture a new role.
func withRole(f *voiceFixture) error {
	f.roleID = models.NewID()
	_, err := f.pool.Exec(context.Background(),
		`INSERT INTO roles (id, server_id, name, position) SELECT $1, $2, 'r', max(position) + 1 FROM roles WHERE server_id = $2`,
		f.roleID, f.serverID)
	return err
}

func withOverride(f *voiceFixture, _ string) error { return setRoleOverride(f, "", 0) }

func freshVoiceChannel(f *voiceFixture, _ string) error {
	voice, text, err := f.chat.CreateVoiceChannelWithCompanion(context.Background(), f.serverID, models.NewID(), false, "")
	if err != nil {
		return err
	}
	f.voiceID, f.textID = voice.ID, text.ID
	return setRoleOverride(f, "", 0)
}
