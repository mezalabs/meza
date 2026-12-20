package auth

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/redis/go-redis/v9"
)

// TokenBlocklist provides a Redis-backed blocklist for revoked device tokens.
// When a device is revoked, its device ID is added to the blocklist with a TTL
// matching the access token lifetime, ensuring tokens for that device are
// rejected until they naturally expire.
type TokenBlocklist struct {
	client *redis.Client
}

// NewTokenBlocklist creates a blocklist backed by the given Redis client.
func NewTokenBlocklist(client *redis.Client) *TokenBlocklist {
	return &TokenBlocklist{client: client}
}

// BlockDevice marks a device ID as revoked. Tokens containing this device ID
// will be rejected by the auth interceptor until the TTL expires.
func (b *TokenBlocklist) BlockDevice(ctx context.Context, deviceID string, ttl time.Duration) error {
	key := fmt.Sprintf("blocked:device:%s", deviceID)
	return b.client.Set(ctx, key, "1", ttl).Err()
}

// ErrDeviceRevoked means the device is on the blocklist: its session is over.
var ErrDeviceRevoked = errors.New("device has been revoked")

// ErrBlocklistUnavailable means the blocklist could not be read, so nothing is
// known about the device. Refuse the request, but as a temporary failure
// (CodeUnavailable, HTTP 503): clients take "unauthenticated" as a reason to
// renew or end the session.
var ErrBlocklistUnavailable = errors.New("authentication temporarily unavailable")

// CheckDevice returns nil if the device may be let in, ErrDeviceRevoked if it
// has been revoked, or ErrBlocklistUnavailable if Redis can't say. It fails
// closed: any error means refuse, because letting a possibly revoked device
// in is worse than a brief rejection.
// Gives each of two attempts 100ms to avoid adding perceptible latency on the
// auth hot path (default go-redis retries would take 3-6 seconds). The second
// is for one slow reply, which would otherwise fail the caller's request.
func (b *TokenBlocklist) CheckDevice(ctx context.Context, deviceID string) error {
	key := fmt.Sprintf("blocked:device:%s", deviceID)
	var val int64
	var err error
	for range 2 {
		checkCtx, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
		val, err = b.client.Exists(checkCtx, key).Result()
		cancel()
		if err == nil {
			break
		}
	}
	if err != nil {
		slog.Error("device blocklist check failed, failing closed", "err", err, "device", deviceID)
		return ErrBlocklistUnavailable
	}
	if val > 0 {
		return ErrDeviceRevoked
	}
	return nil
}
