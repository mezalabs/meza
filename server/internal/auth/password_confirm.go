package auth

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"connectrpc.com/connect"
	"github.com/redis/go-redis/v9"

	"github.com/mezalabs/meza/internal/models"
)

// AuthDataGetter reads the stored password hash (store.AuthStorer has it).
type AuthDataGetter interface {
	GetAuthDataByUserID(ctx context.Context, userID string) (*models.AuthData, error)
}

// Password confirmations (DeleteServer, TransferServerOwnership,
// DeleteAccount) share one budget per user, across services. Only wrong
// passwords use it up: a confirmed one gives its attempt back.
const (
	passwordConfirmKey    = "owner_password_rl"
	passwordConfirmWindow = 5 * time.Minute
	passwordConfirmMax    = 5
)

// refundScript gives back one attempt counted by CheckRateLimit, unless the
// window has ended meanwhile: a key recreated without a TTL would never
// expire.
var refundScript = redis.NewScript(`
if (tonumber(redis.call('GET', KEYS[1]) or '0')) > 0 then
    redis.call('DECR', KEYS[1])
end
return 0
`)

// ConfirmPassword checks authKey, derived from the user's password as for
// Login, against their account, for an action a stolen session alone mustn't
// be able to take. Each wrong password counts against the shared budget (an
// attempt is counted as it starts, so attempts at once can't all slip in, and
// given back once confirmed); when rdb is nil or can't be reached, attempts
// aren't counted. Returns the hash it checked against, or a connect error.
func ConfirmPassword(ctx context.Context, rdb *redis.Client, st AuthDataGetter, userID string, authKey []byte) (authKeyHash string, err error) {
	if len(authKey) == 0 {
		return "", connect.NewError(connect.CodeInvalidArgument, errors.New("auth_key is required"))
	}
	if len(authKey) > 128 {
		return "", connect.NewError(connect.CodeInvalidArgument, errors.New("auth_key too large"))
	}
	if err := CheckRateLimit(ctx, rdb, passwordConfirmKey, userID, int(passwordConfirmWindow.Seconds()), passwordConfirmMax); err != nil {
		return "", err
	}
	incorrect := connect.NewError(connect.CodePermissionDenied, errors.New("incorrect password"))
	ad, err := st.GetAuthDataByUserID(ctx, userID)
	// A federated or deleted account has no password here.
	if errors.Is(err, models.ErrNotFound) {
		return "", incorrect
	}
	if err != nil {
		slog.Error("getting auth data", "err", err, "user", userID)
		return "", connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if ok, err := VerifyPassword(ad.AuthKeyHash, string(authKey)); err != nil || !ok {
		return "", incorrect
	}
	if rdb != nil {
		if err := refundScript.Run(ctx, rdb, []string{passwordConfirmKey + ":" + userID}).Err(); err != nil {
			slog.Error("refunding password confirmation", "err", err, "user", userID)
		}
	}
	return ad.AuthKeyHash, nil
}
