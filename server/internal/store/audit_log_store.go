package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
)

// metadataParam converts json.RawMessage ([]byte) to *string so pgx v5
// sends it as text instead of bytea, which PostgreSQL can cast to jsonb.
func metadataParam(m json.RawMessage) *string {
	if m == nil {
		return nil
	}
	s := string(m)
	return &s
}

// AuditLogStore implements AuditLogStorer using PostgreSQL.
type AuditLogStore struct {
	pool *pgxpool.Pool
}

// NewAuditLogStore creates a new AuditLogStore backed by a pgxpool.Pool.
func NewAuditLogStore(pool *pgxpool.Pool) *AuditLogStore {
	return &AuditLogStore{pool: pool}
}

// CreateEntry inserts an entry. Writing the same ID again does nothing, so a
// caller may retry a write whose outcome it didn't learn.
func (s *AuditLogStore) CreateEntry(ctx context.Context, entry *models.AuditLogEntry) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`INSERT INTO audit_log (id, server_id, action, actor_id, target_id, target_type, metadata, created_at)
		 VALUES ($1, $2, $3, NULLIF($4, ''), $5, $6, $7, $8)
		 ON CONFLICT (id) DO NOTHING`,
		entry.ID, entry.ServerID, entry.Action, entry.ActorID,
		entry.TargetID, entry.TargetType, metadataParam(entry.Metadata), entry.CreatedAt,
	)
	if err != nil {
		return fmt.Errorf("insert audit log entry: %w", err)
	}
	return nil
}

// ListEntries returns a server's entries newest first, those with an ID below
// filter.Before when it is set, and only filter.Action's or filter.ActorID's
// when those are. An entry whose moderator's account is gone has an empty
// ActorID.
func (s *AuditLogStore) ListEntries(ctx context.Context, serverID string, filter AuditLogFilter, limit int) ([]*models.AuditLogEntry, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	// Only the filters that are set go in the query, so each shape gets a
	// range scan on its index even under a generic plan.
	query := `SELECT id, server_id, action, COALESCE(actor_id, ''), target_id, target_type, metadata, created_at
		 FROM audit_log WHERE server_id = $1`
	args := []any{serverID}
	for _, f := range []struct{ cond, val string }{
		{"id <", filter.Before},
		{"action =", filter.Action},
		{"actor_id =", filter.ActorID},
	} {
		if f.val != "" {
			args = append(args, f.val)
			query += fmt.Sprintf(" AND %s $%d", f.cond, len(args))
		}
	}
	args = append(args, limit)
	query += fmt.Sprintf(" ORDER BY id DESC LIMIT $%d", len(args))

	rows, err := s.pool.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query audit log: %w", err)
	}
	defer rows.Close()

	var entries []*models.AuditLogEntry
	for rows.Next() {
		var e models.AuditLogEntry
		if err := rows.Scan(&e.ID, &e.ServerID, &e.Action, &e.ActorID, &e.TargetID, &e.TargetType, &e.Metadata, &e.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan audit log entry: %w", err)
		}
		entries = append(entries, &e)
	}
	return entries, rows.Err()
}

// DeleteEntriesBefore deletes up to limit entries, of any server, written
// before cutoff, and returns how many went. IDs are ULIDs, so this walks the
// primary key rather than created_at. Rows another replica is deleting are
// skipped, not waited for.
func (s *AuditLogStore) DeleteEntriesBefore(ctx context.Context, cutoff time.Time, limit int) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tag, err := s.pool.Exec(ctx,
		`DELETE FROM audit_log WHERE id IN (
		   SELECT id FROM audit_log WHERE id < $1 ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED
		 )`,
		models.FirstIDAt(cutoff), limit,
	)
	if err != nil {
		return 0, fmt.Errorf("delete old audit log entries: %w", err)
	}
	return tag.RowsAffected(), nil
}
