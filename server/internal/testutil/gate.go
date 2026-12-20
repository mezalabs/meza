package testutil

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Gate stops statements partway through, so a test can run another one at
// exactly that point. Only statements run on Pool stop at it.
type Gate struct {
	Pool *pgxpool.Pool

	t      *testing.T
	direct *pgxpool.Pool
	open   func()
}

// NewGate adds a closed gate to the database of pool. The trigger says where
// to stop, for example "BEFORE INSERT ON t FOR EACH ROW"; a BEFORE ... FOR
// EACH STATEMENT trigger stops a statement once it has its snapshot but before
// it has touched a row.
func NewGate(t *testing.T, pool *pgxpool.Pool, trigger string) *Gate {
	t.Helper()
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `
		CREATE FUNCTION test_gate() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			PERFORM pg_advisory_xact_lock_shared(152);
			RETURN COALESCE(NEW, OLD);
		END $$`); err != nil {
		t.Fatalf("create gate function: %v", err)
	}
	if _, err := pool.Exec(ctx, `CREATE TRIGGER test_gate `+trigger+`
		WHEN (current_setting('application_name') = 'gated') EXECUTE FUNCTION test_gate()`); err != nil {
		t.Fatalf("create gate trigger: %v", err)
	}

	cfg := pool.Config()
	cfg.ConnConfig.RuntimeParams["application_name"] = "gated"
	gated, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connect gated pool: %v", err)
	}
	t.Cleanup(gated.Close)

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("close gate: %v", err)
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(152)`); err != nil {
		t.Fatalf("close gate: %v", err)
	}
	g := &Gate{Pool: gated, t: t, direct: pool, open: func() { _ = tx.Rollback(ctx) }}
	t.Cleanup(g.open)
	return g
}

// Open lets everything waiting at the gate, and everything after it, through.
func (g *Gate) Open() { g.open() }

// Race starts first on its way to the gate, starts second once first is
// stopped there, and opens the gate once second has either finished or is
// waiting for a lock. It returns both results.
func (g *Gate) Race(first, second func() error) (firstErr, secondErr error) {
	g.t.Helper()
	a, b := make(chan error, 1), make(chan error, 1)
	go func() { a <- first() }()
	if WaitBlocked(g.t, g.direct, 1, a) {
		g.t.Fatalf("first finished without reaching the gate: %v", <-a)
	}
	go func() { b <- second() }()
	WaitBlocked(g.t, g.direct, 2, b)
	g.Open()
	return <-a, <-b
}

// WaitBlocked returns once n sessions of the pool's database are waiting for a
// lock (false) or done has a result, which it leaves there (true).
func WaitBlocked(t *testing.T, pool *pgxpool.Pool, n int, done chan error) bool {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for {
		if len(done) > 0 {
			return true
		}
		var blocked int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`).Scan(&blocked); err != nil {
			t.Fatalf("waiting for %d blocked sessions: %v", n, err)
		}
		if blocked >= n {
			return false
		}
	}
}
