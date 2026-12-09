package database

import (
	"errors"
	"net"
	"testing"
	"time"
)

func TestNewScyllaSessionEmptyHosts(t *testing.T) {
	_, err := NewScyllaSession("", "")
	if err == nil {
		t.Error("expected error for empty hosts string")
	}
}

func TestNewScyllaClusterPinsSingleContactPoint(t *testing.T) {
	cluster := newScyllaCluster([]string{"10.43.19.40:9042"}, "meza")
	if cluster.AddressTranslator == nil {
		t.Fatal("single contact point: want an AddressTranslator")
	}
	// What gocql discovers in production: the container IP on the default port.
	ip, port := cluster.AddressTranslator.Translate(net.ParseIP("172.18.0.8"), 9042)
	if !ip.Equal(net.ParseIP("10.43.19.40")) || port != 9042 {
		t.Errorf("Translate = %v:%d, want 10.43.19.40:9042", ip, port)
	}

	// Settings the fix must leave alone.
	if cluster.NumConns != 3 || cluster.Timeout != 2*time.Second || cluster.ConnectTimeout != 5*time.Second {
		t.Errorf("pool settings changed: NumConns=%d Timeout=%v ConnectTimeout=%v",
			cluster.NumConns, cluster.Timeout, cluster.ConnectTimeout)
	}
}

func TestNewScyllaClusterSeveralContactPointsNotPinned(t *testing.T) {
	cluster := newScyllaCluster([]string{"10.0.0.1:9042", "10.0.0.2:9042"}, "")
	if cluster.AddressTranslator != nil {
		t.Error("several contact points: nodes can't all map to one, want no AddressTranslator")
	}
}

func TestContactPointTranslator(t *testing.T) {
	discovered := net.ParseIP("192.168.0.2")

	tests := []struct {
		name     string
		hostPort string
		wantIP   string
		wantPort int
	}{
		{"ip and port", "127.0.0.1:19821", "127.0.0.1", 19821},
		{"ip without port uses default", "127.0.0.1", "127.0.0.1", 9042},
		{"hostname is resolved", "localhost:19821", "127.0.0.1", 19821},
		{"ipv6 literal", "[::1]:9042", "::1", 9042},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tr := newContactPointTranslator(tt.hostPort, 9042)
			ip, port := tr.Translate(discovered, 9042)
			if !ip.Equal(net.ParseIP(tt.wantIP)) || port != tt.wantPort {
				t.Errorf("Translate = %v:%d, want %s:%d", ip, port, tt.wantIP, tt.wantPort)
			}
		})
	}
}

func TestContactPointTranslatorResolutionFailure(t *testing.T) {
	discovered := net.ParseIP("192.168.0.2")
	tr := newContactPointTranslator("scylla.invalid:9042", 9042)

	// Never resolved: leave the address as gocql found it.
	if ip, port := tr.Translate(discovered, 9042); !ip.Equal(discovered) || port != 9042 {
		t.Errorf("unresolved, no previous address: Translate = %v:%d, want it unchanged", ip, port)
	}

	// Resolved before: keep using the last good address.
	tr.lastIP = net.ParseIP("10.43.19.40")
	if ip, _ := tr.Translate(discovered, 9042); !ip.Equal(net.ParseIP("10.43.19.40")) {
		t.Errorf("unresolved, previously 10.43.19.40: Translate = %v", ip)
	}
}

func TestScyllaMonitorCheck(t *testing.T) {
	now := time.Unix(0, 0)
	m := &ScyllaMonitor{now: func() time.Time { return now }}
	errDown := errors.New("gocql: no hosts available in the pool")

	m.record(nil)
	if err := m.Check(30 * time.Second); err != nil {
		t.Fatalf("healthy: Check = %v", err)
	}

	m.record(errDown)
	now = now.Add(29 * time.Second)
	m.record(errDown)
	if err := m.Check(30 * time.Second); err != nil {
		t.Errorf("unhealthy for 29s, grace 30s: Check = %v, want nil", err)
	}

	now = now.Add(time.Second)
	m.record(errDown)
	if err := m.Check(30 * time.Second); !errors.Is(err, errDown) {
		t.Errorf("unhealthy for 30s: Check = %v, want it to wrap %v", err, errDown)
	}

	m.record(nil)
	if err := m.Check(30 * time.Second); err != nil {
		t.Errorf("recovered: Check = %v", err)
	}
	if !m.unhealthySince.IsZero() {
		t.Error("recovered: unhealthySince not reset")
	}
}
