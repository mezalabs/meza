package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode"

	webpush "github.com/SherClockHolmes/webpush-go"
	"connectrpc.com/connect"
	"firebase.google.com/go/v4/messaging"
	"github.com/nats-io/nats.go"
	"github.com/redis/go-redis/v9"
	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/config"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/notifyprefs"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

const (
	// Redis key prefix for tracking connected devices per user.
	connectedDevicesPrefix = "connected_devices:"

	// connectedDevicesTTL is the expiry applied to each connected_devices set.
	// If the gateway crashes without sending disconnect events, entries
	// expire automatically so push notifications are no longer suppressed.
	// Heartbeats refresh this TTL, so the value should comfortably exceed
	// the gateway's heartbeat flush interval (5 s).
	connectedDevicesTTL = 5 * time.Minute

	// Default throttle window: 1 push per 30s per channel per user.
	defaultThrottleSeconds = 30

	// everyoneBatchSize is the number of users processed per batch when
	// fan-out notifying @everyone mentions.
	everyoneBatchSize = 300

	// everyoneConcurrency is the max number of goroutines processing
	// @everyone batches concurrently.
	everyoneConcurrency = 8

	// deviceReaperInterval is how often the stale-device reaper runs.
	deviceReaperInterval = 24 * time.Hour

	// staleDeviceThreshold is the age past which a stale web device row is reaped.
	// last_seen_at is refreshed when a device opens a gateway WebSocket (see the
	// TouchLastSeen call in the connect handler) or re-registers on login, so a web
	// subscription whose tab/PWA is still used survives this window. One whose
	// browser is permanently gone (closed/uninstalled) never refreshes and ages
	// out, re-registering on the user's next login.
	staleDeviceThreshold = 60 * 24 * time.Hour
)

// userResolver is the narrow slice of AuthStorer the notification service
// needs for enriching DM push titles. Uses GetUserDisplayName (a two-column
// PK lookup) rather than the full GetUserByID with its JSONB decode — DM
// pushes are a hot path where only display name + username matter.
type userResolver interface {
	GetUserDisplayName(ctx context.Context, userID string) (displayName, username string, err error)
}

// channelGroupGetter is the slice of ChannelGroupStorer the preference RPCs
// need to check that a category belongs to a server the caller is in.
type channelGroupGetter interface {
	GetChannelGroup(ctx context.Context, groupID string) (*models.ChannelGroup, error)
}

// recipientStore answers who a server channel message can reach. Implemented
// by *store.ChatStore; kept off ChatStorer so other services' mocks need not
// grow.
type recipientStore interface {
	// ListChannelAudienceUserIDs returns the members with channel access to
	// a server channel (the rule GetUserChannels applies).
	ListChannelAudienceUserIDs(ctx context.Context, channelID string) ([]string, error)
	// ListUserIDsWithAnyRole returns which of userIDs hold at least one of
	// roleIDs in serverID.
	ListUserIDsWithAnyRole(ctx context.Context, serverID string, roleIDs, userIDs []string) ([]string, error)
}

var _ recipientStore = (*store.ChatStore)(nil)

// blockLister lists the users with a block between them and a user, either
// way. *store.BlockStore has it.
type blockLister interface {
	ListBlockedEither(ctx context.Context, userID string) ([]string, error)
}

var _ blockLister = (*store.BlockStore)(nil)

type notificationService struct {
	deviceStore store.DeviceStorer
	prefStore   store.NotificationPreferenceStorer
	chatStore   store.ChatStorer
	groupStore  channelGroupGetter
	recipients  recipientStore
	userStore   userResolver
	blocks      blockLister // nil: no push is held back over a block
	rdb         *redis.Client
	nc          *nats.Conn
	cfg         *config.Config
	fcmClient   *messaging.Client

	// pushSender dispatches a single push to a single device. Nil in
	// production, where dispatchPush falls through to sendPush; tests set it to
	// record per-device dispatch without a real push transport.
	pushSender func(ctx context.Context, device *models.Device, t pushTrigger) error

	// publish sends a NATS message. Nil in production, where s.nc is used;
	// tests set it to capture events.
	publish func(subject string, data []byte)
}

func newNotificationService(
	deviceStore store.DeviceStorer,
	prefStore store.NotificationPreferenceStorer,
	chatStore store.ChatStorer,
	groupStore channelGroupGetter,
	recipients recipientStore,
	userStore userResolver,
	rdb *redis.Client,
	nc *nats.Conn,
	cfg *config.Config,
	fcmClient *messaging.Client,
) *notificationService {
	return &notificationService{
		deviceStore: deviceStore,
		prefStore:   prefStore,
		chatStore:   chatStore,
		groupStore:  groupStore,
		recipients:  recipients,
		userStore:   userStore,
		rdb:         rdb,
		nc:          nc,
		cfg:         cfg,
		fcmClient:   fcmClient,
	}
}

// --- ConnectRPC handlers ---

func (s *notificationService) GetVAPIDPublicKey(
	ctx context.Context,
	_ *connect.Request[v1.GetVAPIDPublicKeyRequest],
) (*connect.Response[v1.GetVAPIDPublicKeyResponse], error) {
	if s.cfg.VAPIDPublicKey == "" {
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("VAPID not configured"))
	}
	return connect.NewResponse(&v1.GetVAPIDPublicKeyResponse{
		PublicKey: s.cfg.VAPIDPublicKey,
	}), nil
}

// --- NATS consumers ---

// StartConsumers subscribes to device connectivity events and channel delivery events.
func (s *notificationService) StartConsumers(ctx context.Context) error {
	// Track device connections.
	if _, err := s.nc.QueueSubscribe(subjects.DeviceConnectedWildcard(), "notification-workers", func(msg *nats.Msg) {
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		userID := parts[3]
		deviceID := string(msg.Data)
		key := connectedDevicesPrefix + userID
		if err := s.rdb.SAdd(ctx, key, deviceID).Err(); err != nil {
			slog.Error("redis sadd connected device", "err", err, "user", userID)
			return
		}
		// Set TTL so the set expires if the gateway crashes without
		// sending disconnect events (M-8 fix).
		if err := s.rdb.Expire(ctx, key, connectedDevicesTTL).Err(); err != nil {
			slog.Error("redis expire connected devices", "err", err, "user", userID)
		}
		// Bump last_seen_at so the stale-device reaper treats actively-connecting
		// devices as live. Best-effort: a failed touch must not drop the connect event.
		if err := s.deviceStore.TouchLastSeen(ctx, userID, deviceID); err != nil {
			slog.Error("touch device last_seen on connect", "err", err, "user", userID, "device", deviceID)
		}
	}); err != nil {
		return fmt.Errorf("subscribe device connected: %w", err)
	}

	// Track device disconnections.
	if _, err := s.nc.QueueSubscribe(subjects.DeviceDisconnectedWildcard(), "notification-workers", func(msg *nats.Msg) {
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		userID := parts[3]
		deviceID := string(msg.Data)
		if err := s.rdb.SRem(ctx, connectedDevicesPrefix+userID, deviceID).Err(); err != nil {
			slog.Error("redis srem connected device", "err", err, "user", userID)
		}
	}); err != nil {
		return fmt.Errorf("subscribe device disconnected: %w", err)
	}

	// Refresh connected-devices TTL on heartbeat so the set stays alive
	// while the gateway is healthy (M-8 fix).
	if _, err := s.nc.QueueSubscribe(subjects.PresenceHeartbeatWildcard(), "notification-workers", func(msg *nats.Msg) {
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		userID := parts[3]
		key := connectedDevicesPrefix + userID
		// Only refresh the TTL if the key exists (Expire returns false
		// for missing keys, which is fine — no error to handle).
		if err := s.rdb.Expire(ctx, key, connectedDevicesTTL).Err(); err != nil {
			slog.Error("redis expire heartbeat refresh", "err", err, "user", userID)
		}
	}); err != nil {
		return fmt.Errorf("subscribe presence heartbeat: %w", err)
	}

	// Listen for channel delivery events (same subjects the gateway uses).
	if _, err := s.nc.QueueSubscribe(subjects.DeliverChannelWildcard(), "notification-workers", func(msg *nats.Msg) {
		s.handleChannelEvent(ctx, msg)
	}); err != nil {
		return fmt.Errorf("subscribe channel delivery: %w", err)
	}

	// Listen for device recovery events to push-notify offline devices.
	if _, err := s.nc.QueueSubscribe(subjects.UserRecoveryWildcard(), "notification-workers", func(msg *nats.Msg) {
		s.handleRecoveryEvent(ctx, msg)
	}); err != nil {
		return fmt.Errorf("subscribe user recovery: %w", err)
	}

	slog.Info("notification consumers started")
	return nil
}

// startDeviceReaper periodically deletes stale web device rows whose last_seen_at
// is older than staleDeviceThreshold (see that const for the liveness contract).
// Reaped rows are recreated on the device's next registration.
//
// It prunes once at startup so that a frequently-redeployed service still sweeps
// (time.NewTicker does not fire immediately, so a restart more often than once a
// day would otherwise never reach a tick), then on the ticker. The prune is an
// idempotent set-based DELETE, so it is safe to run unsynchronized across multiple
// notification replicas. The goroutine exits when ctx is cancelled (service shutdown).
func (s *notificationService) startDeviceReaper(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(deviceReaperInterval)
		defer ticker.Stop()
		s.reapStaleDevices(ctx)
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.reapStaleDevices(ctx)
			}
		}
	}()
}

// reapStaleDevices runs a single prune pass and logs the outcome.
func (s *notificationService) reapStaleDevices(ctx context.Context) {
	n, err := s.deviceStore.PruneStaleWebDevices(ctx, staleDeviceThreshold)
	if err != nil {
		slog.Error("reap stale web devices", "err", err)
		return
	}
	if n > 0 {
		slog.Info("reaped stale web devices", "count", n, "older_than", staleDeviceThreshold.String())
	}
}

// handleChannelEvent processes a channel delivery event and dispatches push
// notifications to offline devices.
func (s *notificationService) handleChannelEvent(ctx context.Context, msg *nats.Msg) {
	parts := strings.Split(msg.Subject, ".")
	if len(parts) < 4 {
		return
	}
	channelID := parts[3]

	var event v1.Event
	if err := proto.Unmarshal(msg.Data, &event); err != nil {
		slog.Error("unmarshal event", "err", err, "channel", channelID)
		return
	}

	// Only process message_create events for now.
	mc, ok := event.Payload.(*v1.Event_MessageCreate)
	if !ok || mc.MessageCreate == nil {
		return
	}

	senderID := mc.MessageCreate.AuthorId
	if senderID == "" {
		return
	}
	// Skip push notifications for system messages.
	if senderID == models.SystemUserID {
		return
	}

	// Resolve channel to get server context.
	channel, err := s.chatStore.GetChannel(ctx, channelID)
	if err != nil {
		slog.Error("get channel for notification", "err", err, "channel", channelID)
		return
	}

	isDM := channel != nil && channel.ServerID == ""
	serverID := ""
	if channel != nil {
		serverID = channel.ServerID
	}

	// DM/group DM channels have at most a few participants; query IDs directly.
	if isDM {
		participantIDs, err := s.chatStore.ListChannelParticipantIDs(ctx, channelID)
		if err != nil {
			slog.Error("list channel participant IDs", "err", err, "channel", channelID)
			return
		}
		// Resolve sender display name once per DM event for the notification Title.
		// E2EE-respecting — display name is public and already returned by
		// GetUserPublicProfile; Body stays generic.
		senderName := resolveSenderName(ctx, s.userStore, senderID)
		title := "Direct message"
		if senderName != "" {
			title = senderName + " (DM)"
		}
		blocked, ok := s.blockedWith(ctx, senderID)
		if !ok {
			return
		}
		recipients := make([]string, 0, len(participantIDs))
		for _, uid := range participantIDs {
			if _, b := blocked[uid]; uid != senderID && !b {
				recipients = append(recipients, uid)
			}
		}
		if len(recipients) == 0 {
			return
		}
		scoped, err := s.prefStore.GetScopedPreferencesForUsers(ctx, recipients, "", "", channelID)
		if err != nil {
			slog.Error("get dm notification preferences", "err", err, "channel", channelID)
			return
		}
		mentioned := make(map[string]struct{}, len(mc.MessageCreate.MentionedUserIds))
		for _, uid := range mc.MessageCreate.MentionedUserIds {
			mentioned[uid] = struct{}{}
		}
		now := time.Now()
		for _, uid := range recipients {
			_, direct := mentioned[uid]
			d := notifyprefs.Decide(resolveFor(scoped, uid, now), notifyprefs.Message{IsDM: true, DirectMention: direct})
			if !d.Notify {
				continue
			}
			s.notifyOfflineDevices(ctx, uid, pushTrigger{
				Kind:              "dm",
				ChannelID:         channelID,
				SenderID:          senderID,
				MessageID:         mc.MessageCreate.Id,
				Title:             title,
				Body:              "New message",
				SenderDisplayName: senderName,
			})
		}
		return
	}

	// --- Server channel path: batch queries + async @everyone ---

	// Only members who can see the channel: a private channel's name and
	// activity must not reach the rest of the server through a push.
	memberIDs, err := s.recipients.ListChannelAudienceUserIDs(ctx, channelID)
	if err != nil {
		slog.Error("list channel audience", "err", err, "channel", channelID)
		return
	}

	// Build a set of explicitly mentioned user IDs for fast lookup.
	mentionedSet := make(map[string]struct{}, len(mc.MessageCreate.MentionedUserIds))
	for _, uid := range mc.MessageCreate.MentionedUserIds {
		mentionedSet[uid] = struct{}{}
	}
	mentionEveryone := mc.MessageCreate.MentionEveryone

	// Rate limit @everyone: max 1 per 60 seconds per server.
	if mentionEveryone && serverID != "" {
		key := fmt.Sprintf("everyone_throttle:%s", serverID)
		set, _ := s.rdb.SetNX(ctx, key, "1", 60*time.Second).Result()
		if !set {
			// Skip @everyone notification processing, but still process
			// individual @user mentions from this message.
			mentionEveryone = false
		}
	}

	// Filter out the sender, and anyone with a block between them.
	blocked, ok := s.blockedWith(ctx, senderID)
	if !ok {
		return
	}
	targetIDs := make([]string, 0, len(memberIDs))
	for _, uid := range memberIDs {
		if _, b := blocked[uid]; uid != senderID && !b {
			targetIDs = append(targetIDs, uid)
		}
	}

	if len(targetIDs) == 0 {
		return
	}

	// Channel name is free — it's already on the GetChannel result fetched
	// above. Sender and server names each require an extra lookup, so they're
	// deferred to processServerNotifications and resolved only once we know at
	// least one offline recipient will actually receive a push. message_create
	// is the hottest event in the system; an active channel where everyone is
	// online must not pay for names that are never delivered.
	channelName := sanitizeNotificationTitle(channel.Name)

	// Build the trigger template for this server-channel event. Title/Body and
	// the sender/server names are filled in per dispatch inside
	// processServerNotifications, after offline recipients are known; the
	// per-user IsMention flag drives Body wording there.
	base := pushTrigger{
		Kind:        "message",
		ChannelID:   channelID,
		SenderID:    senderID,
		MessageID:   mc.MessageCreate.Id,
		ServerID:    serverID,
		ChannelName: channelName,
	}
	sm := serverMessage{
		categoryID: channel.ChannelGroupID,
		mentioned:  mentionedSet,
		everyone:   mentionEveryone,
		roleIDs:    mc.MessageCreate.MentionedRoleIds,
	}

	// For @everyone mentions, dispatch asynchronously with bounded concurrency
	// so the NATS handler is not blocked during large fan-outs.
	if mentionEveryone {
		go s.processEveryoneMention(ctx, targetIDs, sm, base)
		return
	}

	// Non-@everyone: batch the preference query and notify.
	s.processServerNotifications(ctx, targetIDs, sm, base)
}

// blockedWith returns the users with a block between them and the sender,
// either way: none of them gets a push for the sender's message. ok is false
// when that can't be told, and then nobody should get one.
func (s *notificationService) blockedWith(ctx context.Context, senderID string) (blocked map[string]struct{}, ok bool) {
	if s.blocks == nil {
		return nil, true
	}
	ids, err := s.blocks.ListBlockedEither(ctx, senderID)
	if err != nil {
		slog.Error("list sender blocks for push", "err", err, "sender", senderID)
		return nil, false
	}
	blocked = make(map[string]struct{}, len(ids))
	for _, id := range ids {
		blocked[id] = struct{}{}
	}
	return blocked, true
}

// serverMessage is what the notification rules need to know about a server
// channel message, beyond the push trigger itself.
type serverMessage struct {
	categoryID string              // the channel's category, "" when uncategorised
	mentioned  map[string]struct{} // users mentioned by name
	everyone   bool                // @everyone, after the per-server rate limit
	roleIDs    []string            // mentioned roles
}

// resolveFor resolves one user's settings; users with no rows get defaults.
func resolveFor(scoped map[string]*notifyprefs.Scoped, userID string, now time.Time) notifyprefs.Resolved {
	var sc notifyprefs.Scoped
	if p := scoped[userID]; p != nil {
		sc = *p
	}
	return notifyprefs.Resolve(sc, now)
}

// processEveryoneMention handles @everyone fan-out asynchronously with
// bounded concurrency, processing users in batches to avoid overwhelming
// the database and Redis.
func (s *notificationService) processEveryoneMention(ctx context.Context, targetIDs []string, sm serverMessage, base pushTrigger) {
	sem := make(chan struct{}, everyoneConcurrency)
	var wg sync.WaitGroup

	for i := 0; i < len(targetIDs); i += everyoneBatchSize {
		end := i + everyoneBatchSize
		if end > len(targetIDs) {
			end = len(targetIDs)
		}
		batch := targetIDs[i:end]

		wg.Add(1)
		sem <- struct{}{} // Acquire semaphore slot.
		go func(batch []string) {
			defer wg.Done()
			defer func() { <-sem }() // Release semaphore slot.
			s.processServerNotifications(ctx, batch, sm, base)
		}(batch)
	}

	wg.Wait()
	slog.Debug("@everyone fan-out complete", "server", base.ServerID, "channel", base.ChannelID, "users", len(targetIDs))
}

// processServerNotifications resolves notification preferences in bulk and
// dispatches push notifications, using Redis pipelining for device lookups
// and throttle checks. The base trigger carries Kind/SenderID/MessageID/
// ServerID/ChannelID; per-user mention status is layered on top.
func (s *notificationService) processServerNotifications(ctx context.Context, userIDs []string, sm serverMessage, base pushTrigger) {
	channelID := base.ChannelID
	serverID := base.ServerID
	if len(userIDs) == 0 {
		return
	}

	// Single batch query for all user preferences instead of per-user queries.
	scoped, err := s.prefStore.GetScopedPreferencesForUsers(ctx, userIDs, serverID, sm.categoryID, channelID)
	if err != nil {
		slog.Error("get notification preferences batch", "err", err, "server", serverID)
		return
	}

	// Who among the recipients holds a mentioned role. One query, and only
	// when the message mentions roles at all.
	var roleHolders map[string]struct{}
	if len(sm.roleIDs) > 0 {
		ids, err := s.recipients.ListUserIDsWithAnyRole(ctx, serverID, sm.roleIDs, userIDs)
		if err != nil {
			// Degrade to treating role mentions as plain messages rather than
			// dropping the whole fan-out.
			slog.Error("list users with mentioned roles", "err", err, "server", serverID)
		}
		roleHolders = make(map[string]struct{}, len(ids))
		for _, id := range ids {
			roleHolders[id] = struct{}{}
		}
	}

	// Classify each user by level, mute and mention (see notifyprefs.Decide).
	type pushTarget struct {
		userID     string
		isMention  bool // Counts as a mention after the suppress flags.
		mobilePush bool // The server's "Mobile push notifications" switch.
	}
	var targets []pushTarget
	now := time.Now()

	for _, uid := range userIDs {
		r := resolveFor(scoped, uid, now)
		_, direct := sm.mentioned[uid]
		_, role := roleHolders[uid]
		d := notifyprefs.Decide(r, notifyprefs.Message{
			DirectMention: direct,
			Everyone:      sm.everyone,
			RoleMention:   role,
		})
		if !d.Notify {
			continue
		}
		targets = append(targets, pushTarget{userID: uid, isMention: d.Mention, mobilePush: r.MobilePush})
	}

	if len(targets) == 0 {
		return
	}

	// Batch Redis pipeline: fetch connected devices for all target users at once.
	connectedPipe := s.rdb.Pipeline()
	connectedCmds := make([]*redis.StringSliceCmd, len(targets))
	for i, t := range targets {
		connectedCmds[i] = connectedPipe.SMembers(ctx, connectedDevicesPrefix+t.userID)
	}
	if _, err := connectedPipe.Exec(ctx); err != nil && err != redis.Nil {
		slog.Error("redis pipeline smembers", "err", err)
		return
	}

	// Single bulk query for push-enabled devices across all target users.
	targetUserIDs := make([]string, len(targets))
	for i, t := range targets {
		targetUserIDs[i] = t.userID
	}
	allDevices, err := s.deviceStore.GetPushEnabledDevicesForUsers(ctx, targetUserIDs)
	if err != nil {
		slog.Error("get push devices bulk", "err", err, "server", serverID)
		return
	}

	// For each target, resolve connected devices and collect offline devices.
	type offlineTarget struct {
		pushTarget
		devices []*models.Device
	}
	var offlineTargets []offlineTarget

	for i, t := range targets {
		devices := allDevices[t.userID]
		if len(devices) == 0 {
			continue
		}

		connectedIDs, _ := connectedCmds[i].Result()
		connectedSet := make(map[string]bool, len(connectedIDs))
		for _, id := range connectedIDs {
			connectedSet[id] = true
		}

		var offline []*models.Device
		for _, device := range devices {
			if connectedSet[device.ID] {
				continue
			}
			if !t.mobilePush && notifyprefs.MobilePlatform(device.Platform) {
				continue
			}
			offline = append(offline, device)
		}
		if len(offline) == 0 {
			continue
		}

		offlineTargets = append(offlineTargets, offlineTarget{pushTarget: t, devices: offline})
	}

	if len(offlineTargets) == 0 {
		return
	}

	// Resolve sender + server names now that at least one offline recipient is
	// confirmed. Deferred from handleChannelEvent so active channels where
	// everyone is online never pay for these lookups (message_create is the
	// hottest event in the system). Resolved once and reused across all offline
	// targets. For @everyone fan-out this runs once per batch, but @everyone is
	// rate-limited to 1/60s/server so the duplication is negligible. Both names
	// are best-effort — failures degrade to less-specific Title/Body.
	senderName, serverName := s.resolveChannelEventContext(ctx, base.SenderID, base.ServerID)
	title := channelPushTitle(base.ChannelName, serverName)

	// Batch Redis pipeline: throttle checks for all offline targets at once.
	// Throttle: 1 push per channel per user per type within the throttle window.
	throttlePipe := s.rdb.Pipeline()
	throttleCmds := make([]*redis.BoolCmd, len(offlineTargets))
	throttleTriggers := make([]pushTrigger, len(offlineTargets))
	for i, ot := range offlineTargets {
		t := base
		t.IsMention = ot.isMention
		// Title (location) is constant across targets; Body wording depends on
		// per-target mention status.
		t.Title = title
		t.Body = channelPushBody(senderName, ot.isMention)
		t.SenderDisplayName = senderName
		t.ServerName = serverName
		throttleTriggers[i] = t
		throttleKey := fmt.Sprintf("push_throttle:%s:%s:%s", t.throttleKeyType(), ot.userID, channelID)
		throttleCmds[i] = throttlePipe.SetNX(ctx, throttleKey, "1", time.Duration(defaultThrottleSeconds)*time.Second)
	}
	if _, err := throttlePipe.Exec(ctx); err != nil && err != redis.Nil {
		slog.Error("redis pipeline setnx throttle", "err", err)
		return
	}

	for i, ot := range offlineTargets {
		set, err := throttleCmds[i].Result()
		if err != nil {
			slog.Error("redis setnx throttle", "err", err, "user", ot.userID)
			continue
		}
		if !set {
			continue // Already sent a push for this channel recently.
		}

		t := throttleTriggers[i]
		for _, device := range ot.devices {
			if err := s.dispatchPush(ctx, device, t); err != nil {
				slog.Error("send push", "err", err, "user", ot.userID, "device", device.ID, "platform", device.Platform)
			}
		}
	}
}

// notifyOfflineDevices finds push-enabled devices for a user that are not
// currently connected via WebSocket, and dispatches push notifications to them.
// The trigger's Kind/IsMention drives the throttle key namespace ("message",
// "mention", "dm") so distinct push reasons cannot suppress one another.
func (s *notificationService) notifyOfflineDevices(ctx context.Context, userID string, t pushTrigger) {
	// Get all push-enabled devices for this user.
	devices, err := s.deviceStore.GetPushEnabledDevices(ctx, userID)
	if err != nil {
		slog.Error("get push devices", "err", err, "user", userID)
		return
	}
	if len(devices) == 0 {
		return
	}

	// Get connected device IDs from Redis.
	connectedIDs, err := s.rdb.SMembers(ctx, connectedDevicesPrefix+userID).Result()
	if err != nil && err != redis.Nil {
		slog.Error("redis smembers", "err", err, "user", userID)
		return
	}
	connectedSet := make(map[string]bool, len(connectedIDs))
	for _, id := range connectedIDs {
		connectedSet[id] = true
	}

	// Throttle once per (user, channel, kind): at most one notification per
	// conversation within the window, so a burst of messages does not spam the
	// user. The separate key per kind keeps DM and mention pushes from
	// suppressing one another. Gating here — rather than per device — is
	// deliberate: a single dormant subscription (e.g. an expired web push that
	// still returns 2xx against a closed browser) must not consume the slot and
	// starve the user's other devices. This mirrors the server-channel path,
	// which throttles per recipient then fans out to every offline device.
	throttleKey := fmt.Sprintf("push_throttle:%s:%s:%s", t.throttleKeyType(), userID, t.ChannelID)
	set, err := s.rdb.SetNX(ctx, throttleKey, "1", time.Duration(defaultThrottleSeconds)*time.Second).Result()
	if err != nil {
		slog.Error("redis setnx throttle", "err", err, "user", userID)
		return
	}
	if !set {
		return // Already sent a push for this conversation recently.
	}

	// Fan out to every offline device. Online devices already receive the
	// message over their live WebSocket, so a push to them would be redundant.
	for _, device := range devices {
		if connectedSet[device.ID] {
			continue
		}
		if err := s.dispatchPush(ctx, device, t); err != nil {
			slog.Error("send push", "err", err, "user", userID, "device", device.ID, "platform", device.Platform)
		}
	}
}

// resolveSenderName looks up a sanitized human-readable name for the sender
// (display name, with username fallback). Returns "" when no usable name is
// available — callers compose the final Title/Body (e.g. add "(DM)" suffix
// or a generic fallback string). E2EE-respecting: display name is public
// and already returned by GetUserPublicProfile.
func resolveSenderName(ctx context.Context, store userResolver, senderID string) string {
	if store == nil {
		return ""
	}
	displayName, username, err := store.GetUserDisplayName(ctx, senderID)
	if err != nil {
		slog.Warn("push: sender lookup failed", "err", err, "sender", senderID)
		return ""
	}
	if name := sanitizeNotificationTitle(displayName); name != "" {
		return name
	}
	return sanitizeNotificationTitle(username)
}

// resolveChannelEventContext resolves the sender display name and server name
// for a server-channel push event. Both are best-effort routing metadata: a
// failed lookup yields "" and the Title/Body fall back to less-specific text.
// Callers should defer this until at least one offline recipient is known, so
// active (all-online) channels don't pay for names that are never delivered.
func (s *notificationService) resolveChannelEventContext(ctx context.Context, senderID, serverID string) (senderName, serverName string) {
	senderName = resolveSenderName(ctx, s.userStore, senderID)
	if serverID == "" {
		return senderName, ""
	}
	server, err := s.chatStore.GetServer(ctx, serverID)
	if err != nil {
		slog.Warn("push: server lookup failed", "err", err, "server", serverID)
		return senderName, ""
	}
	if server != nil {
		serverName = sanitizeNotificationTitle(server.Name)
	}
	return senderName, serverName
}

// dmTitle formats a DM push notification Title as "{Sender} (DM)" when the
// sender name resolves, falling back to "Direct message" so the recipient
// still gets a usable banner.
func dmTitle(ctx context.Context, store userResolver, senderID string) string {
	if name := resolveSenderName(ctx, store, senderID); name != "" {
		return name + " (DM)"
	}
	return "Direct message"
}

// channelPushTitle formats a server-channel push Title as "#channel · Server".
// Either side may be empty (lookup failed); the format degrades gracefully.
// "New message" is the last-resort fallback so the recipient never sees an
// empty banner.
func channelPushTitle(channelName, serverName string) string {
	switch {
	case channelName != "" && serverName != "":
		return "#" + channelName + " · " + serverName
	case channelName != "":
		return "#" + channelName
	case serverName != "":
		return serverName
	default:
		return "New message"
	}
}

// channelPushBody formats a server-channel push Body with the sender's name
// and mention status. Falls back to generic text when the sender name is
// unavailable so the recipient still gets a meaningful banner.
func channelPushBody(senderName string, isMention bool) string {
	if isMention {
		if senderName != "" {
			return senderName + " mentioned you"
		}
		return "You were mentioned"
	}
	if senderName != "" {
		return senderName + ": New message"
	}
	return "New message"
}

// sanitizeNotificationTitle strips characters that can be used to inject
// fake chrome into an OS push notification — control characters (newlines,
// tabs) become a space so adjacent words stay separated, while Unicode bidi
// controls (RTL override, isolates), direction marks, and the byte-order
// mark are dropped entirely. Internal whitespace runs collapse to a single
// space. The result is safe to render as the Title of a DM notification
// where the source string is an attacker-controllable display name.
func sanitizeNotificationTitle(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		switch {
		case r >= 0x202A && r <= 0x202E: // bidi embeddings + RTL override
			continue
		case r >= 0x2066 && r <= 0x2069: // bidi isolate marks
			continue
		case r == 0x200E || r == 0x200F: // LRM / RLM direction marks
			continue
		case r == 0xFEFF: // zero-width no-break space / BOM
			continue
		case unicode.IsControl(r):
			b.WriteRune(' ') // collapse below by Fields
			continue
		}
		b.WriteRune(r)
	}
	return strings.Join(strings.Fields(b.String()), " ")
}

// pushSchemaVersion is the schema version embedded in every push payload so
// future client builds can reason about what fields to expect. Bump only on
// breaking shape changes — additive fields keep the same version.
const pushSchemaVersion = "1"

// basePushPayload holds fields shared by every push notification kind. The
// embedded form (used by messagePushPayload and recoveryPushPayload) flattens
// at JSON marshal time, so the wire format is the union of base fields and
// the embedding type's own fields.
//
// Field semantics:
//   - V: schema version, currently "1". Bumped only on breaking shape changes.
//   - Type: "message" | "mention" | "dm" | "device_recovery". Clients use this
//     to pick the correct pane shape on tap.
//   - UserID: recipient user ID. Clients drop the tap if it does not match
//     the currently signed-in user (multi-account leak prevention).
type basePushPayload struct {
	V      string `json:"v"`
	Type   string `json:"type"`
	UserID string `json:"user_id,omitempty"`
	Title  string `json:"title"`
	Body   string `json:"body"`
}

// messagePushPayload is the JSON shape for a chat-message push (server
// channel or DM). The service worker on the client reads this to display
// the notification.
//
//   - SenderID / MessageID: enables client-side blocked-user filtering and
//     scroll-to-message UX on tap.
//   - ServerID: populated for server-channel pushes only (empty for DMs).
//   - IsMention: surfaced even for the "dm" Type so future mention styling
//     does not need a value-space tweak.
//   - SenderDisplayName / ChannelName / ServerName: human-readable routing
//     metadata so the client can re-render the notification (e.g. group by
//     server). Sanitized server-side; safe to display. Title/Body already
//     embed the same values in their final form for the OS-rendered banner.
type messagePushPayload struct {
	basePushPayload
	ChannelID         string `json:"channel_id"`
	SenderID          string `json:"sender_id,omitempty"`
	MessageID         string `json:"message_id,omitempty"`
	ServerID          string `json:"server_id,omitempty"`
	IsMention         string `json:"is_mention,omitempty"` // "true" or empty (string for FCM data-map parity).
	Tag               string `json:"tag"`                  // OS collapse key.
	SenderDisplayName string `json:"sender_display_name,omitempty"`
	ChannelName       string `json:"channel_name,omitempty"`
	ServerName        string `json:"server_name,omitempty"`
}

// recoveryPushPayload is the JSON shape for a device-recovery push. Distinct
// from messagePushPayload because it does not navigate to a conversation —
// the only routing field is SessionID.
type recoveryPushPayload struct {
	basePushPayload
	SessionID string `json:"session_id"`
}

// pushTrigger captures everything needed to build and dispatch a push
// notification for a single (user, conversation) pair: payload contents,
// throttle key inputs, and per-platform render arguments.
type pushTrigger struct {
	Kind      string // "message" | "mention" | "dm" — also used as Type and (for "dm") as tag prefix.
	ChannelID string
	SenderID  string
	MessageID string
	ServerID  string // Empty for DMs.
	IsMention bool
	Title     string
	Body      string
	// Sanitized, human-readable routing metadata. Forwarded to the client
	// (FCM data + JSON payload) so it can re-render the notification or
	// group by server. Title/Body are already pre-built from these.
	SenderDisplayName string
	ChannelName       string
	ServerName        string
}

// throttleKeyType returns the prefix used for the per-conversation Redis
// throttle key. DMs get their own throttle namespace so a busy server channel
// does not suppress an unrelated DM notification.
func (t pushTrigger) throttleKeyType() string {
	if t.Kind == "dm" {
		return "dm"
	}
	if t.IsMention {
		return "mention"
	}
	return "message"
}

// tag returns the OS-level collapse identifier. Tag namespace splits by Kind
// so DM and channel notifications never collide on tag and the user can mute
// per-conversation cleanly.
func (t pushTrigger) tag() string {
	prefix := "channel"
	if t.Kind == "dm" {
		prefix = "dm"
	}
	return prefix + ":" + t.ChannelID
}

// buildPushPayload assembles the JSON web-push payload for a device + trigger.
// Pure function — exposed for testing.
func buildPushPayload(device *models.Device, t pushTrigger) messagePushPayload {
	mention := ""
	if t.IsMention {
		mention = "true"
	}
	return messagePushPayload{
		basePushPayload: basePushPayload{
			V:      pushSchemaVersion,
			Type:   t.Kind,
			UserID: device.UserID,
			Title:  t.Title,
			Body:   t.Body,
		},
		ChannelID:         t.ChannelID,
		SenderID:          t.SenderID,
		MessageID:         t.MessageID,
		ServerID:          t.ServerID,
		IsMention:         mention,
		Tag:               t.tag(),
		SenderDisplayName: t.SenderDisplayName,
		ChannelName:       t.ChannelName,
		ServerName:        t.ServerName,
	}
}

// dispatchPush sends one push to one device. The pushSender indirection lets
// tests observe per-device dispatch without a real push transport; in
// production pushSender is nil and this falls through to sendPush.
func (s *notificationService) dispatchPush(ctx context.Context, device *models.Device, t pushTrigger) error {
	if s.pushSender != nil {
		return s.pushSender(ctx, device, t)
	}
	return s.sendPush(ctx, device, t)
}

// sendPush dispatches a push notification to a single device.
func (s *notificationService) sendPush(ctx context.Context, device *models.Device, t pushTrigger) error {
	switch device.Platform {
	case "web":
		payload := buildPushPayload(device, t)
		payloadBytes, err := json.Marshal(payload)
		if err != nil {
			return fmt.Errorf("marshal push payload: %w", err)
		}
		return s.sendWebPush(ctx, device, payloadBytes)
	case "android", "ios":
		return s.sendFCMPush(ctx, device, t)
	default:
		return nil
	}
}

// sendWebPush sends a Web Push notification using VAPID.
func (s *notificationService) sendWebPush(ctx context.Context, device *models.Device, payload []byte) error {
	if s.cfg.VAPIDPrivateKey == "" || device.PushEndpoint == "" {
		return nil
	}

	sub := &webpush.Subscription{
		Endpoint: device.PushEndpoint,
		Keys: webpush.Keys{
			P256dh: device.PushP256dh,
			Auth:   device.PushAuth,
		},
	}

	resp, err := webpush.SendNotificationWithContext(ctx, payload, sub, &webpush.Options{
		Subscriber:      s.cfg.VAPIDContact,
		VAPIDPublicKey:  s.cfg.VAPIDPublicKey,
		VAPIDPrivateKey: s.cfg.VAPIDPrivateKey,
		TTL:             3600,
	})
	if err != nil {
		return fmt.Errorf("webpush send: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == 410 {
		// 410 Gone — subscription expired, disable push for this device.
		slog.Info("web push subscription expired, disabling", "user", device.UserID, "device", device.ID)
		device.PushEnabled = false
		if err := s.deviceStore.UpsertDevice(ctx, device); err != nil {
			slog.Error("disable expired push device", "err", err)
		}
		return nil
	}
	if resp.StatusCode >= 400 {
		return fmt.Errorf("webpush HTTP %d", resp.StatusCode)
	}

	slog.Debug("web push sent", "user", device.UserID, "device", device.ID)
	return nil
}

// buildFCMMessage assembles the Firebase Cloud Messaging message for a
// device + trigger. Pure function — exposed for testing the data map and
// per-platform payload shape without making API calls.
func buildFCMMessage(device *models.Device, t pushTrigger) *messaging.Message {
	tag := t.tag()
	// Capacity hint covers the worst case (server-channel mention with all
	// optional fields populated): 5 always-on + sender_id, message_id,
	// server_id, is_mention, sender_display_name, channel_name, server_name.
	// Avoids a rehash on map grow.
	data := make(map[string]string, 12)
	data["v"] = pushSchemaVersion
	data["type"] = t.Kind
	data["channel_id"] = t.ChannelID
	data["user_id"] = device.UserID
	data["tag"] = tag
	if t.SenderID != "" {
		data["sender_id"] = t.SenderID
	}
	if t.MessageID != "" {
		data["message_id"] = t.MessageID
	}
	if t.ServerID != "" {
		data["server_id"] = t.ServerID
	}
	if t.IsMention {
		data["is_mention"] = "true"
	}
	if t.SenderDisplayName != "" {
		data["sender_display_name"] = t.SenderDisplayName
	}
	if t.ChannelName != "" {
		data["channel_name"] = t.ChannelName
	}
	if t.ServerName != "" {
		data["server_name"] = t.ServerName
	}
	return &messaging.Message{
		Token: device.PushToken,
		Data:  data,
		Android: &messaging.AndroidConfig{
			Priority: "high",
			Notification: &messaging.AndroidNotification{
				Title: t.Title,
				Body:  t.Body,
				Tag:   tag,
			},
		},
		APNS: &messaging.APNSConfig{
			Headers: map[string]string{
				"apns-priority":    "10",
				"apns-collapse-id": tag,
			},
			Payload: &messaging.APNSPayload{
				Aps: &messaging.Aps{
					Alert: &messaging.ApsAlert{
						Title: t.Title,
						Body:  t.Body,
					},
					Sound: "default",
				},
			},
		},
	}
}

// sendFCMPush sends a push notification via Firebase Cloud Messaging.
// Works for both Android (FCM direct) and iOS (FCM proxied to APNs).
func (s *notificationService) sendFCMPush(ctx context.Context, device *models.Device, t pushTrigger) error {
	if s.fcmClient == nil {
		slog.Debug("fcm push skipped (not configured)", "user", device.UserID, "device", device.ID)
		return nil
	}

	msg := buildFCMMessage(device, t)
	_, err := s.fcmClient.Send(ctx, msg)
	if err != nil {
		if messaging.IsUnregistered(err) {
			slog.Info("FCM token unregistered, disabling push", "user", device.UserID, "device", device.ID)
			device.PushEnabled = false
			if dbErr := s.deviceStore.UpsertDevice(ctx, device); dbErr != nil {
				slog.Error("disable unregistered FCM device", "err", dbErr)
			}
			return nil
		}
		return fmt.Errorf("fcm send: %w", err)
	}

	slog.Debug("FCM push sent", "user", device.UserID, "device", device.ID, "platform", device.Platform)
	return nil
}

// handleRecoveryEvent processes device recovery request events and sends
// push notifications to the user's offline devices.
func (s *notificationService) handleRecoveryEvent(ctx context.Context, msg *nats.Msg) {
	// Extract userID from subject: meza.user.recovery.<userID>
	parts := strings.Split(msg.Subject, ".")
	if len(parts) < 4 {
		return
	}
	userID := parts[3]

	// Parse the event to get session_id for the push payload.
	var event v1.Event
	if err := proto.Unmarshal(msg.Data, &event); err != nil {
		slog.Error("unmarshal recovery event", "err", err)
		return
	}
	recoveryEvent := event.GetDeviceRecoveryRequest()
	if recoveryEvent == nil {
		return
	}

	// Get all push-enabled devices for this user.
	devices, err := s.deviceStore.GetPushEnabledDevices(ctx, userID)
	if err != nil {
		slog.Error("get push devices for recovery", "err", err, "user", userID)
		return
	}
	if len(devices) == 0 {
		return
	}

	// Get connected device IDs from Redis.
	connectedIDs, err := s.rdb.SMembers(ctx, connectedDevicesPrefix+userID).Result()
	if err != nil && err != redis.Nil {
		slog.Error("redis smembers for recovery", "err", err, "user", userID)
		return
	}
	connectedSet := make(map[string]bool, len(connectedIDs))
	for _, id := range connectedIDs {
		connectedSet[id] = true
	}

	for _, device := range devices {
		if connectedSet[device.ID] {
			continue // Device is online via WebSocket, skip push.
		}

		// Throttle: 1 push per recovery session per user.
		throttleKey := fmt.Sprintf("push_throttle:device_recovery:%s:%s", userID, recoveryEvent.SessionId)
		set, err := s.rdb.SetNX(ctx, throttleKey, "1", 5*time.Minute).Result()
		if err != nil {
			slog.Error("redis setnx recovery throttle", "err", err, "user", userID)
			continue
		}
		if !set {
			break // Already sent for this recovery session.
		}

		// Send recovery-specific push notification.
		if err := s.sendRecoveryPush(ctx, device, recoveryEvent.SessionId); err != nil {
			slog.Error("send recovery push", "err", err, "user", userID, "device", device.ID)
		}
	}
}

// sendRecoveryPush sends a push notification for a device recovery request.
// sessionID only names the request: polling and completing a recovery need
// the secret the requesting device alone holds, so it is safe to hand to FCM.
func (s *notificationService) sendRecoveryPush(ctx context.Context, device *models.Device, sessionID string) error {
	payload := recoveryPushPayload{
		basePushPayload: basePushPayload{
			V:      pushSchemaVersion,
			Type:   "device_recovery",
			UserID: device.UserID,
			Title:  "Account Recovery Request",
			Body:   "Another device is requesting access to your account",
		},
		SessionID: sessionID,
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal recovery push payload: %w", err)
	}

	switch device.Platform {
	case "web":
		return s.sendWebPush(ctx, device, payloadBytes)
	case "android", "ios":
		return s.sendFCMRecoveryPush(ctx, device, sessionID)
	default:
		return nil
	}
}

// sendFCMRecoveryPush sends a recovery push notification via Firebase Cloud Messaging.
func (s *notificationService) sendFCMRecoveryPush(ctx context.Context, device *models.Device, sessionID string) error {
	if s.fcmClient == nil {
		slog.Debug("fcm recovery push skipped (not configured)", "user", device.UserID, "device", device.ID)
		return nil
	}

	msg := &messaging.Message{
		Token: device.PushToken,
		Data: map[string]string{
			"v":          pushSchemaVersion,
			"type":       "device_recovery",
			"user_id":    device.UserID,
			"session_id": sessionID,
		},
		Android: &messaging.AndroidConfig{
			Priority: "high",
			Notification: &messaging.AndroidNotification{
				Title: "Account Recovery Request",
				Body:  "Another device is requesting access to your account",
				Tag:   "device_recovery:" + sessionID,
			},
		},
		APNS: &messaging.APNSConfig{
			Headers: map[string]string{
				"apns-priority":    "10",
				"apns-collapse-id": "device_recovery:" + sessionID,
			},
			Payload: &messaging.APNSPayload{
				Aps: &messaging.Aps{
					Alert: &messaging.ApsAlert{
						Title: "Account Recovery Request",
						Body:  "Another device is requesting access to your account",
					},
					Sound: "default",
				},
			},
		},
	}

	_, err := s.fcmClient.Send(ctx, msg)
	if err != nil {
		if messaging.IsUnregistered(err) {
			slog.Info("FCM token unregistered, disabling push", "user", device.UserID, "device", device.ID)
			device.PushEnabled = false
			if dbErr := s.deviceStore.UpsertDevice(ctx, device); dbErr != nil {
				slog.Error("disable unregistered FCM device", "err", dbErr)
			}
			return nil
		}
		return fmt.Errorf("fcm send recovery: %w", err)
	}

	slog.Debug("FCM recovery push sent", "user", device.UserID, "device", device.ID, "platform", device.Platform)
	return nil
}

