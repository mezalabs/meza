package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/coder/websocket"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
)

// wantSessionEnded reads until the socket closes, and checks how.
func wantSessionEnded(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var err error
	for err == nil {
		_, _, err = conn.Read(ctx)
	}
	var got websocket.CloseError
	if !errors.As(err, &got) || got.Code != websocket.StatusPolicyViolation || got.Reason != sessionEnded {
		t.Errorf("got %v, want closed with %v, %q", err, websocket.StatusPolicyViolation, sessionEnded)
	}
}

// A device whose session ends loses the sockets it has open, and only those.
func TestRevokedDeviceOpenSocketsClose(t *testing.T) {
	userID := models.NewID()
	srv, nc, _, _ := setupGatewayTest(t, userID, nil)
	tabs := []*websocket.Conn{dialWS(t, srv, userID), dialWS(t, srv, userID)}
	for _, tab := range tabs {
		if env := readEnvelope(t, tab); env.Op != v1.GatewayOpCode_GATEWAY_OP_READY {
			t.Fatalf("op = %v, want READY", env.Op)
		}
	}
	revoke := func(device string) {
		t.Helper()
		if err := nc.Publish(subjects.DeviceRevoked(device), []byte(device)); err != nil {
			t.Fatal(err)
		}
	}

	revoke("device-2")
	for _, tab := range tabs {
		heartbeat, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_HEARTBEAT, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := tab.Write(context.Background(), websocket.MessageBinary, heartbeat); err != nil {
			t.Fatal(err)
		}
		if env := readEnvelope(t, tab); env.Op != v1.GatewayOpCode_GATEWAY_OP_HEARTBEAT_ACK {
			t.Errorf("another device revoked: op = %v, want HEARTBEAT_ACK", env.Op)
		}
	}
	revoke("device-1")
	for _, tab := range tabs {
		wantSessionEnded(t, tab)
	}
}

// The signal can be missed: while the gateway is cut off from NATS, or by a
// socket that has passed the first check but isn't indexed yet.
func TestMissedRevocationStillCloses(t *testing.T) {
	userID := models.NewID()
	srv, _, gw, _ := setupGatewayTest(t, userID, nil)
	rdb := redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	t.Cleanup(func() { rdb.Close() })
	gw.tokenBlocklist = auth.NewTokenBlocklist(rdb)
	block := func() {
		t.Helper()
		if err := gw.tokenBlocklist.BlockDevice(context.Background(), "device-1", time.Minute); err != nil {
			t.Fatal(err)
		}
	}

	conn := dialWS(t, srv, userID)
	if env := readEnvelope(t, conn); env.Op != v1.GatewayOpCode_GATEWAY_OP_READY {
		t.Fatalf("op = %v, want READY", env.Op)
	}
	block()
	gw.closeRevokedDevices(context.Background())
	wantSessionEnded(t, conn)

	// Hold a new socket between its first check and being indexed.
	rdb.FlushAll(context.Background())
	gw.mu.RLock()
	conn = dialWS(t, srv, userID)
	for deadline := time.Now().Add(5 * time.Second); gw.mu.TryRLock(); {
		// No writer waiting for mu yet, so addClient hasn't got there.
		gw.mu.RUnlock()
		if time.Now().After(deadline) {
			gw.mu.RUnlock()
			t.Fatal("the socket never got to addClient")
		}
		time.Sleep(time.Millisecond)
	}
	block()
	gw.mu.RUnlock()
	wantSessionEnded(t, conn)
}
