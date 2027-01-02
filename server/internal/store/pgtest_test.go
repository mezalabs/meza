package store

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/testutil"
)

// newTestPool is testutil.NewPostgres.
func newTestPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	return testutil.NewPostgres(t)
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
	return f.completedUploadFor(t, uploaderID, filename, "chat_attachment")
}

// completedUploadFor is completedUpload for an upload of another purpose.
func (f *fixture) completedUploadFor(t *testing.T, uploaderID, filename, purpose string) string {
	t.Helper()
	id := models.NewID()
	f.exec(t,
		`INSERT INTO attachments (id, uploader_id, upload_purpose, object_key, filename, status, completed_at)
		 VALUES ($1, $2, $3, $4, $5, 'completed', now() - interval '2 days')`,
		id, uploaderID, purpose, "uploads/"+uploaderID+"/"+id+"/"+filename, filename)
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

// awaitLockWait returns once a session on the test database waits on a lock,
// as the operation reporting on done (what) should; it fails if done reports
// first.
func (f *fixture) awaitLockWait(t *testing.T, done <-chan error, what string) {
	t.Helper()
	for {
		var waiting bool
		if err := f.pool.QueryRow(context.Background(),
			`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
			                 WHERE datname = current_database() AND wait_event_type = 'Lock')`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			return
		}
		select {
		case err := <-done:
			t.Fatalf("%s didn't wait on a lock: %v", what, err)
		case <-time.After(10 * time.Millisecond):
		}
	}
}
