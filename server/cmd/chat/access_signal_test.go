package main

import (
	"context"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
)

// Every permission change that publishes PERMISSIONS_UPDATED (overrides,
// "Sync permissions", role edits and deletes, member roles, category
// deletes) also tells the gateways to re-check which channels' live events
// the server's members receive.
func TestPublishPermissionsUpdatedSignalsGateways(t *testing.T) {
	nc := testutil.StartTestNATS(t)
	sub, err := nc.SubscribeSync(subjects.ServerAccessWildcard())
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	svc := &chatService{nc: nc}
	serverID := models.NewID()

	svc.publishPermissionsUpdated(context.Background(), serverID, models.NewID())
	nc.Flush()

	msg, err := sub.NextMsg(2 * time.Second)
	if err != nil {
		t.Fatalf("no server access signal: %v", err)
	}
	if msg.Subject != subjects.ServerAccess(serverID) {
		t.Errorf("subject = %q, want %q", msg.Subject, subjects.ServerAccess(serverID))
	}
	if len(msg.Data) != 0 {
		t.Errorf("payload = %q, want none", msg.Data)
	}
}
