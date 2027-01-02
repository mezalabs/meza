package store

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

const testAuthHash = "argon2-hash"

// withPassword gives a user a password, so DeleteAccount can check it.
func (f *fixture) withPassword(t *testing.T, userID string) {
	t.Helper()
	f.exec(t, `INSERT INTO user_auth (user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv)
	           VALUES ($1, $2, 'salt', 'bundle', 'iv')`, userID, testAuthHash)
}

// signIn adds a signed-in device with its refresh token.
func (f *fixture) signIn(t *testing.T, userID string) string {
	t.Helper()
	device := models.NewID()
	f.exec(t, `INSERT INTO devices (id, user_id, platform, push_token, push_enabled) VALUES ($1, $2, 'android', 'push-token', true)`, device, userID)
	f.exec(t, `INSERT INTO refresh_tokens (token_hash, user_id, device_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`,
		models.NewID(), userID, device)
	return device
}

// ownServer makes userID the owner of a new server they are a member of.
func (f *fixture) ownServer(t *testing.T, userID, name string) string {
	t.Helper()
	id := models.NewID()
	f.exec(t, `INSERT INTO servers (id, name, owner_id) VALUES ($1, $2, $3)`, id, name, userID)
	f.exec(t, `INSERT INTO members (user_id, server_id) VALUES ($1, $2)`, userID, id)
	return id
}

func TestDeleteAccountRefusedWhileOwningServers(t *testing.T) {
	ctx := context.Background()
	pool := newTestPool(t)

	t.Run("lists every server they own", func(t *testing.T) {
		f := newFixture(t, pool)
		f.withPassword(t, f.ownerID)
		second := f.ownServer(t, f.ownerID, "another")
		_, err := NewAuthStore(pool).DeleteAccount(ctx, f.ownerID, testAuthHash)
		var owns *OwnsServersError
		if !errors.As(err, &owns) {
			t.Fatalf("err = %v, want OwnsServersError", err)
		}
		want := []OwnedServer{{second, "another"}, {f.serverID, "srv"}}
		if !slices.Equal(owns.Servers, want) {
			t.Errorf("servers = %v, want %v", owns.Servers, want)
		}
		// Nothing happened.
		if n := f.count(t, `SELECT count(*) FROM user_auth WHERE user_id = $1`, f.ownerID); n != 1 {
			t.Error("the password was deleted")
		}
		if n := f.count(t, `SELECT count(*) FROM members WHERE user_id = $1`, f.ownerID); n != 2 {
			t.Error("memberships were deleted")
		}
	})

	t.Run("allowed after a transfer", func(t *testing.T) {
		f := newFixture(t, pool)
		f.withPassword(t, f.ownerID)
		member := f.addMember(t, "member")
		if _, err := NewChatStore(pool).TransferServerOwnership(ctx, f.serverID, f.ownerID, member); err != nil {
			t.Fatal(err)
		}
		deleted, err := NewAuthStore(pool).DeleteAccount(ctx, f.ownerID, testAuthHash)
		if err != nil {
			t.Fatalf("DeleteAccount: %v", err)
		}
		if !slices.Equal(deleted.LeftServers, []string{f.serverID}) {
			t.Errorf("left %v, want the transferred server", deleted.LeftServers)
		}
	})

	t.Run("allowed after DeleteServer", func(t *testing.T) {
		f := newFixture(t, pool)
		f.withPassword(t, f.ownerID)
		if err := NewChatStore(pool).DeleteServer(ctx, f.serverID, f.ownerID); err != nil {
			t.Fatal(err)
		}
		if _, err := NewAuthStore(pool).DeleteAccount(ctx, f.ownerID, testAuthHash); err != nil {
			t.Fatalf("DeleteAccount: %v", err)
		}
	})

	t.Run("refused with a password that is no longer current", func(t *testing.T) {
		f := newFixture(t, pool)
		member := f.addMember(t, "member")
		f.withPassword(t, member)
		if _, err := NewAuthStore(pool).DeleteAccount(ctx, member, "old-hash"); !errors.Is(err, ErrCredentialsChanged) {
			t.Fatalf("err = %v, want ErrCredentialsChanged", err)
		}
	})
}

// A deleted account leaves a "Deleted User" tombstone. What others hold
// (messages, DMs, reactions, emoji and sounds in their servers, files sent in
// their channels, reports) stays attributed to it; the person's own data,
// sessions and identity go.
func TestDeleteAccount(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	auth := NewAuthStore(f.pool)
	chat := NewChatStore(f.pool)

	user := f.addMember(t, "leaver")
	friend := f.addMember(t, "friend")
	f.withPassword(t, user)
	devices := []string{f.signIn(t, user), f.signIn(t, user)}
	friendDevice := f.signIn(t, friend)
	signingKey := bytes.Repeat([]byte{7}, 32)
	f.exec(t, `UPDATE users SET display_name = 'Lee', bio = 'hi', pronouns = 'they', signing_public_key = $2,
	                  connections = '[{"type":"github","value":"lee"}]' WHERE id = $1`, user, signingKey)

	// Their profile pictures, and files in use elsewhere too.
	avatar, banner := f.upload(t, user, "profile_avatar"), f.upload(t, user, "profile_banner")
	f.exec(t, `UPDATE users SET avatar_url = '/media/' || $2, banner_url = '/media/' || $3 WHERE id = $1`, user, avatar, banner)
	// An avatar from before, whose URL others may still hold.
	earlierAvatar := f.upload(t, user, "profile_avatar")
	sharedAvatar := f.upload(t, user, "profile_avatar")
	f.exec(t, `UPDATE users SET avatar_url = '/media/' || $2 WHERE id = $1`, friend, sharedAvatar)

	// Emoji and sounds: their personal ones go, those in the server stay.
	addEmoji := func(serverID any, file string) string {
		id := models.NewID()
		f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id) VALUES ($1, $2, 'e' || right($1, 8), $3, $4, $4)`,
			id, serverID, file, user)
		return id
	}
	addSound := func(serverID any, file string) string {
		id := models.NewID()
		f.exec(t, `INSERT INTO soundboard_sounds (id, user_id, server_id, name, attachment_id) VALUES ($1, $2, $3, 's' || right($1, 8), $4)`,
			id, user, serverID, file)
		return id
	}
	personalEmojiFile, personalSoundFile := f.upload(t, user, "server_emoji"), f.upload(t, user, "soundboard")
	personalEmoji, personalSound := addEmoji(nil, personalEmojiFile), addSound(nil, personalSoundFile)
	serverEmojiFile, serverSoundFile := f.upload(t, user, "server_emoji"), f.upload(t, user, "soundboard")
	serverEmoji, serverSound := addEmoji(f.serverID, serverEmojiFile), addSound(f.serverID, serverSoundFile)
	// A personal emoji whose file is also a server emoji: the file stays.
	sharedEmojiFile := f.upload(t, user, "server_emoji")
	addEmoji(nil, sharedEmojiFile)
	addEmoji(f.serverID, sharedEmojiFile)

	// Files they sent in the server, one of them held by a report.
	sent, evidence := f.completedUpload(t, user, "sent.png"), f.completedUpload(t, user, "evidence.png")
	if err := NewMediaStore(f.pool).LinkAttachments(ctx, []string{sent, evidence}, f.channelID); err != nil {
		t.Fatal(err)
	}
	reportAbout, reportBy := models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO reports (id, reporter_id, target_user_id, target_message_id, target_channel_id, server_id, category, snapshot_attachments)
	           VALUES ($1, $2, $3, $4, $5, $6, 'spam', jsonb_build_array($7::text))`,
		reportAbout, friend, user, models.NewID(), f.channelID, f.serverID, evidence)
	f.exec(t, `INSERT INTO reports (id, reporter_id, target_user_id, category) VALUES ($1, $2, $3, 'spam')`, reportBy, user, friend)

	// A private channel, a reaction, a read state and a notification setting.
	private := models.NewID()
	f.exec(t, `INSERT INTO channels (id, server_id, name, type, is_private) VALUES ($1, $2, 'private', 1, true)`, private, f.serverID)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2), ($1, $3)`, private, user, friend)
	message := models.NewID()
	f.exec(t, `INSERT INTO message_reactions (channel_id, message_id, user_id, emoji) VALUES ($1, $2, $3, '👍')`, f.channelID, message, user)
	f.exec(t, `INSERT INTO channel_read_states (user_id, channel_id, last_read_message_id) VALUES ($1, $2, $3)`, user, f.channelID, message)
	f.exec(t, `INSERT INTO notification_preferences (user_id, scope_type, scope_id, level) VALUES ($1, 'server', $2, 'nothing')`, user, f.serverID)

	// A DM with a friend, with keys for both, and a self-DM.
	dm, _, err := chat.CreateDMChannel(ctx, user, friend, "active", "")
	if err != nil {
		t.Fatal(err)
	}
	envelope := bytes.Repeat([]byte{1}, 93)
	f.exec(t, `INSERT INTO channel_key_envelopes (channel_id, user_id, key_version, envelope) VALUES ($1, $2, 1, $4), ($1, $3, 1, $4)`,
		dm.ID, user, friend, envelope)
	self, _, err := chat.CreateDMChannel(ctx, user, user, "active", "")
	if err != nil {
		t.Fatal(err)
	}
	// A DM with someone whose account is already gone: nobody is left.
	gone := f.addUser(t, "gone")
	f.withPassword(t, gone)
	// Their avatar URL names a file the friend sent in a channel.
	othersFile := f.completedUpload(t, friend, "theirs.png")
	if err := NewMediaStore(f.pool).LinkAttachments(ctx, []string{othersFile}, f.channelID); err != nil {
		t.Fatal(err)
	}
	f.exec(t, `UPDATE users SET avatar_url = '/media/' || $2 WHERE id = $1`, gone, othersFile)
	abandoned, _, err := chat.CreateDMChannel(ctx, user, gone, "active", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := auth.DeleteAccount(ctx, gone, testAuthHash); err != nil {
		t.Fatal(err)
	}
	if n := f.count(t, `SELECT count(*) FROM channels WHERE id = $1`, abandoned.ID); n != 1 {
		t.Fatal("the DM went while the user was still in it")
	}

	// Friends, and blocks both ways.
	stranger := f.addUser(t, "stranger")
	f.exec(t, `INSERT INTO friendships (requester_id, addressee_id, status) VALUES ($1, $2, 'accepted')`, user, friend)
	f.exec(t, `INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2), ($2, $1)`, user, stranger)

	deleted, err := auth.DeleteAccount(ctx, user, testAuthHash)
	if err != nil {
		t.Fatalf("DeleteAccount: %v", err)
	}

	// Signed out everywhere.
	slices.Sort(devices)
	slices.Sort(deleted.EndedDevices)
	if !slices.Equal(deleted.EndedDevices, devices) {
		t.Errorf("ended devices %v, want %v", deleted.EndedDevices, devices)
	}
	if !slices.Equal(deleted.LeftServers, []string{f.serverID}) {
		t.Errorf("left servers %v, want %v", deleted.LeftServers, []string{f.serverID})
	}
	for table, n := range map[string]int{
		"devices":        f.count(t, `SELECT count(*) FROM devices WHERE user_id = $1`, user),
		"refresh_tokens": f.count(t, `SELECT count(*) FROM refresh_tokens WHERE user_id = $1`, user),
		"user_auth":      f.count(t, `SELECT count(*) FROM user_auth WHERE user_id = $1`, user),
	} {
		if n != 0 {
			t.Errorf("%d %s rows left", n, table)
		}
	}
	if n := f.count(t, `SELECT count(*) FROM devices WHERE id = $1`, friendDevice); n != 1 {
		t.Error("someone else's device was signed out")
	}
	if exists, err := auth.UserExists(ctx, user); err != nil || exists {
		t.Errorf("UserExists = %v, %v; want false", exists, err)
	}

	// The tombstone.
	u, err := auth.GetUserByID(ctx, user)
	if err != nil {
		t.Fatal(err)
	}
	if u.Email != "" || u.Username != DeletedUsername(user) || u.DisplayName != DeletedDisplayName ||
		u.AvatarURL != "" || u.BannerURL != "" || u.Bio != "" || u.Pronouns != "" || len(u.Connections) != 0 ||
		u.DMPrivacy != "nobody" || u.FriendRequestPrivacy != "nobody" {
		t.Errorf("tombstone keeps personal data: %+v", u)
	}
	var key []byte
	if err := f.pool.QueryRow(ctx, `SELECT signing_public_key FROM users WHERE id = $1`, user).Scan(&key); err != nil || !bytes.Equal(key, signingKey) {
		t.Errorf("signing key = %x, %v; want it kept to verify old messages", key, err)
	}
	if _, _, err := auth.GetUserByEmail(ctx, user+"@example.test"); err == nil {
		t.Error("the email still finds the account")
	}

	// Their own data.
	for what, n := range map[string]int{
		"memberships":     f.count(t, `SELECT count(*) FROM members WHERE user_id = $1`, user),
		"private channel": f.count(t, `SELECT count(*) FROM channel_members WHERE channel_id = $1 AND user_id = $2`, private, user),
		"key envelopes":   f.count(t, `SELECT count(*) FROM channel_key_envelopes WHERE user_id = $1`, user),
		"read states":     f.count(t, `SELECT count(*) FROM channel_read_states WHERE user_id = $1`, user),
		"notif settings":  f.count(t, `SELECT count(*) FROM notification_preferences WHERE user_id = $1`, user),
		"friendships":     f.count(t, `SELECT count(*) FROM friendships WHERE requester_id = $1 OR addressee_id = $1`, user),
		"their blocks":    f.count(t, `SELECT count(*) FROM user_blocks WHERE blocker_id = $1`, user),
		"personal emoji":  f.count(t, `SELECT count(*) FROM server_emojis WHERE id = $1`, personalEmoji),
		"personal sound":  f.count(t, `SELECT count(*) FROM soundboard_sounds WHERE id = $1`, personalSound),
		"self-DM":         f.count(t, `SELECT count(*) FROM channels WHERE id = $1`, self.ID),
		"abandoned DM":    f.count(t, `SELECT count(*) FROM channels WHERE id = $1`, abandoned.ID),
	} {
		if n != 0 {
			t.Errorf("%s: %d rows left", what, n)
		}
	}
	if n := f.count(t, `SELECT count(*) FROM channel_message_purges WHERE channel_id = ANY($1)`, []string{self.ID, abandoned.ID}); n != 2 {
		t.Error("the deleted DMs' messages aren't queued for purging")
	}

	// The tombstone stays in the DM, but gets no access to it.
	perms := NewChannelPermissionStore(f.pool)
	if ok, err := perms.HasChannelAccess(ctx, user, dm.ID); err != nil || ok {
		t.Errorf("HasChannelAccess(tombstone, DM) = %v, %v; want false", ok, err)
	}
	if got, err := perms.FilterChannelAccess(ctx, dm.ID, []string{user, friend}); err != nil || got[user] || !got[friend] {
		t.Errorf("FilterChannelAccess(DM) = %v, %v; want only the friend", got, err)
	}
	if v, err := perms.GetChannelView(ctx, dm.ID, user); err != nil || v.Member {
		t.Errorf("GetChannelView(DM, tombstone): member = %v, %v; want false", v != nil && v.Member, err)
	}

	// What others hold.
	for what, n := range map[string]int{
		"server emoji":        f.count(t, `SELECT count(*) FROM server_emojis WHERE id = $1 AND creator_id = $2`, serverEmoji, user),
		"server sound":        f.count(t, `SELECT count(*) FROM soundboard_sounds WHERE id = $1 AND user_id = $2`, serverSound, user),
		"reaction":            f.count(t, `SELECT count(*) FROM message_reactions WHERE user_id = $1`, user),
		"report about them":   f.count(t, `SELECT count(*) FROM reports WHERE id = $1 AND target_user_id = $2`, reportAbout, user),
		"report by them":      f.count(t, `SELECT count(*) FROM reports WHERE id = $1 AND reporter_id = $2`, reportBy, user),
		"DM":                  f.count(t, `SELECT count(*) FROM channels WHERE id = $1`, dm.ID),
		"DM membership":       f.count(t, `SELECT count(*) FROM channel_members WHERE channel_id = $1 AND user_id = $2`, dm.ID, user),
		"friend's DM key":     f.count(t, `SELECT count(*) FROM channel_key_envelopes WHERE channel_id = $1 AND user_id = $2`, dm.ID, friend),
		"block of them":       f.count(t, `SELECT count(*) FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2`, stranger, user),
		"friend's membership": f.count(t, `SELECT count(*) FROM channel_members WHERE channel_id = $1 AND user_id = $2`, private, friend),
	} {
		if n != 1 {
			t.Errorf("%s: %d rows, want 1", what, n)
		}
	}

	// Files: theirs alone are freed; what is sent, shared or evidence stays.
	for _, c := range []struct{ name, file, want string }{
		{"avatar", avatar, models.AttachmentStatusDeleting},
		{"banner", banner, models.AttachmentStatusDeleting},
		{"earlier avatar", earlierAvatar, models.AttachmentStatusDeleting},
		{"personal emoji", personalEmojiFile, models.AttachmentStatusDeleting},
		{"personal sound", personalSoundFile, models.AttachmentStatusDeleting},
		{"avatar someone else uses", sharedAvatar, models.AttachmentStatusCompleted},
		{"personal emoji also in the server", sharedEmojiFile, models.AttachmentStatusCompleted},
		{"server emoji", serverEmojiFile, models.AttachmentStatusCompleted},
		{"server sound", serverSoundFile, models.AttachmentStatusCompleted},
		{"sent in a channel", sent, models.AttachmentStatusCompleted},
		{"report evidence", evidence, models.AttachmentStatusCompleted},
		{"someone else's file set as an avatar", othersFile, models.AttachmentStatusCompleted},
	} {
		if got := f.attachment(t, c.file).Status; got != c.want {
			t.Errorf("%s: status %q, want %q", c.name, got, c.want)
		}
	}

	// Gone for good: they can't join a server or a conversation, or own a
	// server, and deleting again is refused.
	if _, err := f.pool.Exec(ctx, `INSERT INTO members (user_id, server_id) VALUES ($1, $2)`, user, f.serverID); err == nil {
		t.Error("a deleted account joined a server")
	}
	if _, err := f.pool.Exec(ctx, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`, f.channelID, user); err == nil {
		t.Error("a deleted account was added to a conversation")
	}
	if _, err := f.pool.Exec(ctx, `INSERT INTO servers (id, name, owner_id) VALUES ($1, 'x', $2)`, models.NewID(), user); err == nil {
		t.Error("a deleted account created a server")
	}
	if _, err := chat.TransferServerOwnership(ctx, f.serverID, f.ownerID, user); err == nil {
		t.Error("a server was handed to a deleted account")
	}
	name := "Back again"
	if _, err := auth.UpdateUser(ctx, UpdateUserParams{UserID: user, DisplayName: &name}); err == nil {
		t.Error("a profile update was written onto the tombstone")
	}
	if _, err := auth.DeleteAccount(ctx, user, testAuthHash); !errors.Is(err, ErrCredentialsChanged) {
		t.Errorf("deleting again: err = %v, want ErrCredentialsChanged", err)
	}
}

// A server created by the user while their deletion runs is either seen and
// refuses the deletion, or refused itself: never a deleted owner.
func TestDeleteAccountRacesCreateServer(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	user := f.addMember(t, "racer")
	f.withPassword(t, user)

	for range 20 {
		serverID := models.NewID()
		done := make(chan error, 1)
		go func() {
			_, err := f.pool.Exec(ctx, `INSERT INTO servers (id, name, owner_id) VALUES ($1, 'race', $2)`, serverID, user)
			done <- err
		}()
		_, delErr := NewAuthStore(f.pool).DeleteAccount(ctx, user, testAuthHash)
		createErr := <-done

		var owns *OwnsServersError
		switch {
		case delErr == nil && createErr == nil:
			t.Fatal("both the deletion and the server went through")
		case delErr == nil:
			return // refused the server: done
		case errors.As(delErr, &owns):
			// Saw the server: hand it back and go again.
			f.exec(t, `DELETE FROM servers WHERE id = $1`, serverID)
		default:
			t.Fatalf("DeleteAccount: %v", delErr)
		}
		time.Sleep(time.Millisecond)
	}
}

// Changing an avatar or banner frees the one it replaces, if it was the
// user's own upload and nothing else uses it.
func TestUpdateUserFreesReplacedProfileFiles(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	auth := NewAuthStore(f.pool)
	user, other := f.addMember(t, "user"), f.addMember(t, "other")
	set := func(avatar, banner *string) {
		t.Helper()
		if _, err := auth.UpdateUser(ctx, UpdateUserParams{UserID: user, AvatarURL: avatar, BannerURL: banner}); err != nil {
			t.Fatal(err)
		}
	}
	url := func(id string) *string { u := "/media/" + id; return &u }

	first, banner := f.upload(t, user, "profile_avatar"), f.upload(t, user, "profile_banner")
	set(url(first), url(banner))
	second := f.upload(t, user, "profile_avatar")
	// Linked by its thumbnail URL; the banner is left as it is.
	thumb := "/media/" + second + "/thumb"
	set(&thumb, nil)
	// Someone else's file, set and then replaced: not theirs to free.
	othersFile := f.upload(t, other, "profile_avatar")
	set(url(othersFile), nil)
	// Their own file, also someone else's avatar, then replaced.
	shared := f.upload(t, user, "profile_avatar")
	f.exec(t, `UPDATE users SET avatar_url = '/media/' || $2 WHERE id = $1`, other, shared)
	set(url(shared), nil)
	none := ""
	set(&none, nil)

	for _, c := range []struct{ name, file, want string }{
		{"replaced avatar", first, models.AttachmentStatusDeleting},
		{"avatar replaced by someone else's", second, models.AttachmentStatusDeleting},
		{"untouched banner", banner, models.AttachmentStatusCompleted},
		{"someone else's file", othersFile, models.AttachmentStatusCompleted},
		{"avatar someone else uses", shared, models.AttachmentStatusCompleted},
	} {
		if got := f.attachment(t, c.file).Status; got != c.want {
			t.Errorf("%s: status %q, want %q", c.name, got, c.want)
		}
	}

	// A file being freed can't be set again, as a double submit putting an
	// earlier avatar back would: the link would dangle once cleanup runs.
	if _, err := auth.UpdateUser(ctx, UpdateUserParams{UserID: user, AvatarURL: url(first)}); !errors.Is(err, ErrFileUnavailable) {
		t.Errorf("setting a freed avatar: err = %v, want ErrFileUnavailable", err)
	}
}

// Two DM partners deleted at the same moment: the second waits for the
// first, so one of them sees nobody left and deletes the DM.
func TestDeleteAccountsAtOnceDeleteTheirDM(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	auth, chat := NewAuthStore(f.pool), NewChatStore(f.pool)
	for i := range 10 {
		a, b := f.addUser(t, "a"), f.addUser(t, "b")
		f.withPassword(t, a)
		f.withPassword(t, b)
		dm, _, err := chat.CreateDMChannel(ctx, a, b, "active", "")
		if err != nil {
			t.Fatal(err)
		}
		errs := make(chan error, 2)
		for _, u := range []string{a, b} {
			go func() {
				_, err := auth.DeleteAccount(ctx, u, testAuthHash)
				errs <- err
			}()
		}
		for range 2 {
			if err := <-errs; err != nil {
				t.Fatalf("round %d: DeleteAccount: %v", i, err)
			}
		}
		if n := f.count(t, `SELECT count(*) FROM channels WHERE id = $1`, dm.ID); n != 0 {
			t.Fatalf("round %d: the DM outlived both its members", i)
		}
	}
}
