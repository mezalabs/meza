package main

import (
	"context"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/coder/websocket"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
)

// While the blocklist can't be read the gateway refuses the socket with "try
// again later", which a client can tell from a refused token.
func TestGatewayBlocklistOutage(t *testing.T) {
	userID := models.NewID()
	srv, _, gw, _ := setupGatewayTest(t, userID, nil)
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { rdb.Close() })
	gw.tokenBlocklist = auth.NewTokenBlocklist(rdb)

	refusal := func() websocket.StatusCode {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _, err := dialWS(t, srv, userID).Read(ctx)
		return websocket.CloseStatus(err)
	}

	mr.Close()
	if got := refusal(); got != websocket.StatusTryAgainLater {
		t.Errorf("redis down: closed with %v, want %v", got, websocket.StatusTryAgainLater)
	}
	if err := mr.Restart(); err != nil {
		t.Fatal(err)
	}
	if env := readEnvelope(t, dialWS(t, srv, userID)); env.Op != v1.GatewayOpCode_GATEWAY_OP_READY {
		t.Errorf("redis back: op = %v, want READY", env.Op)
	}
	if err := gw.tokenBlocklist.BlockDevice(context.Background(), "device-1", time.Minute); err != nil {
		t.Fatal(err)
	}
	if got := refusal(); got != websocket.StatusPolicyViolation {
		t.Errorf("revoked: closed with %v, want %v", got, websocket.StatusPolicyViolation)
	}
}
