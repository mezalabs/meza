package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
	"github.com/redis/go-redis/v9"
)

// presenceBlockWorld: a blocker and the user they blocked, in one server,
// both online with a status text, served by the presence service wired as in
// main.go.
func presenceBlockWorld(t *testing.T) (client mezav1connect.PresenceServiceClient, blocker, blocked string) {
	t.Helper()
	pool := testutil.NewPostgres(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	blocker, blocked = models.NewID(), models.NewID()
	serverID := models.NewID()
	for _, id := range []string{blocker, blocked} {
		exec(`INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`, id, id+"@example.test", "u"+strings.ToLower(id))
	}
	exec(`INSERT INTO servers (id, name, owner_id) VALUES ($1, 'srv', $2)`, serverID, blocker)
	exec(`INSERT INTO members (user_id, server_id) VALUES ($1, $2), ($3, $2)`, blocker, serverID, blocked)
	if err := store.NewBlockStore(pool).BlockUser(ctx, blocker, blocked); err != nil {
		t.Fatal(err)
	}

	rdb := redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	t.Cleanup(func() { rdb.Close() })
	svc := newPresenceService(rdb, testutil.StartTestNATS(t), store.NewChatStore(pool), store.NewBlockStore(pool))
	mux := http.NewServeMux()
	path, h := mezav1connect.NewPresenceServiceHandler(svc,
		connect.WithInterceptors(auth.NewConnectInterceptor(testutil.TestEd25519Keys.PublicKey)))
	mux.Handle(path, h)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	client = mezav1connect.NewPresenceServiceClient(http.DefaultClient, srv.URL)

	text := "at the dentist"
	for _, id := range []string{blocker, blocked} {
		if _, err := client.UpdatePresence(ctx, testutil.AuthedRequest(t, id, &v1.UpdatePresenceRequest{
			Status: v1.PresenceStatus_PRESENCE_STATUS_ONLINE, StatusText: &text,
		})); err != nil {
			t.Fatal(err)
		}
	}
	return client, blocker, blocked
}

// Across a block, either way, each sees the other offline with no status
// text, in GetPresence and GetBulkPresence; each still sees their own.
func TestPresenceAcrossBlock(t *testing.T) {
	client, blocker, blocked := presenceBlockWorld(t)
	ctx := context.Background()

	for _, c := range []struct{ caller, target string }{{blocked, blocker}, {blocker, blocked}} {
		resp, err := client.GetPresence(ctx, testutil.AuthedRequest(t, c.caller, &v1.GetPresenceRequest{UserId: c.target}))
		if err != nil {
			t.Fatalf("GetPresence: %v", err)
		}
		if resp.Msg.Status != v1.PresenceStatus_PRESENCE_STATUS_OFFLINE || resp.Msg.StatusText != "" {
			t.Errorf("GetPresence across a block: sees status=%v text=%q", resp.Msg.Status, resp.Msg.StatusText)
		}

		bulk, err := client.GetBulkPresence(ctx, testutil.AuthedRequest(t, c.caller, &v1.GetBulkPresenceRequest{UserIds: []string{c.target, c.caller}}))
		if err != nil {
			t.Fatal(err)
		}
		if len(bulk.Msg.Presences) != 2 {
			t.Fatalf("GetBulkPresence: %d presences, want 2", len(bulk.Msg.Presences))
		}
		// In the order asked for: moving the blocked to the end would tell.
		if got := bulk.Msg.Presences[0].UserId; got != c.target {
			t.Errorf("GetBulkPresence: first presence is %s, want the target's, as asked", got)
		}
		for _, p := range bulk.Msg.Presences {
			switch p.UserId {
			case c.target:
				if p.Status != v1.PresenceStatus_PRESENCE_STATUS_OFFLINE || p.StatusText != "" {
					t.Errorf("GetBulkPresence across a block: sees status=%v text=%q", p.Status, p.StatusText)
				}
			case c.caller:
				if p.Status != v1.PresenceStatus_PRESENCE_STATUS_ONLINE || p.StatusText == "" {
					t.Errorf("GetBulkPresence of self: status=%v text=%q", p.Status, p.StatusText)
				}
			}
		}
	}
}
