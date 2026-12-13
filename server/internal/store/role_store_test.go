package store

import (
	"context"
	"errors"
	"testing"

	"github.com/mezalabs/meza/internal/models"
)

// SetMemberRoles refuses when the member's roles are no longer the ones the
// caller checked, so a change that lands between the check and the write
// isn't overwritten.
func TestSetMemberRolesExpected(t *testing.T) {
	pool := newTestPool(t)
	f := newFixture(t, pool)
	roles := NewRoleStore(pool)
	ctx := context.Background()

	target := f.addMember(t, "target")
	a, b := models.NewID(), models.NewID()
	for i, id := range []string{a, b} {
		f.exec(t, `INSERT INTO roles (id, server_id, name, position) VALUES ($1, $2, $3, $4)`, id, f.serverID, id, i+1)
	}

	// From no roles: nil skips the check, an empty set matches.
	if err := roles.SetMemberRoles(ctx, target, f.serverID, []string{}, []string{a}); err != nil {
		t.Fatalf("set from empty: %v", err)
	}
	// Stale: the caller thinks the member has none.
	if err := roles.SetMemberRoles(ctx, target, f.serverID, []string{}, nil); !errors.Is(err, ErrRolesChanged) {
		t.Fatalf("stale expected: err = %v, want ErrRolesChanged", err)
	}
	// Current, in any order with duplicates.
	if err := roles.SetMemberRoles(ctx, target, f.serverID, []string{a, a}, []string{b, a}); err != nil {
		t.Fatalf("current expected: %v", err)
	}
	if err := roles.SetMemberRoles(ctx, target, f.serverID, []string{a}, nil); !errors.Is(err, ErrRolesChanged) {
		t.Fatalf("subset expected: err = %v, want ErrRolesChanged", err)
	}
	if err := roles.SetMemberRoles(ctx, target, f.serverID, nil, nil); err != nil {
		t.Fatalf("unchecked: %v", err)
	}
	got, err := roles.GetMemberRoles(ctx, target, f.serverID)
	if err != nil || len(got) != 0 {
		t.Fatalf("roles after clear = %v, err %v", got, err)
	}
}
