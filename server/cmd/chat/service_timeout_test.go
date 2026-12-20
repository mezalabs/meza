package main

import (
	"context"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// timeoutChatStore is mockChatStore with working timeouts.
type timeoutChatStore struct {
	*mockChatStore
	tmu   sync.Mutex
	until map[string]*time.Time
}

func (m *timeoutChatStore) SetMemberTimeout(_ context.Context, _, userID string, until *time.Time) error {
	m.tmu.Lock()
	defer m.tmu.Unlock()
	m.until[userID] = until
	return nil
}

func (m *timeoutChatStore) GetMember(ctx context.Context, userID, serverID string) (*models.Member, error) {
	member, err := m.mockChatStore.GetMember(ctx, userID, serverID)
	if err != nil {
		return nil, err
	}
	m.tmu.Lock()
	defer m.tmu.Unlock()
	member.TimedOutUntil = m.until[userID]
	return member, nil
}

// hidingOverrides denies @everyone ViewChannel on the listed channels and categories.
type hidingOverrides struct {
	mockPermissionOverrideStore
	hidden map[string]bool
}

func (m *hidingOverrides) GetAllOverridesForChannel(_ context.Context, id string, _ []string, _ string) (*store.ChannelOverrides, error) {
	if !m.hidden[id] {
		return &store.ChannelOverrides{}, nil
	}
	return &store.ChannelOverrides{ChannelRoleOverrides: []permissions.Override{{Deny: permissions.ViewChannel}}}, nil
}

func (m *hidingOverrides) GetAllOverridesForChannels(ctx context.Context, ids []string, roles []string, userID string) (map[string]*store.ChannelOverrides, error) {
	out := map[string]*store.ChannelOverrides{}
	for _, id := range ids {
		out[id], _ = m.GetAllOverridesForChannel(ctx, id, roles, userID)
	}
	return out, nil
}

func (m *hidingOverrides) GetOverridesForChannelGroups(_ context.Context, ids []string, _ []string, _ string) (map[string]*store.ChannelOverrides, error) {
	out := map[string]*store.ChannelOverrides{}
	for _, id := range ids {
		if m.hidden[id] {
			out[id] = &store.ChannelOverrides{GroupRoleOverrides: []permissions.Override{{Deny: permissions.ViewChannel}}}
		}
	}
	return out, nil
}

// Through each chat path that resolves permissions, with the Redis cache on:
// a timeout never reveals a hidden channel or category, and starting or
// removing one takes effect at once.
func TestTimeoutDoesNotRevealHiddenChannels(t *testing.T) {
	ctx := context.Background()
	const base = permissions.ViewChannel | permissions.ReadMessageHistory | permissions.SendMessages

	roleStore := newMockRoleStore()
	chatStore := &timeoutChatStore{mockChatStore: newMockChatStore(roleStore), until: map[string]*time.Time{}}
	rdb := redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	serverID, ownerID, memberID := models.NewID(), models.NewID(), models.NewID()
	open := &models.Channel{ID: models.NewID(), ServerID: serverID, Type: 1}
	hidden := &models.Channel{ID: models.NewID(), ServerID: serverID, Type: 1}
	openGroup := &models.ChannelGroup{ID: models.NewID(), ServerID: serverID}
	hiddenGroup := &models.ChannelGroup{ID: models.NewID(), ServerID: serverID}

	svc := newChatService(chatServiceConfig{
		ChatStore:               chatStore,
		MessageStore:            newMockMessageStore(),
		InviteStore:             newMockInviteStore(),
		RoleStore:               roleStore,
		BanStore:                newMockBanStore(),
		PinStore:                newMockPinStore(),
		EmojiStore:              &mockEmojiStore{},
		MediaStore:              newMockMediaStore(),
		PermissionOverrideStore: &hidingOverrides{hidden: map[string]bool{hidden.ID: true, hiddenGroup.ID: true}},
		NC:                      testutil.StartTestNATS(t),
		PermCache:               permissions.NewCache(rdb),
	})

	chatStore.servers[serverID] = &models.Server{ID: serverID, OwnerID: ownerID}
	chatStore.channels[open.ID], chatStore.channels[hidden.ID] = open, hidden
	for _, id := range []string{ownerID, memberID} {
		if err := chatStore.AddMember(ctx, id, serverID); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := roleStore.CreateRole(ctx, &models.Role{ID: serverID, ServerID: serverID, Permissions: base}); err != nil {
		t.Fatal(err)
	}

	check := func(when string, wantOpen int64) {
		t.Helper()
		for ch, want := range map[*models.Channel]int64{open: wantOpen, hidden: 0} {
			got, err := svc.resolvePermissions(ctx, memberID, serverID, ch.ID)
			if err != nil || got != want {
				t.Errorf("%s: resolvePermissions(hidden=%v) = %d, %v; want %d", when, ch == hidden, got, err, want)
			}
			sources, err := svc.resolvePermissionSources(ctx, memberID, serverID, ch.ID)
			if err != nil {
				t.Fatalf("%s: resolvePermissionSources: %v", when, err)
			}
			var granted int64
			for _, src := range sources {
				if src.Granted {
					granted |= src.Permission
				}
			}
			if granted != want {
				t.Errorf("%s: sources(hidden=%v) grant %d, want %d", when, ch == hidden, granted, want)
			}
			if err := svc.requireChannelAccess(ctx, ch, memberID); (err == nil) != (want != 0) {
				t.Errorf("%s: requireChannelAccess(hidden=%v) = %v", when, ch == hidden, err)
			}
		}
		batch, err := svc.resolvePermissionsBatch(ctx, memberID, serverID, []string{open.ID, hidden.ID})
		if err != nil || batch[open.ID] != wantOpen || batch[hidden.ID] != 0 {
			t.Errorf("%s: resolvePermissionsBatch = %v, %v", when, batch, err)
		}
		groups, err := svc.filterVisibleGroups(ctx, memberID, serverID, []*models.ChannelGroup{openGroup, hiddenGroup})
		if err != nil || len(groups) != 1 || groups[0] != openGroup {
			t.Errorf("%s: filterVisibleGroups returned %d groups, %v; want only the open one", when, len(groups), err)
		}
	}

	owner := auth.ContextWithUserID(ctx, ownerID)
	check("before", base)
	if _, err := svc.TimeoutMember(owner, connect.NewRequest(&v1.TimeoutMemberRequest{
		ServerId: serverID, UserId: memberID, TimedOutUntil: timestamppb.New(time.Now().Add(time.Hour)),
	})); err != nil {
		t.Fatalf("TimeoutMember: %v", err)
	}
	check("timed out", permissions.ViewChannel|permissions.ReadMessageHistory)
	if _, err := svc.RemoveTimeout(owner, connect.NewRequest(&v1.RemoveTimeoutRequest{ServerId: serverID, UserId: memberID})); err != nil {
		t.Fatalf("RemoveTimeout: %v", err)
	}
	check("timeout removed", base)
}
