package store

import (
	"context"
	"testing"

	"github.com/mezalabs/meza/internal/models"
)

// Deleting one emoji or sound frees its file, unless something still uses it:
// another emoji or sound, this or another server's icon, someone's avatar, or
// a report holding it as evidence.
func TestDeleteEmojiAndSoundReleaseFiles(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	emojis, sounds := NewEmojiStore(f.pool), NewSoundboardStore(f.pool)
	member := f.addMember(t, "member")

	addEmoji := func(serverID any, file string) string {
		id := models.NewID()
		f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id) VALUES ($1, $2, 'e' || right($1, 8), $3, $4, $4)`,
			id, serverID, file, f.ownerID)
		return id
	}
	addSound := func(serverID any, file string) string {
		id := models.NewID()
		f.exec(t, `INSERT INTO soundboard_sounds (id, user_id, server_id, name, attachment_id) VALUES ($1, $2, $3, 's' || right($1, 8), $4)`,
			id, f.ownerID, serverID, file)
		return id
	}
	emojiFile := func() string { return f.upload(t, f.ownerID, "server_emoji") }

	type deletion struct {
		name string
		del  func() error
		file string
		want string
	}
	var cases []deletion
	emoji := func(name, id, file, want string) {
		cases = append(cases, deletion{name, func() error { return emojis.DeleteEmoji(ctx, id) }, file, want})
	}

	// Alone: freed, server or personal.
	alone, personal := emojiFile(), emojiFile()
	emoji("server emoji", addEmoji(f.serverID, alone), alone, models.AttachmentStatusDeleting)
	emoji("personal emoji", addEmoji(nil, personal), personal, models.AttachmentStatusDeleting)
	sound := f.upload(t, f.ownerID, "soundboard")
	soundID := addSound(f.serverID, sound)
	cases = append(cases, deletion{"sound", func() error { return sounds.DeleteSound(ctx, soundID) }, sound, models.AttachmentStatusDeleting})

	// Still used elsewhere: kept.
	twice := emojiFile()
	addEmoji(nil, twice)
	emoji("another emoji has the file", addEmoji(f.serverID, twice), twice, models.AttachmentStatusCompleted)
	asSound := emojiFile()
	addSound(nil, asSound)
	emoji("a sound has the file", addEmoji(f.serverID, asSound), asSound, models.AttachmentStatusCompleted)
	icon := emojiFile()
	f.exec(t, `UPDATE servers SET icon_url = '/media/' || $2 WHERE id = $1`, f.serverID, icon)
	emoji("this server's icon", addEmoji(f.serverID, icon), icon, models.AttachmentStatusCompleted)
	avatar := emojiFile()
	f.exec(t, `UPDATE users SET avatar_url = '/media/' || $2 WHERE id = $1`, member, avatar)
	emoji("someone's avatar", addEmoji(f.serverID, avatar), avatar, models.AttachmentStatusCompleted)
	evidence := emojiFile()
	f.exec(t, `INSERT INTO reports (id, reporter_id, target_user_id, server_id, category, snapshot_attachments)
	           VALUES ($1, $2, $3, $4, 'spam', jsonb_build_array($5::text))`,
		models.NewID(), member, f.ownerID, f.serverID, evidence)
	emoji("report evidence", addEmoji(f.serverID, evidence), evidence, models.AttachmentStatusCompleted)

	for _, c := range cases {
		if err := c.del(); err != nil {
			t.Fatalf("%s: delete: %v", c.name, err)
		}
		if got := f.attachment(t, c.file).Status; got != c.want {
			t.Errorf("%s: file status %q, want %q", c.name, got, c.want)
		}
	}

	// The last emoji on a shared file frees it.
	var last string
	if err := f.pool.QueryRow(ctx, `SELECT id FROM server_emojis WHERE attachment_id = $1`, twice).Scan(&last); err != nil {
		t.Fatal(err)
	}
	if err := emojis.DeleteEmoji(ctx, last); err != nil {
		t.Fatal(err)
	}
	if got := f.attachment(t, twice).Status; got != models.AttachmentStatusDeleting {
		t.Errorf("last emoji on a shared file: status %q, want deleting", got)
	}

	if err := emojis.DeleteEmoji(ctx, models.NewID()); err == nil {
		t.Error("deleting a missing emoji: no error")
	}
	if err := sounds.DeleteSound(ctx, soundID); err == nil {
		t.Error("deleting a sound twice: no error")
	}
}

// Two emojis sharing a file, deleted at once, still free it: neither delete
// may count the other's row, gone by the time it checks.
func TestDeleteSharedEmojisAtOnce(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	emojis := NewEmojiStore(f.pool)
	for i := 0; i < 10; i++ {
		file := f.upload(t, f.ownerID, "server_emoji")
		ids := [2]string{models.NewID(), models.NewID()}
		f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id)
		           VALUES ($1, $3, 'a' || right($1, 8), $4, $5, $5), ($2, NULL, 'b' || right($2, 8), $4, $5, $5)`,
			ids[0], ids[1], f.serverID, file, f.ownerID)
		errs := make(chan error, 2)
		for _, id := range ids {
			go func() { errs <- emojis.DeleteEmoji(ctx, id) }()
		}
		for range ids {
			if err := <-errs; err != nil {
				t.Fatal(err)
			}
		}
		if got := f.attachment(t, file).Status; got != models.AttachmentStatusDeleting {
			t.Fatalf("round %d: file status %q, want deleting", i, got)
		}
	}
}

// A deleted server's icon stays when someone's personal emoji is the same
// file.
func TestDeleteServerKeepsIconUsedAsEmoji(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	icon := f.upload(t, f.ownerID, "server_icon")
	f.exec(t, `UPDATE servers SET icon_url = '/media/' || $2 WHERE id = $1`, f.serverID, icon)
	f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id) VALUES ($1, NULL, 'icon', $2, $3, $3)`,
		models.NewID(), icon, f.ownerID)
	if err := NewChatStore(f.pool).DeleteServer(context.Background(), f.serverID, f.ownerID); err != nil {
		t.Fatal(err)
	}
	if got := f.attachment(t, icon).Status; got != models.AttachmentStatusCompleted {
		t.Errorf("icon status %q, want completed", got)
	}
}
