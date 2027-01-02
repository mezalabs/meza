package store

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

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
	thumb := emojiFile()
	f.exec(t, `UPDATE users SET banner_url = '/media/' || $2 || '/thumb' WHERE id = $1`, member, thumb)
	emoji("someone's banner, as its thumbnail", addEmoji(f.serverID, thumb), thumb, models.AttachmentStatusCompleted)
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

// Freeing a file looks up what links to it by index, not by scanning every
// server, user and webhook: anyone can delete emoji in a loop.
func TestReleasableUsesIndexes(t *testing.T) {
	pool := newTestPool(t)
	ctx := context.Background()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	// The test tables are tiny: price scans out, so a lookup shows wherever
	// an index can serve one.
	if _, err := conn.Exec(ctx, `SET enable_seqscan = off; SET enable_bitmapscan = off`); err != nil {
		t.Fatal(err)
	}
	rows, err := conn.Query(ctx,
		`EXPLAIN UPDATE attachments a SET status = 'deleting'
		  WHERE a.id = $2 AND a.status = 'completed' AND `+releasable,
		nil, models.NewID())
	if err != nil {
		t.Fatal(err)
	}
	lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	plan := strings.Join(lines, "\n")
	// Each URL column by the file's ID: a lookup, not a whole index or table.
	for _, lookup := range []string{
		"idx_servers_icon_media on servers", "idx_servers_banner_media on servers",
		"idx_users_avatar_media on users", "idx_users_banner_media on users",
		"idx_webhooks_avatar_media on webhooks",
	} {
		i := strings.Index(plan, lookup)
		if i < 0 || !strings.Contains(strings.SplitN(plan[i:], "->", 2)[0], "Index Cond: (split_part(") {
			t.Errorf("releasable doesn't look the file up in %s:\n%s", lookup, plan)
		}
	}
}

// Deleting an emoji while its server is deleted doesn't deadlock. DeleteServer
// locks the server's files, then its cascade deletes their emoji rows; a
// delete that took the emoji row first and then waited for the file made
// Postgres abort one of the two.
func TestDeleteEmojiDuringServerDelete(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	file := f.upload(t, f.ownerID, "server_emoji")
	emojiID := models.NewID()
	f.exec(t, `INSERT INTO server_emojis (id, server_id, name, attachment_id, creator_id, user_id) VALUES ($1, $2, 'e', $3, $4, $4)`,
		emojiID, f.serverID, file, f.ownerID)

	// As DeleteServer: the file first.
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT id FROM attachments WHERE id = $1 FOR NO KEY UPDATE`, file); err != nil {
		t.Fatal(err)
	}

	deleted := make(chan error, 1)
	go func() { deleted <- NewEmojiStore(f.pool).DeleteEmoji(ctx, emojiID) }()
	// Until the emoji delete waits on a lock.
	for waiting := false; !waiting; {
		if err := f.pool.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
			                 WHERE datname = current_database() AND wait_event_type = 'Lock')`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-deleted:
			t.Fatalf("DeleteEmoji didn't wait for the server delete's lock on its file: %v", err)
		case <-time.After(10 * time.Millisecond):
		}
	}

	// Then, as its cascade, the emoji row.
	if _, err := tx.Exec(ctx, `DELETE FROM server_emojis WHERE id = $1`, emojiID); err != nil {
		t.Fatalf("server delete: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("server delete: %v", err)
	}
	if err := <-deleted; err == nil || strings.Contains(err.Error(), "deadlock") {
		t.Errorf("DeleteEmoji: err = %v, want emoji not found", err)
	}
}
