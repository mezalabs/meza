package store

import (
	"context"
	"slices"
	"testing"

	"github.com/mezalabs/meza/internal/models"
)

// CompleteOnboarding assigns only self-assignable roles, and never @everyone,
// whose membership is implicit and must not be stored in member_roles.
func TestCompleteOnboarding_RoleValidation(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	user := f.addMember(t, "newcomer")

	pickable, locked := models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO roles (id, server_id, name, position, is_self_assignable) VALUES ($1, $2, 'pickable', 1, true)`, pickable, f.serverID)
	f.exec(t, `INSERT INTO roles (id, server_id, name, position) VALUES ($1, $2, 'locked', 2)`, locked, f.serverID)
	// Simulate @everyone having been made self-assignable before the API refused it.
	f.exec(t, `UPDATE roles SET is_self_assignable = true WHERE id = $1`, f.serverID)

	_, _, skipped, err := NewChatStore(f.pool).CompleteOnboarding(ctx, user, f.serverID, nil,
		[]string{pickable, locked, f.serverID})
	if err != nil {
		t.Fatalf("CompleteOnboarding: %v", err)
	}
	slices.Sort(skipped)
	want := []string{locked, f.serverID}
	slices.Sort(want)
	if !slices.Equal(skipped, want) {
		t.Errorf("skipped = %v, want %v", skipped, want)
	}

	rows, err := f.pool.Query(ctx, `SELECT role_id FROM member_roles WHERE user_id = $1 AND server_id = $2`, user, f.serverID)
	if err != nil {
		t.Fatalf("query member_roles: %v", err)
	}
	var assigned []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("scan: %v", err)
		}
		assigned = append(assigned, id)
	}
	rows.Close()
	if !slices.Equal(assigned, []string{pickable}) {
		t.Errorf("assigned roles = %v, want only %v", assigned, []string{pickable})
	}
}
