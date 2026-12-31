package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// A channel override that denies Connect to a member's role must stop the
// join RPC from issuing a LiveKit token, not just hide the button. The app
// opens a voice channel without joining it (#595), so joining is its own call
// and this check is the only thing between a denied member and the room.
//
// Runs on the real stores, so the override is the row the chat service's
// SetPermissionOverride writes, resolved by the same SQL the voice service
// uses in production. Replaces the MANUAL check in
// server/security/permissions_test.go.
func TestJoinRefusedWhenRoleDeniedConnect(t *testing.T) {
	pool := testutil.NewPostgres(t)
	ctx := context.Background()
	newUser := func() string {
		id := models.NewID()
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`,
			id, id+"@example.test", "u"+strings.ToLower(id)); err != nil {
			t.Fatal(err)
		}
		return id
	}
	owner, member := newUser(), newUser()

	cs := store.NewChatStore(pool)
	roles := store.NewRoleStore(pool)
	overrides := store.NewPermissionOverrideStore(pool)
	srv, err := cs.CreateServer(ctx, "s", owner, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := cs.AddMember(ctx, member, srv.ID); err != nil {
		t.Fatal(err)
	}
	ch, err := cs.CreateChannel(ctx, srv.ID, "voice", channelTypeVoice, false, "")
	if err != nil {
		t.Fatal(err)
	}
	// An ordinary role with no permissions of its own: Connect comes from
	// @everyone, the way a server is set up by default.
	role, err := roles.CreateRole(ctx, &models.Role{ID: models.NewID(), ServerID: srv.ID, Name: "Members", Position: 1})
	if err != nil {
		t.Fatal(err)
	}
	if err := roles.SetMemberRoles(ctx, owner, member, srv.ID, []string{role.ID}, func(store.RoleChange) error { return nil }); err != nil {
		t.Fatal(err)
	}

	lk := newMockLKClient()
	svc := &voiceService{
		chatStore:   cs,
		access:      store.NewChannelPermissionStore(pool),
		roleStore:   roles,
		blockStore:  store.NewBlockStore(pool),
		lkClient:    lk,
		lkKey:       "test-api-key",
		lkSecret:    "test-api-secret-that-is-long-enough",
		lkHost:      "wss://lk.example.com",
		lkPublicURL: "wss://lk.example.com",
	}
	mux := http.NewServeMux()
	mux.Handle(mezav1connect.NewVoiceServiceHandler(svc,
		connect.WithInterceptors(auth.NewConnectInterceptor(testutil.TestEd25519Keys.PublicKey))))
	hs := httptest.NewServer(mux)
	t.Cleanup(hs.Close)
	client := mezav1connect.NewVoiceServiceClient(hs.Client(), hs.URL)

	join := func(t *testing.T) (*v1.JoinVoiceChannelResponse, error) {
		res, err := client.JoinVoiceChannel(ctx, testutil.AuthedRequest(t, member, &v1.JoinVoiceChannelRequest{ChannelId: ch.ID}))
		if err != nil {
			return nil, err
		}
		return res.Msg, nil
	}
	mustJoin := func(t *testing.T, when string) {
		t.Helper()
		res, err := join(t)
		if err != nil {
			t.Fatalf("%s: JoinVoiceChannel: %v", when, err)
		}
		if res.LivekitToken == "" || res.RoomName != roomName(ch.ID) {
			t.Fatalf("%s: no token for the room: %+v", when, res)
		}
	}
	mustBeRefused := func(t *testing.T, when string) {
		t.Helper()
		res, err := join(t)
		if connect.CodeOf(err) != connect.CodePermissionDenied {
			t.Fatalf("%s: JoinVoiceChannel = %+v, %v; want PermissionDenied", when, res, err)
		}
	}

	mustJoin(t, "before any override")

	for _, tc := range []struct{ name, roleID string }{
		{"assigned role", role.ID},
		{"@everyone", srv.ID},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := overrides.SetOverride(ctx, &models.PermissionOverride{
				ID: models.NewID(), ChannelID: ch.ID, RoleID: tc.roleID, Deny: permissions.Connect,
			}); err != nil {
				t.Fatal(err)
			}
			mustBeRefused(t, "Connect denied")

			// Only Connect: the member still sees the channel, so this is the
			// permission check and not the visibility one.
			ok, err := store.NewChannelPermissionStore(pool).HasChannelAccess(ctx, member, ch.ID)
			if err != nil || !ok {
				t.Fatalf("member lost sight of the channel (%v, %v): the test no longer isolates Connect", ok, err)
			}

			if err := overrides.DeleteOverride(ctx, ch.ID, tc.roleID); err != nil {
				t.Fatal(err)
			}
			mustJoin(t, "override removed")
		})
	}
}
