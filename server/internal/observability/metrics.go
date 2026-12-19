package observability

import (
	"errors"
	"net/http"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// requestBuckets are the default Prometheus buckets plus 2.5ms, for the many
// RPCs that are one indexed query, and 30s to 2m, for media's CompleteUpload,
// which processes the file before it returns (up to processingTimeout).
var requestBuckets = []float64{.0025, .005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 30, 60, 120}

// Metrics holds common Prometheus metrics shared by all services. Labels must
// stay low-cardinality: never put a user, server or channel ID in one.
type Metrics struct {
	RequestsTotal   *prometheus.CounterVec
	RequestDuration *prometheus.HistogramVec
}

// NewMetrics creates the request metrics for a service and registers them for
// MetricsHandler. Calling it again for the same service returns the metrics
// already registered.
func NewMetrics(service string) *Metrics {
	return newMetrics(prometheus.DefaultRegisterer, service)
}

func newMetrics(reg prometheus.Registerer, service string) *Metrics {
	return &Metrics{
		RequestsTotal: registerOrReuse(reg, prometheus.NewCounterVec(
			prometheus.CounterOpts{
				Name:        "meza_requests_total",
				Help:        "Total number of RPCs by service, method, and Connect code.",
				ConstLabels: prometheus.Labels{"service": service},
			},
			[]string{"method", "code"},
		)),
		RequestDuration: registerOrReuse(reg, prometheus.NewHistogramVec(
			prometheus.HistogramOpts{
				Name:        "meza_request_duration_seconds",
				Help:        "Unary RPC duration in seconds by service and method.",
				ConstLabels: prometheus.Labels{"service": service},
				Buckets:     requestBuckets,
			},
			[]string{"method"},
		)),
	}
}

// registerOrReuse registers c, or returns the identical collector that is
// already registered. It panics on any other registration error.
func registerOrReuse[C prometheus.Collector](reg prometheus.Registerer, c C) C {
	if err := reg.Register(c); err != nil {
		var dup prometheus.AlreadyRegisteredError
		if errors.As(err, &dup) {
			if existing, ok := dup.ExistingCollector.(C); ok {
				return existing
			}
		}
		panic(err)
	}
	return c
}

// MetricsHandler returns an http.Handler that serves Prometheus metrics.
func MetricsHandler() http.Handler {
	return promhttp.Handler()
}
