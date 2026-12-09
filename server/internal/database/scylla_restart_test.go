package database

import (
	"context"
	"net"
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"
)

// TestScyllaSessionRecoversAfterRestart restarts a real Scylla container under
// a live session and checks that queries come back, through the contact point.
//
// It needs Docker and a Scylla it may restart, so it is opt-in:
//
//	eval "$(bash scripts/ports.sh dev)"
//	docker compose -p "$MEZA_STACK_ID" -f deploy/docker/docker-compose.yml up -d --wait scylla
//	cd server && MEZA_TEST_SCYLLA_HOSTS=127.0.0.1:$MEZA_SCYLLA_PORT \
//	  MEZA_TEST_SCYLLA_CONTAINER=$MEZA_STACK_ID-scylla-1 \
//	  go test ./internal/database -run TestScyllaSessionRecoversAfterRestart -v
//
// The dev compose file connects the way production does: the test dials the
// published port, and Scylla advertises its container IP as rpc_address. On a
// Linux host that container IP is routable, so before the fix queries also
// recovered here, through rpc_address:9042. Asserting the address each query
// used is what catches the bug. In production that address is unroutable and
// the session stayed down.
func TestScyllaSessionRecoversAfterRestart(t *testing.T) {
	hosts := os.Getenv("MEZA_TEST_SCYLLA_HOSTS")
	container := os.Getenv("MEZA_TEST_SCYLLA_CONTAINER")
	if hosts == "" || container == "" {
		t.Skip("MEZA_TEST_SCYLLA_HOSTS and MEZA_TEST_SCYLLA_CONTAINER not set; skipping Scylla restart test")
	}
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("docker not on PATH")
	}

	contactHost, contactPortStr, err := net.SplitHostPort(hosts)
	if err != nil {
		t.Fatalf("MEZA_TEST_SCYLLA_HOSTS must be one host:port: %v", err)
	}
	contact := newContactPointTranslator(hosts, 9042)
	contactIP, contactPort := contact.Translate(nil, 0)
	if contactIP == nil {
		t.Fatalf("resolve %s", contactHost)
	}
	t.Logf("contact point %s:%s (%v)", contactHost, contactPortStr, contactIP)

	session, err := NewScyllaSession(hosts, "")
	if err != nil {
		t.Fatalf("NewScyllaSession: %v", err)
	}
	defer session.Close()

	// queryVia runs a probe and returns the address of the node that served it.
	queryVia := func() (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		iter := session.Query("SELECT now() FROM system.local").WithContext(ctx).Iter()
		host := iter.Host()
		if err := iter.Close(); err != nil {
			return "", err
		}
		if host == nil {
			return "", nil
		}
		return net.JoinHostPort(host.ConnectAddress().String(), strconv.Itoa(host.Port())), nil
	}
	want := net.JoinHostPort(contactIP.String(), strconv.Itoa(contactPort))

	if via, err := queryVia(); err != nil {
		t.Fatalf("query before restart: %v", err)
	} else if via != want {
		t.Fatalf("query before restart went to %s, want the contact point %s", via, want)
	}

	monitor := NewScyllaMonitor(session)
	t.Logf("restarting %s", container)
	if out, err := exec.Command("docker", "restart", container).CombinedOutput(); err != nil {
		t.Fatalf("docker restart: %v\n%s", err, out)
	}
	restarted := time.Now()

	// Scylla's CQL port can take a minute or two after a restart. The driver
	// must reconnect on its own: nothing here touches the session.
	var lastErr error
	var recovered time.Time
	for deadline := restarted.Add(4 * time.Minute); time.Now().Before(deadline); time.Sleep(time.Second) {
		monitor.check(context.Background())
		if _, lastErr = queryVia(); lastErr == nil {
			recovered = time.Now()
			break
		}
	}
	if recovered.IsZero() {
		t.Fatalf("no successful query within 4m of the restart; last error: %v", lastErr)
	}
	t.Logf("first successful query %s after docker restart returned", recovered.Sub(restarted).Round(time.Second))

	// The ring refresh that moved the pool runs right after the control
	// connection reconnects, so keep querying for a while after recovery: every
	// query must succeed and must go through the contact point.
	for until := time.Now().Add(20 * time.Second); time.Now().Before(until); time.Sleep(500 * time.Millisecond) {
		via, err := queryVia()
		if err != nil {
			t.Fatalf("query failed after recovery: %v", err)
		}
		if via != want {
			t.Fatalf("query after recovery went to %s, not the contact point %s: "+
				"the driver moved the pool to the address Scylla advertises", via, want)
		}
	}

	monitor.check(context.Background())
	if err := monitor.Check(0); err != nil {
		t.Errorf("monitor still unhealthy after recovery: %v", err)
	}
}
