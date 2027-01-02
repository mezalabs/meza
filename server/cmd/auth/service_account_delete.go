package main

import (
	"context"
	"errors"
	"log/slog"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	bfnats "github.com/mezalabs/meza/internal/nats"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

// DeleteAccount deletes the caller's account. See store.DeleteAccount for
// what goes and what stays, and docs/SERVER.md (Account deletion).
func (s *authService) DeleteAccount(ctx context.Context, req *connect.Request[v1.DeleteAccountRequest]) (*connect.Response[v1.DeleteAccountResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}
	authKeyHash, err := auth.ConfirmPassword(ctx, s.redisClient, s.store, userID, req.Msg.AuthKey)
	if err != nil {
		return nil, err
	}

	deleted, err := s.store.DeleteAccount(ctx, userID, authKeyHash)
	if err != nil {
		return nil, deleteAccountRefusal(userID, err)
	}

	// Signed out everywhere, this device included: the block refuses their
	// access and media tokens and closes their sockets. Should the blocklist
	// be down, every service that checks the user exists refuses them
	// already, and the block is retried.
	blocked := s.blockEndedDevices(ctx, deleted.EndedDevices...)

	// Each server they were in hears the tombstone's name, then that they
	// left, in that order (one subject). No leave message: they didn't
	// choose to leave any one server. DM partners who share no server see
	// the tombstone once they next load the DM list or the profile.
	tombstone := &v1.PublicUser{
		Id:             userID,
		Username:       store.DeletedUsername(userID),
		DisplayName:    store.DeletedDisplayName,
		ProfileLimited: true,
	}
	for _, serverID := range deleted.LeftServers {
		bfnats.PublishUserUpdate(s.nc, subjects.ServerMember(serverID), tombstone)
		bfnats.PublishMemberRemoved(s.nc, serverID, userID)
	}

	slog.Info("account deleted", "user", userID,
		"servers_left", len(deleted.LeftServers), "ended_devices", len(deleted.EndedDevices), "blocked", blocked)
	return connect.NewResponse(&v1.DeleteAccountResponse{}), nil
}

// CheckAccountDeletion refuses as DeleteAccount would, deleting nothing.
func (s *authService) CheckAccountDeletion(ctx context.Context, req *connect.Request[v1.CheckAccountDeletionRequest]) (*connect.Response[v1.CheckAccountDeletionResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}
	if _, err := auth.ConfirmPassword(ctx, s.redisClient, s.store, userID, req.Msg.AuthKey); err != nil {
		return nil, err
	}
	if err := s.store.CheckAccountDeletable(ctx, userID); err != nil {
		return nil, deleteAccountRefusal(userID, err)
	}
	return connect.NewResponse(&v1.CheckAccountDeletionResponse{}), nil
}

// deleteAccountRefusal is the answer to a DeleteAccount or
// CheckAccountDeletable error.
func deleteAccountRefusal(userID string, err error) error {
	if owns := (*store.OwnsServersError)(nil); errors.As(err, &owns) {
		return connect.NewError(connect.CodeFailedPrecondition, owns)
	}
	if errors.Is(err, store.ErrCredentialsChanged) {
		// The password changed in between, or the account is already gone.
		return connect.NewError(connect.CodePermissionDenied, errors.New("incorrect password"))
	}
	slog.Error("deleting account", "err", err, "user", userID)
	return connect.NewError(connect.CodeInternal, errors.New("internal error"))
}
