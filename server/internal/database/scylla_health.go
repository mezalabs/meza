package database

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/gocql/gocql"
	"github.com/prometheus/client_golang/prometheus"
)

var scyllaHealthyGauge = prometheus.NewGauge(prometheus.GaugeOpts{
	Name: "meza_scylla_session_healthy",
	Help: "1 while the ScyllaDB session answers queries, 0 while it doesn't. Set by a probe query every few seconds.",
})

// Registered by the first NewScyllaMonitor, so services without Scylla don't
// export a gauge that reads as unhealthy.
var registerScyllaGauge sync.Once

const (
	scyllaProbeInterval = 5 * time.Second
	scyllaProbeTimeout  = 5 * time.Second
	// While unhealthy, repeat the error log this often so a stuck session
	// can't go quiet in the logs.
	scyllaUnhealthyLogEvery = time.Minute
)

// ScyllaMonitor probes a gocql session with a cheap query through the
// connection pool, the same path the stores use. It exports
// meza_scylla_session_healthy, logs when the session becomes unhealthy, keeps
// logging while it stays so, and logs when it recovers.
//
// It only observes: recovery is the driver's job (see NewScyllaSession).
type ScyllaMonitor struct {
	probe func(context.Context) error
	now   func() time.Time

	mu             sync.Mutex
	unhealthySince time.Time // zero while healthy
	lastErr        error
	lastLogged     time.Time
}

// NewScyllaMonitor returns a monitor for session. Call Run to start probing.
func NewScyllaMonitor(session *gocql.Session) *ScyllaMonitor {
	registerScyllaGauge.Do(func() { prometheus.MustRegister(scyllaHealthyGauge) })
	scyllaHealthyGauge.Set(1)
	return &ScyllaMonitor{
		now: time.Now,
		probe: func(ctx context.Context) error {
			return session.Query("SELECT now() FROM system.local").WithContext(ctx).Exec()
		},
	}
}

// Run probes until ctx is done.
func (m *ScyllaMonitor) Run(ctx context.Context) {
	t := time.NewTicker(scyllaProbeInterval)
	defer t.Stop()
	for {
		m.check(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (m *ScyllaMonitor) check(ctx context.Context) {
	pctx, cancel := context.WithTimeout(ctx, scyllaProbeTimeout)
	err := m.probe(pctx)
	cancel()
	if ctx.Err() != nil {
		return // shutting down; not a Scylla problem
	}
	m.record(err)
}

func (m *ScyllaMonitor) record(err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.now()

	if err == nil {
		if !m.unhealthySince.IsZero() {
			slog.Info("scylla session recovered", "unhealthy_for", now.Sub(m.unhealthySince).Round(time.Second))
			m.unhealthySince = time.Time{}
			m.lastErr = nil
		}
		scyllaHealthyGauge.Set(1)
		return
	}

	m.lastErr = err
	scyllaHealthyGauge.Set(0)
	if m.unhealthySince.IsZero() {
		m.unhealthySince = now
		m.lastLogged = now
		slog.Warn("scylla session unhealthy", "err", err)
		return
	}
	if now.Sub(m.lastLogged) >= scyllaUnhealthyLogEvery {
		m.lastLogged = now
		slog.Error("scylla session still unhealthy", "err", err, "unhealthy_for", now.Sub(m.unhealthySince).Round(time.Second))
	}
}

// Check returns an error once the session has been unhealthy for at least
// grace, for a readiness probe. A blip shorter than grace stays ready.
func (m *ScyllaMonitor) Check(grace time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.unhealthySince.IsZero() {
		return nil
	}
	if d := m.now().Sub(m.unhealthySince); d >= grace {
		return fmt.Errorf("unhealthy for %s: %w", d.Round(time.Second), m.lastErr)
	}
	return nil
}
