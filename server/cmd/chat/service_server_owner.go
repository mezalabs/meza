package main

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

// What only a server's owner may do: delete it, or hand it to another member.
// Both need the owner's password as well as their session. Deleting can't be
// undone, and handing the server over lets the new owner delete it, so a
// stolen session alone must not be enough for either.

// requireOwner returns the server if userID owns it.
func (s *chatService) requireOwner(ctx context.Context, userID, serverID string) (*models.Server, error) {
	srv, err := s.chatStore.GetServer(ctx, serverID)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("server not found"))
	}
	if srv.OwnerID != userID {
		// A member learns nothing new here: who owns a server is public to them.
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("only the server owner can do this"))
	}
	return srv, nil
}

// verifyPassword checks authKey, derived from the user's password as for
// Login, against their account. Attempts are rate limited, since each one is
// a password guess.
func (s *chatService) verifyPassword(ctx context.Context, userID string, authKey []byte) error {
	if len(authKey) == 0 {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("auth_key is required"))
	}
	if len(authKey) > 128 {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("auth_key too large"))
	}
	if err := s.checkRateLimit(ctx, "owner_password_rl", userID, 300, 5); err != nil {
		return err
	}
	ad, err := s.authStore.GetAuthDataByUserID(ctx, userID)
	if err != nil {
		slog.Error("getting auth data", "err", err, "user", userID)
		return connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	// A federated account has no password here, so its hash never verifies.
	if ok, err := auth.VerifyPassword(ad.AuthKeyHash, string(authKey)); err != nil || !ok {
		return connect.NewError(connect.CodePermissionDenied, errors.New("incorrect password"))
	}
	return nil
}

func (s *chatService) DeleteServer(ctx context.Context, req *connect.Request[v1.DeleteServerRequest]) (*connect.Response[v1.DeleteServerResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	serverID := req.Msg.ServerId
	if serverID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id is required"))
	}
	srv, err := s.requireOwner(ctx, userID, serverID)
	if err != nil {
		return nil, err
	}
	if req.Msg.ConfirmName != srv.Name {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("confirm_name does not match the server's name"))
	}
	if err := s.verifyPassword(ctx, userID, req.Msg.AuthKey); err != nil {
		return nil, err
	}

	if err := s.chatStore.DeleteServer(ctx, serverID, userID); err != nil {
		if errors.Is(err, store.ErrOwnershipChanged) {
			return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("you no longer own this server"))
		}
		slog.Error("deleting server", "err", err, "user", userID, "server", serverID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	// This log line is the record of the deletion: the server's audit log
	// went with it (audit_log rows cascade). It names the server and who
	// deleted it, nothing of its content.
	slog.Info("server deleted",
		"server", serverID, "server_name", srv.Name, "owner", userID,
		"deleted_at", time.Now().UTC())

	if s.permCache != nil {
		s.permCache.InvalidateServer(ctx, serverID)
	}
	s.systemMessageConfigCache.Delete(serverID)

	// Every member's gateway connection, federated members' included, hears
	// this and then drops the server from the member's. Scylla keeps the
	// messages as orphaned ciphertext, as DeleteChannel leaves them.
	s.publishEvent(&v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_SERVER_DELETE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_ServerDelete{
			ServerDelete: &v1.ServerDeleteEvent{ServerId: serverID},
		},
	}, subjects.ServerMeta(serverID))
	// The voice service's sweep then deletes the rooms of its channels, which
	// no longer exist.
	s.publishAccessChanged(serverID)

	return connect.NewResponse(&v1.DeleteServerResponse{}), nil
}

func (s *chatService) TransferServerOwnership(ctx context.Context, req *connect.Request[v1.TransferServerOwnershipRequest]) (*connect.Response[v1.TransferServerOwnershipResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	serverID, newOwnerID := req.Msg.ServerId, req.Msg.NewOwnerId
	if serverID == "" || newOwnerID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and new_owner_id are required"))
	}
	if _, err := s.requireOwner(ctx, userID, serverID); err != nil {
		return nil, err
	}
	if newOwnerID == userID {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("you already own this server"))
	}
	isMember, err := s.chatStore.IsMember(ctx, newOwnerID, serverID)
	if err != nil {
		slog.Error("checking membership", "err", err, "user", newOwnerID, "server", serverID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if !isMember {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the new owner must be a member of the server"))
	}
	newOwner, err := s.authStore.GetUserByID(ctx, newOwnerID)
	if err != nil {
		slog.Error("getting new owner", "err", err, "user", newOwnerID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if newOwner.IsFederated {
		// They have no password here to confirm a delete or transfer with.
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("the new owner must have an account on this instance"))
	}
	if err := s.verifyPassword(ctx, userID, req.Msg.AuthKey); err != nil {
		return nil, err
	}

	srv, err := s.chatStore.TransferServerOwnership(ctx, serverID, userID, newOwnerID)
	if err != nil {
		if errors.Is(err, store.ErrOwnershipChanged) {
			return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("ownership or membership changed; try again"))
		}
		slog.Error("transferring server ownership", "err", err, "user", userID, "server", serverID, "new_owner", newOwnerID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.audit(ctx, auditEntry{
		ServerID:   serverID,
		ActorID:    userID,
		Action:     auditServerOwnershipTransfer,
		TargetType: auditTargetUser,
		TargetID:   newOwnerID,
		Options:    map[string]any{"previous_owner_id": userID},
	})

	if s.permCache != nil {
		s.permCache.InvalidateServer(ctx, serverID)
	}
	// The new Server carries owner_id: clients recompute who may do what
	// from it, and the gateways recheck channel access, which the owner
	// has to every channel.
	serverProto := serverToProto(srv)
	s.publishServerUpdate(serverProto)
	s.publishPermissionsUpdated(serverID)

	return connect.NewResponse(&v1.TransferServerOwnershipResponse{Server: serverProto}), nil
}
