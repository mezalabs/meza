package store

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

// deleteUser deletes a users row directly, as any future account deletion
// or admin tool would in the end.
func (f *fixture) deleteUser(userID string) error {
	_, err := f.pool.Exec(context.Background(), `DELETE FROM users WHERE id = $1`, userID)
	return err
}

// The database refuses to delete a server's owner: their servers must be
// transferred or deleted through DeleteServer first, never cascaded away.
func TestDeletingServerOwnerIsRefused(t *testing.T) {
	ctx := context.Background()
	pool := newTestPool(t) // one database; each fixture is its own server

	t.Run("refused while they own a server", func(t *testing.T) {
		f := newFixture(t, pool)
		err := f.deleteUser(f.ownerID)
		// By constraint name: the SQLSTATE differs between Postgres
		// versions (23503, or 23001 on Postgres 19).
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.ConstraintName != "servers_owner_id_fkey" {
			t.Fatalf("delete owner: err = %v, want a servers_owner_id_fkey violation", err)
		}
		if n := f.count(t, `SELECT count(*) FROM servers WHERE id = $1`, f.serverID); n != 1 {
			t.Error("the server was deleted")
		}
	})

	t.Run("allowed after a transfer", func(t *testing.T) {
		f := newFixture(t, pool)
		member := f.addMember(t, "member")
		if _, err := NewChatStore(f.pool).TransferServerOwnership(ctx, f.serverID, f.ownerID, member); err != nil {
			t.Fatalf("transfer: %v", err)
		}
		if err := f.deleteUser(f.ownerID); err != nil {
			t.Fatalf("delete old owner: %v", err)
		}
		if n := f.count(t, `SELECT count(*) FROM servers WHERE id = $1 AND owner_id = $2`, f.serverID, member); n != 1 {
			t.Error("the server is gone or changed hands")
		}
	})

	t.Run("allowed after DeleteServer", func(t *testing.T) {
		f := newFixture(t, pool)
		if err := NewChatStore(f.pool).DeleteServer(ctx, f.serverID, f.ownerID); err != nil {
			t.Fatalf("DeleteServer: %v", err)
		}
		if err := f.deleteUser(f.ownerID); err != nil {
			t.Fatalf("delete owner: %v", err)
		}
	})
}
