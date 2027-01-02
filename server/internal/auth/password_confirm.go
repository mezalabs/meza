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
// DeleteAccount) share one budget per user, across services.
const (
	passwordConfirmKey    = "owner_password_rl"
	passwordConfirmWindow = 5 * time.Minute
	passwordConfirmMax    = 5
)

// ConfirmPassword checks authKey, derived from the user's password as for
// Login, against their account, for an action a stolen session alone mustn't
// be able to take. Each attempt counts against the shared budget; when rdb is
// nil or can't be reached, attempts aren't counted. Returns the hash it
// checked against, or a connect error.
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
	ad, err := st.GetAuthDataByUserID(ctx, userID)
	if err != nil {
		slog.Error("getting auth data", "err", err, "user", userID)
		return "", connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	// A federated account has no password here, so its hash never verifies.
	if ok, err := VerifyPassword(ad.AuthKeyHash, string(authKey)); err != nil || !ok {
		return "", connect.NewError(connect.CodePermissionDenied, errors.New("incorrect password"))
	}
	return ad.AuthKeyHash, nil
}
