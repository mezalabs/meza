package store

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
)

type roleHarness struct {
	*fixture
	roles                *RoleStore
	caller, target       string
	callerRole, low, mid string
}

func newRoleHarness(t *testing.T) *roleHarness {
	t.Helper()
	pool := newTestPool(t)
	f := newFixture(t, pool)
	h := &roleHarness{
		fixture: f, roles: NewRoleStore(pool),
		caller: f.addMember(t, "caller"), target: f.addMember(t, "target"),
		callerRole: models.NewID(), low: models.NewID(), mid: models.NewID(),
	}
	for _, r := range []struct {
		id    string
		pos   int
		perms int64
	}{
		{h.low, 1, permissions.KickMembers},
		{h.mid, 2, permissions.KickMembers},
		{h.callerRole, 3, permissions.ManageRoles | permissions.KickMembers},
	} {
		f.exec(t, `INSERT INTO roles (id, server_id, name, position, permissions) VALUES ($1, $2, $1, $3, $4)`,
			r.id, f.serverID, r.pos, r.perms)
	}
	f.exec(t, `INSERT INTO member_roles (user_id, server_id, role_id) VALUES ($1, $2, $3)`, h.caller, f.serverID, h.callerRole)
	f.exec(t, `INSERT INTO member_roles (user_id, server_id, role_id) VALUES ($1, $2, $3)`, h.target, f.serverID, h.mid)
	return h
}

func roleIDsOf(rs []*models.Role) []string {
	out := make([]string, 0, len(rs))
	for _, r := range rs {
		out = append(out, r.ID)
	}
	slices.Sort(out)
	return out
}

func sorted(s ...string) []string { slices.Sort(s); return s }

func TestSetMemberRolesAuthorize(t *testing.T) {
	h := newRoleHarness(t)
	ctx := context.Background()

	var seen RoleChange
	err := h.roles.SetMemberRoles(ctx, h.caller, h.target, h.serverID, []string{h.low, h.mid},
		func(c RoleChange) error { seen = c; return nil })
	if err != nil {
		t.Fatalf("set: %v", err)
	}
	if got := roleIDsOf(seen.Caller); !slices.Equal(got, []string{h.callerRole}) {
		t.Errorf("Caller = %v", got)
	}
	if got := roleIDsOf(seen.Held); !slices.Equal(got, []string{h.mid}) {
		t.Errorf("Held = %v", got)
	}
	if got := roleIDsOf(seen.Requested); !slices.Equal(got, sorted(h.low, h.mid)) {
		t.Errorf("Requested = %v", got)
	}

	// A refusal is returned as is, and nothing is written.
	refused := errors.New("refused")
	if err := h.roles.SetMemberRoles(ctx, h.caller, h.target, h.serverID, nil,
		func(RoleChange) error { return refused }); err != refused {
		t.Fatalf("refusal: err = %v", err)
	}
	held, _ := h.roles.GetMemberRoles(ctx, h.target, h.serverID)
	if got := roleIDsOf(held); !slices.Equal(got, sorted(h.low, h.mid)) {
		t.Errorf("roles after refusal = %v", got)
	}

	for name, roleIDs := range map[string][]string{
		"unknown":   {"nope"},
		"@everyone": {h.serverID},
	} {
		if err := h.roles.SetMemberRoles(ctx, h.caller, h.target, h.serverID, roleIDs, nil); !errors.Is(err, ErrUnknownRole) {
			t.Errorf("%s: err = %v, want ErrUnknownRole", name, err)
		}
	}
	if err := h.roles.SetMemberRoles(ctx, h.caller, models.NewID(), h.serverID, nil, nil); !errors.Is(err, ErrNotFound) {
		t.Errorf("non-member: err = %v, want ErrNotFound", err)
	}
}

// While SetMemberRoles is between its check and its commit, role edits,
// reorders and changes to the caller's own roles wait for it.
func TestSetMemberRolesHoldsRolesStill(t *testing.T) {
	h := newRoleHarness(t)
	ctx := context.Background()
	other := h.addMember(t, "other")

	concurrent := map[string]func() error{
		"UpdateRole": func() error {
			p := permissions.BanMembers
			_, err := h.roles.UpdateRole(ctx, h.low, nil, &p, nil, nil)
			return err
		},
		"ReorderRoles": func() error {
			_, err := h.roles.ReorderRoles(ctx, h.serverID, []string{h.mid, h.low}, 3)
			return err
		},
		"SetMemberRoles on the caller": func() error {
			return h.roles.SetMemberRoles(ctx, other, h.caller, h.serverID, nil, nil)
		},
	}
	for name, run := range concurrent {
		t.Run(name, func(t *testing.T) {
			done := make(chan error, 1)
			err := h.roles.SetMemberRoles(ctx, h.caller, h.target, h.serverID, []string{h.low},
				func(RoleChange) error {
					go func() { done <- run() }()
					select {
					case err := <-done:
						t.Errorf("%s finished while the check was in flight (err %v)", name, err)
					case <-time.After(300 * time.Millisecond):
					}
					return nil
				})
			if err != nil {
				t.Fatalf("set: %v", err)
			}
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("%s after commit: %v", name, err)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("%s still blocked after commit", name)
			}
		})
	}
}

// A role edit that is mid-transaction when SetMemberRoles starts is waited
// for, and the check sees the edited role.
func TestSetMemberRolesSeesCommittedRoleEdit(t *testing.T) {
	h := newRoleHarness(t)
	ctx := context.Background()

	tx, err := h.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `UPDATE roles SET permissions = $1, position = 5 WHERE id = $2`, permissions.BanMembers, h.low); err != nil {
		t.Fatal(err)
	}

	type result struct {
		seen *models.Role
		err  error
	}
	out := make(chan result, 1)
	go func() {
		var r result
		r.err = h.roles.SetMemberRoles(ctx, h.caller, h.target, h.serverID, []string{h.low},
			func(c RoleChange) error { r.seen = c.Requested[0]; return nil })
		out <- r
	}()
	select {
	case r := <-out:
		t.Fatalf("SetMemberRoles ran past an uncommitted role edit: %+v", r)
	case <-time.After(300 * time.Millisecond):
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	r := <-out
	if r.err != nil {
		t.Fatalf("set: %v", r.err)
	}
	if r.seen.Permissions != permissions.BanMembers || r.seen.Position != 5 {
		t.Errorf("check saw %+v, want the committed edit", r.seen)
	}
}

// A caller whose timeout is running is reported as timed out, read under the
// same lock as their roles: a timeout that is mid-transaction is waited for.
func TestSetMemberRolesSeesCallerTimeout(t *testing.T) {
	h := newRoleHarness(t)
	ctx := context.Background()
	timedOut := func() bool {
		t.Helper()
		var seen RoleChange
		if err := h.roles.SetMemberRoles(ctx, h.caller, h.target, h.serverID, []string{h.low},
			func(c RoleChange) error { seen = c; return nil }); err != nil {
			t.Fatalf("set: %v", err)
		}
		return seen.CallerTimedOut
	}
	setTimeout := func(userID, until string) {
		t.Helper()
		h.exec(t, `UPDATE members SET timed_out_until = now() + $3::interval WHERE server_id = $1 AND user_id = $2`, h.serverID, userID, until)
	}

	setTimeout(h.target, "1 hour")
	if timedOut() {
		t.Error("the target's timeout counted as the caller's")
	}
	setTimeout(h.caller, "-1 minute")
	if timedOut() {
		t.Error("an expired timeout counted")
	}

	tx, err := h.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `UPDATE members SET timed_out_until = now() + interval '1 hour' WHERE server_id = $1 AND user_id = $2`, h.serverID, h.caller); err != nil {
		t.Fatal(err)
	}
	got := make(chan bool, 1)
	go func() {
		seen := false
		_ = h.roles.SetMemberRoles(ctx, h.caller, h.target, h.serverID, nil,
			func(c RoleChange) error { seen = c.CallerTimedOut; return nil })
		got <- seen
	}()
	select {
	case <-got:
		t.Fatal("SetMemberRoles ran past an uncommitted timeout")
	case <-time.After(200 * time.Millisecond):
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if !<-got {
		t.Error("the committed timeout was not seen")
	}
}
