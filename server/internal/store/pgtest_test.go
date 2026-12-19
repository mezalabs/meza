package store

import (
	"context"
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

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/migrations"
)

// newTestPool creates a fresh, fully migrated database on the Postgres named
// by MEZA_TEST_POSTGRES_URL and drops it when the test ends. Tests that need
// real Postgres semantics (locks, constraints, triggers) skip without it,
// except in CI, where skipping would hide them: there they fail.
//
//	MEZA_TEST_POSTGRES_URL=postgres://meza:meza@localhost:5432/meza?sslmode=disable go test ./internal/store/
func newTestPool(t *testing.T) *pgxpool.Pool {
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
	dbName := fmt.Sprintf("meza_test_%d", time.Now().UnixNano())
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

// fixture is a server with one text channel and a few members.
type fixture struct {
	pool      *pgxpool.Pool
	serverID  string
	channelID string
	ownerID   string
}

func newFixture(t *testing.T, pool *pgxpool.Pool) *fixture {
	t.Helper()
	f := &fixture{pool: pool, serverID: models.NewID(), channelID: models.NewID()}
	f.ownerID = f.addUser(t, "owner")
	f.exec(t, `INSERT INTO servers (id, name, owner_id) VALUES ($1, 'srv', $2)`, f.serverID, f.ownerID)
	// @everyone shares the server's ID.
	f.exec(t, `INSERT INTO roles (id, server_id, name, permissions) VALUES ($1, $1, '@everyone', $2)`,
		f.serverID, permissions.DefaultEveryonePermissions)
	f.exec(t, `INSERT INTO members (user_id, server_id) VALUES ($1, $2)`, f.ownerID, f.serverID)
	f.exec(t, `INSERT INTO channels (id, server_id, name, type) VALUES ($1, $2, 'design', 1)`, f.channelID, f.serverID)
	return f
}

func (f *fixture) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
}

func (f *fixture) addUser(t *testing.T, name string) string {
	t.Helper()
	id := models.NewID()
	f.exec(t, `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`, id, id+"@example.test", strings.ToLower(name+id[len(id)-6:]))
	return id
}

func (f *fixture) addMember(t *testing.T, name string) string {
	t.Helper()
	id := f.addUser(t, name)
	f.exec(t, `INSERT INTO members (user_id, server_id) VALUES ($1, $2)`, id, f.serverID)
	return id
}

// completedUpload inserts a finished, never-linked chat upload.
func (f *fixture) completedUpload(t *testing.T, uploaderID, filename string) string {
	t.Helper()
	id := models.NewID()
	f.exec(t,
		`INSERT INTO attachments (id, uploader_id, upload_purpose, object_key, filename, status, completed_at)
		 VALUES ($1, $2, 'chat_attachment', $3, $4, 'completed', now() - interval '2 days')`,
		id, uploaderID, "uploads/"+uploaderID+"/"+id+"/"+filename, filename)
	return id
}

func (f *fixture) attachment(t *testing.T, id string) *models.Attachment {
	t.Helper()
	a, err := NewMediaStore(f.pool).GetAttachment(context.Background(), id)
	if err != nil {
		t.Fatalf("get attachment %s: %v", id, err)
	}
	return a
}

func (f *fixture) releasedAt(t *testing.T, id string) *time.Time {
	t.Helper()
	var ts *time.Time
	if err := f.pool.QueryRow(context.Background(),
		`SELECT space_released_at FROM attachments WHERE id = $1`, id).Scan(&ts); err != nil {
		t.Fatalf("read released_at: %v", err)
	}
	return ts
}
