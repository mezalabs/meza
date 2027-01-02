package main

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/redis/go-redis/v9"
	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
)

func (o *outage) deleteAccount(access, authKey string) error {
	return o.deleteAccountRequest(access, &v1.DeleteAccountRequest{AuthKey: []byte(authKey)})
}

func (o *outage) deleteAccountRequest(access string, msg *v1.DeleteAccountRequest) error {
	req := connect.NewRequest(msg)
	req.Header().Set("Authorization", "Bearer "+access)
	_, err := o.client.DeleteAccount(context.Background(), req)
	return err
}

func TestDeleteAccountSignsOutEverywhere(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "password")
	var closed []string
	o.svc.blockRetrier.closeSockets = func(id string) { closed = append(closed, id) }
	laptopAccess, laptopRefresh := o.signIn(t, "laptop")
	// A member of someone else's server, whose members hear of it.
	ctx := context.Background()
	owner, serverID := models.NewID(), models.NewID()
	for _, step := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO users (id, email, username) VALUES ($1, $1 || '@example.test', 'owner')`, []any{owner}},
		{`INSERT INTO servers (id, name, owner_id) VALUES ($1, 'srv', $2)`, []any{serverID, owner}},
		{`INSERT INTO members (user_id, server_id) VALUES ($1, $3), ($2, $3)`, []any{owner, o.userID, serverID}},
	} {
		if _, err := o.pool.Exec(ctx, step.sql, step.args...); err != nil {
			t.Fatal(err)
		}
	}
	o.svc.nc = testutil.StartTestNATS(t)
	members, err := o.svc.nc.SubscribeSync(subjects.ServerMember(serverID))
	if err != nil {
		t.Fatal(err)
	}

	if err := o.deleteAccount(o.access, "password"); err != nil {
		t.Fatalf("DeleteAccount: %v", err)
	}
	// This device too, at once: the request's own token is refused next.
	o.wantSignedOut(t, "own device", o.access, o.refresh)
	o.wantSignedOut(t, "laptop", laptopAccess, laptopRefresh)
	if slices.Sort(closed); !slices.Equal(closed, []string{"laptop", "phone"}) {
		t.Errorf("closed the sockets of %v, want laptop and phone", closed)
	}
	var name string
	var deletedAt *time.Time
	if err := o.pool.QueryRow(ctx, `SELECT display_name, deleted_at FROM users WHERE id = $1`, o.userID).Scan(&name, &deletedAt); err != nil {
		t.Fatal(err)
	}
	if deletedAt == nil || name != store.DeletedDisplayName {
		t.Errorf("user %q deleted at %v, want the tombstone", name, deletedAt)
	}

	// The server's members get the tombstone's name, then see them go.
	var got []string
	for range 2 {
		msg, err := members.NextMsg(2 * time.Second)
		if err != nil {
			t.Fatalf("after %v: %v", got, err)
		}
		var e v1.Event
		if err := proto.Unmarshal(msg.Data, &e); err != nil {
			t.Fatal(err)
		}
		switch e.Type {
		case v1.EventType_EVENT_TYPE_USER_UPDATE:
			got = append(got, "update:"+e.GetUserUpdate().GetUser().GetDisplayName())
		case v1.EventType_EVENT_TYPE_MEMBER_REMOVE:
			got = append(got, "remove:"+e.GetMemberRemove().GetServerId())
		default:
			got = append(got, e.Type.String())
		}
	}
	if want := []string{"update:" + store.DeletedDisplayName, "remove:" + serverID}; !slices.Equal(got, want) {
		t.Errorf("server members heard %v, want %v", got, want)
	}
}

func TestDeleteAccountRefusals(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "password")
	o.svc.redisClient = redis.NewClient(&redis.Options{Addr: o.redis.Addr()})
	ctx := context.Background()

	wantCode(t, "no password", o.deleteAccount(o.access, ""), connect.CodeInvalidArgument)
	wantCode(t, "wrong password", o.deleteAccount(o.access, "guess"), connect.CodePermissionDenied)

	// While they own servers, the refusal names each one.
	for _, name := range []string{"Book Club", "Climbing"} {
		if _, err := o.pool.Exec(ctx, `INSERT INTO servers (id, name, owner_id) VALUES ($1, $2, $3)`, models.NewID(), name, o.userID); err != nil {
			t.Fatal(err)
		}
	}
	check := func(authKey string) error {
		return o.deleteAccountRequest(o.access, &v1.DeleteAccountRequest{AuthKey: []byte(authKey), CheckOnly: true})
	}
	for name, err := range map[string]error{"delete": o.deleteAccount(o.access, "password"), "check": check("password")} {
		wantCode(t, name+": owns servers", err, connect.CodeFailedPrecondition)
		var refusal *connect.Error
		if !errors.As(err, &refusal) || !strings.Contains(refusal.Message(), "you still own 2 servers: Book Club (") ||
			!strings.Contains(refusal.Message(), "Climbing (") {
			t.Errorf("%s: refusal %v doesn't list the servers", name, err)
		}
	}
	wantCode(t, "check: wrong password", check("guess"), connect.CodePermissionDenied)
	// Still signed in, still there.
	o.wantSession(t, "own device", o.access, o.refresh)

	// Five wrong passwords in five minutes (the two above count; the right
	// ones don't), then even the right password is refused.
	for range 3 {
		wantCode(t, "guess", o.deleteAccount(o.access, "guess"), connect.CodePermissionDenied)
	}
	wantCode(t, "sixth wrong password", o.deleteAccount(o.access, "password"), connect.CodeResourceExhausted)
}

// A check deletes nothing: apps check, leave their federated servers, then
// delete.
func TestDeleteAccountCheckOnly(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "password")
	req := connect.NewRequest(&v1.DeleteAccountRequest{AuthKey: []byte("password"), CheckOnly: true})
	req.Header().Set("Authorization", "Bearer "+o.access)
	res, err := o.client.DeleteAccount(context.Background(), req)
	if err != nil || !res.Msg.CheckedOnly {
		t.Fatalf("check: %v, %v; want checked_only", res, err)
	}
	o.wantSession(t, "own device", o.access, o.refresh)
	var deletedAt *time.Time
	if err := o.pool.QueryRow(context.Background(), `SELECT deleted_at FROM users WHERE id = $1`, o.userID).Scan(&deletedAt); err != nil || deletedAt != nil {
		t.Fatalf("deleted_at = %v, %v after a check", deletedAt, err)
	}
	if err := o.deleteAccount(o.access, "password"); err != nil {
		t.Fatalf("DeleteAccount after the check: %v", err)
	}
}
