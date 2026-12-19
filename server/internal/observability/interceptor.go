package observability

import (
	"context"
	"errors"
	"time"

	"connectrpc.com/connect"
)

// Interceptor returns a Connect interceptor that records every RPC a handler
// serves. Pass it first to connect.WithInterceptors, so it is outermost and
// also sees the calls that auth rejects.
//
// Requests refused before Connect runs interceptors are not recorded: those
// the HTTP rate limiter turns away, and unary bodies that don't decode.
func (m *Metrics) Interceptor() connect.Interceptor {
	return &metricsInterceptor{m: m}
}

type metricsInterceptor struct {
	m *Metrics
}

func (i *metricsInterceptor) WrapUnary(next connect.UnaryFunc) connect.UnaryFunc {
	return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
		if req.Spec().IsClient {
			return next(ctx, req)
		}
		method := req.Spec().Procedure
		start := time.Now()
		// Stays "internal" if next panics. The panic is left to carry on to
		// connect.WithRecover or net/http, which logs it and drops the request.
		code := connect.CodeInternal.String()
		defer func() {
			i.m.RequestDuration.WithLabelValues(method).Observe(time.Since(start).Seconds())
			i.m.RequestsTotal.WithLabelValues(method, code).Inc()
		}()
		res, err := next(ctx, req)
		code = codeLabel(ctx, err)
		return res, err
	}
}

func (i *metricsInterceptor) WrapStreamingClient(next connect.StreamingClientFunc) connect.StreamingClientFunc {
	return next
}

// WrapStreamingHandler counts a stream when it ends. Streams stay out of the
// duration histogram: they last as long as the client stays connected.
func (i *metricsInterceptor) WrapStreamingHandler(next connect.StreamingHandlerFunc) connect.StreamingHandlerFunc {
	return func(ctx context.Context, conn connect.StreamingHandlerConn) error {
		code := connect.CodeInternal.String() // as in WrapUnary
		defer func() {
			i.m.RequestsTotal.WithLabelValues(conn.Spec().Procedure, code).Inc()
		}()
		err := next(ctx, conn)
		code = codeLabel(ctx, err)
		return err
	}
}

// codeLabel is the Connect code the client gets for err, or "ok". Like Connect
// itself, it reports an error without a code as canceled or deadline_exceeded
// when the request's context ended, and as unknown otherwise.
func codeLabel(ctx context.Context, err error) string {
	if err == nil {
		return "ok"
	}
	if connectErr := new(connect.Error); errors.As(err, &connectErr) {
		return connectErr.Code().String()
	}
	for _, cause := range []error{err, ctx.Err()} {
		if errors.Is(cause, context.Canceled) {
			return connect.CodeCanceled.String()
		}
		if errors.Is(cause, context.DeadlineExceeded) {
			return connect.CodeDeadlineExceeded.String()
		}
	}
	return connect.CodeUnknown.String()
}
