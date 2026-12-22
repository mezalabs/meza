package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"testing"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
	"github.com/redis/go-redis/v9"
)

// The session ID of a device recovery goes to the account's devices, through
// events and pushes. Once the owner approves, whoever holds only that ID must
// get neither the wrapped identity nor the account: Poll and Complete need the
// secret only the requesting device was given.
func TestDeviceRecovery_SessionIDAloneIsNotEnough(t *testing.T) {
	pool := testutil.NewPostgres(t)
	as := store.NewAuthStore(pool)
	svc := newAuthService(as, store.NewDeviceStore(pool), testutil.TestHMACSecret, testutil.TestEd25519Keys)
	svc.redisClient = redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	user := leakAuthCreateUser(t, as, "victim@example.com", "victim")
	ctx := context.Background()

	// An email already verified by OTP, as VerifyRecoveryEmail leaves it.
	otpToken := "otp-session-token"
	h := sha256.Sum256([]byte(otpToken))
	tokenHash := hex.EncodeToString(h[:])
	svc.redisClient.HSet(ctx, "recovery:otp:victim@example.com",
		"verified", "true", "session_token_hash", tokenHash, "user_id", user.ID)
	svc.redisClient.Set(ctx, "recovery:otp:token:"+tokenHash, "victim@example.com", 0)

	init, err := svc.InitiateDeviceRecovery(ctx, connect.NewRequest(&v1.InitiateDeviceRecoveryRequest{
		OtpSessionToken:    otpToken,
		EphemeralPublicKey: bytes.Repeat([]byte{9}, 32),
	}))
	if err != nil {
		t.Fatalf("initiate: %v", err)
	}
	sessionID, secret := init.Msg.SessionId, init.Msg.RecoverySecret
	if !validSessionID(secret) || secret == sessionID {
		t.Fatalf("recovery secret %q must be its own 32-byte value", secret)
	}

	ownerCtx := auth.ContextWithDeviceID(auth.ContextWithUserID(ctx, user.ID), "owner-device")
	if _, err := svc.ApproveDeviceRecovery(ownerCtx, connect.NewRequest(&v1.ApproveDeviceRecoveryRequest{
		SessionId: sessionID, WrappedBundle: bytes.Repeat([]byte{7}, 124),
	})); err != nil {
		t.Fatalf("approve: %v", err)
	}

	poll := func(secret string) (*v1.PollDeviceRecoveryResponse, error) {
		res, err := svc.PollDeviceRecovery(ctx, connect.NewRequest(&v1.PollDeviceRecoveryRequest{SessionId: sessionID, RecoverySecret: secret}))
		if err != nil {
			return nil, err
		}
		return res.Msg, nil
	}
	if _, err := poll(""); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Errorf("poll without a secret: got %v, want InvalidArgument", err)
	}
	if res, err := poll(sessionID); err != nil || res.Status != "expired" || len(res.WrappedBundle) != 0 {
		t.Errorf("poll with the session ID as secret: got %v, %v; want expired and no bundle", res, err)
	}

	complete := func(secret string) error {
		_, err := svc.CompleteDeviceRecovery(ctx, connect.NewRequest(&v1.CompleteDeviceRecoveryRequest{
			SessionId:             sessionID,
			RecoverySecret:        secret,
			NewAuthKey:            []byte("attacker-key"),
			NewSalt:               bytes.Repeat([]byte{1}, 16),
			NewEncryptedKeyBundle: bytes.Repeat([]byte{1}, 80),
			NewKeyBundleIv:        bytes.Repeat([]byte{1}, 12),
		}))
		return err
	}

	// The requester's own poll still collects the bundle.
	res, err := poll(secret)
	if err != nil || res.Status != "approved" || len(res.WrappedBundle) != 124 {
		t.Fatalf("poll with the secret: got %v, %v; want approved with the bundle", res, err)
	}

	if err := complete(""); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Errorf("complete without a secret: got %v, want InvalidArgument", err)
	}
	if err := complete(sessionID); connect.CodeOf(err) != connect.CodeNotFound {
		t.Errorf("complete with the session ID as secret: got %v, want NotFound", err)
	}
	if err := complete(secret); err != nil {
		t.Errorf("complete with the secret: %v", err)
	}
}
