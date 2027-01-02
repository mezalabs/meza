package auth

import (
	"context"
	"fmt"
	"testing"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/mezalabs/meza/internal/models"
)

type hashes map[string]string

func (h hashes) GetAuthDataByUserID(_ context.Context, userID string) (*models.AuthData, error) {
	hash, ok := h[userID]
	if !ok {
		return nil, fmt.Errorf("auth data %w", models.ErrNotFound)
	}
	return &models.AuthData{UserID: userID, AuthKeyHash: hash}, nil
}

func TestConfirmPassword(t *testing.T) {
	ctx := context.Background()
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	hash, err := HashPassword("right")
	if err != nil {
		t.Fatal(err)
	}
	st := hashes{"user": hash, "other": hash}
	confirm := func(user, key string) connect.Code {
		t.Helper()
		_, err := ConfirmPassword(ctx, rdb, st, user, []byte(key))
		return connect.CodeOf(err)
	}

	t.Run("no password here is a wrong password, not an error", func(t *testing.T) {
		if code := confirm("federated", "anything"); code != connect.CodePermissionDenied {
			t.Errorf("code = %v, want PermissionDenied", code)
		}
	})

	t.Run("only wrong passwords use up the budget", func(t *testing.T) {
		// Many confirmed actions, then a typo, then the right one.
		for i := range passwordConfirmMax + 3 {
			if _, err := ConfirmPassword(ctx, rdb, st, "user", []byte("right")); err != nil {
				t.Fatalf("confirmation %d: %v", i+1, err)
			}
		}
		if code := confirm("user", "wrong"); code != connect.CodePermissionDenied {
			t.Fatalf("typo: code = %v, want PermissionDenied", code)
		}
		if _, err := ConfirmPassword(ctx, rdb, st, "user", []byte("right")); err != nil {
			t.Fatalf("after one typo: %v", err)
		}
	})

	t.Run("wrong passwords are limited", func(t *testing.T) {
		for range passwordConfirmMax {
			if code := confirm("other", "wrong"); code != connect.CodePermissionDenied {
				t.Fatalf("code = %v, want PermissionDenied", code)
			}
		}
		if code := confirm("other", "right"); code != connect.CodeResourceExhausted {
			t.Errorf("code = %v, want ResourceExhausted", code)
		}
	})

	t.Run("a refund after the window ends leaves no key behind", func(t *testing.T) {
		key := passwordConfirmKey + ":late"
		if err := refundScript.Run(ctx, rdb, []string{key}).Err(); err != nil {
			t.Fatal(err)
		}
		if mr.Exists(key) {
			t.Error("the refund created a key with no TTL")
		}
	})
}
