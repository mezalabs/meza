package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"connectrpc.com/connect"
	"github.com/nats-io/nats.go"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const (
	maxEnvelopeSize  = 93   // version(1) + ephemeral_pub(32) + nonce(12) + wrapped(48)
	envelopeVersion  = 0x02 // ECIES envelope version byte
	maxPublicKeySize = 32   // Ed25519 verify key
	maxEnvelopeBatch = 1000 // max envelopes per RPC call
	maxUserIDsBatch  = 100  // max user IDs per GetPublicKeys call

	// keyRequestCooldown is the minimum interval between key request broadcasts
	// for the same (userID, channelID) pair. Aligned with the client-side 60s re-request.
	keyRequestCooldown = 30 * time.Second

	// throttleCleanupInterval is how often the background goroutine sweeps
	// expired entries from keyRequestThrottle.
	throttleCleanupInterval = 5 * time.Minute
)

// channelAccessChecker applies the channel access rule: who may see a
// channel and hold its key (see store.ChannelPermissionStore.HasChannelAccess).
// Every key operation checks its caller, and every envelope its recipient,
// against this one rule. Implemented by store.ChannelPermissionStore.
type channelAccessChecker interface {
	HasChannelAccess(ctx context.Context, userID, channelID string) (bool, error)
	FilterChannelAccess(ctx context.Context, channelID string, userIDs []string) (map[string]bool, error)
	ListChannelAccessMembers(ctx context.Context, channelID, cursor string, limit int) ([]store.MemberPublicKey, error)
	GetChannelServerID(ctx context.Context, channelID string) (string, error)
}

// channelMemberChecker checks channel_members rows. Accepting a narrow
// interface keeps tests simple.
type channelMemberChecker interface {
	IsChannelMember(ctx context.Context, channelID, userID string) (bool, error)
}

type keyService struct {
	store     store.KeyEnvelopeStorer
	permStore channelAccessChecker
	chatStore channelMemberChecker
	nc        *nats.Conn

	// keyRequestThrottle tracks the last key request time per (userID, channelID)
	// to prevent amplification attacks. Key: "userID:channelID", Value: time.Time.
	keyRequestThrottle sync.Map
}

func newKeyService(ctx context.Context, s store.KeyEnvelopeStorer, ps channelAccessChecker, cs channelMemberChecker, nc *nats.Conn) *keyService {
	ks := &keyService{store: s, permStore: ps, chatStore: cs, nc: nc}
	ks.startThrottleCleanup(ctx)
	return ks
}

// startThrottleCleanup launches a background goroutine that periodically
// removes expired entries from keyRequestThrottle, preventing unbounded
// memory growth on long-running servers.
func (s *keyService) startThrottleCleanup(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(throttleCleanupInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				now := time.Now()
				s.keyRequestThrottle.Range(func(key, value any) bool {
					if now.Sub(value.(time.Time)) >= keyRequestCooldown {
						s.keyRequestThrottle.Delete(key)
					}
					return true
				})
			}
		}
	}()
}

// validateAndConvertEnvelopes validates proto envelopes and converts them to store types.
func validateAndConvertEnvelopes(protoEnvelopes []*v1.KeyEnvelope) ([]store.KeyEnvelope, error) {
	if len(protoEnvelopes) == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("envelopes must not be empty"))
	}
	if len(protoEnvelopes) > maxEnvelopeBatch {
		return nil, connect.NewError(connect.CodeInvalidArgument,
			fmt.Errorf("too many envelopes: max %d, got %d", maxEnvelopeBatch, len(protoEnvelopes)))
	}

	envelopes := make([]store.KeyEnvelope, len(protoEnvelopes))
	for i, pe := range protoEnvelopes {
		if pe.GetUserId() == "" {
			return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("envelope[%d]: user_id is required", i))
		}
		if len(pe.GetEnvelope()) != maxEnvelopeSize {
			return nil, connect.NewError(connect.CodeInvalidArgument,
				fmt.Errorf("envelope[%d]: must be exactly %d bytes, got %d", i, maxEnvelopeSize, len(pe.GetEnvelope())))
		}
		if pe.GetEnvelope()[0] != envelopeVersion {
			return nil, connect.NewError(connect.CodeInvalidArgument,
				fmt.Errorf("envelope[%d]: unsupported version byte 0x%02x, expected 0x%02x", i, pe.GetEnvelope()[0], envelopeVersion))
		}
		envelopes[i] = store.KeyEnvelope{
			UserID:   pe.GetUserId(),
			Envelope: pe.GetEnvelope(),
		}
	}
	return envelopes, nil
}

// validateEnvelopeRecipients ensures every recipient may hold the channel's
// key: for a private channel, a channel member, the owner or an
// administrator, not just any server member. One recipient without access
// fails the whole call with CodeInvalidArgument, so a client can't hand a
// key to someone the server wouldn't.
func (s *keyService) validateEnvelopeRecipients(ctx context.Context, channelID string, envelopes []store.KeyEnvelope) error {
	userIDs := make([]string, len(envelopes))
	for i, env := range envelopes {
		userIDs[i] = env.UserID
	}

	allowed, err := s.permStore.FilterChannelAccess(ctx, channelID, userIDs)
	if err != nil {
		slog.Error("validate envelope recipients", "channel_id", channelID, "err", err)
		return connect.NewError(connect.CodeInternal, fmt.Errorf("failed to validate envelope recipients"))
	}
	for _, id := range userIDs {
		if !allowed[id] {
			return connect.NewError(connect.CodeInvalidArgument, errors.New("envelope targets a user without access to this channel"))
		}
	}
	return nil
}

// requireChannelAccess fails with PermissionDenied unless the caller has
// channel access.
func (s *keyService) requireChannelAccess(ctx context.Context, op, userID, channelID string) error {
	ok, err := s.permStore.HasChannelAccess(ctx, userID, channelID)
	if err != nil {
		slog.Error("check channel access for "+op, "channel_id", channelID, "user_id", userID, "err", err)
		return connect.NewError(connect.CodeInternal, fmt.Errorf("failed to check channel permission"))
	}
	if !ok {
		return connect.NewError(connect.CodePermissionDenied, errors.New("no access to this channel"))
	}
	return nil
}

func (s *keyService) RegisterPublicKey(
	ctx context.Context,
	req *connect.Request[v1.RegisterPublicKeyRequest],
) (*connect.Response[v1.RegisterPublicKeyResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	key := req.Msg.GetSigningPublicKey()
	if len(key) != maxPublicKeySize {
		return nil, connect.NewError(connect.CodeInvalidArgument,
			fmt.Errorf("signing_public_key must be exactly %d bytes, got %d", maxPublicKeySize, len(key)))
	}

	if err := s.store.RegisterPublicKey(ctx, userID, key); err != nil {
		if errors.Is(err, store.ErrPublicKeyAlreadyRegistered) {
			return nil, connect.NewError(connect.CodeAlreadyExists, errors.New("signing key already registered"))
		}
		slog.Error("register public key", "user_id", userID, "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to register public key"))
	}

	return connect.NewResponse(&v1.RegisterPublicKeyResponse{}), nil
}

func (s *keyService) GetPublicKeys(
	ctx context.Context,
	req *connect.Request[v1.GetPublicKeysRequest],
) (*connect.Response[v1.GetPublicKeysResponse], error) {
	if _, ok := auth.UserIDFromContext(ctx); !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	userIDs := req.Msg.GetUserIds()
	if len(userIDs) == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("user_ids must not be empty"))
	}
	if len(userIDs) > maxUserIDsBatch {
		return nil, connect.NewError(connect.CodeInvalidArgument,
			fmt.Errorf("too many user_ids: max %d, got %d", maxUserIDsBatch, len(userIDs)))
	}

	keys, err := s.store.GetPublicKeys(ctx, userIDs)
	if err != nil {
		slog.Error("get public keys", "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get public keys"))
	}

	return connect.NewResponse(&v1.GetPublicKeysResponse{PublicKeys: keys}), nil
}

func (s *keyService) StoreKeyEnvelopes(
	ctx context.Context,
	req *connect.Request[v1.StoreKeyEnvelopesRequest],
) (*connect.Response[v1.StoreKeyEnvelopesResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	channelID := req.Msg.GetChannelId()
	if channelID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("channel_id is required"))
	}

	version := req.Msg.GetKeyVersion()
	if version == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("key_version must be > 0"))
	}

	// Caller must have channel access.
	if err := s.requireChannelAccess(ctx, "StoreKeyEnvelopes", userID, channelID); err != nil {
		return nil, err
	}

	envelopes, err := validateAndConvertEnvelopes(req.Msg.GetEnvelopes())
	if err != nil {
		return nil, err
	}

	// Validate that all envelope recipients are members of the channel's server.
	if err := s.validateEnvelopeRecipients(ctx, channelID, envelopes); err != nil {
		return nil, err
	}

	if err := s.store.StoreKeyEnvelopes(ctx, channelID, version, envelopes); err != nil {
		slog.Error("store key envelopes", "channel_id", channelID, "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to store key envelopes"))
	}

	return connect.NewResponse(&v1.StoreKeyEnvelopesResponse{}), nil
}

func (s *keyService) GetKeyEnvelopes(
	ctx context.Context,
	req *connect.Request[v1.GetKeyEnvelopesRequest],
) (*connect.Response[v1.GetKeyEnvelopesResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	channelID := req.Msg.GetChannelId()
	if channelID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("channel_id is required"))
	}

	// Allow access with channel access, or as a channel member (so the
	// creator of a public channel who has since lost ViewChannel can still
	// decrypt messages they cached). For private channels and DMs, channel
	// members already have access, so the fallback never widens them.
	hasAccess, err := s.permStore.HasChannelAccess(ctx, userID, channelID)
	if err != nil {
		slog.Error("check channel access for GetKeyEnvelopes", "channel_id", channelID, "user_id", userID, "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to check channel permission"))
	}
	if !hasAccess {
		isMember, mErr := s.chatStore.IsChannelMember(ctx, channelID, userID)
		if mErr != nil {
			slog.Error("check channel membership fallback", "channel_id", channelID, "user_id", userID, "err", mErr)
			return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to check channel membership"))
		}
		if !isMember {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("no access to this channel's keys"))
		}
	}

	envelopes, err := s.store.GetKeyEnvelopes(ctx, channelID, userID)
	if err != nil {
		slog.Error("get key envelopes", "channel_id", channelID, "user_id", userID, "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get key envelopes"))
	}

	protoEnvelopes := make([]*v1.VersionedKeyEnvelope, len(envelopes))
	for i, env := range envelopes {
		protoEnvelopes[i] = &v1.VersionedKeyEnvelope{
			KeyVersion: env.KeyVersion,
			Envelope:   env.Envelope,
		}
	}

	return connect.NewResponse(&v1.GetKeyEnvelopesResponse{Envelopes: protoEnvelopes}), nil
}

func (s *keyService) RotateChannelKey(
	ctx context.Context,
	req *connect.Request[v1.RotateChannelKeyRequest],
) (*connect.Response[v1.RotateChannelKeyResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	channelID := req.Msg.GetChannelId()
	if channelID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("channel_id is required"))
	}

	// Caller must have channel access.
	if err := s.requireChannelAccess(ctx, "RotateChannelKey", userID, channelID); err != nil {
		return nil, err
	}

	expectedVersion := req.Msg.GetExpectedVersion()
	// expectedVersion=0 is allowed for atomic initial key creation (lazy init
	// of existing public channels that have no channel_key_versions entry yet).

	envelopes, err := validateAndConvertEnvelopes(req.Msg.GetEnvelopes())
	if err != nil {
		return nil, err
	}

	// Validate that all envelope recipients are members of the channel's server.
	if err := s.validateEnvelopeRecipients(ctx, channelID, envelopes); err != nil {
		return nil, err
	}

	newVersion, err := s.store.RotateChannelKey(ctx, channelID, expectedVersion, envelopes)
	if err != nil {
		if errors.Is(err, store.ErrVersionMismatch) {
			return nil, connect.NewError(connect.CodeAborted,
				fmt.Errorf("key version mismatch for channel %s: expected %d", channelID, expectedVersion))
		}
		slog.Error("rotate channel key", "channel_id", channelID, "expected", expectedVersion, "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to rotate channel key"))
	}

	// Publish internal key rotation event for the chat service to create a system message.
	// Skip for initial key creation (expectedVersion=0) — that's provisioning, not rotation.
	if expectedVersion > 0 {
		rotationEvent := &v1.KeyRotationInternalEvent{
			ChannelId:     channelID,
			ActorId:       userID,
			NewKeyVersion: newVersion,
		}
		if rotData, err := proto.Marshal(rotationEvent); err != nil {
			slog.Error("marshal key rotation event", "channel_id", channelID, "err", err)
		} else if err := s.nc.Publish(subjects.InternalKeyRotation(), rotData); err != nil {
			slog.Warn("publish key rotation event failed", "channel_id", channelID, "err", err)
		}
	}

	return connect.NewResponse(&v1.RotateChannelKeyResponse{NewVersion: newVersion}), nil
}

const maxMembersPerPage = 1000

func (s *keyService) ListMembersWithViewChannel(
	ctx context.Context,
	req *connect.Request[v1.ListMembersWithViewChannelRequest],
) (*connect.Response[v1.ListMembersWithViewChannelResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	channelID := req.Msg.GetChannelId()
	if channelID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("channel_id is required"))
	}

	// Caller must have channel access.
	if err := s.requireChannelAccess(ctx, "ListMembersWithViewChannel", userID, channelID); err != nil {
		return nil, err
	}

	limit := int(req.Msg.GetLimit())
	if limit <= 0 || limit > maxMembersPerPage {
		limit = maxMembersPerPage
	}

	// Fetch limit+1 to detect if there's a next page.
	// The RPC keeps its old name, but it lists channel access, not
	// ViewChannel: for a private channel, members, owner and administrators.
	members, err := s.permStore.ListChannelAccessMembers(ctx, channelID, req.Msg.GetCursor(), limit+1)
	if err != nil {
		slog.Error("list members with ViewChannel", "channel_id", channelID, "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to list members"))
	}

	var nextCursor string
	if len(members) > limit {
		nextCursor = members[limit-1].UserID
		members = members[:limit]
	}

	protoMembers := make([]*v1.UserPublicKey, len(members))
	for i, m := range members {
		protoMembers[i] = &v1.UserPublicKey{
			UserId:           m.UserID,
			SigningPublicKey: m.SigningPublicKey,
		}
	}

	return connect.NewResponse(&v1.ListMembersWithViewChannelResponse{
		Members:    protoMembers,
		NextCursor: nextCursor,
	}), nil
}

func (s *keyService) RequestChannelKeys(
	ctx context.Context,
	req *connect.Request[v1.RequestChannelKeysRequest],
) (*connect.Response[v1.RequestChannelKeysResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	channelID := req.Msg.GetChannelId()
	if channelID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("channel_id is required"))
	}

	// Per-user, per-channel throttle to prevent amplification attacks.
	// Returns success silently if the same request was made recently.
	throttleKey := userID + ":" + channelID
	if lastReq, ok := s.keyRequestThrottle.Load(throttleKey); ok {
		if time.Since(lastReq.(time.Time)) < keyRequestCooldown {
			return connect.NewResponse(&v1.RequestChannelKeysResponse{}), nil
		}
	}

	// Caller must have channel access.
	if err := s.requireChannelAccess(ctx, "RequestChannelKeys", userID, channelID); err != nil {
		return nil, err
	}

	// Look up which server owns this channel.
	// DM channels have no server — key requests are only meaningful for server channels.
	serverID, err := s.permStore.GetChannelServerID(ctx, channelID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("key requests are not supported for DM channels"))
		}
		slog.Error("get channel server ID for RequestChannelKeys", "channel_id", channelID, "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to get channel server"))
	}

	// Build and publish the key request event via NATS.
	event := &v1.Event{
		Type:      v1.EventType_EVENT_TYPE_KEY_REQUEST,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_KeyRequest{
			KeyRequest: &v1.KeyRequestEvent{
				ChannelId: channelID,
				UserId:    userID,
			},
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshal key request event", "err", err)
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("failed to marshal event"))
	}

	if s.nc != nil {
		if err := s.nc.Publish(subjects.ServerMember(serverID), eventData); err != nil {
			slog.Warn("nats publish key request failed", "subject", subjects.ServerMember(serverID), "err", err)
		}
	}

	// Record the request time for throttling.
	s.keyRequestThrottle.Store(throttleKey, time.Now())

	return connect.NewResponse(&v1.RequestChannelKeysResponse{}), nil
}
