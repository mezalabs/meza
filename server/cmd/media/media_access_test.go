package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// mediaAccessWorld: server S with a private channel P. "uploader" and "member"
// are in P; "outsider" is in S but not in P. Returns the access checker as
// main.go wires it and an attachment uploaded to P.
type mediaAccessWorld struct {
	t          *testing.T
	pool       *pgxpool.Pool
	ids        map[string]string
	serverID   string
	privateID  string
	attachment string
	access     *store.MediaAccessStore
	media      *store.MediaStore
}

func newMediaAccessWorld(t *testing.T) *mediaAccessWorld {
	t.Helper()
	pool := testutil.NewPostgres(t)
	w := &mediaAccessWorld{t: t, pool: pool, ids: map[string]string{}, serverID: models.NewID(), privateID: models.NewID()}
	for _, n := range []string{"uploader", "member", "outsider"} {
		id := models.NewID()
		w.ids[n] = id
		w.exec(`INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`, id, id+"@example.test", "u"+strings.ToLower(id))
	}
	w.exec(`INSERT INTO servers (id, name, owner_id) VALUES ($1, 'srv', $2)`, w.serverID, w.ids["uploader"])
	for _, n := range []string{"uploader", "member", "outsider"} {
		w.exec(`INSERT INTO members (user_id, server_id) VALUES ($1, $2)`, w.ids[n], w.serverID)
	}
	w.exec(`INSERT INTO channels (id, server_id, name, type, is_private) VALUES ($1, $2, 'secret', 1, true)`, w.privateID, w.serverID)
	for _, n := range []string{"uploader", "member"} {
		w.exec(`INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`, w.privateID, w.ids[n])
	}
	w.attachment = models.NewID()
	w.exec(`INSERT INTO attachments (id, uploader_id, upload_purpose, object_key, filename, status, completed_at, channel_id, linked_at)
	        VALUES ($1, $2, 'chat_attachment', 'uploads/x/y/layoffs-2027.pdf', 'layoffs-2027.pdf', 'completed', now(), $3, now())`,
		w.attachment, w.ids["uploader"], w.privateID)
	w.media = store.NewMediaStore(pool)
	w.access = store.NewMediaAccessStore(pool, store.NewChannelPermissionStore(pool))
	return w
}

func (w *mediaAccessWorld) exec(sql string, args ...any) {
	w.t.Helper()
	if _, err := w.pool.Exec(context.Background(), sql, args...); err != nil {
		w.t.Fatalf("%s: %v", sql, err)
	}
}

func (w *mediaAccessWorld) allowed(user string) bool {
	w.t.Helper()
	a, err := w.media.GetAttachment(context.Background(), w.attachment)
	if err != nil {
		w.t.Fatal(err)
	}
	return w.access.CheckAttachmentAccess(context.Background(), a, w.ids[user]) == nil
}

// A member removed from a private channel loses access to its attachments
// on the next request: grants are not cached.
func TestMediaAccessRevokedOnRemoval(t *testing.T) {
	w := newMediaAccessWorld(t)
	if !w.allowed("member") {
		t.Fatal("member should have access before removal")
	}
	w.exec(`DELETE FROM channel_members WHERE channel_id = $1 AND user_id = $2`, w.privateID, w.ids["member"])
	if w.allowed("member") {
		t.Error("removed member still allowed to fetch the private channel's attachment")
	}
}

// Deleting a channel used to null its attachments' channel_id, opening them
// to anyone sharing a server with the uploader and keeping them forever. Now
// they are claimed for deletion: nobody may fetch them, cleanup removes them.
func TestMediaAccessDeletedChannelAttachments(t *testing.T) {
	w := newMediaAccessWorld(t)
	if w.allowed("outsider") {
		t.Fatal("outsider must not have access while the channel exists")
	}
	w.exec(`DELETE FROM channels WHERE id = $1`, w.privateID)
	for _, u := range []string{"outsider", "member", "uploader"} {
		if w.allowed(u) {
			t.Errorf("%s can fetch an attachment of a deleted channel", u)
		}
	}
	w.expectCollected()
}

// A deleted message's attachments stop being downloadable and are collected.
func TestMediaAccessDeletedMessageAttachments(t *testing.T) {
	w := newMediaAccessWorld(t)
	if err := w.media.ReleaseMessageAttachments(context.Background(), w.privateID, []string{w.attachment}); err != nil {
		t.Fatal(err)
	}
	for _, u := range []string{"member", "uploader"} {
		if w.allowed(u) {
			t.Errorf("%s can fetch an attachment of a deleted message", u)
		}
	}
	w.expectCollected()
}

// A message only releases attachments linked to its own channel.
func TestReleaseMessageAttachmentsStaysInChannel(t *testing.T) {
	w := newMediaAccessWorld(t)
	if err := w.media.ReleaseMessageAttachments(context.Background(), models.NewID(), []string{w.attachment}); err != nil {
		t.Fatal(err)
	}
	if !w.allowed("member") {
		t.Error("releasing through another channel removed this channel's attachment")
	}
}

func TestPrivateDownloadURLsAreShortLived(t *testing.T) {
	for _, p := range []string{"chat_attachment", "soundboard"} {
		if got := downloadExpiryFor(p); got > 10*time.Minute {
			t.Errorf("%s download URLs live %v, want at most 10m", p, got)
		}
	}
}

// A reported message's attachments are evidence: deleting the message (or
// its channel) still blocks downloads, but cleanup keeps the files until the
// report's snapshot is purged — whatever the report's status or category.
func TestReportedAttachmentsKeptUntilSnapshotPurged(t *testing.T) {
	deleteMessage := func(w *mediaAccessWorld) {
		if err := w.media.ReleaseMessageAttachments(context.Background(), w.privateID, []string{w.attachment}); err != nil {
			w.t.Fatal(err)
		}
	}
	deleteChannel := func(w *mediaAccessWorld) {
		w.exec(`DELETE FROM channels WHERE id = $1`, w.privateID)
	}
	for _, tc := range []struct {
		name, category string
		remove         func(*mediaAccessWorld)
	}{
		{"message deleted", "spam", deleteMessage},
		{"illegal report", "illegal", deleteMessage},
		{"channel deleted", "harassment", deleteChannel},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newMediaAccessWorld(t)
			report := w.report(tc.category)
			tc.remove(w)
			if w.allowed("member") || w.allowed("uploader") {
				t.Error("a reported message's attachment is still downloadable after deletion")
			}
			if w.collected() {
				t.Error("cleanup collected the attachment of an open report")
			}
			w.exec(`UPDATE reports SET status = 'resolved' WHERE id = $1`, report)
			if w.collected() {
				t.Error("cleanup collected the attachment of a resolved report before its snapshot was purged")
			}
			w.exec(`UPDATE reports SET snapshot_purged_at = now() WHERE id = $1`, report)
			if !w.collected() {
				t.Error("attachment not collected after the report's snapshot was purged")
			}
		})
	}
}

// report files a report on the message carrying the attachment, snapshotting
// its attachment IDs as ReportMessage does, and returns its ID.
func (w *mediaAccessWorld) report(category string) string {
	w.t.Helper()
	snapshot, _ := json.Marshal([]string{w.attachment})
	r, err := store.NewReportStore(w.pool).CreateReport(context.Background(), store.CreateReportOpts{
		ID: models.NewID(), ReporterID: w.ids["member"], TargetUserID: w.ids["uploader"],
		TargetMessageID: models.NewID(), TargetChannelID: w.privateID, ServerID: w.serverID,
		SnapshotAttachments: snapshot, Category: category,
	})
	if err != nil {
		w.t.Fatal(err)
	}
	return r.ID
}

// collected reports whether media cleanup's pass over claimed rows picks
// the attachment up.
func (w *mediaAccessWorld) collected() bool {
	w.t.Helper()
	got, err := w.media.FindStaleDeletingAttachments(context.Background(), time.Now().Add(deletingRetryAfter+time.Minute), 100)
	if err != nil {
		w.t.Fatal(err)
	}
	for _, a := range got {
		if a.ID == w.attachment {
			return true
		}
	}
	return false
}

// expectCollected checks media cleanup picks the attachment up.
func (w *mediaAccessWorld) expectCollected() {
	w.t.Helper()
	if !w.collected() {
		w.t.Error("attachment not left for media cleanup to delete")
	}
}
