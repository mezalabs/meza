package database

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gocql/gocql"
)

// defaultScyllaPort is the CQL port gocql assumes when a host has none.
const defaultScyllaPort = 9042

// NewScyllaSession creates a new ScyllaDB session with startup retry.
// Retries with exponential backoff for up to 2 minutes to handle cases where
// ScyllaDB is still starting (typically takes 60-120s after a cold start).
// The keyspace parameter is optional; pass empty string to connect without a keyspace.
//
// With a single contact point, every address the driver discovers is mapped
// back to that contact point (see contactPointTranslator), so the session
// keeps working when Scylla advertises an address this process can't reach.
func NewScyllaSession(hosts string, keyspace string) (*gocql.Session, error) {
	if hosts == "" {
		return nil, fmt.Errorf("scylla hosts string is empty")
	}

	hostList := strings.Split(hosts, ",")

	backoff := time.Second
	deadline := time.Now().Add(2 * time.Minute)

	for {
		session, err := newScyllaCluster(hostList, keyspace).CreateSession()
		if err == nil {
			return session, nil
		}

		if time.Now().After(deadline) {
			return nil, fmt.Errorf("scylla connection failed after 2m: %w", err)
		}

		slog.Warn("scylla not ready, retrying", "err", err, "backoff", backoff)
		time.Sleep(backoff)
		backoff = min(backoff*2, 30*time.Second)
	}
}

func newScyllaCluster(hostList []string, keyspace string) *gocql.ClusterConfig {
	cluster := gocql.NewCluster(hostList...)

	if keyspace != "" {
		cluster.Keyspace = keyspace
	}

	cluster.Consistency = gocql.One
	cluster.NumConns = 3
	cluster.ConnectTimeout = 5 * time.Second
	cluster.Timeout = 2 * time.Second
	cluster.RetryPolicy = &gocql.ExponentialBackoffRetryPolicy{
		NumRetries: 3,
		Min:        100 * time.Millisecond,
		Max:        1 * time.Second,
	}

	if len(hostList) == 1 {
		cluster.AddressTranslator = newContactPointTranslator(hostList[0], cluster.Port)
	}

	return cluster
}

// contactPointTranslator maps every node address gocql discovers to the
// single configured contact point.
//
// Without it, gocql v1.7.0 builds the local node from system.local with its
// rpc_address and the default port whenever it refreshes the ring, which it
// does after every control-connection reconnect. It then treats the
// difference from the contact point as an IP change and moves the whole
// connection pool to rpc_address:9042. In production that is the Scylla
// container's Docker IP, which pods can't route to: after a Scylla restart
// the pool never refills and every query fails with "no hosts available in
// the pool", while the control connection (still on the contact point) looks
// healthy and logs nothing.
//
// The mapping is only correct while every node is reached through the one
// contact point, so it is only installed when exactly one host is configured.
// With several hosts, their advertised rpc_address must be routable.
type contactPointTranslator struct {
	host string
	port int

	mu     sync.Mutex
	lastIP net.IP
}

func newContactPointTranslator(hostPort string, defaultPort int) *contactPointTranslator {
	host, port := strings.TrimSpace(hostPort), defaultPort
	if h, p, err := net.SplitHostPort(host); err == nil {
		if n, err := strconv.Atoi(p); err == nil {
			host, port = h, n
		}
	}
	if port == 0 {
		port = defaultScyllaPort
	}
	return &contactPointTranslator{host: host, port: port}
}

// Translate resolves the contact point on every call, so a DNS change (a
// recreated Service, say) is followed. If resolution fails it keeps the last
// address that resolved, and failing that leaves the address untouched.
func (t *contactPointTranslator) Translate(addr net.IP, port int) (net.IP, int) {
	ip := t.resolve()

	t.mu.Lock()
	defer t.mu.Unlock()
	if ip != nil {
		t.lastIP = ip
	} else if t.lastIP != nil {
		ip = t.lastIP
	} else {
		return addr, port
	}
	return ip, t.port
}

func (t *contactPointTranslator) resolve() net.IP {
	if ip := net.ParseIP(t.host); ip != nil {
		return ip
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", t.host)
	if err != nil || len(ips) == 0 {
		slog.Warn("scylla: resolving contact point failed", "host", t.host, "err", err)
		return nil
	}
	// Prefer IPv4 for a name with both, such as localhost.
	for _, ip := range ips {
		if v4 := ip.To4(); v4 != nil {
			return v4
		}
	}
	return ips[0]
}
