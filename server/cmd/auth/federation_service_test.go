package main

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go"
	"github.com/redis/go-redis/v9"
	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
)

const (
	fedTestOrigin   = "https://origin.example"
	fedTestInstance = "https://host.example"
)

// keyVerifier verifies assertions against the test key, as
// federation.Verifier does against the origin's JWKS.
type keyVerifier struct{}

func (keyVerifier) VerifyAssertion(_ context.Context, token string) (*auth.FederationAssertionClaims, error) {
	return auth.ValidateFederationAssertion(token, testutil.TestEd25519Keys.PublicKey, fedTestInstance)
}

type fedTestEnv struct {
	pool    *pgxpool.Pool
	cs      *store.ChatStore
	ks      *store.KeyEnvelopeStore
	is      *store.InviteStore
	fed     *federationService
	nc      *nats.Conn
	ownerID string
	server  *models.Server
	private *models.Channel
}

func newFedTestEnv(t *testing.T) *fedTestEnv {
	t.Helper()
	ctx := context.Background()
	pool := testutil.NewPostgres(t)
	as := store.NewAuthStore(pool)
	cs := store.NewChatStore(pool)

	owner, err := as.CreateUser(ctx, &models.User{
		ID: models.NewID(), Email: "owner@example.com", Username: "owner", CreatedAt: time.Now(),
	}, "hash", bytes.Repeat([]byte{0x5a}, 16), models.EncryptedBundle{
		EncryptedKeyBundle: bytes.Repeat([]byte{1}, 80), KeyBundleIV: bytes.Repeat([]byte{2}, 12),
	})
	if err != nil {
		t.Fatalf("create owner: %v", err)
	}
	srv, err := cs.CreateServer(ctx, "s", owner.ID, nil, false)
	if err != nil {
		t.Fatalf("create server: %v", err)
	}
	priv, err := cs.CreateChannel(ctx, srv.ID, "secret", 0, true, "")
	if err != nil {
		t.Fatalf("create channel: %v", err)
	}

	nc := testutil.StartTestNATS(t)
	env := &fedTestEnv{
		pool: pool, cs: cs, ks: store.NewKeyEnvelopeStore(pool), is: store.NewInviteStore(pool), nc: nc,
		ownerID: owner.ID, server: srv, private: priv,
	}
	env.fed = &federationService{
		authStore:       as,
		federationStore: store.NewFederationStore(pool),
		chatStore:       cs,
		inviteStore:     env.is,
		banStore:        store.NewBanStore(pool),
		ed25519Keys:     testutil.TestEd25519Keys,
		instanceURL:     fedTestInstance,
		verifier:        keyVerifier{},
		redisClient:     redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()}),
		nc:              nc,
	}
	return env
}

// join runs FederationJoin for the remote user through a fresh invite and
// returns its shadow user ID.
func (e *fedTestEnv) join(t *testing.T, remoteUserID string) string {
	t.Helper()
	ctx := context.Background()
	inv, err := e.is.CreateInvite(ctx, e.server.ID, e.ownerID, 0, nil, nil, nil)
	if err != nil {
		t.Fatalf("create invite: %v", err)
	}
	assertion, err := auth.GenerateFederationAssertion(remoteUserID, "Remote", "", testutil.TestEd25519Keys, fedTestOrigin, fedTestInstance)
	if err != nil {
		t.Fatalf("assertion: %v", err)
	}
	res, err := e.fed.FederationJoin(ctx, connect.NewRequest(&v1.FederationJoinRequest{
		AssertionToken: assertion, InviteCode: inv.Code,
	}))
	if err != nil {
		t.Fatalf("FederationJoin: %v", err)
	}
	return res.Msg.UserId
}

// FederationJoin creates a shadow user with no email, so that no email-based
// lookup can reach it, and makes it a member of the server.
func TestFederationJoinCreatesShadowUserWithoutEmail(t *testing.T) {
	e := newFedTestEnv(t)
	ctx := context.Background()

	memberEvents, err := e.nc.SubscribeSync(subjects.ServerMember(e.server.ID))
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	// Any user's: the shadow user's ID isn't known before the join.
	refreshes, err := e.nc.SubscribeSync(strings.TrimSuffix(subjects.UserSubscription("x"), "x") + "*")
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}

	shadowID := e.join(t, "remote-1")

	// Members hear of the join, without who invited them; the inviter hears
	// it named them; and the gateway subscribes the user's sockets.
	if join := nextEvent(t, memberEvents).GetMemberJoin(); join.GetUserId() != shadowID || join.GetInviterUserId() != "" {
		t.Errorf("member event = %v, want MEMBER_JOIN of %s without the inviter", join, shadowID)
	}
	if join := nextEvent(t, refreshes).GetMemberJoin(); join.GetUserId() != shadowID || join.GetInviterUserId() != e.ownerID {
		t.Errorf("event to the inviter = %v, want MEMBER_JOIN of %s naming them", join, shadowID)
	}
	expectRefresh(t, refreshes, shadowID)

	var federated, hasEmail bool
	if err := e.pool.QueryRow(ctx, `SELECT is_federated, email IS NOT NULL FROM users WHERE id = $1`, shadowID).
		Scan(&federated, &hasEmail); err != nil {
		t.Fatalf("read shadow user: %v", err)
	}
	if !federated || hasEmail {
		t.Errorf("shadow user: is_federated=%v, has email=%v; want federated without email", federated, hasEmail)
	}
	if ok, err := e.cs.IsMember(ctx, shadowID, e.server.ID); err != nil || !ok {
		t.Errorf("shadow user is not a member after join (err %v)", err)
	}
	if again := e.join(t, "remote-1"); again != shadowID {
		t.Errorf("rejoin made a second shadow user: %s, then %s", shadowID, again)
	}
	if msg, err := memberEvents.NextMsg(200 * time.Millisecond); err == nil {
		t.Errorf("joining again while a member announced another join (%d bytes)", len(msg.Data))
	}

	// The schema keeps it that way: local users need an email, federated
	// users can't have one.
	if _, err := e.pool.Exec(ctx, `INSERT INTO users (id, username) VALUES ($1, 'noemail')`, models.NewID()); err == nil {
		t.Error("a local user without an email was accepted")
	}
	if _, err := e.pool.Exec(ctx, `UPDATE users SET email = 'x@example.com' WHERE id = $1`, shadowID); err == nil {
		t.Error("a federated user was given an email")
	}
}

// A federated user who leaves a server loses its private channels, their
// keys and what its permission overrides allowed, as LeaveServer, kick and ban
// do; members and the gateway hear of it; and rejoining doesn't bring the
// channels back, nor permissions cached before.
func TestFederationLeaveDropsPrivateChannelsAndKeys(t *testing.T) {
	e := newFedTestEnv(t)
	ctx := context.Background()

	shadowID := e.join(t, "remote-1")
	if err := e.cs.AddChannelMember(ctx, e.private.ID, shadowID); err != nil {
		t.Fatalf("add channel member: %v", err)
	}
	envelope := append([]byte{0x01}, bytes.Repeat([]byte{9}, 92)...)
	if err := e.ks.StoreKeyEnvelopes(ctx, e.private.ID, 1, []store.KeyEnvelope{{UserID: shadowID, Envelope: envelope}}); err != nil {
		t.Fatalf("store envelope: %v", err)
	}
	if _, err := store.NewPermissionOverrideStore(e.pool).SetOverride(ctx, &models.PermissionOverride{
		ID: models.NewID(), ChannelID: e.private.ID, UserID: shadowID, Allow: permissions.ViewChannel,
	}); err != nil {
		t.Fatalf("set override: %v", err)
	}
	cache := permissions.NewCache(e.fed.redisClient)
	cache.Set(ctx, shadowID, e.server.ID, e.private.ID, permissions.ViewChannel)

	memberEvents, err := e.nc.SubscribeSync(subjects.ServerMember(e.server.ID))
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	refreshes, err := e.nc.SubscribeSync(subjects.UserSubscription(shadowID))
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}

	if _, err := e.fed.FederationLeave(auth.ContextWithUserID(ctx, shadowID),
		connect.NewRequest(&v1.FederationLeaveRequest{ServerId: e.server.ID})); err != nil {
		t.Fatalf("FederationLeave: %v", err)
	}

	if still, _ := e.cs.IsChannelMember(ctx, e.private.ID, shadowID); still {
		t.Error("after FederationLeave the user is still a member of the private channel")
	}
	if envs, _ := e.ks.GetKeyEnvelopes(ctx, e.private.ID, shadowID); len(envs) != 0 {
		t.Errorf("after FederationLeave %d key envelope(s) for the private channel remain", len(envs))
	}
	var overrides int
	if err := e.pool.QueryRow(ctx, `SELECT count(*) FROM permission_overrides WHERE user_id = $1`, shadowID).Scan(&overrides); err != nil || overrides != 0 {
		t.Errorf("after FederationLeave %d permission override(s) for the user remain (%v)", overrides, err)
	}

	event := nextEvent(t, memberEvents)
	if rm := event.GetMemberRemove(); rm.GetUserId() != shadowID || rm.GetServerId() != e.server.ID {
		t.Errorf("member event = %v, want MEMBER_REMOVE of %s from %s", event, shadowID, e.server.ID)
	}
	expectRefresh(t, refreshes, shadowID)

	if again := e.join(t, "remote-1"); again != shadowID {
		t.Fatalf("rejoin made a new shadow user")
	}
	if _, cached := cache.Get(ctx, shadowID, e.server.ID, e.private.ID); cached {
		t.Error("after rejoining the user's earlier permissions are still cached")
	}
	if back, _ := e.cs.IsChannelMember(ctx, e.private.ID, shadowID); back {
		t.Error("rejoining brought the private channel back")
	}
}

func nextEvent(t *testing.T, sub *nats.Subscription) *v1.Event {
	t.Helper()
	msg, err := sub.NextMsg(2 * time.Second)
	if err != nil {
		t.Fatalf("no member event: %v", err)
	}
	var event v1.Event
	if err := proto.Unmarshal(msg.Data, &event); err != nil {
		t.Fatalf("unmarshal event: %v", err)
	}
	return &event
}

// expectRefresh checks the gateway was told to re-check the user's
// subscriptions: an empty message on its subscription subject.
func expectRefresh(t *testing.T, sub *nats.Subscription, userID string) {
	t.Helper()
	msg, err := sub.NextMsg(2 * time.Second)
	switch {
	case err != nil:
		t.Errorf("gateway not told to refresh %s's subscriptions: %v", userID, err)
	case msg.Subject != subjects.UserSubscription(userID) || len(msg.Data) != 0:
		t.Errorf("subscription signal on %s with %d bytes, want an empty one for %s", msg.Subject, len(msg.Data), userID)
	}
}
