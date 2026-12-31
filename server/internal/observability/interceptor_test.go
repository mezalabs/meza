package observability

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"connectrpc.com/connect"
	"github.com/prometheus/client_golang/prometheus"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
)

type fakeChat struct {
	mezav1connect.UnimplementedChatServiceHandler
}

func (fakeChat) GetServer(ctx context.Context, req *connect.Request[v1.GetServerRequest]) (*connect.Response[v1.GetServerResponse], error) {
	switch req.Msg.ServerId {
	case "missing":
		return nil, connect.NewError(connect.CodeNotFound, errors.New("no such server"))
	case "uncoded":
		return nil, errors.New("boom")
	case "panic":
		panic("boom")
	}
	return connect.NewResponse(&v1.GetServerResponse{}), nil
}

// rejectAnonymous stands in for the auth interceptors, which are unary-only.
func rejectAnonymous(next connect.UnaryFunc) connect.UnaryFunc {
	return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
		if req.Header().Get("Authorization") == "" {
			return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing authorization header"))
		}
		return next(ctx, req)
	}
}

func setupMetricsTest(t *testing.T, opts ...connect.HandlerOption) (mezav1connect.ChatServiceClient, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	opts = append([]connect.HandlerOption{connect.WithInterceptors(
		newMetrics(reg, "chat").Interceptor(),
		connect.UnaryInterceptorFunc(rejectAnonymous),
	)}, opts...)
	_, handler := mezav1connect.NewChatServiceHandler(fakeChat{}, opts...)
	srv := httptest.NewUnstartedServer(handler)
	srv.Config.ErrorLog = log.New(io.Discard, "", 0) // net/http logs the panic test's stack
	srv.Start()
	t.Cleanup(srv.Close)
	return mezav1connect.NewChatServiceClient(srv.Client(), srv.URL), reg
}

func getServer(client mezav1connect.ChatServiceClient, id, token string) error {
	req := connect.NewRequest(&v1.GetServerRequest{ServerId: id})
	if token != "" {
		req.Header().Set("Authorization", token)
	}
	_, err := client.GetServer(context.Background(), req)
	return err
}

type sample struct{ name, service, method, code string }

// gather returns each series' value: a counter's total, or a histogram's
// observation count. It fails on any label outside the agreed set.
func gather(t *testing.T, reg *prometheus.Registry) map[sample]float64 {
	t.Helper()
	families, err := reg.Gather()
	if err != nil {
		t.Fatalf("gather: %v", err)
	}
	got := make(map[sample]float64)
	for _, mf := range families {
		want := []string{"code", "method", "service"}
		if mf.GetName() == "meza_request_duration_seconds" {
			want = want[1:]
		}
		for _, m := range mf.GetMetric() {
			labels := make(map[string]string)
			var names []string
			for _, l := range m.GetLabel() {
				labels[l.GetName()] = l.GetValue()
				names = append(names, l.GetName())
			}
			slices.Sort(names)
			if !slices.Equal(names, want) {
				t.Errorf("%s labels = %v, want %v", mf.GetName(), names, want)
			}
			s := sample{mf.GetName(), labels["service"], labels["method"], labels["code"]}
			if h := m.GetHistogram(); h != nil {
				got[s] = float64(h.GetSampleCount())
			} else {
				got[s] = m.GetCounter().GetValue()
			}
		}
	}
	return got
}

func assertSamples(t *testing.T, reg *prometheus.Registry, want map[sample]float64) {
	t.Helper()
	got := gather(t, reg)
	for s, v := range want {
		if got[s] != v {
			t.Errorf("%+v = %v, want %v", s, got[s], v)
		}
	}
	for s := range got {
		if _, ok := want[s]; !ok {
			t.Errorf("unexpected series %+v", s)
		}
	}
}

const (
	counter   = "meza_requests_total"
	histogram = "meza_request_duration_seconds"
	getMethod = "/meza.v1.ChatService/GetServer"
)

func TestInterceptorUnary(t *testing.T) {
	tests := []struct {
		name, id, token, code string
	}{
		{"success", "ok", "t", "ok"},
		{"handler error", "missing", "t", "not_found"},
		{"error without a code", "uncoded", "t", "unknown"},
		{"auth rejection", "ok", "", "unauthenticated"},
		{"panic", "panic", "t", "internal"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client, reg := setupMetricsTest(t)
			if err := getServer(client, tt.id, tt.token); (err == nil) != (tt.code == "ok") {
				t.Fatalf("err = %v, want code %s", err, tt.code)
			}
			assertSamples(t, reg, map[sample]float64{
				{counter, "chat", getMethod, tt.code}: 1,
				{histogram, "chat", getMethod, ""}:    1,
			})
		})
	}
}

// Media recovers panics with connect.WithRecover, which runs inside the
// metrics interceptor.
func TestInterceptorCountsRecoveredPanicOnce(t *testing.T) {
	client, reg := setupMetricsTest(t, connect.WithRecover(func(context.Context, connect.Spec, http.Header, any) error {
		return connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}))
	if code := connect.CodeOf(getServer(client, "panic", "t")); code != connect.CodeInternal {
		t.Fatalf("code = %v, want internal", code)
	}
	assertSamples(t, reg, map[sample]float64{
		{counter, "chat", getMethod, "internal"}: 1,
		{histogram, "chat", getMethod, ""}:       1,
	})
}

// streamProcedure is a server-streaming procedure built by hand: no service
// in the proto streams, but the interceptor must still handle one.
const streamProcedure = "/meza.v1.TestService/Stream"

func TestInterceptorStreamCountedButNotTimed(t *testing.T) {
	reg := prometheus.NewRegistry()
	handler := connect.NewServerStreamHandler(
		streamProcedure,
		func(_ context.Context, _ *connect.Request[v1.GetServerRequest], stream *connect.ServerStream[v1.Event]) error {
			return stream.Send(&v1.Event{})
		},
		connect.WithInterceptors(
			newMetrics(reg, "chat").Interceptor(),
			connect.UnaryInterceptorFunc(rejectAnonymous),
		),
	)
	mux := http.NewServeMux()
	mux.Handle(streamProcedure, handler)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	client := connect.NewClient[v1.GetServerRequest, v1.Event](srv.Client(), srv.URL+streamProcedure)
	stream, err := client.CallServerStream(context.Background(), connect.NewRequest(&v1.GetServerRequest{}))
	if err != nil {
		t.Fatalf("CallServerStream: %v", err)
	}
	var got int
	for stream.Receive() {
		got++
	}
	if err := stream.Err(); err != nil {
		t.Fatalf("stream: %v", err)
	}
	stream.Close()
	if got != 1 {
		t.Fatalf("received %d messages, want 1", got)
	}
	assertSamples(t, reg, map[sample]float64{
		{counter, "chat", streamProcedure, "ok"}: 1,
	})
}

func TestCodeLabel(t *testing.T) {
	live := context.Background()
	canceled, cancel := context.WithCancel(live)
	cancel()
	tests := []struct {
		name string
		ctx  context.Context
		err  error
		want string
	}{
		{"nil", live, nil, "ok"},
		{"success after cancel", canceled, nil, "ok"},
		{"raw canceled", live, context.Canceled, "canceled"},
		{"raw deadline", live, context.DeadlineExceeded, "deadline_exceeded"},
		{"uncoded after cancel", canceled, errors.New("query failed"), "canceled"},
		{"coded after cancel", canceled, connect.NewError(connect.CodeInternal, context.Canceled), "internal"},
	}
	for _, tt := range tests {
		if got := codeLabel(tt.ctx, tt.err); got != tt.want {
			t.Errorf("%s: codeLabel = %q, want %q", tt.name, got, tt.want)
		}
	}
}

func TestNewMetricsTwiceSharesCollectors(t *testing.T) {
	a, b := NewMetrics("metrics-test"), NewMetrics("metrics-test")
	if a.RequestsTotal != b.RequestsTotal || a.RequestDuration != b.RequestDuration {
		t.Error("second NewMetrics returned unregistered collectors")
	}
	NewMetrics("metrics-test-other") // another service in the same process
}
