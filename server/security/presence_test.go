//go:build integration

package security

import (
	"context"
	"testing"

	"connectrpc.com/connect"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
)

// A mixed query must return the other user who shares a server, and only that user.
func TestBulkPresenceEnumeration(t *testing.T) {
	ctx := context.Background()
	suffix := uniqueSuffix(t)

	// Register two users with no shared servers.
	userA := registerUser(t, "pres_a_"+suffix)
	userB := registerUser(t, "pres_b_"+suffix)

	presence := newPresenceClient()

	related := registerUser(t, "pres_c_"+suffix)
	serverID := mustCreateServer(t, userA.AccessToken)
	mustJoinServer(t, related.AccessToken, mustCreateInvite(t, userA.AccessToken, serverID))
	// Neither target is the caller: both go through the relationship lookup.
	resp, err := presence.GetBulkPresence(ctx, authedRequest(userA.AccessToken, &v1.GetBulkPresenceRequest{UserIds: []string{userB.UserID, related.UserID}}))
	if err != nil {
		t.Fatal(err)
	}
	if len(resp.Msg.Presences) != 1 || resp.Msg.Presences[0].UserId != related.UserID {
		t.Fatal("expected only the related non-self user")
	}

	// Test the 200-item limit enforcement.
	manyIDs := make([]string, 201)
	for i := range manyIDs {
		manyIDs[i] = models.NewID()
	}
	_, err = presence.GetBulkPresence(ctx, authedRequest(userA.AccessToken, &v1.GetBulkPresenceRequest{
		UserIds: manyIDs,
	}))
	requireRPCCode(t, "201 presence IDs", err, connect.CodeInvalidArgument)
}
