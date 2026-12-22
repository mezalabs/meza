package store

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

type spaceHarness struct {
	*fixture
	spaces *SpaceStore
	media  *MediaStore
	access *MediaAccessStore
	space  *models.ChannelSpace
}

func newSpaceHarness(t *testing.T) *spaceHarness {
	t.Helper()
	pool := newTestPool(t)
	f := newFixture(t, pool)
	h := &spaceHarness{
		fixture: f,
		spaces:  NewSpaceStore(pool),
		media:   NewMediaStore(pool),
		access:  NewMediaAccessStore(pool, NewChannelPermissionStore(pool)),
	}
	sp, changed, err := h.spaces.EnableSpace(context.Background(), f.channelID, f.ownerID)
	if err != nil || !changed {
		t.Fatalf("enable space: changed=%v err=%v", changed, err)
	}
	h.space = sp
	return h
}

// send simulates SendMessage in a Space channel: reserve, Scylla insert
// (not modelled), finalize.
func (h *spaceHarness) send(t *testing.T, authorID string, attachmentIDs ...string) string {
	t.Helper()
	ctx := context.Background()
	msgID := models.NewID()
	captured, err := h.spaces.ReserveCapture(ctx, h.channelID, msgID, authorID, attachmentIDs)
	if err != nil || !captured {
		t.Fatalf("reserve capture: captured=%v err=%v", captured, err)
	}
	if err := h.media.LinkAttachments(ctx, attachmentIDs, h.channelID); err != nil {
		t.Fatalf("link: %v", err)
	}
	if _, err := h.spaces.FinalizeCapture(ctx, h.channelID, msgID); err != nil {
		t.Fatalf("finalize capture: %v", err)
	}
	return msgID
}

// deleteMessage simulates DeleteMessage: begin, Scylla delete, complete.
func (h *spaceHarness) deleteMessage(t *testing.T, msgID string) {
	t.Helper()
	ctx := context.Background()
	if _, _, err := h.spaces.BeginSourceDeletion(ctx, h.channelID, msgID); err != nil {
		t.Fatalf("begin deletion: %v", err)
	}
	if err := h.spaces.CompleteSourceDeletion(ctx, h.channelID, msgID); err != nil {
		t.Fatalf("complete deletion: %v", err)
	}
}

func (h *spaceHarness) list(t *testing.T, folderID string) []*models.SpaceEntry {
	t.Helper()
	var all []*models.SpaceEntry
	cursor := ""
	for {
		_, page, next, err := h.spaces.ListFolder(context.Background(), h.channelID, folderID, cursor, 3)
		if err != nil {
			t.Fatalf("list folder: %v", err)
		}
		all = append(all, page...)
		if next == "" {
			return all
		}
		cursor = next
	}
}

func (h *spaceHarness) folder(t *testing.T, parentID, name string) *models.SpaceEntry {
	t.Helper()
	m, err := h.spaces.CreateFolder(context.Background(), h.channelID, parentID, name, h.ownerID)
	if err != nil {
		t.Fatalf("create folder %q: %v", name, err)
	}
	return m.Entry
}

func (h *spaceHarness) canDownload(t *testing.T, attachmentID, userID string) bool {
	t.Helper()
	a := h.attachment(t, attachmentID)
	err := h.access.CheckAttachmentAccess(context.Background(), a, userID)
	if err != nil && !errors.Is(err, ErrNotFound) {
		t.Fatalf("access check: %v", err)
	}
	return err == nil
}

// claimable reports whether cleanup would take the attachment now (grace
// period ignored).
func (h *spaceHarness) claimable(t *testing.T, attachmentID string) bool {
	t.Helper()
	claimed, err := h.media.ClaimReleasedAttachments(context.Background(), time.Now().Add(time.Hour), 1000)
	if err != nil {
		t.Fatalf("claim released: %v", err)
	}
	for _, a := range claimed {
		if a.ID == attachmentID {
			return true
		}
	}
	return false
}

// The defining acceptance test at the store layer: Alice posts a file, a
// curator files it, Alice deletes the message, and Bob can still fetch it.
func TestSpaceFiledFileSurvivesSourceDeletion(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	bob := h.addMember(t, "bob")

	att := h.completedUpload(t, alice, "spec.pdf")
	msg := h.send(t, alice, att)

	inbox := h.list(t, h.space.InboxEntryID)
	if len(inbox) != 1 || inbox[0].AttachmentID != att || inbox[0].Retention != models.SpaceRetentionInbox {
		t.Fatalf("inbox = %+v, want one inbox entry for the attachment", inbox)
	}
	if inbox[0].SourceMessageID != msg || inbox[0].CreatorID != alice {
		t.Fatalf("inbox entry source/creator = %q/%q", inbox[0].SourceMessageID, inbox[0].CreatorID)
	}

	launch := h.folder(t, h.space.RootEntryID, "Launch")
	filed, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{
		ChannelID: h.channelID, EntryID: inbox[0].ID, NewParentID: launch.ID, ExpectedVersion: inbox[0].Version,
	})
	if err != nil {
		t.Fatalf("file entry: %v", err)
	}
	if filed.Entry.ID != inbox[0].ID || filed.Entry.Retention != models.SpaceRetentionKept {
		t.Fatalf("filed entry = %+v, want same ID, kept", filed.Entry)
	}

	h.deleteMessage(t, msg)

	got, err := h.spaces.GetEntry(ctx, h.channelID, inbox[0].ID)
	if err != nil {
		t.Fatalf("filed entry gone after source deletion: %v", err)
	}
	if got.SourceMessageID != "" {
		t.Errorf("kept entry still points at deleted message %q", got.SourceMessageID)
	}
	if !h.canDownload(t, att, bob) {
		t.Error("bob cannot download the filed file after the message was deleted")
	}
	if h.releasedAt(t, att) != nil || h.claimable(t, att) {
		t.Error("filed attachment was released for cleanup")
	}
	if len(h.list(t, h.space.InboxEntryID)) != 0 {
		t.Error("inbox not empty after filing")
	}
}

// The inverse: an unfiled file disappears with its message and its bytes
// become collectible.
func TestSpaceUnfiledFileGoesWithSourceDeletion(t *testing.T) {
	h := newSpaceHarness(t)
	alice := h.addMember(t, "alice")
	bob := h.addMember(t, "bob")

	att := h.completedUpload(t, alice, "draft.png")
	msg := h.send(t, alice, att)
	if !h.canDownload(t, att, bob) {
		t.Fatal("bob cannot download a live chat attachment")
	}

	h.deleteMessage(t, msg)

	if n := len(h.list(t, h.space.InboxEntryID)); n != 0 {
		t.Fatalf("inbox has %d entries after source deletion, want 0", n)
	}
	if h.releasedAt(t, att) == nil {
		t.Fatal("attachment not released after its only reference went away")
	}
	if h.canDownload(t, att, bob) {
		t.Error("bob can still download a released attachment")
	}
	if !h.claimable(t, att) {
		t.Fatal("cleanup did not claim the released attachment")
	}
	if a := h.attachment(t, att); a.Status != models.AttachmentStatusDeleting {
		t.Errorf("status = %q after claim, want deleting", a.Status)
	}
	// A claimed attachment can never be captured again.
	if _, err := h.spaces.ReserveCapture(context.Background(), h.channelID, models.NewID(), alice, []string{att}); !errors.Is(err, ErrSpaceUnavailableUpload) {
		t.Errorf("reserve on claimed attachment err = %v, want ErrSpaceUnavailableUpload", err)
	}
}

func TestSpaceCaptureMultiAttachmentExactlyOnce(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")

	a1 := h.completedUpload(t, alice, "same.txt")
	a2 := h.completedUpload(t, alice, "same.txt")
	msg := h.send(t, alice, a1, a2)
	// A second finalize (retry, reconciler) is a no-op.
	if m, err := h.spaces.FinalizeCapture(ctx, h.channelID, msg); err != nil || m != nil {
		t.Fatalf("second finalize = %+v, %v; want nil, nil", m, err)
	}
	inbox := h.list(t, h.space.InboxEntryID)
	if len(inbox) != 2 {
		t.Fatalf("inbox has %d entries, want 2 (duplicate names allowed in the inbox)", len(inbox))
	}
	sp, _ := h.spaces.GetSpace(ctx, h.channelID)
	if sp.FileCount != 2 {
		t.Errorf("file_count = %d, want 2", sp.FileCount)
	}
}

func TestSpaceAbandonedSendCreatesNothing(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	att := h.completedUpload(t, alice, "a.bin")

	msg := models.NewID()
	if _, err := h.spaces.ReserveCapture(ctx, h.channelID, msg, alice, []string{att}); err != nil {
		t.Fatal(err)
	}
	if n := len(h.list(t, h.space.InboxEntryID)); n != 0 {
		t.Fatalf("pending capture is visible in the inbox (%d entries)", n)
	}
	// The Scylla insert failed: abandon.
	if err := h.spaces.AbandonCapture(ctx, h.channelID, msg); err != nil {
		t.Fatal(err)
	}
	a := h.attachment(t, att)
	if a.SpaceTracked {
		t.Error("abandoned attachment still tracked; legacy never-linked cleanup would skip it")
	}
	// Legacy cleanup now collects it.
	claimed, err := h.media.ClaimUnlinkedAttachments(ctx, time.Now(), 100)
	if err != nil || len(claimed) != 1 || claimed[0].ID != att {
		t.Fatalf("unlinked claim = %v, %v; want the abandoned upload", claimed, err)
	}
	// A late finalize must not resurrect it.
	if m, err := h.spaces.FinalizeCapture(ctx, h.channelID, msg); err != nil || m != nil {
		t.Fatalf("late finalize = %+v, %v", m, err)
	}
}

// A reported message's file in a Space channel is report evidence: deleting
// the message releases it, but cleanup leaves it until the report's snapshot
// is purged.
func TestSpaceReportedFileKeptUntilSnapshotPurged(t *testing.T) {
	h := newSpaceHarness(t)
	alice := h.addMember(t, "alice")
	bob := h.addMember(t, "bob")
	att := h.completedUpload(t, alice, "evidence.png")
	msg := h.send(t, alice, att)
	snapshot, _ := json.Marshal([]string{att})
	report, err := NewReportStore(h.pool).CreateReport(context.Background(), CreateReportOpts{
		ID: models.NewID(), ReporterID: bob, TargetUserID: alice, TargetMessageID: msg,
		TargetChannelID: h.channelID, SnapshotAttachments: snapshot, Category: "illegal",
	})
	if err != nil {
		t.Fatal(err)
	}

	h.deleteMessage(t, msg)
	if h.canDownload(t, att, bob) {
		t.Error("a deleted reported file is still downloadable")
	}
	if h.claimable(t, att) {
		t.Fatal("cleanup claimed a file a report keeps as evidence")
	}
	h.exec(t, `UPDATE reports SET status = 'resolved', snapshot_purged_at = now() WHERE id = $1`, report.ID)
	if !h.claimable(t, att) {
		t.Error("file not claimed after the report's snapshot was purged")
	}
}

func TestSpaceLateFinalizeAfterDeletionDoesNotRecreate(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	att := h.completedUpload(t, alice, "a.bin")

	msg := models.NewID()
	if _, err := h.spaces.ReserveCapture(ctx, h.channelID, msg, alice, []string{att}); err != nil {
		t.Fatal(err)
	}
	// Deletion begins before the send finalized (e.g. a moderator acted on
	// the delivered event while the sender's finalize was retrying).
	if _, _, err := h.spaces.BeginSourceDeletion(ctx, h.channelID, msg); err != nil {
		t.Fatal(err)
	}
	if m, err := h.spaces.FinalizeCapture(ctx, h.channelID, msg); err != nil || m != nil {
		t.Fatalf("finalize after deletion began = %+v, %v; want no-op", m, err)
	}
	if err := h.spaces.CompleteSourceDeletion(ctx, h.channelID, msg); err != nil {
		t.Fatal(err)
	}
	if n := len(h.list(t, h.space.InboxEntryID)); n != 0 {
		t.Fatalf("inbox has %d entries, want 0", n)
	}
}

func TestSpaceFilingAfterDeletionFails(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	att := h.completedUpload(t, alice, "a.bin")
	msg := h.send(t, alice, att)
	entry := h.list(t, h.space.InboxEntryID)[0]

	if _, _, err := h.spaces.BeginSourceDeletion(ctx, h.channelID, msg); err != nil {
		t.Fatal(err)
	}
	_, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{
		ChannelID: h.channelID, EntryID: entry.ID, NewParentID: h.space.RootEntryID, ExpectedVersion: entry.Version,
	})
	if !errors.Is(err, ErrSpaceEntryNotFound) {
		t.Fatalf("filing after deletion began err = %v, want ErrSpaceEntryNotFound", err)
	}
}

// Filing and deletion race many times; every outcome must be one of the two
// serial orders, never a kept entry that lost its bytes or an inbox entry
// that outlived its message.
func TestSpaceFilingVersusDeletionRace(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")

	for i := 0; i < 25; i++ {
		att := h.completedUpload(t, alice, "race.bin")
		msg := h.send(t, alice, att)
		var entry *models.SpaceEntry
		for _, e := range h.list(t, h.space.InboxEntryID) {
			if e.AttachmentID == att {
				entry = e
			}
		}

		var wg sync.WaitGroup
		var fileErr error
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, fileErr = h.spaces.MoveEntry(ctx, SpaceMoveParams{
				ChannelID: h.channelID, EntryID: entry.ID, NewParentID: h.space.RootEntryID,
				ExpectedVersion: entry.Version, NewName: "race-" + entry.ID,
			})
		}()
		go func() {
			defer wg.Done()
			if _, _, err := h.spaces.BeginSourceDeletion(ctx, h.channelID, msg); err != nil {
				t.Errorf("begin deletion: %v", err)
				return
			}
			if err := h.spaces.CompleteSourceDeletion(ctx, h.channelID, msg); err != nil {
				t.Errorf("complete deletion: %v", err)
			}
		}()
		wg.Wait()

		got, getErr := h.spaces.GetEntry(ctx, h.channelID, entry.ID)
		switch {
		case fileErr == nil:
			if getErr != nil || got.Retention != models.SpaceRetentionKept || got.SourceMessageID != "" {
				t.Fatalf("iteration %d: filing won but entry = %+v, %v", i, got, getErr)
			}
			if h.releasedAt(t, att) != nil {
				t.Fatalf("iteration %d: filing won but attachment was released", i)
			}
		case errors.Is(fileErr, ErrSpaceEntryNotFound) || errors.Is(fileErr, ErrSpaceSourceDeleted):
			if !errors.Is(getErr, ErrSpaceEntryNotFound) {
				t.Fatalf("iteration %d: deletion won but entry still exists: %+v", i, got)
			}
			if h.releasedAt(t, att) == nil {
				t.Fatalf("iteration %d: deletion won but attachment not released", i)
			}
		default:
			t.Fatalf("iteration %d: unexpected filing error %v", i, fileErr)
		}
	}
}

func TestSpaceDirectUpload(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	mallory := h.addMember(t, "mallory")
	launch := h.folder(t, h.space.RootEntryID, "Launch")

	att := h.completedUpload(t, alice, "deck.key")
	p := SpaceAttachUploadParams{ChannelID: h.channelID, ParentID: launch.ID, AttachmentID: att, UploaderID: alice, ClientOpID: "op-1"}

	// Someone else cannot attach Alice's upload.
	stolen := p
	stolen.UploaderID = mallory
	stolen.ClientOpID = ""
	if _, err := h.spaces.AttachUpload(ctx, stolen); !errors.Is(err, ErrSpaceUnavailableUpload) {
		t.Fatalf("attach another user's upload err = %v", err)
	}
	// Nobody can drop into the inbox.
	inboxDrop := p
	inboxDrop.ParentID = h.space.InboxEntryID
	if _, err := h.spaces.AttachUpload(ctx, inboxDrop); !errors.Is(err, ErrSpaceInvalidParent) {
		t.Fatalf("attach into inbox err = %v", err)
	}

	m, err := h.spaces.AttachUpload(ctx, p)
	if err != nil {
		t.Fatalf("attach: %v", err)
	}
	if m.Entry.Retention != models.SpaceRetentionKept || m.Entry.Name != "deck.key" {
		t.Fatalf("entry = %+v", m.Entry)
	}
	again, err := h.spaces.AttachUpload(ctx, p)
	if err != nil || again.Entry.ID != m.Entry.ID {
		t.Fatalf("retry with same op id = %+v, %v; want the same entry", again, err)
	}
	// The same upload cannot back a second entry.
	p2 := p
	p2.ClientOpID = "op-2"
	if _, err := h.spaces.AttachUpload(ctx, p2); !errors.Is(err, ErrSpaceUnavailableUpload) {
		t.Fatalf("re-attach err = %v", err)
	}
	// Attached uploads are not abandoned uploads.
	claimed, err := h.media.ClaimUnlinkedAttachments(ctx, time.Now().Add(time.Hour), 100)
	if err != nil || len(claimed) != 0 {
		t.Fatalf("never-linked cleanup claimed %d attached uploads (%v)", len(claimed), err)
	}
	if !h.canDownload(t, att, mallory) {
		t.Error("channel reader cannot download a direct upload")
	}
	if n := len(h.list(t, h.space.InboxEntryID)); n != 0 {
		t.Errorf("direct upload appeared in the inbox")
	}
}

func TestSpaceCleanupVersusAttachRace(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")

	for i := 0; i < 20; i++ {
		att := h.completedUpload(t, alice, "r.bin")
		var wg sync.WaitGroup
		var attachErr error
		var claimed []*models.Attachment
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, attachErr = h.spaces.AttachUpload(ctx, SpaceAttachUploadParams{
				ChannelID: h.channelID, ParentID: h.space.RootEntryID, AttachmentID: att, UploaderID: alice, Name: "r-" + att,
			})
		}()
		go func() {
			defer wg.Done()
			var err error
			claimed, err = h.media.ClaimUnlinkedAttachments(ctx, time.Now().Add(time.Hour), 100)
			if err != nil {
				t.Errorf("claim: %v", err)
			}
		}()
		wg.Wait()
		tookIt := false
		for _, c := range claimed {
			tookIt = tookIt || c.ID == att
		}
		if (attachErr == nil) == tookIt {
			t.Fatalf("iteration %d: attach err=%v, cleanup claimed=%v; exactly one must win", i, attachErr, tookIt)
		}
	}
}

func TestSpaceTreeRules(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")

	a := h.folder(t, h.space.RootEntryID, "Alpha")
	if _, err := h.spaces.CreateFolder(ctx, h.channelID, h.space.RootEntryID, "alpha", h.ownerID); !errors.Is(err, ErrSpaceDuplicateName) {
		t.Errorf("case-insensitive duplicate err = %v", err)
	}
	for _, bad := range []string{"", " ", ".", "..", "a/b", `a\b`, "tab\there"} {
		if _, err := h.spaces.CreateFolder(ctx, h.channelID, h.space.RootEntryID, bad, h.ownerID); !errors.Is(err, ErrSpaceInvalidName) {
			t.Errorf("name %q err = %v, want ErrSpaceInvalidName", bad, err)
		}
	}
	if _, err := h.spaces.CreateFolder(ctx, h.channelID, h.space.InboxEntryID, "x", h.ownerID); !errors.Is(err, ErrSpaceInvalidParent) {
		t.Errorf("folder in inbox err = %v", err)
	}

	// Reserved entries.
	inbox, _ := h.spaces.GetEntry(ctx, h.channelID, h.space.InboxEntryID)
	if _, err := h.spaces.RenameEntry(ctx, h.channelID, inbox.ID, 0, "stuff"); !errors.Is(err, ErrSpaceReservedEntry) {
		t.Errorf("rename inbox err = %v", err)
	}
	if _, err := h.spaces.RemoveEntry(ctx, h.channelID, h.space.RootEntryID, 0); !errors.Is(err, ErrSpaceReservedEntry) {
		t.Errorf("remove root err = %v", err)
	}
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: inbox.ID, NewParentID: a.ID}); !errors.Is(err, ErrSpaceReservedEntry) {
		t.Errorf("move inbox err = %v", err)
	}

	// Cycles.
	b := h.folder(t, a.ID, "Beta")
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: a.ID, NewParentID: b.ID}); !errors.Is(err, ErrSpaceCycle) {
		t.Errorf("move into own child err = %v", err)
	}
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: a.ID, NewParentID: a.ID}); !errors.Is(err, ErrSpaceCycle) {
		t.Errorf("move into itself err = %v", err)
	}

	// Stale versions report the current entry.
	m, err := h.spaces.RenameEntry(ctx, h.channelID, b.ID, b.Version, "Bravo")
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.spaces.RenameEntry(ctx, h.channelID, b.ID, b.Version, "Charlie")
	var stale *SpaceStaleError
	if !errors.As(err, &stale) || stale.Current.Name != "Bravo" || stale.Current.Version != m.Entry.Version {
		t.Errorf("stale rename err = %v", err)
	}

	// Kept files cannot go back to the inbox; nonempty folders stay.
	att := h.completedUpload(t, alice, "f.txt")
	fm, err := h.spaces.AttachUpload(ctx, SpaceAttachUploadParams{ChannelID: h.channelID, ParentID: b.ID, AttachmentID: att, UploaderID: alice})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: fm.Entry.ID, NewParentID: h.space.InboxEntryID}); !errors.Is(err, ErrSpaceInvalidParent) {
		t.Errorf("kept file into inbox err = %v", err)
	}
	if _, err := h.spaces.RemoveEntry(ctx, h.channelID, b.ID, 0); !errors.Is(err, ErrSpaceFolderNotEmpty) {
		t.Errorf("remove nonempty folder err = %v", err)
	}
	// Filing into a name conflict never overwrites.
	att2 := h.completedUpload(t, alice, "f.txt")
	h.send(t, alice, att2)
	var inboxEntry *models.SpaceEntry
	for _, e := range h.list(t, h.space.InboxEntryID) {
		inboxEntry = e
	}
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: inboxEntry.ID, NewParentID: b.ID}); !errors.Is(err, ErrSpaceDuplicateName) {
		t.Errorf("file into name conflict err = %v", err)
	}
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: inboxEntry.ID, NewParentID: b.ID, NewName: "f (2).txt"}); err != nil {
		t.Errorf("file with new name: %v", err)
	}

	// Depth.
	parent := h.space.RootEntryID
	for i := 0; i < SpaceMaxDepth; i++ {
		parent = h.folder(t, parent, "d").ID
	}
	if _, err := h.spaces.CreateFolder(ctx, h.channelID, parent, "too-deep", h.ownerID); !errors.Is(err, ErrSpaceTooDeep) {
		t.Errorf("too deep err = %v", err)
	}

	// Emptying and removing works; removing the kept file releases nothing
	// while another reference remains.
	if _, err := h.spaces.RemoveEntry(ctx, h.channelID, fm.Entry.ID, 0); err != nil {
		t.Fatal(err)
	}
	if h.releasedAt(t, att) == nil {
		t.Error("direct upload not released after its only entry was removed")
	}
}

func TestSpaceConcurrentCrossMovesCannotCycle(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	for i := 0; i < 20; i++ {
		a := h.folder(t, h.space.RootEntryID, "A"+models.NewID())
		b := h.folder(t, h.space.RootEntryID, "B"+models.NewID())
		var wg sync.WaitGroup
		errs := make([]error, 2)
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, errs[0] = h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: a.ID, NewParentID: b.ID})
		}()
		go func() {
			defer wg.Done()
			_, errs[1] = h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: b.ID, NewParentID: a.ID})
		}()
		wg.Wait()
		if (errs[0] == nil) == (errs[1] == nil) {
			t.Fatalf("iteration %d: errs = %v; exactly one cross move must succeed", i, errs)
		}
		// Both still reach the root.
		for _, id := range []string{a.ID, b.ID} {
			chain, err := h.spaces.GetAncestors(ctx, h.channelID, id)
			if err != nil || chain[0].ID != h.space.RootEntryID {
				t.Fatalf("iteration %d: %s detached from root: %v", i, id, err)
			}
		}
	}
}

func TestSpacePaginationWithTies(t *testing.T) {
	h := newSpaceHarness(t)
	alice := h.addMember(t, "alice")
	want := map[string]bool{}
	for i := 0; i < 8; i++ {
		att := h.completedUpload(t, alice, "same.jpg")
		h.send(t, alice, att)
		want[att] = true
	}
	h.folder(t, h.space.RootEntryID, "zzz")
	got := h.list(t, h.space.InboxEntryID)
	if len(got) != len(want) {
		t.Fatalf("listed %d, want %d", len(got), len(want))
	}
	seen := map[string]bool{}
	for i, e := range got {
		if seen[e.ID] {
			t.Fatalf("entry %s listed twice", e.ID)
		}
		seen[e.ID] = true
		if i > 0 && got[i-1].ID > e.ID {
			t.Fatalf("tied names not ordered by id")
		}
	}
	root := h.list(t, h.space.RootEntryID)
	// The root holds the inbox and the folder, folders-kinds before files.
	if len(root) != 2 || root[0].Kind != models.SpaceEntryInbox || root[1].Name != "zzz" {
		t.Fatalf("root listing = %v, %v", root[0].Name, root[1].Name)
	}
}

func TestSpaceDisableAndReenable(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	bob := h.addMember(t, "bob")

	kept := h.completedUpload(t, alice, "kept.txt")
	if _, err := h.spaces.AttachUpload(ctx, SpaceAttachUploadParams{ChannelID: h.channelID, ParentID: h.space.RootEntryID, AttachmentID: kept, UploaderID: alice}); err != nil {
		t.Fatal(err)
	}
	chat := h.completedUpload(t, alice, "chat.txt")
	chatMsg := h.send(t, alice, chat)

	if _, changed, err := h.spaces.DisableSpace(ctx, h.channelID); err != nil || !changed {
		t.Fatalf("disable: %v %v", changed, err)
	}
	// No capture while disabled.
	during := h.completedUpload(t, alice, "during.txt")
	if captured, err := h.spaces.ReserveCapture(ctx, h.channelID, models.NewID(), alice, []string{during}); err != nil || captured {
		t.Fatalf("capture while disabled = %v, %v", captured, err)
	}
	// No tree changes while disabled.
	if _, err := h.spaces.CreateFolder(ctx, h.channelID, h.space.RootEntryID, "x", h.ownerID); !errors.Is(err, ErrSpaceDisabled) {
		t.Errorf("create folder while disabled err = %v", err)
	}
	// A disabled Space authorizes no downloads; the chat message still does.
	if h.canDownload(t, kept, bob) {
		t.Error("disabled space still authorizes a kept-only file")
	}
	if !h.canDownload(t, chat, bob) {
		t.Error("disabling the space broke a live chat attachment")
	}
	// Deletions are still processed while disabled.
	h.deleteMessage(t, chatMsg)

	sp, changed, err := h.spaces.EnableSpace(ctx, h.channelID, h.ownerID)
	if err != nil || !changed {
		t.Fatalf("re-enable: %v %v", changed, err)
	}
	if sp.CaptureGeneration != h.space.CaptureGeneration+1 || sp.RootEntryID != h.space.RootEntryID {
		t.Errorf("re-enabled space = %+v", sp)
	}
	if n := len(h.list(t, h.space.InboxEntryID)); n != 0 {
		t.Errorf("inbox has %d entries; deletion while disabled was lost or the interval was imported", n)
	}
	if !h.canDownload(t, kept, bob) {
		t.Error("kept file not available after re-enable")
	}
	// Enabling again is idempotent.
	if _, changed, _ := h.spaces.EnableSpace(ctx, h.channelID, h.ownerID); changed {
		t.Error("enabling an enabled space reported a change")
	}
}

func TestSpaceAccessFollowsChannelPermissions(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	bob := h.addMember(t, "bob")
	outsider := h.addUser(t, "outsider")

	att := h.completedUpload(t, alice, "a.txt")
	if _, err := h.spaces.AttachUpload(ctx, SpaceAttachUploadParams{ChannelID: h.channelID, ParentID: h.space.RootEntryID, AttachmentID: att, UploaderID: alice}); err != nil {
		t.Fatal(err)
	}
	if h.canDownload(t, att, outsider) {
		t.Error("outsider can download")
	}
	if !h.canDownload(t, att, bob) {
		t.Fatal("member cannot download")
	}

	// Deny ReadMessageHistory to bob on the channel.
	h.exec(t, `INSERT INTO permission_overrides (id, channel_id, role_id, user_id, allow, deny)
	           VALUES ($1, $2, NULL, $3, 0, $4)`, models.NewID(), h.channelID, bob, int64(1<<21))
	if h.canDownload(t, att, bob) {
		t.Error("member denied ReadMessageHistory can download")
	}
	h.exec(t, `DELETE FROM permission_overrides WHERE user_id = $1`, bob)

	// Private channel: membership required; revocation applies immediately.
	h.exec(t, `UPDATE channels SET is_private = true WHERE id = $1`, h.channelID)
	if h.canDownload(t, att, bob) {
		t.Error("non-member can download from a private channel")
	}
	h.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`, h.channelID, bob)
	if !h.canDownload(t, att, bob) {
		t.Error("private channel member cannot download")
	}
	h.exec(t, `DELETE FROM members WHERE user_id = $1`, bob)
	if h.canDownload(t, att, bob) {
		t.Error("removed member can still download")
	}
}

func TestSpaceReleaseOnChannelDeletion(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")

	kept := h.completedUpload(t, alice, "k.txt")
	if _, err := h.spaces.AttachUpload(ctx, SpaceAttachUploadParams{ChannelID: h.channelID, ParentID: h.space.RootEntryID, AttachmentID: kept, UploaderID: alice}); err != nil {
		t.Fatal(err)
	}
	chat := h.completedUpload(t, alice, "c.txt")
	h.send(t, alice, chat)
	legacy := h.completedUpload(t, alice, "legacy.txt")
	if err := h.media.LinkAttachments(ctx, []string{legacy}, h.channelID); err != nil {
		t.Fatal(err)
	}

	if err := h.spaces.ReleaseChannel(ctx, h.channelID); err != nil {
		t.Fatal(err)
	}
	h.exec(t, `DELETE FROM channels WHERE id = $1`, h.channelID)
	for _, id := range []string{kept, chat} {
		a := h.attachment(t, id)
		if a.ChannelID == nil {
			t.Errorf("%s: tracked attachment sent down the legacy null-channel path", id)
		}
		if h.releasedAt(t, id) == nil {
			t.Errorf("%s: not released on channel deletion", id)
		}
		if h.canDownload(t, id, h.ownerID) {
			t.Errorf("%s: still downloadable after channel deletion", id)
		}
	}
	if a := h.attachment(t, legacy); a.Status != models.AttachmentStatusDeleting {
		t.Errorf("untracked attachment of a deleted channel is %q, want claimed for deletion", a.Status)
	}
}

// Cascades that bypass ReleaseChannel (server deletion) still release.
func TestSpaceReleaseOnCascade(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	kept := h.completedUpload(t, alice, "k.txt")
	if _, err := h.spaces.AttachUpload(ctx, SpaceAttachUploadParams{ChannelID: h.channelID, ParentID: h.space.RootEntryID, AttachmentID: kept, UploaderID: alice}); err != nil {
		t.Fatal(err)
	}
	chat := h.completedUpload(t, alice, "c.txt")
	h.send(t, alice, chat)

	h.exec(t, `DELETE FROM servers WHERE id = $1`, h.serverID)
	for _, id := range []string{kept, chat} {
		if h.releasedAt(t, id) == nil {
			t.Errorf("%s: not released by cascading server deletion", id)
		}
	}
	// Deleting the uploader cascades to the attachment rows themselves;
	// the release trigger must not get in the way.
	h.exec(t, `DELETE FROM users WHERE id = $1`, alice)
}

func TestSpaceRemovingKeptFileKeepsChatCopy(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	bob := h.addMember(t, "bob")
	att := h.completedUpload(t, alice, "a.txt")
	h.send(t, alice, att)
	e := h.list(t, h.space.InboxEntryID)[0]
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: e.ID, NewParentID: h.space.RootEntryID}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.spaces.RemoveEntry(ctx, h.channelID, e.ID, 0); err != nil {
		t.Fatal(err)
	}
	if h.releasedAt(t, att) != nil {
		t.Error("attachment released while its chat message still exists")
	}
	if !h.canDownload(t, att, bob) {
		t.Error("chat copy no longer downloadable after removing the kept file")
	}
	if got, _ := h.spaces.ResolveEntries(ctx, h.channelID, []string{e.ID}); len(got) != 0 {
		t.Error("removed entry still resolves")
	}
}

func TestSpaceUnsettledListing(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	att := h.completedUpload(t, alice, "a.txt")
	msg := models.NewID()
	if _, err := h.spaces.ReserveCapture(ctx, h.channelID, msg, alice, []string{att}); err != nil {
		t.Fatal(err)
	}
	got, err := h.spaces.ListUnsettled(ctx, time.Now().Add(time.Minute), 10)
	if err != nil || len(got) != 1 || got[0].MessageID != msg || got[0].State != models.SpaceRefPending {
		t.Fatalf("unsettled = %+v, %v", got, err)
	}
	if age, err := h.spaces.OldestUnsettledAge(ctx); err != nil || age <= 0 {
		t.Errorf("oldest unsettled age = %v, %v", age, err)
	}
}

// Two transactions removing the last two references to a file at once (the
// source message's ref and its kept entry) must still release it. Each one's
// check sees the other's delete as uncommitted; without locking the
// attachment first, neither stamps the release and the bytes leak forever.
func TestSpaceConcurrentLastReferenceRemovalReleases(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")
	att := h.completedUpload(t, alice, "a.txt")
	msg := h.send(t, alice, att)
	e := h.list(t, h.space.InboxEntryID)[0]
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: e.ID, NewParentID: h.space.RootEntryID}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.spaces.BeginSourceDeletion(ctx, h.channelID, msg); err != nil {
		t.Fatal(err)
	}

	tx1, err := h.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx1.Rollback(ctx) }()
	if _, err := tx1.Exec(ctx, `DELETE FROM space_message_refs WHERE attachment_id = $1`, att); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		tx2, err := h.pool.Begin(ctx)
		if err != nil {
			done <- err
			return
		}
		if _, err := tx2.Exec(ctx, `DELETE FROM space_entries WHERE attachment_id = $1`, att); err != nil {
			_ = tx2.Rollback(ctx)
			done <- err
			return
		}
		done <- tx2.Commit(ctx)
	}()
	// Let the second deletion reach its trigger while the first is open.
	time.Sleep(300 * time.Millisecond)
	if err := tx1.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if h.releasedAt(t, att) == nil {
		t.Fatal("file with no references left was never released")
	}
}

// A failed send must not revive a file someone else still holds: a kept
// Space file, or an attachment an earlier message already linked.
func TestResetAttachmentToPendingSparesHeldFiles(t *testing.T) {
	h := newSpaceHarness(t)
	ctx := context.Background()
	alice := h.addMember(t, "alice")

	kept := h.completedUpload(t, alice, "kept.txt")
	h.send(t, alice, kept)
	e := h.list(t, h.space.InboxEntryID)[0]
	if _, err := h.spaces.MoveEntry(ctx, SpaceMoveParams{ChannelID: h.channelID, EntryID: e.ID, NewParentID: h.space.RootEntryID}); err != nil {
		t.Fatal(err)
	}

	linked := h.completedUpload(t, alice, "linked.txt")
	if err := h.media.LinkAttachments(ctx, []string{linked}, h.channelID); err != nil {
		t.Fatal(err)
	}

	fresh := h.completedUpload(t, alice, "fresh.txt")

	for _, id := range []string{kept, linked, fresh} {
		if err := h.media.ResetAttachmentToPending(ctx, id); err != nil {
			t.Fatal(err)
		}
	}
	if s := h.attachment(t, kept).Status; s != models.AttachmentStatusCompleted {
		t.Errorf("kept Space file reset to %q", s)
	}
	if s := h.attachment(t, linked).Status; s != models.AttachmentStatusCompleted {
		t.Errorf("linked attachment reset to %q", s)
	}
	if s := h.attachment(t, fresh).Status; s != models.AttachmentStatusPending {
		t.Errorf("fresh failed upload not reset (status %q)", s)
	}
}
