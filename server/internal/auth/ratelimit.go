package auth

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"connectrpc.com/connect"
	"github.com/redis/go-redis/v9"
)

// rateLimitScript atomically increments a counter and sets TTL on first use.
// Returns the new count. Avoids INCR/EXPIRE race where a crash between the two
// commands would leave the key without a TTL, permanently blocking the user.
var rateLimitScript = redis.NewScript(`
local count = redis.call('INCR', KEYS[1])
if count == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`)

// CheckRateLimit counts an attempt against key:id, allowing maxCount per
// windowSec, and returns ResourceExhausted once over. It fails open: with a
// nil rdb, or when Redis errors, nothing is counted.
func CheckRateLimit(ctx context.Context, rdb *redis.Client, key, id string, windowSec int, maxCount int64) error {
	if rdb == nil {
		return nil
	}
	count, err := rateLimitScript.Run(ctx, rdb, []string{fmt.Sprintf("%s:%s", key, id)}, windowSec).Int64()
	if err != nil {
		slog.Error("rate limit check", "err", err, "key", key, "id", id)
		return nil
	}
	if count > maxCount {
		return connect.NewError(connect.CodeResourceExhausted, errors.New("rate limit exceeded, try again later"))
	}
	return nil
}
