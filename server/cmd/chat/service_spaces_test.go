package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// callLog records the order of cross-database steps.
type callLog struct {
	mu    sync.Mutex
	calls []string
}

func (l *callLog) add(c string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.calls = append(l.calls, c)
}

func (l *callLog) snapshot() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.calls...)
}

// recordingSpaceStore is an in-memory SpaceStorer that records capture and
// deletion steps; tree operations return a canned mutation. The
// transactional rules themselves are covered against real Postgres in
// internal/store.
type recordingSpaceStore struct {
	log     *callLog
	enabled bool
	tracked map[string]bool // messageID -> captured
}

func (r *recordingSpaceStore) mutation() *store.SpaceMutation {
	return &store.SpaceMutation{Entry: &models.SpaceEntry{ID: "e1", Kind: models.SpaceEntryFolder, Name: "x"}, Revision: 2}
}

func (r *recordingSpaceStore) EnableSpace(_ context.Context, ch, _ string) (*models.ChannelSpace, bool, error) {
	r.log.add("enable")
	r.enabled = true
	return &models.ChannelSpace{ChannelID: ch, Enabled: true, RootEntryID: "root", InboxEntryID: "inbox"}, true, nil
}
func (r *recordingSpaceStore) DisableSpace(_ context.Context, ch string) (*models.ChannelSpace, bool, error) {
	r.enabled = false
	return &models.ChannelSpace{ChannelID: ch}, true, nil
}
func (r *recordingSpaceStore) GetSpace(_ context.Context, ch string) (*models.ChannelSpace, error) {
	return &models.ChannelSpace{ChannelID: ch, Enabled: r.enabled, RootEntryID: "root", InboxEntryID: "inbox"}, nil
}
func (r *recordingSpaceStore) GetEntry(context.Context, string, string) (*models.SpaceEntry, error) {
	return nil, store.ErrSpaceEntryNotFound
}
func (r *recordingSpaceStore) ListFolder(context.Context, string, string, string, int) (*models.SpaceEntry, []*models.SpaceEntry, string, error) {
	return &models.SpaceEntry{ID: "root", Kind: models.SpaceEntryRoot}, nil, "", nil
}
func (r *recordingSpaceStore) GetAncestors(context.Context, string, string) ([]*models.SpaceEntry, error) {
	return []*models.SpaceEntry{{ID: "root", Kind: models.SpaceEntryRoot}}, nil
}
func (r *recordingSpaceStore) ResolveEntries(context.Context, string, []string) (map[string]*models.SpaceEntry, error) {
	return map[string]*models.SpaceEntry{
		"kept":  {ID: "kept", Kind: models.SpaceEntryFile, Retention: models.SpaceRetentionKept},
		"inbox": {ID: "inbox", Kind: models.SpaceEntryFile, Retention: models.SpaceRetentionInbox},
	}, nil
}
func (r *recordingSpaceStore) CreateFolder(context.Context, string, string, string, string) (*store.SpaceMutation, error) {
	r.log.add("create-folder")
	return r.mutation(), nil
}
func (r *recordingSpaceStore) AttachUpload(context.Context, store.SpaceAttachUploadParams) (*store.SpaceMutation, error) {
	r.log.add("attach")
	return r.mutation(), nil
}
func (r *recordingSpaceStore) MoveEntry(context.Context, store.SpaceMoveParams) (*store.SpaceMutation, error) {
	r.log.add("move")
	return nil, &store.SpaceStaleError{Current: &models.SpaceEntry{ID: "e1", ParentID: "elsewhere", Version: 7}}
}
func (r *recordingSpaceStore) RenameEntry(context.Context, string, string, int64, string) (*store.SpaceMutation, error) {
	r.log.add("rename")
	return r.mutation(), nil
}
func (r *recordingSpaceStore) RemoveEntry(context.Context, string, string, int64) (*store.SpaceMutation, error) {
	r.log.add("remove")
	return r.mutation(), nil
}
func (r *recordingSpaceStore) ReserveCapture(_ context.Context, _, msgID, _ string, _ []string) (bool, error) {
	if !r.enabled {
		return false, nil
	}
	r.log.add("reserve")
	r.tracked[msgID] = true
	return true, nil
}
func (r *recordingSpaceStore) FinalizeCapture(context.Context, string, string) (*store.SpaceMutation, error) {
	r.log.add("finalize")
	return &store.SpaceMutation{Revision: 3, AffectedFolderIDs: []string{"inbox"}}, nil
}
func (r *recordingSpaceStore) AbandonCapture(context.Context, string, string) error {
	r.log.add("abandon")
	return nil
}
func (r *recordingSpaceStore) BeginSourceDeletion(_ context.Context, _, msgID string) (bool, *store.SpaceMutation, error) {
	r.log.add("begin-delete")
	return r.tracked[msgID], nil, nil
}
func (r *recordingSpaceStore) CompleteSourceDeletion(context.Context, string, string) error {
	r.log.add("complete-delete")
	return nil
}
func (r *recordingSpaceStore) ListUnsettled(context.Context, time.Time, int) ([]models.SpaceUnsettledMessage, error) {
	return nil, nil
}
func (r *recordingSpaceStore) TouchUnsettled(context.Context, string, string) error { return nil }
func (r *recordingSpaceStore) OldestUnsettledAge(context.Context) (time.Duration, error) {
	return 0, nil
}
func (r *recordingSpaceStore) ReleaseChannel(context.Context, string) error {
	r.log.add("release")
	return nil
}

// recordingMessageStore wraps the mock message store to log Scylla writes
// and optionally fail inserts.
type recordingMessageStore struct {
	*mockMessageStore
	log        *callLog
	failInsert bool
	readErr    error // returned by GetMessage when set
}

func (m *recordingMessageStore) GetMessage(ctx context.Context, ch, id string) (*models.Message, error) {
	if m.readErr != nil {
		return nil, m.readErr
	}
	return m.mockMessageStore.GetMessage(ctx, ch, id)
}

func (m *recordingMessageStore) InsertMessage(ctx context.Context, msg *models.Message) error {
	m.log.add("scylla-insert")
	if m.failInsert {
		return errors.New("scylla down")
	}
	return m.mockMessageStore.InsertMessage(ctx, msg)
}

func (m *recordingMessageStore) DeleteMessage(ctx context.Context, ch, id string) error {
	m.log.add("scylla-delete")
	return m.mockMessageStore.DeleteMessage(ctx, ch, id)
}

type spaceTestEnv struct {
	client    mezav1connect.ChatServiceClient
	chatStore *mockChatStore
	messages  *recordingMessageStore
	media     *mockMediaStore
	spaces    *recordingSpaceStore
	log       *callLog
	ownerID   string
	memberID  string
	channelID string
}

func setupSpaceTestServer(t *testing.T) *spaceTestEnv {
	t.Helper()
	log := &callLog{}
	roleStore := newMockRoleStore()
	chatStore := newMockChatStore(roleStore)
	env := &spaceTestEnv{
		chatStore: chatStore,
		messages:  &recordingMessageStore{mockMessageStore: newMockMessageStore(), log: log},
		media:     newMockMediaStore(),
		spaces:    &recordingSpaceStore{log: log, tracked: map[string]bool{}},
		log:       log,
		ownerID:   models.NewID(),
		memberID:  models.NewID(),
	}
	svc := newTestChatService(chatServiceConfig{
		ChatStore:               chatStore,
		MessageStore:            env.messages,
		InviteStore:             newMockInviteStore(),
		RoleStore:               roleStore,
		BanStore:                newMockBanStore(),
		PinStore:                newMockPinStore(),
		EmojiStore:              &mockEmojiStore{},
		MediaStore:              env.media,
		PermissionOverrideStore: &mockPermissionOverrideStore{},
		SpaceStore:              env.spaces,
		NC:                      testutil.StartTestNATS(t),
		PermCache:               permissions.NewCache(nil),
	})
	interceptor := connect.WithInterceptors(auth.NewConnectInterceptor(testutil.TestEd25519Keys.PublicKey))
	mux := http.NewServeMux()
	path, handler := mezav1connect.NewChatServiceHandler(svc, interceptor)
	mux.Handle(path, handler)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	env.client = mezav1connect.NewChatServiceClient(http.DefaultClient, srv.URL)

	ctx := context.Background()
	resp, err := env.client.CreateServer(ctx, testutil.AuthedRequest(t, env.ownerID, &v1.CreateServerRequest{Name: "S"}))
	if err != nil {
		t.Fatalf("CreateServer: %v", err)
	}
	serverID := resp.Msg.Server.Id
	channels, err := chatStore.ListChannels(ctx, serverID, "")
	if err != nil || len(channels) == 0 {
		t.Fatalf("ListChannels: %v", err)
	}
	env.channelID = channels[0].ID
	if err := chatStore.AddMember(ctx, env.memberID, serverID); err != nil {
		t.Fatalf("AddMember: %v", err)
	}
	return env
}

func (e *spaceTestEnv) upload(t *testing.T, uploaderID string) string {
	t.Helper()
	id := models.NewID()
	now := time.Now()
	e.media.mu.Lock()
	e.media.attachments[id] = &models.Attachment{
		ID: id, UploaderID: uploaderID, UploadPurpose: "chat_attachment",
		Status: models.AttachmentStatusCompleted, Filename: "f.bin", CompletedAt: &now,
	}
	e.media.mu.Unlock()
	return id
}

func (e *spaceTestEnv) send(t *testing.T, userID string, attachmentIDs ...string) (string, error) {
	t.Helper()
	resp, err := e.client.SendMessage(context.Background(), testutil.AuthedRequest(t, userID, &v1.SendMessageRequest{
		ChannelId: e.channelID, EncryptedContent: []byte("ct"), AttachmentIds: attachmentIDs,
	}))
	if err != nil {
		return "", err
	}
	return resp.Msg.MessageId, nil
}

func equalCalls(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

func TestSpaceSendCaptureOrder(t *testing.T) {
	env := setupSpaceTestServer(t)
	env.spaces.enabled = true
	if _, err := env.send(t, env.memberID, env.upload(t, env.memberID)); err != nil {
		t.Fatalf("send: %v", err)
	}
	want := []string{"reserve", "scylla-insert", "finalize"}
	if got := env.log.snapshot(); !equalCalls(got, want) {
		t.Fatalf("calls = %v, want %v", got, want)
	}
}

func TestSpaceSendWithoutSpaceUnchanged(t *testing.T) {
	env := setupSpaceTestServer(t)
	if _, err := env.send(t, env.memberID, env.upload(t, env.memberID)); err != nil {
		t.Fatalf("send: %v", err)
	}
	if got := env.log.snapshot(); !equalCalls(got, []string{"scylla-insert"}) {
		t.Fatalf("calls = %v; a channel without a Space must send exactly as before", got)
	}
}

func TestSpaceSendFailureAbandonsCapture(t *testing.T) {
	env := setupSpaceTestServer(t)
	env.spaces.enabled = true
	env.messages.failInsert = true
	if _, err := env.send(t, env.memberID, env.upload(t, env.memberID)); err == nil {
		t.Fatal("send succeeded with Scylla down")
	}
	want := []string{"reserve", "scylla-insert", "abandon"}
	if got := env.log.snapshot(); !equalCalls(got, want) {
		t.Fatalf("calls = %v, want %v", got, want)
	}
}

func TestSpaceDeleteOrder(t *testing.T) {
	env := setupSpaceTestServer(t)
	env.spaces.enabled = true
	msgID, err := env.send(t, env.memberID, env.upload(t, env.memberID))
	if err != nil {
		t.Fatal(err)
	}
	// A moderator deletion is handled the same way; the owner deletes here.
	if _, err := env.client.DeleteMessage(context.Background(), testutil.AuthedRequest(t, env.ownerID, &v1.DeleteMessageRequest{
		ChannelId: env.channelID, MessageId: msgID,
	})); err != nil {
		t.Fatalf("delete: %v", err)
	}
	want := []string{"reserve", "scylla-insert", "finalize", "begin-delete", "scylla-delete", "complete-delete"}
	if got := env.log.snapshot(); !equalCalls(got, want) {
		t.Fatalf("calls = %v, want %v", got, want)
	}
}

func TestSpaceRejectsTrackedAttachmentFromAnotherChannel(t *testing.T) {
	env := setupSpaceTestServer(t)
	id := env.upload(t, env.memberID)
	other := "other-channel"
	env.media.attachments[id].SpaceTracked = true
	env.media.attachments[id].ChannelID = &other
	_, err := env.send(t, env.memberID, id)
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("err = %v, want InvalidArgument", err)
	}
}

func TestSpaceCapabilitiesAndGates(t *testing.T) {
	env := setupSpaceTestServer(t)
	ctx := context.Background()

	// A member cannot enable a Space.
	_, err := env.client.EnableSpace(ctx, testutil.AuthedRequest(t, env.memberID, &v1.EnableSpaceRequest{ChannelId: env.channelID}))
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("member enable err = %v", err)
	}
	if _, err := env.client.EnableSpace(ctx, testutil.AuthedRequest(t, env.ownerID, &v1.EnableSpaceRequest{ChannelId: env.channelID})); err != nil {
		t.Fatalf("owner enable: %v", err)
	}

	got, err := env.client.GetSpace(ctx, testutil.AuthedRequest(t, env.memberID, &v1.GetSpaceRequest{ChannelId: env.channelID}))
	if err != nil {
		t.Fatal(err)
	}
	c := got.Msg.Capabilities
	if !c.CanView || !c.CanUpload || c.CanManage || c.CanEnable || got.Msg.Space == nil {
		t.Errorf("member capabilities = %+v, space = %v", c, got.Msg.Space)
	}
	got, _ = env.client.GetSpace(ctx, testutil.AuthedRequest(t, env.ownerID, &v1.GetSpaceRequest{ChannelId: env.channelID}))
	if c := got.Msg.Capabilities; !c.CanManage || !c.CanEnable {
		t.Errorf("owner capabilities = %+v", c)
	}

	// A contributor can upload but not curate; the store is never reached.
	before := len(env.log.snapshot())
	_, err = env.client.CreateSpaceFolder(ctx, testutil.AuthedRequest(t, env.memberID, &v1.CreateSpaceFolderRequest{ChannelId: env.channelID, ParentId: "root", Name: "x"}))
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Errorf("member create folder err = %v", err)
	}
	_, err = env.client.MoveSpaceEntry(ctx, testutil.AuthedRequest(t, env.memberID, &v1.MoveSpaceEntryRequest{ChannelId: env.channelID, EntryId: "e1", NewParentId: "root"}))
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Errorf("member file err = %v", err)
	}
	if n := len(env.log.snapshot()); n != before {
		t.Errorf("denied calls reached the store: %v", env.log.snapshot()[before:])
	}
	if _, err := env.client.AttachSpaceUpload(ctx, testutil.AuthedRequest(t, env.memberID, &v1.AttachSpaceUploadRequest{ChannelId: env.channelID, ParentId: "root", AttachmentId: "a"})); err != nil {
		t.Errorf("member upload: %v", err)
	}

	// An outsider sees nothing.
	_, err = env.client.ListSpaceFolder(ctx, testutil.AuthedRequest(t, models.NewID(), &v1.ListSpaceFolderRequest{ChannelId: env.channelID}))
	if connect.CodeOf(err) != connect.CodeNotFound {
		t.Errorf("outsider list err = %v, want NotFound", err)
	}

	// Stale versions come back typed, with where the entry went.
	_, err = env.client.MoveSpaceEntry(ctx, testutil.AuthedRequest(t, env.ownerID, &v1.MoveSpaceEntryRequest{ChannelId: env.channelID, EntryId: "e1", NewParentId: "root", ExpectedVersion: 3}))
	var cerr *connect.Error
	if !errors.As(err, &cerr) || cerr.Code() != connect.CodeAborted {
		t.Fatalf("stale move err = %v", err)
	}
	found := false
	for _, d := range cerr.Details() {
		msg, dErr := d.Value()
		if se, ok := msg.(*v1.SpaceError); dErr == nil && ok {
			found = se.Reason == v1.SpaceErrorReason_SPACE_ERROR_REASON_STALE_VERSION && se.Current.GetParentId() == "elsewhere"
		}
	}
	if !found {
		t.Error("stale error lacks a SpaceError detail with the current entry")
	}

	// Inbox items never resolve as share references.
	res, err := env.client.ResolveSpaceEntries(ctx, testutil.AuthedRequest(t, env.memberID, &v1.ResolveSpaceEntriesRequest{ChannelId: env.channelID, EntryIds: []string{"kept", "inbox", "gone"}}))
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Msg.Entries) != 1 || res.Msg.Entries[0].Id != "kept" {
		t.Errorf("resolved = %v, want only the kept file", res.Msg.Entries)
	}

	// Disabled: hidden from readers, references unavailable.
	if _, err := env.client.DisableSpace(ctx, testutil.AuthedRequest(t, env.ownerID, &v1.DisableSpaceRequest{ChannelId: env.channelID})); err != nil {
		t.Fatal(err)
	}
	got, _ = env.client.GetSpace(ctx, testutil.AuthedRequest(t, env.memberID, &v1.GetSpaceRequest{ChannelId: env.channelID}))
	if got.Msg.Space != nil {
		t.Errorf("reader sees a disabled space: %v", got.Msg.Space)
	}
	res, _ = env.client.ResolveSpaceEntries(ctx, testutil.AuthedRequest(t, env.memberID, &v1.ResolveSpaceEntriesRequest{ChannelId: env.channelID, EntryIds: []string{"kept"}}))
	if len(res.Msg.Entries) != 0 {
		t.Error("disabled space still resolves references")
	}
}

func TestSpaceReconcilerResumesInterruptedWork(t *testing.T) {
	ctx := context.Background()
	log := &callLog{}
	msgs := &recordingMessageStore{mockMessageStore: newMockMessageStore(), log: log}
	spaces := &recordingSpaceStore{log: log, tracked: map[string]bool{"committed": true}}
	svc := newTestChatService(chatServiceConfig{MessageStore: msgs, MediaStore: newMockMediaStore(), SpaceStore: spaces})
	_ = msgs.mockMessageStore.InsertMessage(ctx, &models.Message{ChannelID: "c", MessageID: "committed", AttachmentIDs: []string{"a"}})
	_ = msgs.mockMessageStore.InsertMessage(ctx, &models.Message{ChannelID: "c", MessageID: "half-deleted", AttachmentIDs: []string{"b"}})

	cases := []struct {
		u    models.SpaceUnsettledMessage
		want []string
	}{
		// Crash after the Scylla insert, before finalize.
		{models.SpaceUnsettledMessage{ChannelID: "c", MessageID: "committed", State: models.SpaceRefPending}, []string{"finalize"}},
		// Crash before the Scylla insert.
		{models.SpaceUnsettledMessage{ChannelID: "c", MessageID: "never-written", State: models.SpaceRefPending}, []string{"abandon"}},
		// Crash after marking deleting, before the Scylla delete.
		{models.SpaceUnsettledMessage{ChannelID: "c", MessageID: "half-deleted", State: models.SpaceRefDeleting}, []string{"begin-delete", "scylla-delete", "complete-delete"}},
		// Crash after the Scylla delete: no second (ghost-creating) delete.
		{models.SpaceUnsettledMessage{ChannelID: "c", MessageID: "half-deleted", State: models.SpaceRefDeleting}, []string{"begin-delete", "complete-delete"}},
	}
	for i, tc := range cases {
		log.mu.Lock()
		log.calls = nil
		log.mu.Unlock()
		if err := svc.reconcileSpaceMessage(ctx, tc.u); err != nil {
			t.Fatalf("case %d: %v", i, err)
		}
		if got := log.snapshot(); !equalCalls(got, tc.want) {
			t.Errorf("case %d: calls = %v, want %v", i, got, tc.want)
		}
	}
}

// A Scylla read error is not proof the message is missing: the reconciler
// must retry, never abandon (abandoning would release a live file's bytes).
func TestSpaceReconcilerDoesNotAbandonOnReadError(t *testing.T) {
	ctx := context.Background()
	log := &callLog{}
	msgs := &recordingMessageStore{mockMessageStore: newMockMessageStore(), log: log, readErr: errors.New("query message: gocql: no hosts available")}
	spaces := &recordingSpaceStore{log: log, tracked: map[string]bool{}}
	svc := newTestChatService(chatServiceConfig{MessageStore: msgs, MediaStore: newMockMediaStore(), SpaceStore: spaces})
	_ = msgs.mockMessageStore.InsertMessage(ctx, &models.Message{ChannelID: "c", MessageID: "live", AttachmentIDs: []string{"a"}})

	for _, state := range []string{models.SpaceRefPending, models.SpaceRefDeleting} {
		log.mu.Lock()
		log.calls = nil
		log.mu.Unlock()
		err := svc.reconcileSpaceMessage(ctx, models.SpaceUnsettledMessage{ChannelID: "c", MessageID: "live", State: state})
		if err == nil {
			t.Errorf("%s: want an error so the row is retried", state)
		}
		if got := log.snapshot(); len(got) != 0 {
			t.Errorf("%s: calls = %v, want none", state, got)
		}
	}
}
