package testutil

import (
	"context"
	"crypto/rand"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/migrations"
)

// NewPostgres creates a fresh, fully migrated database on the Postgres named
// by MEZA_TEST_POSTGRES_URL and drops it when the test ends. Tests that need
// real Postgres semantics (locks, constraints, triggers) skip without it,
// except in CI, where skipping would hide them: there they fail.
//
//	MEZA_TEST_POSTGRES_URL=postgres://meza:meza@localhost:5432/meza?sslmode=disable go test ./internal/store/ ./cmd/chat/
func NewPostgres(t *testing.T) *pgxpool.Pool {
	t.Helper()
	base := os.Getenv("MEZA_TEST_POSTGRES_URL")
	if base == "" {
		if os.Getenv("CI") != "" {
			t.Fatal("MEZA_TEST_POSTGRES_URL not set: CI must run the Postgres tests, not skip them")
		}
		t.Skip("MEZA_TEST_POSTGRES_URL not set; skipping Postgres integration test")
	}
	ctx := context.Background()

	admin, err := pgx.Connect(ctx, base)
	if err != nil {
		t.Fatalf("connect admin: %v", err)
	}
	// Packages run at once, each in its own process, and macOS's clock ticks
	// in microseconds: the time alone could name two tests' databases alike.
	dbName := fmt.Sprintf("meza_test_%d_%s", time.Now().Unix(), strings.ToLower(rand.Text()[:12]))
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+dbName); err != nil {
		t.Fatalf("create database: %v", err)
	}
	t.Cleanup(func() {
		_, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+dbName+" WITH (FORCE)")
		_ = admin.Close(context.Background())
	})

	u, err := url.Parse(base)
	if err != nil {
		t.Fatalf("parse url: %v", err)
	}
	u.Path = "/" + dbName
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(pool.Close)

	applyMigrations(t, pool)
	return pool
}

func applyMigrations(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	entries, err := fs.ReadDir(migrations.PostgresFS, ".")
	if err != nil {
		t.Fatalf("read migrations: %v", err)
	}
	type mig struct {
		version int64
		name    string
	}
	var ms []mig
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".up.sql") {
			continue
		}
		v, err := strconv.ParseInt(strings.SplitN(e.Name(), "_", 2)[0], 10, 64)
		if err != nil {
			t.Fatalf("migration %s: %v", e.Name(), err)
		}
		ms = append(ms, mig{v, e.Name()})
	}
	sort.Slice(ms, func(i, j int) bool { return ms[i].version < ms[j].version })
	for _, m := range ms {
		sql, err := fs.ReadFile(migrations.PostgresFS, m.name)
		if err != nil {
			t.Fatalf("read %s: %v", m.name, err)
		}
		if _, err := pool.Exec(context.Background(), string(sql)); err != nil {
			t.Fatalf("apply %s: %v", m.name, err)
		}
	}
}
