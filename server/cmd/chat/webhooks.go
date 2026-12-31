package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
)

const (
	maxWebhooksPerChannel = 15
	maxWebhooksPerServer  = 50
	maxWebhookNameLen     = 80

	// webhookRecentDeliveries is how many deliveries the list carries per
	// webhook, for its status line and delivery pulse.
	webhookRecentDeliveries = 24

	// webhookTestSummary marks a delivery log entry as a test sent from
	// settings (see deliveryOutcome).
	webhookTestSummary = "test · sent from settings"
)

// webhookMediaPathPattern matches an avatar stored in Meza's own media
// service. Readers' clients load it from Meza, not a third party.
var webhookMediaPathPattern = regexp.MustCompile(`^/media/[0-9A-Za-z]{1,64}$`)

func (s *chatService) CreateWebhook(ctx context.Context, req *connect.Request[v1.CreateWebhookRequest]) (*connect.Response[v1.CreateWebhookResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}

	if err := validateWebhookName(req.Msg.Name); err != nil {
		return nil, err
	}
	source := req.Msg.Source
	switch source {
	case "":
		source = models.WebhookSourceGeneric
	case models.WebhookSourceGeneric, models.WebhookSourceGitHub:
	default:
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New(`source must be "generic" or "github"`))
	}

	ch, err := s.openChannel(ctx, userID, req.Msg.ChannelId, 0)
	if err != nil {
		return nil, err
	}

	// Webhooks are only allowed on server text channels.
	if ch.ServerID == "" || ch.Type != 1 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("webhooks can only be created on server text channels"))
	}
	if err := ch.require(ctx, permissions.ManageWebhooks); err != nil {
		return nil, err
	}

	// Enforce limits.
	channelCount, err := s.webhookStore.CountByChannel(ctx, ch.ID)
	if err != nil {
		slog.Error("count webhooks by channel", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if channelCount >= maxWebhooksPerChannel {
		return nil, connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("maximum %d webhooks per channel", maxWebhooksPerChannel))
	}

	serverCount, err := s.webhookStore.CountByServer(ctx, ch.ServerID)
	if err != nil {
		slog.Error("count webhooks by server", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if serverCount >= maxWebhooksPerServer {
		return nil, connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("maximum %d webhooks per server", maxWebhooksPerServer))
	}

	rawToken, tokenHash, err := store.GenerateWebhookToken()
	if err != nil {
		slog.Error("generate webhook token", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	var avatarURL string
	if req.Msg.AvatarUrl != nil {
		if err := validateWebhookAvatarURL(*req.Msg.AvatarUrl); err != nil {
			return nil, err
		}
		avatarURL = *req.Msg.AvatarUrl
	}

	now := time.Now()
	webhook := &models.Webhook{
		ID:        models.NewID(),
		ChannelID: ch.ID,
		ServerID:  ch.ServerID,
		Name:      req.Msg.Name,
		AvatarURL: avatarURL,
		TokenHash: tokenHash,
		Source:    source,
		CreatedBy: userID,
		CreatedAt: now,
		UpdatedAt: now,
	}

	if err := s.webhookStore.CreateWebhook(ctx, webhook); err != nil {
		slog.Error("create webhook", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.auditWebhook(ctx, auditWebhookCreate, webhook, nil)

	return connect.NewResponse(&v1.CreateWebhookResponse{
		Webhook: s.webhookToProto(webhook),
		Token:   rawToken,
		Url:     fmt.Sprintf("/webhooks/%s/%s", webhook.ID, rawToken),
	}), nil
}

func (s *chatService) GetWebhook(ctx context.Context, req *connect.Request[v1.GetWebhookRequest]) (*connect.Response[v1.GetWebhookResponse], error) {
	webhook, err := s.requireManagedWebhook(ctx, req.Msg.WebhookId)
	if err != nil {
		return nil, err
	}

	return connect.NewResponse(&v1.GetWebhookResponse{
		Webhook: s.webhookToProto(webhook),
	}), nil
}

func (s *chatService) UpdateWebhook(ctx context.Context, req *connect.Request[v1.UpdateWebhookRequest]) (*connect.Response[v1.UpdateWebhookResponse], error) {
	before, err := s.requireManagedWebhook(ctx, req.Msg.WebhookId)
	if err != nil {
		return nil, err
	}

	if req.Msg.Name != nil {
		if err := validateWebhookName(*req.Msg.Name); err != nil {
			return nil, err
		}
	}
	if req.Msg.AvatarUrl != nil {
		if err := validateWebhookAvatarURL(*req.Msg.AvatarUrl); err != nil {
			return nil, err
		}
	}

	updated, err := s.webhookStore.UpdateWebhook(ctx, req.Msg.WebhookId, req.Msg.Name, req.Msg.AvatarUrl, req.Msg.IncludeExcerpts)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("webhook not found"))
		}
		slog.Error("update webhook", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	var c auditChanges
	diffValue(&c, "name", before.Name, updated.Name)
	if before.AvatarURL != updated.AvatarURL {
		c.add("avatar", nil, nil)
	}
	diffValue(&c, "include_excerpts", before.IncludeExcerpts, updated.IncludeExcerpts)
	if len(c) > 0 {
		s.auditWebhook(ctx, auditWebhookUpdate, updated, c)
	}

	return connect.NewResponse(&v1.UpdateWebhookResponse{
		Webhook: s.webhookToProto(updated),
	}), nil
}

func (s *chatService) DeleteWebhook(ctx context.Context, req *connect.Request[v1.DeleteWebhookRequest]) (*connect.Response[v1.DeleteWebhookResponse], error) {
	webhook, err := s.requireManagedWebhook(ctx, req.Msg.WebhookId)
	if err != nil {
		return nil, err
	}

	if err := s.webhookStore.DeleteWebhook(ctx, req.Msg.WebhookId); err != nil {
		slog.Error("delete webhook", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.auditWebhook(ctx, auditWebhookDelete, webhook, nil)

	return connect.NewResponse(&v1.DeleteWebhookResponse{}), nil
}

func (s *chatService) ListChannelWebhooks(ctx context.Context, req *connect.Request[v1.ListChannelWebhooksRequest]) (*connect.Response[v1.ListChannelWebhooksResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}

	ch, err := s.openChannel(ctx, userID, req.Msg.ChannelId, 0)
	if err != nil {
		return nil, err
	}
	if ch.ServerID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("webhooks are not available for DM channels"))
	}
	if err := ch.require(ctx, permissions.ManageWebhooks); err != nil {
		return nil, err
	}

	webhooks, err := s.webhookStore.ListByChannel(ctx, ch.ID)
	if err != nil {
		slog.Error("list channel webhooks", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	ids := make([]string, len(webhooks))
	for i, w := range webhooks {
		ids[i] = w.ID
	}
	recent, err := s.webhookStore.RecentDeliveries(ctx, ids, webhookRecentDeliveries)
	if err != nil {
		slog.Error("recent webhook deliveries", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	for _, w := range webhooks {
		w.RecentDeliveries = recent[w.ID]
	}

	return connect.NewResponse(&v1.ListChannelWebhooksResponse{
		Webhooks: s.webhooksToProto(webhooks),
	}), nil
}

func (s *chatService) ListServerWebhooks(ctx context.Context, req *connect.Request[v1.ListServerWebhooksRequest]) (*connect.Response[v1.ListServerWebhooksResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	// Server-level listing requires ManageWebhooks at the server level (no channel).
	perms, permErr := s.resolvePermissions(ctx, userID, req.Msg.ServerId, "")
	if permErr != nil {
		return nil, permErr
	}
	if !permissions.Has(perms, permissions.ManageWebhooks) {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("missing ManageWebhooks permission"))
	}

	webhooks, err := s.webhookStore.ListByServer(ctx, req.Msg.ServerId)
	if err != nil {
		slog.Error("list server webhooks", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	// Only those of channels the caller can see.
	canSee, err := s.visibleChannelIDs(ctx, userID, req.Msg.ServerId)
	if err != nil {
		return nil, err
	}
	webhooks = slices.DeleteFunc(webhooks, func(w *models.Webhook) bool { return !canSee[w.ChannelID] })

	return connect.NewResponse(&v1.ListServerWebhooksResponse{
		Webhooks: s.webhooksToProto(webhooks),
	}), nil
}

func (s *chatService) RegenerateWebhookToken(ctx context.Context, req *connect.Request[v1.RegenerateWebhookTokenRequest]) (*connect.Response[v1.RegenerateWebhookTokenResponse], error) {
	webhook, err := s.requireManagedWebhook(ctx, req.Msg.WebhookId)
	if err != nil {
		return nil, err
	}

	rawToken, tokenHash, err := store.GenerateWebhookToken()
	if err != nil {
		slog.Error("generate webhook token", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if err := s.webhookStore.UpdateTokenHash(ctx, req.Msg.WebhookId, tokenHash); err != nil {
		slog.Error("update token hash", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.auditWebhook(ctx, auditWebhookUpdate, webhook, auditChanges{{Key: "token"}})

	return connect.NewResponse(&v1.RegenerateWebhookTokenResponse{
		Token: rawToken,
		Url:   fmt.Sprintf("/webhooks/%s/%s", webhook.ID, rawToken),
	}), nil
}

func (s *chatService) ListWebhookDeliveries(ctx context.Context, req *connect.Request[v1.ListWebhookDeliveriesRequest]) (*connect.Response[v1.ListWebhookDeliveriesResponse], error) {
	webhook, err := s.requireManagedWebhook(ctx, req.Msg.WebhookId)
	if err != nil {
		return nil, err
	}

	limit := int(req.Msg.Limit)
	if limit <= 0 || limit > 25 {
		limit = 25
	}

	deliveries, err := s.webhookStore.ListDeliveries(ctx, webhook.ID, limit)
	if err != nil {
		slog.Error("list webhook deliveries", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	protoDeliveries := make([]*v1.WebhookDelivery, len(deliveries))
	for i, d := range deliveries {
		protoDeliveries[i] = deliveryToProto(d)
	}

	return connect.NewResponse(&v1.ListWebhookDeliveriesResponse{
		Deliveries: protoDeliveries,
	}), nil
}

func (s *chatService) RegenerateWebhookSecret(ctx context.Context, req *connect.Request[v1.RegenerateWebhookSecretRequest]) (*connect.Response[v1.RegenerateWebhookSecretResponse], error) {
	webhook, err := s.requireManagedWebhook(ctx, req.Msg.WebhookId)
	if err != nil {
		return nil, err
	}

	secret, err := store.GenerateWebhookSecret()
	if err != nil {
		slog.Error("generate webhook secret", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if err := s.webhookStore.SetSigningSecret(ctx, webhook.ID, secret); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("webhook not found"))
		}
		slog.Error("set webhook secret", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.auditWebhook(ctx, auditWebhookUpdate, webhook, auditChanges{{Key: "signing_secret", New: true}})

	return connect.NewResponse(&v1.RegenerateWebhookSecretResponse{Secret: secret}), nil
}

func (s *chatService) RemoveWebhookSecret(ctx context.Context, req *connect.Request[v1.RemoveWebhookSecretRequest]) (*connect.Response[v1.RemoveWebhookSecretResponse], error) {
	webhook, err := s.requireManagedWebhook(ctx, req.Msg.WebhookId)
	if err != nil {
		return nil, err
	}

	if err := s.webhookStore.SetSigningSecret(ctx, webhook.ID, ""); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("webhook not found"))
		}
		slog.Error("remove webhook secret", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.auditWebhook(ctx, auditWebhookUpdate, webhook, auditChanges{{Key: "signing_secret", New: false}})

	return connect.NewResponse(&v1.RemoveWebhookSecretResponse{}), nil
}

func (s *chatService) SendTestWebhookMessage(ctx context.Context, req *connect.Request[v1.SendTestWebhookMessageRequest]) (*connect.Response[v1.SendTestWebhookMessageResponse], error) {
	webhook, err := s.requireManagedWebhook(ctx, req.Msg.WebhookId)
	if err != nil {
		return nil, err
	}
	// Same per-webhook budget as real deliveries, so settings can't be used
	// to flood the channel.
	if s.checkRateLimit(ctx, "webhook_rate", webhook.ID, 60, webhookRateLimitPerMinute) != nil {
		return nil, connect.NewError(connect.CodeResourceExhausted, errors.New("rate limit exceeded"))
	}

	start := time.Now()
	msg, err := s.postWebhookMessage(ctx, webhook, &webhookExecuteRequest{
		Content: "Test message from Meza. This webhook can post to this channel.",
	})
	if err != nil {
		slog.Error("send test webhook message", "err", err, "webhook_id", webhook.ID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	d := s.logDelivery(ctx, webhook.ID, true, "", webhookTestSummary, "", msg.MessageID, time.Since(start))

	return connect.NewResponse(&v1.SendTestWebhookMessageResponse{Delivery: deliveryToProto(d)}), nil
}

// --- Helpers ---

// deliveryOutcome classifies a logged delivery. Tests (from settings) and
// GitHub's ping are connection checks; an accepted delivery that posted
// nothing was an event Meza doesn't show.
func deliveryOutcome(d *models.WebhookDelivery) v1.WebhookDeliveryOutcome {
	switch {
	case !d.Success:
		return v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_FAILED
	case d.RequestBodyPreview == webhookTestSummary, strings.HasPrefix(d.RequestBodyPreview, "ping · "):
		return v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_TEST
	case d.MessageID == "":
		return v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_IGNORED
	default:
		return v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_POSTED
	}
}

func deliveryToProto(d *models.WebhookDelivery) *v1.WebhookDelivery {
	return &v1.WebhookDelivery{
		Id:                 d.ID,
		WebhookId:          d.WebhookID,
		Success:            d.Success,
		ErrorCode:          d.ErrorCode,
		RequestBodyPreview: d.RequestBodyPreview,
		MessageId:          d.MessageID,
		SourceIp:           d.SourceIP,
		LatencyMs:          int32(d.LatencyMs),
		CreatedAt:          timestamppb.New(d.CreatedAt),
		Outcome:            deliveryOutcome(d),
	}
}

// requireManagedWebhook loads a webhook and checks that the caller can see its
// channel and holds ManageWebhooks there.
func (s *chatService) requireManagedWebhook(ctx context.Context, webhookID string) (*models.Webhook, error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}

	webhook, err := s.webhookStore.GetWebhook(ctx, webhookID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("webhook not found"))
		}
		slog.Error("get webhook", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if _, err := s.openChannel(ctx, userID, webhook.ChannelID, permissions.ManageWebhooks); err != nil {
		return nil, err
	}
	return webhook, nil
}

func (s *chatService) webhookToProto(w *models.Webhook) *v1.Webhook {
	source := w.Source
	if source == "" {
		source = models.WebhookSourceGeneric
	}
	recent := make([]*v1.WebhookDelivery, len(w.RecentDeliveries))
	for i, d := range w.RecentDeliveries {
		recent[i] = deliveryToProto(d)
	}
	return &v1.Webhook{
		Source:           source,
		RecentDeliveries: recent,
		Id:               w.ID,
		ChannelId:        w.ChannelID,
		ServerId:         w.ServerID,
		Name:             w.Name,
		AvatarUrl:        s.readerImageURL(w.AvatarURL),
		HasSigningSecret: w.HasSigningSecret,
		IncludeExcerpts:  w.IncludeExcerpts,
		CreatedBy:        w.CreatedBy,
		CreatedAt:        timestamppb.New(w.CreatedAt),
		UpdatedAt:        timestamppb.New(w.UpdatedAt),
	}
}

func (s *chatService) webhooksToProto(webhooks []*models.Webhook) []*v1.Webhook {
	result := make([]*v1.Webhook, len(webhooks))
	for i, w := range webhooks {
		result[i] = s.webhookToProto(w)
	}
	return result
}

func validateWebhookName(name string) error {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("name is required"))
	}
	if utf8.RuneCountInString(trimmed) > maxWebhookNameLen {
		return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("name exceeds %d characters", maxWebhookNameLen))
	}
	if strings.ContainsRune(name, 0) {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("name contains invalid characters"))
	}
	if strings.Contains(name, "<") && strings.Contains(name, ">") {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("name contains invalid characters"))
	}
	return nil
}

func validateWebhookAvatarURL(url string) error {
	if url == "" {
		return nil
	}
	if len(url) > 2048 {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("avatar URL exceeds 2048 characters"))
	}
	if !strings.HasPrefix(url, "https://") && !webhookMediaPathPattern.MatchString(url) {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("avatar URL must use HTTPS or be an uploaded image"))
	}
	return nil
}

// auditWebhook records a change to a webhook by the caller. Its token and
// signing secret are never recorded, only that they changed.
func (s *chatService) auditWebhook(ctx context.Context, action string, wh *models.Webhook, c auditChanges) {
	userID, _ := auth.UserIDFromContext(ctx)
	s.audit(ctx, auditEntry{
		ServerID: wh.ServerID, ActorID: userID, Action: action,
		TargetType: auditTargetWebhook, TargetID: wh.ID, TargetName: wh.Name,
		Changes: c, Options: map[string]any{"channel_id": wh.ChannelID},
	})
}
