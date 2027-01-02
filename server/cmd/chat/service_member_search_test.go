package main

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/testutil"
)

// SearchMembers answers the server's owner only, and passes the store a
// trimmed query and a bounded page.
func TestSearchMembers(t *testing.T) {
	client, chatStore, _, _ := setupChatTestServer(t)
	ctx := context.Background()
	ownerID, otherID, outsiderID := models.NewID(), models.NewID(), models.NewID()
	srv, err := client.CreateServer(ctx, testutil.AuthedRequest(t, ownerID, &v1.CreateServerRequest{Name: "S"}))
	if err != nil {
		t.Fatal(err)
	}
	serverID := srv.Msg.Server.Id
	if err := chatStore.AddMember(ctx, otherID, serverID); err != nil {
		t.Fatal(err)
	}
	// The outsider's own server.
	if _, err := client.CreateServer(ctx, testutil.AuthedRequest(t, outsiderID, &v1.CreateServerRequest{Name: "T"})); err != nil {
		t.Fatal(err)
	}

	resp, err := client.SearchMembers(ctx, testutil.AuthedRequest(t, ownerID, &v1.SearchMembersRequest{
		ServerId: serverID, Query: "  @" + otherID[4:12] + " ", LocalOnly: true,
	}))
	if err != nil {
		t.Fatalf("SearchMembers: %v", err)
	}
	if len(resp.Msg.Members) != 1 || resp.Msg.Members[0].UserId != otherID {
		t.Errorf("members = %v, want only the other member", resp.Msg.Members)
	}
	want := memberSearch{serverID, otherID[4:12], 0, true}
	if chatStore.lastSearch != want {
		t.Errorf("store asked %+v, want %+v", chatStore.lastSearch, want)
	}

	for name, c := range map[string]struct {
		caller string
		req    *v1.SearchMembersRequest
		code   connect.Code
	}{
		"not a member":   {outsiderID, &v1.SearchMembersRequest{ServerId: serverID}, connect.CodePermissionDenied},
		"not the owner":  {otherID, &v1.SearchMembersRequest{ServerId: serverID}, connect.CodePermissionDenied},
		"no server":      {ownerID, &v1.SearchMembersRequest{}, connect.CodeInvalidArgument},
		"query too long": {ownerID, &v1.SearchMembersRequest{ServerId: serverID, Query: strings.Repeat("a", 101)}, connect.CodeInvalidArgument},
	} {
		_, err := client.SearchMembers(ctx, testutil.AuthedRequest(t, c.caller, c.req))
		if connect.CodeOf(err) != c.code {
			t.Errorf("%s: err = %v, want %v", name, err, c.code)
		}
	}
}

// Searches are rate limited per user: each can scan a large server's members.
func TestSearchMembersRateLimit(t *testing.T) {
	chatStore := newMockChatStore(newMockRoleStore())
	rdb := redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	svc := newTestChatService(chatServiceConfig{ChatStore: chatStore, RDB: rdb, PermCache: permissions.NewCache(nil)})
	ownerID := models.NewID()
	srv, err := chatStore.CreateServer(context.Background(), "S", ownerID, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	ctx := auth.ContextWithUserID(context.Background(), ownerID)
	req := connect.NewRequest(&v1.SearchMembersRequest{ServerId: srv.ID})
	for i := range memberSearchLimit {
		if _, err := svc.SearchMembers(ctx, req); err != nil {
			t.Fatalf("search %d: %v", i+1, err)
		}
	}
	if _, err := svc.SearchMembers(ctx, req); connect.CodeOf(err) != connect.CodeResourceExhausted {
		t.Errorf("search past the limit: err = %v, want ResourceExhausted", err)
	}
}
