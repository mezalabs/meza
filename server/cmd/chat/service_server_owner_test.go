package main

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/nats-io/nats.go"
	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
)

// passwordAuthStore knows each user's password hash and who is federated.
type passwordAuthStore struct {
	store.AuthStorer
	hashes    map[string]string
	federated map[string]bool
}

func (a *passwordAuthStore) GetAuthDataByUserID(_ context.Context, userID string) (*models.AuthData, error) {
	hash, ok := a.hashes[userID]
	if !ok {
		return nil, fmt.Errorf("auth data %w", store.ErrNotFound)
	}
	return &models.AuthData{UserID: userID, AuthKeyHash: hash}, nil
}

func (a *passwordAuthStore) GetUserByID(_ context.Context, userID string) (*models.User, error) {
	return &models.User{ID: userID, IsFederated: a.federated[userID]}, nil
}

// ownerTest is a server owned by owner, with member and a federated member.
type ownerTest struct {
	svc                   *chatService
	chat                  *mockChatStore
	audit                 *mockAuditStore
	nc                    *nats.Conn
	serverID, name        string
	owner, member, remote string
	ownerKey              []byte
	ownerCtx, memberCtx   context.Context
}

func newOwnerTest(t *testing.T) *ownerTest {
	t.Helper()
	o := &ownerTest{owner: models.NewID(), member: models.NewID(), remote: models.NewID(), ownerKey: []byte("owner auth key")}
	hash, err := auth.HashPassword(string(o.ownerKey))
	if err != nil {
		t.Fatal(err)
	}
	memberHash, err := auth.HashPassword("member auth key")
	if err != nil {
		t.Fatal(err)
	}
	roles := newMockRoleStore()
	o.chat = newMockChatStore(roles)
	o.audit = &mockAuditStore{}
	o.nc = testutil.StartTestNATS(t)
	o.svc = newTestChatService(chatServiceConfig{
		ChatStore:               o.chat,
		MessageStore:            newMockMessageStore(),
		RoleStore:               roles,
		PermissionOverrideStore: &mockPermissionOverrideStore{},
		AuthStore: &passwordAuthStore{
			hashes:    map[string]string{o.owner: hash, o.member: memberHash},
			federated: map[string]bool{o.remote: true},
		},
		AuditStore: o.audit,
		NC:         o.nc,
		PermCache:  permissions.NewCache(nil),
	})
	o.ownerCtx = auth.ContextWithUserID(context.Background(), o.owner)
	o.memberCtx = auth.ContextWithUserID(context.Background(), o.member)
	o.name = "Book Club"
	srv, err := o.svc.CreateServer(o.ownerCtx, connect.NewRequest(&v1.CreateServerRequest{Name: o.name}))
	if err != nil {
		t.Fatal(err)
	}
	o.serverID = srv.Msg.Server.Id
	for _, u := range []string{o.member, o.remote} {
		if err := o.chat.AddMember(context.Background(), u, o.serverID); err != nil {
			t.Fatal(err)
		}
	}
	return o
}

func (o *ownerTest) serverExists() bool {
	_, err := o.chat.GetServer(context.Background(), o.serverID)
	return err == nil
}

func wantCode(t *testing.T, err error, code connect.Code) {
	t.Helper()
	if connect.CodeOf(err) != code {
		t.Fatalf("err = %v, want %v", err, code)
	}
}

// Only the owner, with their password and the server's name, deletes it.
func TestDeleteServerRefusals(t *testing.T) {
	o := newOwnerTest(t)
	for name, c := range map[string]struct {
		ctx  context.Context
		req  *v1.DeleteServerRequest
		code connect.Code
	}{
		"a member, even with their own password": {o.memberCtx, &v1.DeleteServerRequest{ServerId: o.serverID, AuthKey: []byte("member auth key"), ConfirmName: o.name}, connect.CodePermissionDenied},
		"the owner, without a password":          {o.ownerCtx, &v1.DeleteServerRequest{ServerId: o.serverID, ConfirmName: o.name}, connect.CodeInvalidArgument},
		"the owner, with a wrong password":       {o.ownerCtx, &v1.DeleteServerRequest{ServerId: o.serverID, AuthKey: []byte("guess"), ConfirmName: o.name}, connect.CodePermissionDenied},
		"the owner, naming it wrong":             {o.ownerCtx, &v1.DeleteServerRequest{ServerId: o.serverID, AuthKey: o.ownerKey, ConfirmName: "book club"}, connect.CodeInvalidArgument},
		"no such server":                         {o.ownerCtx, &v1.DeleteServerRequest{ServerId: models.NewID(), AuthKey: o.ownerKey, ConfirmName: o.name}, connect.CodeNotFound},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := o.svc.DeleteServer(c.ctx, connect.NewRequest(c.req))
			wantCode(t, err, c.code)
			if !o.serverExists() {
				t.Fatal("the server was deleted")
			}
		})
	}
}

// Deleting tells every member's gateway, on the subject they all hear.
func TestDeleteServerAnnouncesIt(t *testing.T) {
	o := newOwnerTest(t)
	sub, err := o.nc.SubscribeSync(subjects.ServerMeta(o.serverID))
	if err != nil {
		t.Fatal(err)
	}
	access, err := o.nc.SubscribeSync(subjects.ServerAccess(o.serverID))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := o.svc.DeleteServer(o.ownerCtx, connect.NewRequest(&v1.DeleteServerRequest{
		ServerId: o.serverID, AuthKey: o.ownerKey, ConfirmName: o.name,
	})); err != nil {
		t.Fatalf("DeleteServer: %v", err)
	}
	if o.serverExists() {
		t.Fatal("the server is still there")
	}
	if event := nextEvent(t, sub); event.Type != v1.EventType_EVENT_TYPE_SERVER_DELETE || event.GetServerDelete().GetServerId() != o.serverID {
		t.Errorf("event = %v, want SERVER_DELETE for the server", event)
	}
	if _, err := access.NextMsg(2 * time.Second); err != nil {
		t.Errorf("voice not told to sweep the server's rooms: %v", err)
	}
}

// Only the owner, with their password, hands the server to a local member;
// then the old owner may leave.
func TestTransferServerOwnership(t *testing.T) {
	o := newOwnerTest(t)
	transfer := func(ctx context.Context, to string, key []byte) error {
		_, err := o.svc.TransferServerOwnership(ctx, connect.NewRequest(&v1.TransferServerOwnershipRequest{
			ServerId: o.serverID, NewOwnerId: to, AuthKey: key,
		}))
		return err
	}
	stranger := models.NewID()

	wantCode(t, transfer(o.memberCtx, o.member, []byte("member auth key")), connect.CodePermissionDenied)
	wantCode(t, transfer(o.ownerCtx, o.member, []byte("guess")), connect.CodePermissionDenied)
	wantCode(t, transfer(o.ownerCtx, o.member, nil), connect.CodeInvalidArgument)
	wantCode(t, transfer(o.ownerCtx, o.owner, o.ownerKey), connect.CodeInvalidArgument)
	wantCode(t, transfer(o.ownerCtx, stranger, o.ownerKey), connect.CodeFailedPrecondition)
	wantCode(t, transfer(o.ownerCtx, o.remote, o.ownerKey), connect.CodeFailedPrecondition)

	_, err := o.svc.LeaveServer(o.ownerCtx, connect.NewRequest(&v1.LeaveServerRequest{ServerId: o.serverID}))
	wantCode(t, err, connect.CodeFailedPrecondition)

	updates, err := o.nc.SubscribeSync(subjects.ServerMeta(o.serverID))
	if err != nil {
		t.Fatal(err)
	}
	access, err := o.nc.SubscribeSync(subjects.ServerAccess(o.serverID))
	if err != nil {
		t.Fatal(err)
	}
	if err := transfer(o.ownerCtx, o.member, o.ownerKey); err != nil {
		t.Fatalf("transfer: %v", err)
	}
	if srv, _ := o.chat.GetServer(context.Background(), o.serverID); srv.OwnerID != o.member {
		t.Fatalf("owner = %s, want the member", srv.OwnerID)
	}
	if got := o.transfers(); len(got) != 1 {
		t.Fatalf("%d ownership transfer audit entries, want 1 (refusals record none)", len(got))
	} else if e := got[0]; e.ServerID != o.serverID || e.ActorID != o.owner ||
		e.TargetID == nil || *e.TargetID != o.member || e.TargetType == nil || *e.TargetType != auditTargetUser ||
		!strings.Contains(string(e.Metadata), `"previous_owner_id":"`+o.owner+`"`) {
		t.Errorf("audit entry = %+v, metadata %s; want the owner handing the server to the member", e, e.Metadata)
	}
	if got := nextEvent(t, updates).GetServerUpdate().GetServer().GetOwnerId(); got != o.member {
		t.Errorf("server update owner = %q, want the member", got)
	}
	if _, err := access.NextMsg(2 * time.Second); err != nil {
		t.Errorf("gateways not told to recheck channel access: %v", err)
	}

	// The old owner has no say any more, and can leave.
	wantCode(t, transfer(o.ownerCtx, o.owner, o.ownerKey), connect.CodePermissionDenied)
	if _, err := o.svc.LeaveServer(o.ownerCtx, connect.NewRequest(&v1.LeaveServerRequest{ServerId: o.serverID})); err != nil {
		t.Fatalf("old owner leaving: %v", err)
	}
}

// nextEvent waits for the next event published on sub.
func nextEvent(t *testing.T, sub *nats.Subscription) *v1.Event {
	t.Helper()
	msg, err := sub.NextMsg(2 * time.Second)
	if err != nil {
		t.Fatalf("no event: %v", err)
	}
	var event v1.Event
	if err := proto.Unmarshal(msg.Data, &event); err != nil {
		t.Fatal(err)
	}
	return &event
}

// transfers returns the ownership transfer entries in the audit log.
func (o *ownerTest) transfers() []*models.AuditLogEntry {
	var out []*models.AuditLogEntry
	for _, e := range o.audit.snapshot() {
		if e.Action == auditServerOwnershipTransfer {
			out = append(out, e)
		}
	}
	return out
}
