package security

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"time"

	"connectrpc.com/connect"
)

// Only these Connect decisions are accepted by the live assertions.
var rpcStatus = map[string]int{
	"permission_denied":   http.StatusForbidden,
	"unauthenticated":     http.StatusUnauthorized,
	"not_found":           http.StatusNotFound,
	"invalid_argument":    http.StatusBadRequest,
	"failed_precondition": http.StatusBadRequest,
}

// Bound live probes and inspect the endpoint itself, not a redirect target.
var liveHTTP = &http.Client{
	Timeout: 10 * time.Second,
	// Owned bridge IPs are not loopback; never send signed requests via an
	// environment proxy, even if this client is called outside the runner.
	Transport:     &http.Transport{Proxy: nil},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

var errHTTP429 = errors.New("HTTP 429 Too Many Requests")

type rpcHTTPClient struct{}

// Connect maps plain HTTP 429 and several 5xx statuses to the same RPC code.
// Preserve the actual limiter signal and never interpret a 5xx as a denial.
func (rpcHTTPClient) Do(req *http.Request) (*http.Response, error) {
	resp, err := liveHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		resp.Body.Close()
		return nil, errHTTP429
	case resp.StatusCode >= 500:
		resp.Body.Close()
		return nil, fmt.Errorf("HTTP %s", resp.Status)
	case resp.StatusCode != http.StatusOK:
		// Connect infers codes from status when the JSON code is missing or
		// unknown. Only pass through explicitly supported wire decisions.
		const limit = 64 << 10
		body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
		resp.Body.Close()
		if err != nil {
			return nil, err
		}
		var wire struct {
			Code string `json:"code"`
		}
		if len(body) > limit || json.Unmarshal(body, &wire) != nil || rpcStatus[wire.Code] != resp.StatusCode {
			return nil, fmt.Errorf("HTTP %s without matching explicit RPC code", resp.Status)
		}
		resp.Body = io.NopCloser(bytes.NewReader(body))
	}
	return resp, nil
}

// CodeOf alone also reports status-derived errors, which aren't RPC evidence.
func hasRPCCode(err error, want ...connect.Code) bool {
	return connect.IsWireError(err) && slices.Contains(want, connect.CodeOf(err))
}
