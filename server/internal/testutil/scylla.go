package testutil

import (
	"os"
	"testing"

	"github.com/gocql/gocql"

	"github.com/mezalabs/meza/internal/database"
)

// NewScylla connects to the Scylla named by MEZA_TEST_SCYLLA_HOSTS, whose
// meza keyspace must have the migrations applied, and skips the test when it
// is unset. Against a worktree's stack:
//
//	cd server && eval "$(WORKTREE_ID=<id> bash ../scripts/ports.sh)" && \
//	  MEZA_TEST_SCYLLA_HOSTS=127.0.0.1:$MEZA_SCYLLA_PORT go test -count=1 ./...
func NewScylla(t *testing.T) *gocql.Session {
	t.Helper()
	hosts := os.Getenv("MEZA_TEST_SCYLLA_HOSTS")
	if hosts == "" {
		t.Skip("MEZA_TEST_SCYLLA_HOSTS not set; skipping Scylla integration test")
	}
	session, err := database.NewScyllaSession(hosts, "meza")
	if err != nil {
		t.Fatalf("NewScyllaSession: %v", err)
	}
	t.Cleanup(session.Close)
	return session
}
