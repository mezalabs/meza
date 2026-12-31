package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// mockAuditStore keeps entries in memory. failNext makes that many writes
// fail first; failAll makes every write fail.
type mockAuditStore struct {
	mu       sync.Mutex
	entries  []*models.AuditLogEntry
	writes   int
	failNext int
	failAll  bool
}

func (m *mockAuditStore) CreateEntry(_ context.Context, e *models.AuditLogEntry) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.writes++
	if m.failAll || m.failNext > 0 {
		m.failNext--
		return errors.New("database unavailable")
	}
	for _, have := range m.entries {
		if have.ID == e.ID {
			return nil // ON CONFLICT DO NOTHING
		}
	}
	m.entries = append(m.entries, e)
	return nil
}

func (m *mockAuditStore) ListEntries(_ context.Context, serverID string, f store.AuditLogFilter, limit int) ([]*models.AuditLogEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []*models.AuditLogEntry
	for _, e := range m.entries {
		if e.ServerID != serverID ||
			f.Before != "" && e.ID >= f.Before ||
			f.Action != "" && e.Action != f.Action ||
			f.ActorID != "" && e.ActorID != f.ActorID {
			continue
		}
		out = append(out, e)
	}
	slices.SortFunc(out, func(a, b *models.AuditLogEntry) int { return strings.Compare(b.ID, a.ID) })
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *mockAuditStore) DeleteEntriesBefore(context.Context, time.Time, int) (int64, error) {
	return 0, nil
}

func (m *mockAuditStore) snapshot() []*models.AuditLogEntry {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.entries)
}

func (m *mockAuditStore) writeCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.writes
}

// auditFixture is a server with an owner, a moderator (every moderation
// permission, at position 10) and a member (position 5), served over Connect.
type auditFixture struct {
	client    mezav1connect.ChatServiceClient
	svc       *chatService
	audit     *mockAuditStore
	chat      *mockChatStore
	roles     *mockRoleStore
	messages  *mockMessageStore
	invites   *mockInviteStore
	sounds    *idorMockSoundboardStore
	hooks     *mockWebhookStore
	serverID  string
	channelID string
	ownerID   string
	modID     string
	memberID  string
	modRoleID string
	lowRoleID string
	webhookID string
}

func newAuditFixture(t *testing.T) *auditFixture {
	t.Helper()
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { rdb.Close() })

	f := &auditFixture{
		audit:    &mockAuditStore{},
		roles:    newMockRoleStore(),
		messages: newMockMessageStore(),
		invites:  newMockInviteStore(),
		sounds:   newIDORMockSoundboardStore(),
		hooks:    &mockWebhookStore{webhooks: map[string]*models.Webhook{}},
		ownerID:  models.NewID(),
		modID:    models.NewID(),
		memberID: models.NewID(),
	}
	f.chat = newMockChatStore(f.roles)
	f.svc = newTestChatService(chatServiceConfig{
		ChatStore:               f.chat,
		MessageStore:            f.messages,
		InviteStore:             f.invites,
		RoleStore:               f.roles,
		BanStore:                newMockBanStore(),
		PinStore:                newMockPinStore(),
		EmojiStore:              &mockEmojiStore{},
		SoundboardStore:         f.sounds,
		MediaStore:              newMockMediaStore(),
		ChannelGroupStore:       noChannelGroups{},
		PermissionOverrideStore: &mockPermissionOverrideStore{},
		WebhookStore:            f.hooks,
		AuditStore:              f.audit,
		NC:                      testutil.StartTestNATS(t),
		RDB:                     rdb,
		PermCache:               permissions.NewCache(nil),
	})
	f.svc.auditRetryDelays = []time.Duration{time.Millisecond, time.Millisecond}

	ctx := context.Background()
	srv, err := f.chat.CreateServer(ctx, "Test", f.ownerID, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	f.serverID = srv.ID
	for _, ch := range f.chat.channels {
		if ch.ServerID == srv.ID {
			f.channelID = ch.ID
		}
	}
	f.chat.AddMember(ctx, f.modID, f.serverID)
	f.chat.AddMember(ctx, f.memberID, f.serverID)
	f.modRoleID, f.lowRoleID = models.NewID(), models.NewID()
	f.roles.CreateRole(ctx, &models.Role{
		ID: f.modRoleID, ServerID: f.serverID, Name: "Moderator", Position: 10,
		Permissions: permissions.KickMembers | permissions.BanMembers | permissions.TimeoutMembers |
			permissions.ManageRoles | permissions.ManageMessages | permissions.ViewAuditLog,
	})
	f.roles.CreateRole(ctx, &models.Role{ID: f.lowRoleID, ServerID: f.serverID, Name: "Member", Position: 5})
	f.roles.assignRoles(f.serverID, f.modID, []string{f.modRoleID})
	f.roles.assignRoles(f.serverID, f.memberID, []string{f.lowRoleID})

	f.webhookID = models.NewID()
	_, hash, _ := store.GenerateWebhookToken()
	f.hooks.add(&models.Webhook{ID: f.webhookID, ChannelID: f.channelID, ServerID: f.serverID, Name: "CI", TokenHash: hash, Source: models.WebhookSourceGeneric})

	interceptor := connect.WithInterceptors(auth.NewConnectInterceptor(testutil.TestEd25519Keys.PublicKey))
	mux := http.NewServeMux()
	path, handler := mezav1connect.NewChatServiceHandler(f.svc, interceptor)
	mux.Handle(path, handler)
	hs := httptest.NewServer(mux)
	t.Cleanup(hs.Close)
	f.client = mezav1connect.NewChatServiceClient(http.DefaultClient, hs.URL)
	return f
}

func as[T any](t *testing.T, userID string, msg *T) *connect.Request[T] {
	return testutil.AuthedRequest(t, userID, msg)
}

// secret stands for message content: no entry may hold it.
const secret = "SECRET-MESSAGE-CONTENT"

// Each moderation action writes exactly one entry, naming who did what to
// whom, and none holds message content.
func TestAuditEachActionWritesOneEntry(t *testing.T) {
	ctx := context.Background()
	type check struct {
		action     string
		actor      func(f *auditFixture) string
		targetType string
		targetID   func(f *auditFixture) string
		metaHas    []string // substrings the metadata must contain
	}
	owner := func(f *auditFixture) string { return f.ownerID }
	mod := func(f *auditFixture) string { return f.modID }
	member := func(f *auditFixture) string { return f.memberID }
	server := func(f *auditFixture) string { return f.serverID }
	channel := func(f *auditFixture) string { return f.channelID }
	cases := []struct {
		name string
		do   func(t *testing.T, f *auditFixture) error
		want check
	}{
		{"kick", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.KickMember(ctx, as(t, f.modID, &v1.KickMemberRequest{ServerId: f.serverID, UserId: f.memberID}))
			return err
		}, check{auditMemberKick, mod, auditTargetUser, member, nil}},
		{"ban with reason", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.BanMember(ctx, as(t, f.modID, &v1.BanMemberRequest{ServerId: f.serverID, UserId: f.memberID, Reason: ptr("spam")}))
			return err
		}, check{auditMemberBan, mod, auditTargetUser, member, []string{`"reason":"spam"`}}},
		{"unban", func(t *testing.T, f *auditFixture) error {
			if _, err := f.svc.banStore.CreateBan(ctx, &models.Ban{ServerID: f.serverID, UserID: f.memberID}); err != nil {
				return err
			}
			_, err := f.client.UnbanMember(ctx, as(t, f.modID, &v1.UnbanMemberRequest{ServerId: f.serverID, UserId: f.memberID}))
			return err
		}, check{auditMemberUnban, mod, auditTargetUser, member, nil}},
		{"timeout", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.TimeoutMember(ctx, as(t, f.modID, &v1.TimeoutMemberRequest{ServerId: f.serverID, UserId: f.memberID, TimedOutUntil: timestamppb.New(time.Now().Add(time.Hour))}))
			return err
		}, check{auditMemberTimeout, mod, auditTargetUser, member, []string{`"until"`}}},
		{"remove timeout", func(t *testing.T, f *auditFixture) error {
			until := time.Now().Add(time.Hour)
			f.chat.SetMemberTimeout(ctx, f.serverID, f.memberID, &until)
			_, err := f.client.RemoveTimeout(ctx, as(t, f.modID, &v1.RemoveTimeoutRequest{ServerId: f.serverID, UserId: f.memberID}))
			return err
		}, check{auditMemberTimeoutRemove, mod, auditTargetUser, member, nil}},
		{"nickname of another", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.UpdateMember(ctx, as(t, f.ownerID, &v1.UpdateMemberRequest{ServerId: f.serverID, UserId: f.memberID, Nickname: ptr("Bobby")}))
			return err
		}, check{auditMemberUpdate, owner, auditTargetUser, member, []string{`"key":"nickname"`, `"new":"Bobby"`}}},
		{"member roles", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.SetMemberRoles(ctx, as(t, f.ownerID, &v1.SetMemberRolesRequest{ServerId: f.serverID, UserId: f.memberID, RoleIds: []string{f.lowRoleID, f.modRoleID}}))
			return err
		}, check{auditMemberRolesUpdate, owner, auditTargetUser, member, []string{`"added":[{"id":"`, `"name":"Moderator"`}}},
		{"create role", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.CreateRole(ctx, as(t, f.ownerID, &v1.CreateRoleRequest{ServerId: f.serverID, Name: "Helpers"}))
			return err
		}, check{auditRoleCreate, owner, auditTargetRole, nil, []string{`"target_name":"Helpers"`}}},
		{"update role", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.UpdateRole(ctx, as(t, f.modID, &v1.UpdateRoleRequest{RoleId: f.lowRoleID, Name: ptr("Regulars"), Permissions: ptr(permissions.KickMembers)}))
			return err
		}, check{auditRoleUpdate, mod, auditTargetRole, func(f *auditFixture) string { return f.lowRoleID }, []string{`"old":"Member","new":"Regulars"`, `"key":"permissions"`}}},
		{"delete role", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.DeleteRole(ctx, as(t, f.modID, &v1.DeleteRoleRequest{RoleId: f.lowRoleID}))
			return err
		}, check{auditRoleDelete, mod, auditTargetRole, func(f *auditFixture) string { return f.lowRoleID }, []string{`"target_name":"Member"`}}},
		{"create channel", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.CreateChannel(ctx, as(t, f.ownerID, &v1.CreateChannelRequest{ServerId: f.serverID, Name: "rules", Type: v1.ChannelType_CHANNEL_TYPE_TEXT}))
			return err
		}, check{auditChannelCreate, owner, auditTargetChannel, nil, []string{`"target_name":"rules"`}}},
		{"update channel", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.UpdateChannel(ctx, as(t, f.ownerID, &v1.UpdateChannelRequest{ChannelId: f.channelID, Name: ptr("lobby")}))
			return err
		}, check{auditChannelUpdate, owner, auditTargetChannel, channel, []string{`"old":"general","new":"lobby"`}}},
		{"delete channel", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.DeleteChannel(ctx, as(t, f.ownerID, &v1.DeleteChannelRequest{ChannelId: f.channelID}))
			return err
		}, check{auditChannelDelete, owner, auditTargetChannel, channel, []string{`"target_name":"general"`}}},
		{"permission override", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.SetPermissionOverride(ctx, as(t, f.ownerID, &v1.SetPermissionOverrideRequest{TargetId: f.channelID, RoleId: f.serverID, Deny: permissions.SendMessages}))
			return err
		}, check{auditOverrideUpdate, owner, auditTargetChannel, channel, []string{`"role_id":"`, `"key":"deny"`}}},
		{"move channel to a category", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.MoveChannel(ctx, as(t, f.ownerID, &v1.MoveChannelRequest{ChannelId: f.channelID, ChannelGroupId: "group1"}))
			return err
		}, check{auditChannelUpdate, owner, auditTargetChannel, channel, []string{`"key":"category_id","old":"","new":"group1"`}}},
		{"server settings", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.UpdateServer(ctx, as(t, f.ownerID, &v1.UpdateServerRequest{ServerId: f.serverID, Name: ptr("Renamed")}))
			return err
		}, check{auditServerUpdate, owner, auditTargetServer, server, []string{`"old":"Test","new":"Renamed"`}}},
		{"create invite", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.CreateInvite(ctx, as(t, f.ownerID, &v1.CreateInviteRequest{ServerId: f.serverID, MaxUses: 5}))
			return err
		}, check{auditInviteCreate, owner, auditTargetInvite, nil, []string{`"max_uses":5`}}},
		{"revoke invite", func(t *testing.T, f *auditFixture) error {
			inv, err := f.invites.CreateInvite(ctx, f.serverID, f.modID, 0, nil, []byte(secret), nil)
			if err != nil {
				return err
			}
			_, err = f.client.RevokeInvite(ctx, as(t, f.ownerID, &v1.RevokeInviteRequest{Code: inv.Code}))
			return err
		}, check{auditInviteDelete, owner, auditTargetInvite, nil, nil}},
		{"moderator deletes a message", func(t *testing.T, f *auditFixture) error {
			msgID := models.NewID()
			f.messages.InsertMessage(ctx, &models.Message{ChannelID: f.channelID, MessageID: msgID, AuthorID: f.memberID, EncryptedContent: []byte(secret), CreatedAt: time.Now()})
			_, err := f.client.DeleteMessage(ctx, as(t, f.ownerID, &v1.DeleteMessageRequest{ChannelId: f.channelID, MessageId: msgID}))
			return err
		}, check{auditMessageDelete, owner, auditTargetUser, member, []string{`"channel_name":"general"`}}},
		{"create sound", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.CreateSound(ctx, as(t, f.ownerID, &v1.CreateSoundRequest{ServerId: f.serverID, Name: "airhorn", AttachmentId: models.NewID()}))
			return err
		}, check{auditSoundCreate, owner, auditTargetSound, nil, []string{`"target_name":"airhorn"`}}},
		{"update webhook", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.UpdateWebhook(ctx, as(t, f.ownerID, &v1.UpdateWebhookRequest{WebhookId: f.webhookID, Name: ptr("Deploys")}))
			return err
		}, check{auditWebhookUpdate, owner, auditTargetWebhook, func(f *auditFixture) string { return f.webhookID }, []string{`"old":"CI","new":"Deploys"`}}},
		{"regenerate webhook token", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.RegenerateWebhookToken(ctx, as(t, f.ownerID, &v1.RegenerateWebhookTokenRequest{WebhookId: f.webhookID}))
			return err
		}, check{auditWebhookUpdate, owner, auditTargetWebhook, func(f *auditFixture) string { return f.webhookID }, []string{`"key":"token","old":null,"new":null`}}},
		{"delete webhook", func(t *testing.T, f *auditFixture) error {
			_, err := f.client.DeleteWebhook(ctx, as(t, f.ownerID, &v1.DeleteWebhookRequest{WebhookId: f.webhookID}))
			return err
		}, check{auditWebhookDelete, owner, auditTargetWebhook, func(f *auditFixture) string { return f.webhookID }, []string{`"target_name":"CI"`}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newAuditFixture(t)
			if err := tc.do(t, f); err != nil {
				t.Fatalf("action: %v", err)
			}
			entries := f.audit.snapshot()
			if len(entries) != 1 {
				t.Fatalf("got %d entries, want 1: %v", len(entries), entryActions(entries))
			}
			e := entries[0]
			if e.Action != tc.want.action || e.ServerID != f.serverID || e.ActorID != tc.want.actor(f) {
				t.Errorf("entry = %s by %s in %s, want %s by %s in %s", e.Action, e.ActorID, e.ServerID, tc.want.action, tc.want.actor(f), f.serverID)
			}
			if e.TargetType == nil || *e.TargetType != tc.want.targetType || e.TargetID == nil || *e.TargetID == "" {
				t.Errorf("target = %v/%v, want a %s", e.TargetType, e.TargetID, tc.want.targetType)
			} else if tc.want.targetID != nil && *e.TargetID != tc.want.targetID(f) {
				t.Errorf("target ID = %s, want %s", *e.TargetID, tc.want.targetID(f))
			}
			meta := string(e.Metadata)
			if meta != "" && !json.Valid(e.Metadata) {
				t.Errorf("metadata is not JSON: %s", meta)
			}
			if strings.Contains(meta, secret) {
				t.Errorf("metadata holds message content: %s", meta)
			}
			for _, sub := range tc.want.metaHas {
				if !strings.Contains(meta, sub) {
					t.Errorf("metadata %s lacks %s", meta, sub)
				}
			}
		})
	}
}

func entryActions(entries []*models.AuditLogEntry) []string {
	out := make([]string, len(entries))
	for i, e := range entries {
		out[i] = e.Action
	}
	return out
}

// What isn't a moderation action leaves no entry: a member deleting their own
// message, changing their own nickname, a refused action, or a change that
// changes nothing.
func TestAuditSkipsNonModeration(t *testing.T) {
	ctx := context.Background()
	f := newAuditFixture(t)

	msgID := models.NewID()
	f.messages.InsertMessage(ctx, &models.Message{ChannelID: f.channelID, MessageID: msgID, AuthorID: f.memberID, CreatedAt: time.Now()})
	if _, err := f.client.DeleteMessage(ctx, as(t, f.memberID, &v1.DeleteMessageRequest{ChannelId: f.channelID, MessageId: msgID})); err != nil {
		t.Fatalf("own delete: %v", err)
	}
	if _, err := f.client.UpdateMember(ctx, as(t, f.memberID, &v1.UpdateMemberRequest{ServerId: f.serverID, UserId: f.memberID, Nickname: ptr("me")})); err != nil {
		t.Fatalf("own nickname: %v", err)
	}
	if _, err := f.client.KickMember(ctx, as(t, f.memberID, &v1.KickMemberRequest{ServerId: f.serverID, UserId: f.modID})); err == nil {
		t.Fatal("member kicked a moderator")
	}
	if _, err := f.client.UpdateRole(ctx, as(t, f.ownerID, &v1.UpdateRoleRequest{RoleId: f.lowRoleID, Name: ptr("Member")})); err != nil {
		t.Fatalf("no-op role update: %v", err)
	}
	inv, err := f.invites.CreateInvite(ctx, f.serverID, f.modID, 0, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.client.RevokeInvite(ctx, as(t, f.modID, &v1.RevokeInviteRequest{Code: inv.Code})); err != nil {
		t.Fatalf("own invite revoke: %v", err)
	}
	if got := f.audit.snapshot(); len(got) != 0 {
		t.Errorf("got entries %v, want none", entryActions(got))
	}
}

// A failed audit write doesn't fail the action; it is retried in the
// background and logged if it never succeeds.
func TestAuditWriteFailureDoesNotFailAction(t *testing.T) {
	ctx := context.Background()

	t.Run("always failing", func(t *testing.T) {
		f := newAuditFixture(t)
		f.audit.failAll = true
		if _, err := f.client.KickMember(ctx, as(t, f.modID, &v1.KickMemberRequest{ServerId: f.serverID, UserId: f.memberID})); err != nil {
			t.Fatalf("kick failed with the audit log down: %v", err)
		}
		if member, _ := f.chat.IsMember(ctx, f.memberID, f.serverID); member {
			t.Error("member still in the server")
		}
		waitFor(t, func() bool { return f.audit.writeCount() == 3 }) // the write and two retries
	})

	t.Run("recovering", func(t *testing.T) {
		f := newAuditFixture(t)
		f.audit.failNext = 1
		if _, err := f.client.BanMember(ctx, as(t, f.modID, &v1.BanMemberRequest{ServerId: f.serverID, UserId: f.memberID})); err != nil {
			t.Fatalf("ban: %v", err)
		}
		waitFor(t, func() bool { return len(f.audit.snapshot()) == 1 })
		if got := f.audit.snapshot()[0].Action; got != auditMemberBan {
			t.Errorf("retried entry = %s, want %s", got, auditMemberBan)
		}
	})
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met in time")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// Only members with View Audit Log (or the owner, or an administrator) may
// read the log.
func TestListAuditLogPermission(t *testing.T) {
	ctx := context.Background()
	f := newAuditFixture(t)
	list := func(userID string) error {
		_, err := f.client.ListAuditLog(ctx, as(t, userID, &v1.ListAuditLogRequest{ServerId: f.serverID}))
		return err
	}

	for name, userID := range map[string]string{"owner": f.ownerID, "moderator": f.modID} {
		if err := list(userID); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := list(f.memberID); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Errorf("member without the permission: %v, want PermissionDenied", err)
	}
	if err := list(models.NewID()); err == nil {
		t.Error("a non-member read the log")
	}

	adminRole := models.NewID()
	f.roles.CreateRole(ctx, &models.Role{ID: adminRole, ServerID: f.serverID, Name: "Admin", Position: 3, Permissions: permissions.Administrator})
	f.roles.assignRoles(f.serverID, f.memberID, []string{adminRole})
	f.permCacheReset()
	if err := list(f.memberID); err != nil {
		t.Errorf("administrator: %v", err)
	}
}

func (f *auditFixture) permCacheReset() {
	f.svc.permCache.InvalidateServer(context.Background(), f.serverID)
}

// Pages run newest first by entry ID, without gaps or repeats, and filter by
// action and by moderator.
func TestListAuditLogPaging(t *testing.T) {
	ctx := context.Background()
	f := newAuditFixture(t)
	otherServer := models.NewID()
	var wantIDs []string
	for i := range 120 {
		action, actor := auditMemberKick, f.modID
		if i%3 == 0 {
			action, actor = auditRoleUpdate, f.ownerID
		}
		e := &models.AuditLogEntry{ID: models.NewID(), ServerID: f.serverID, Action: action, ActorID: actor, CreatedAt: time.Now()}
		f.audit.entries = append(f.audit.entries, e)
		wantIDs = append(wantIDs, e.ID)
		f.audit.entries = append(f.audit.entries, &models.AuditLogEntry{ID: models.NewID(), ServerID: otherServer, Action: action, ActorID: actor})
	}
	slices.Sort(wantIDs) // IDs made in the same millisecond needn't sort in the order made
	slices.Reverse(wantIDs)

	page := func(req *v1.ListAuditLogRequest) *v1.ListAuditLogResponse {
		t.Helper()
		req.ServerId = f.serverID
		resp, err := f.client.ListAuditLog(ctx, as(t, f.modID, req))
		if err != nil {
			t.Fatal(err)
		}
		return resp.Msg
	}

	var got []string
	var sizes []int
	cursor := ""
	for {
		p := page(&v1.ListAuditLogRequest{Cursor: cursor, Limit: 50})
		sizes = append(sizes, len(p.Entries))
		for _, e := range p.Entries {
			got = append(got, e.Id)
		}
		if !p.HasMore {
			break
		}
		cursor = p.Entries[len(p.Entries)-1].Id
	}
	if !slices.Equal(got, wantIDs) {
		t.Errorf("paged IDs differ from all IDs newest first (got %d, want %d)", len(got), len(wantIDs))
	}
	if !slices.Equal(sizes, []int{50, 50, 20}) {
		t.Errorf("page sizes = %v, want [50 50 20]", sizes)
	}

	if n := len(page(&v1.ListAuditLogRequest{}).Entries); n != 50 {
		t.Errorf("default limit gave %d, want 50", n)
	}
	if n := len(page(&v1.ListAuditLogRequest{Limit: 1000}).Entries); n != 50 {
		t.Errorf("limit over 100 gave %d, want the default 50", n)
	}

	for _, e := range page(&v1.ListAuditLogRequest{Action: auditRoleUpdate, Limit: 100}).Entries {
		if e.Action != auditRoleUpdate {
			t.Errorf("action filter let through %s", e.Action)
		}
	}
	byOwner := page(&v1.ListAuditLogRequest{ActorId: f.ownerID, Limit: 100})
	if len(byOwner.Entries) != 40 || byOwner.HasMore {
		t.Errorf("owner's entries = %d (more %v), want 40", len(byOwner.Entries), byOwner.HasMore)
	}
	for _, e := range byOwner.Entries {
		if e.ActorId != f.ownerID {
			t.Errorf("actor filter let through %s", e.ActorId)
		}
	}
}

// Entries hold only fields that changed, cut long text, and write permission
// bits as strings.
func TestAuditChanges(t *testing.T) {
	var c auditChanges
	diffField(&c, "name", "a", ptr("a"))
	diffField(&c, "name", "a", nil)
	if len(c) != 0 {
		t.Fatalf("unchanged fields recorded: %+v", c)
	}
	diffField(&c, "topic", "", ptr(strings.Repeat("x", 500)))
	diffPermissions(&c, "permissions", 1, ptr(int64(1)<<40|1))
	b, _ := json.Marshal(c)
	if got := c[0].New.(string); len([]rune(got)) > auditTextLimit {
		t.Errorf("topic kept %d runes, want at most %d", len([]rune(got)), auditTextLimit)
	}
	if want := fmt.Sprintf(`"new":"%d"`, int64(1)<<40|1); !strings.Contains(string(b), want) {
		t.Errorf("permissions not written as a string: %s", b)
	}
}

func (m *mockWebhookStore) UpdateWebhook(_ context.Context, id string, name, avatarURL *string, includeExcerpts *bool) (*models.Webhook, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.webhooks[id]
	if !ok {
		return nil, store.ErrNotFound
	}
	cp := *w
	if name != nil {
		cp.Name = *name
	}
	if avatarURL != nil {
		cp.AvatarURL = *avatarURL
	}
	if includeExcerpts != nil {
		cp.IncludeExcerpts = *includeExcerpts
	}
	m.webhooks[id] = &cp
	return &cp, nil
}

func (m *mockWebhookStore) DeleteWebhook(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.webhooks, id)
	return nil
}

func (m *mockWebhookStore) UpdateTokenHash(context.Context, string, []byte) error { return nil }

// TestAuditActionsHaveClientLabels keeps the client, which describes and
// filters by action, in step with the actions the server writes.
func TestAuditActionsHaveClientLabels(t *testing.T) {
	src, err := os.ReadFile("audit.go")
	if err != nil {
		t.Fatal(err)
	}
	client, err := os.ReadFile("../../../client/packages/ui/src/components/settings/auditLog.ts")
	if err != nil {
		t.Fatal(err)
	}
	actions := regexp.MustCompile(`audit[A-Z]\w+\s*=\s*"([a-z_]+\.[a-z_]+)"`).FindAllSubmatch(src, -1)
	if len(actions) < 30 {
		t.Fatalf("found only %d action constants in audit.go", len(actions))
	}
	for _, m := range actions {
		if a := string(m[1]); !strings.Contains(string(client), "'"+a+"'") {
			t.Errorf("action %q is unknown to auditLog.ts", a)
		}
	}
}

// A channel's name, and who was added to it, reach only those who can see it
// now, and administrators; a deleted channel goes by whether it was private.
// An invite's entry never holds the code that joins.
func TestListAuditLogHidesPrivateChannels(t *testing.T) {
	ctx := context.Background()
	f := newAuditFixture(t)
	// Live but out of the moderator's sight (no channel listing of theirs has it).
	unseen := &models.Channel{ID: models.NewID(), ServerID: models.NewID(), Name: "staff-only"}
	f.chat.channels[unseen.ID] = unseen
	deletedPrivate := &models.Channel{ID: models.NewID(), ServerID: f.serverID, Name: "staff-old", IsPrivate: true}
	deletedPublic := &models.Channel{ID: models.NewID(), ServerID: f.serverID, Name: "old-lobby"}
	seen, err := f.chat.GetChannel(ctx, f.channelID)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range []auditEntry{
		channelAuditEntry(unseen, f.ownerID, auditChannelCreate),
		{Action: auditChannelMemberAdd, TargetType: auditTargetUser, TargetID: f.memberID, Options: channelOpts(deletedPrivate)},
		channelAuditEntry(deletedPublic, f.ownerID, auditChannelDelete),
		channelAuditEntry(seen, f.ownerID, auditChannelUpdate),
	} {
		e.ServerID, e.ActorID = f.serverID, f.ownerID
		f.svc.audit(ctx, e)
	}
	list := func(userID string) []*v1.AuditLogEntry {
		resp, err := f.client.ListAuditLog(ctx, as(t, userID, &v1.ListAuditLogRequest{ServerId: f.serverID}))
		if err != nil {
			t.Fatal(err)
		}
		return resp.Msg.Entries
	}

	names := map[string]string{ // each entry's channel name, by action
		auditChannelCreate:    unseen.Name,
		auditChannelMemberAdd: deletedPrivate.Name,
		auditChannelDelete:    deletedPublic.Name,
		auditChannelUpdate:    seen.Name,
	}
	hiddenFromMod := map[string]bool{auditChannelCreate: true, auditChannelMemberAdd: true}
	got := list(f.modID)
	if len(got) != len(names) {
		t.Fatalf("got %d entries, want %d", len(got), len(names))
	}
	for _, e := range got {
		if shown := strings.Contains(e.Metadata, names[e.Action]); shown == hiddenFromMod[e.Action] {
			t.Errorf("%s: name shown to the moderator = %v, want %v: %s", e.Action, shown, !hiddenFromMod[e.Action], e.Metadata)
		}
	}
	for _, e := range list(f.ownerID) {
		if !strings.Contains(e.Metadata, names[e.Action]) {
			t.Errorf("%s: owner doesn't see the name: %s", e.Action, e.Metadata)
		}
	}

	resp, err := f.client.CreateInvite(ctx, as(t, f.ownerID, &v1.CreateInviteRequest{ServerId: f.serverID}))
	if err != nil {
		t.Fatal(err)
	}
	code := resp.Msg.Invite.Code
	for _, e := range f.audit.snapshot() {
		if e.Action == auditInviteCreate && (e.TargetID == nil || *e.TargetID != code[:4]+"…") {
			t.Errorf("invite entry target %v, want the code's first four characters", e.TargetID)
		}
	}
}
