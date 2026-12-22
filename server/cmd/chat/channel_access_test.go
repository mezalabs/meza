package main

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// accessWorld is a server, its members and their DMs on Postgres, with the
// permission cache on. Messages are kept in memory.
type accessWorld struct {
	t               *testing.T
	pool            *pgxpool.Pool
	svc             *chatService
	messages        *mockMessageStore
	queries         *queryCounter
	serverID        string
	roleID          string // held by "member" and "timed out", and grants nothing
	moderatorRoleID string // held by "moderator": ManageRoles and ManageWebhooks
	users           map[string]string
}

// queryCounter counts the statements a pool runs.
type queryCounter struct{ n atomic.Int64 }

func (c *queryCounter) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.n.Add(1)
	return ctx
}
func (c *queryCounter) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func newAccessWorld(t *testing.T) *accessWorld {
	t.Helper()
	counter := &queryCounter{}
	cfg := testutil.NewPostgres(t).Config().Copy()
	cfg.ConnConfig.Tracer = counter
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	rdb := redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	t.Cleanup(func() { _ = rdb.Close() })

	w := &accessWorld{t: t, pool: pool, messages: newMockMessageStore(), queries: counter, users: make(map[string]string)}
	w.svc = newTestChatService(chatServiceConfig{
		Pool:                    pool,
		ChatStore:               store.NewChatStore(pool),
		InviteStore:             store.NewInviteStore(pool),
		BanStore:                store.NewBanStore(pool),
		MessageStore:            w.messages,
		RoleStore:               store.NewRoleStore(pool),
		PinStore:                store.NewPinStore(pool),
		ReactionStore:           store.NewReactionStore(pool),
		ReadStateStore:          store.NewReadStateStore(pool),
		NotificationPrefStore:   store.NewNotificationPreferenceStore(pool),
		BlockStore:              store.NewBlockStore(pool),
		MediaStore:              store.NewMediaStore(pool),
		AuditStore:              store.NewAuditLogStore(pool),
		ChannelGroupStore:       store.NewChannelGroupStore(pool),
		PermissionOverrideStore: store.NewPermissionOverrideStore(pool),
		SpaceStore:              store.NewSpaceStore(pool),
		WebhookStore:            store.NewWebhookStore(pool),
		InviteStore:             store.NewInviteStore(pool),
		BanStore:                store.NewBanStore(pool),
		AuthStore:               store.NewAuthStore(pool),
		ReportStore:             store.NewReportStore(pool),
		NC:                      testutil.StartTestNATS(t),
		RDB:                     rdb,
		PermCache:               permissions.NewCache(rdb),
	})

	for _, name := range []string{"owner", "admin", "member", "timed out", "other", "moderator", "stranger"} {
		id := models.NewID()
		w.users[name] = id
		w.exec(`INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`, id, id+"@example.test", "u"+strings.ToLower(id))
	}
	srv, err := w.svc.CreateServer(w.as("owner"), connect.NewRequest(&v1.CreateServerRequest{Name: "srv"}))
	w.must("CreateServer", err)
	w.serverID = srv.Msg.Server.Id
	for _, name := range []string{"admin", "member", "timed out", "other", "moderator"} {
		w.must("AddMember", w.svc.chatStore.AddMember(context.Background(), w.users[name], w.serverID))
	}
	w.grant("admin", w.role("admin", permissions.Administrator))
	w.moderatorRoleID = w.role("moderator", permissions.ManageRoles|permissions.ManageWebhooks)
	w.grant("moderator", w.moderatorRoleID)
	w.roleID = w.role("crew", 0)
	w.grant("member", w.roleID)
	w.grant("timed out", w.roleID)
	until := time.Now().Add(time.Hour)
	w.must("SetMemberTimeout", w.svc.chatStore.SetMemberTimeout(context.Background(), w.serverID, w.users["timed out"], &until))
	return w
}

func (w *accessWorld) must(what string, err error) {
	w.t.Helper()
	if err != nil {
		w.t.Fatalf("%s: %v", what, err)
	}
}

func (w *accessWorld) exec(sql string, args ...any) {
	w.t.Helper()
	_, err := w.pool.Exec(context.Background(), sql, args...)
	w.must(sql, err)
}

func (w *accessWorld) as(user string) context.Context {
	return auth.ContextWithUserID(context.Background(), w.users[user])
}

func (w *accessWorld) role(name string, perms int64) string {
	w.t.Helper()
	r, err := w.svc.CreateRole(w.as("owner"), connect.NewRequest(&v1.CreateRoleRequest{ServerId: w.serverID, Name: name, Permissions: perms}))
	w.must("CreateRole", err)
	return r.Msg.Role.Id
}

func (w *accessWorld) grant(user, roleID string) {
	w.t.Helper()
	_, err := w.svc.SetMemberRoles(w.as("owner"), connect.NewRequest(&v1.SetMemberRolesRequest{ServerId: w.serverID, UserId: w.users[user], RoleIds: []string{roleID}}))
	w.must("SetMemberRoles", err)
}

func (w *accessWorld) category(name string) string {
	w.t.Helper()
	g, err := w.svc.CreateChannelGroup(w.as("owner"), connect.NewRequest(&v1.CreateChannelGroupRequest{ServerId: w.serverID, Name: name}))
	w.must("CreateChannelGroup", err)
	return g.Msg.ChannelGroup.Id
}

// channel creates a channel, in a category unless groupID is "", and returns
// the ID messages go to: for a voice channel, that of its text chat.
func (w *accessWorld) channel(name string, kind v1.ChannelType, private bool, groupID string) (id, textID string) {
	w.t.Helper()
	req := &v1.CreateChannelRequest{ServerId: w.serverID, Name: name, Type: kind, IsPrivate: private}
	if groupID != "" {
		req.ChannelGroupId = &groupID
	}
	ch, err := w.svc.CreateChannel(w.as("owner"), connect.NewRequest(req))
	w.must("CreateChannel", err)
	if text := ch.Msg.Channel.GetVoiceTextChannelId(); text != "" {
		return ch.Msg.Channel.Id, text
	}
	return ch.Msg.Channel.Id, ch.Msg.Channel.Id
}

func (w *accessWorld) text(name string, private bool) string {
	w.t.Helper()
	id, _ := w.channel(name, v1.ChannelType_CHANNEL_TYPE_TEXT, private, "")
	return id
}

func (w *accessWorld) join(channelID string, users ...string) {
	w.t.Helper()
	for _, u := range users {
		_, err := w.svc.AddChannelMember(w.as("owner"), connect.NewRequest(&v1.AddChannelMemberRequest{ChannelId: channelID, UserId: w.users[u]}))
		w.must("AddChannelMember", err)
	}
}

func (w *accessWorld) overrideRole(target, roleID string, allow, deny int64) {
	w.t.Helper()
	_, err := w.svc.SetPermissionOverride(w.as("owner"), connect.NewRequest(&v1.SetPermissionOverrideRequest{TargetId: target, RoleId: roleID, Allow: allow, Deny: deny}))
	w.must("SetPermissionOverride", err)
}

func (w *accessWorld) overrideUser(target, user string, allow, deny int64) {
	w.t.Helper()
	_, err := w.svc.SetPermissionOverride(w.as("owner"), connect.NewRequest(&v1.SetPermissionOverrideRequest{TargetId: target, UserId: w.users[user], Allow: allow, Deny: deny}))
	w.must("SetPermissionOverride", err)
}

func (w *accessWorld) dm(from, to, status string) string {
	w.t.Helper()
	ch, _, err := w.svc.chatStore.CreateDMChannel(context.Background(), w.users[from], w.users[to], status, w.users[from])
	w.must("CreateDMChannel", err)
	return ch.ID
}

// post stores a message by user directly, as if sent while they could.
func (w *accessWorld) post(channelID, user string) string {
	w.t.Helper()
	id := models.NewID()
	w.must("InsertMessage", w.messages.InsertMessage(context.Background(), &models.Message{
		ChannelID: channelID, MessageID: id, AuthorID: w.users[user], EncryptedContent: []byte("hi"), CreatedAt: time.Now(),
	}))
	return id
}

// webhook adds a webhook to a server channel and returns its ID; the caller
// removes it, so that a server never reaches its limit. Where none can exist, it returns
// an ID no webhook has.
func (w *accessWorld) webhook(channelID string) string {
	w.t.Helper()
	ch, err := w.svc.chatStore.GetChannel(context.Background(), channelID)
	if err != nil || ch.ServerID == "" {
		return models.NewID()
	}
	_, hash, err := store.GenerateWebhookToken()
	w.must("GenerateWebhookToken", err)
	now := time.Now()
	hook := &models.Webhook{ID: models.NewID(), ChannelID: ch.ID, ServerID: ch.ServerID, Name: "hook", TokenHash: hash, Source: models.WebhookSourceGeneric, CreatedBy: w.users["owner"], CreatedAt: now, UpdatedAt: now}
	w.must("CreateWebhook", w.svc.webhookStore.CreateWebhook(context.Background(), hook))
	return hook.ID
}

func (w *accessWorld) pin(channelID, messageID string) {
	w.t.Helper()
	w.must("PinMessage", w.svc.pinStore.PinMessage(context.Background(), channelID, messageID, w.users["owner"]))
}

// Someone who can no longer see a channel can't pin or unpin their own
// messages there, and isn't told whether a message exists.
func TestPinOwnMessageInHiddenChannel(t *testing.T) {
	w := newAccessWorld(t)
	private, public := w.text("private", true), w.text("public", false)
	w.join(private, "member")

	for _, id := range []string{private, public} {
		msg := w.post(id, "member")
		_, err := w.svc.PinMessage(w.as("member"), connect.NewRequest(&v1.PinMessageRequest{ChannelId: id, MessageId: msg}))
		w.must("PinMessage while visible", err)
		_, err = w.svc.UnpinMessage(w.as("member"), connect.NewRequest(&v1.UnpinMessageRequest{ChannelId: id, MessageId: msg}))
		w.must("UnpinMessage while visible", err)
	}

	_, err := w.svc.RemoveChannelMember(w.as("owner"), connect.NewRequest(&v1.RemoveChannelMemberRequest{ChannelId: private, UserId: w.users["member"]}))
	w.must("RemoveChannelMember", err)
	w.overrideRole(public, w.serverID, 0, permissions.ViewChannel)

	for name, id := range map[string]string{"private": private, "public": public} {
		pinned, unpinned := w.post(id, "member"), w.post(id, "member")
		w.pin(id, pinned)
		for _, msg := range []string{pinned, unpinned, models.NewID()} {
			_, pinErr := w.svc.PinMessage(w.as("member"), connect.NewRequest(&v1.PinMessageRequest{ChannelId: id, MessageId: msg}))
			_, unpinErr := w.svc.UnpinMessage(w.as("member"), connect.NewRequest(&v1.UnpinMessageRequest{ChannelId: id, MessageId: msg}))
			for what, err := range map[string]error{"PinMessage": pinErr, "UnpinMessage": unpinErr} {
				if got, want := outcome(err), `permission_denied "no access to this channel"`; got != want {
					t.Errorf("%s in a hidden %s channel = %s, want %s", what, name, got, want)
				}
			}
		}
		if ok, err := w.svc.pinStore.IsPinned(context.Background(), id, pinned); err != nil || !ok {
			t.Errorf("%s: the pin was removed (%v)", name, err)
		}
		if ok, err := w.svc.pinStore.IsPinned(context.Background(), id, unpinned); err != nil || ok {
			t.Errorf("%s: the message was pinned (%v)", name, err)
		}
	}
}

// Only a DM's participants can read it, also by message ID.
func TestReadDMByMessageID(t *testing.T) {
	w := newAccessWorld(t)
	dm := w.dm("member", "other", "active")
	msg := w.post(dm, "member")
	for user, want := range map[string]string{
		"other":    "ok",
		"stranger": `permission_denied "not a member of this server"`,
		"owner":    `permission_denied "not a member of this server"`,
	} {
		_, err := w.svc.GetMessagesByIDs(w.as(user), connect.NewRequest(&v1.GetMessagesByIDsRequest{ChannelId: dm, MessageIds: []string{msg}}))
		if got := outcome(err); got != want {
			t.Errorf("GetMessagesByIDs as %s = %s, want %s", user, got, want)
		}
		_, err = w.svc.GetReplies(w.as(user), connect.NewRequest(&v1.GetRepliesRequest{ChannelId: dm, MessageId: msg}))
		if got := outcome(err); got != want {
			t.Errorf("GetReplies as %s = %s, want %s", user, got, want)
		}
	}
}

// Leaving a group DM posts a message there, so only someone in it may, once.
func TestLeaveGroupDM(t *testing.T) {
	w := newAccessWorld(t)
	group, err := w.svc.chatStore.CreateGroupDMChannel(context.Background(), w.users["owner"], "group", []string{w.users["owner"], w.users["member"], w.users["other"]})
	w.must("CreateGroupDMChannel", err)
	for _, step := range []struct {
		user  string
		posts int // messages in the group afterwards
	}{{"stranger", 0}, {"member", 1}, {"member", 1}} {
		_, err := w.svc.RemoveChannelMember(w.as(step.user), connect.NewRequest(&v1.RemoveChannelMemberRequest{ChannelId: group.ID, UserId: w.users[step.user]}))
		w.must("RemoveChannelMember", err)
		msgs, _, err := w.messages.GetMessages(context.Background(), group.ID, store.GetMessagesOpts{Limit: 10})
		w.must("GetMessages", err)
		if len(msgs) != step.posts {
			t.Errorf("after %s left: %d messages in the group, want %d", step.user, len(msgs), step.posts)
		}
	}
}

// outcome is what a caller is told: "ok", or the code and message.
// Managing a channel's webhooks needs Manage Webhooks and seeing the channel:
// an override can give View Channel in a private channel, but only being added
// to it lets someone see it.
func TestWebhooksInChannelYouCannotSee(t *testing.T) {
	w := newAccessWorld(t)
	private := w.text("private", true)
	w.overrideRole(private, w.moderatorRoleID, permissions.ViewChannel, 0)
	hook := w.webhook(private)
	mod := w.as("moderator")
	denied := `permission_denied "no access to this channel"`

	_, err := w.svc.CreateWebhook(mod, connect.NewRequest(&v1.CreateWebhookRequest{ChannelId: private, Name: "hook"}))
	if got := outcome(err); got != denied {
		t.Errorf("CreateWebhook = %s, want %s", got, denied)
	}
	_, err = w.svc.ListChannelWebhooks(mod, connect.NewRequest(&v1.ListChannelWebhooksRequest{ChannelId: private}))
	if got := outcome(err); got != denied {
		t.Errorf("ListChannelWebhooks = %s, want %s", got, denied)
	}
	name := "renamed"
	calls := map[string]func() error{
		"GetWebhook": func() error {
			_, err := w.svc.GetWebhook(mod, connect.NewRequest(&v1.GetWebhookRequest{WebhookId: hook}))
			return err
		},
		"UpdateWebhook": func() error {
			_, err := w.svc.UpdateWebhook(mod, connect.NewRequest(&v1.UpdateWebhookRequest{WebhookId: hook, Name: &name}))
			return err
		},
		"RegenerateWebhookToken": func() error {
			_, err := w.svc.RegenerateWebhookToken(mod, connect.NewRequest(&v1.RegenerateWebhookTokenRequest{WebhookId: hook}))
			return err
		},
		"ListWebhookDeliveries": func() error {
			_, err := w.svc.ListWebhookDeliveries(mod, connect.NewRequest(&v1.ListWebhookDeliveriesRequest{WebhookId: hook}))
			return err
		},
		"SendTestWebhookMessage": func() error {
			_, err := w.svc.SendTestWebhookMessage(mod, connect.NewRequest(&v1.SendTestWebhookMessageRequest{WebhookId: hook}))
			return err
		},
		"DeleteWebhook": func() error {
			_, err := w.svc.DeleteWebhook(mod, connect.NewRequest(&v1.DeleteWebhookRequest{WebhookId: hook}))
			return err
		},
	}
	for _, call := range slices.Sorted(maps.Keys(calls)) {
		if got := outcome(calls[call]()); got != denied {
			t.Errorf("%s = %s, want %s", call, got, denied)
		}
	}
	got, err := w.svc.webhookStore.GetWebhook(context.Background(), hook)
	if err != nil || got.Name != "hook" {
		t.Errorf("the webhook was changed or deleted: %+v, %v", got, err)
	}

	// Listing the server's webhooks leaves out those of channels you can't see.
	for user, want := range map[string]int{"moderator": 0, "admin": 1} {
		resp, err := w.svc.ListServerWebhooks(w.as(user), connect.NewRequest(&v1.ListServerWebhooksRequest{ServerId: w.serverID}))
		if err != nil {
			t.Fatalf("ListServerWebhooks as %s: %v", user, err)
		}
		if n := len(resp.Msg.Webhooks); n != want {
			t.Errorf("ListServerWebhooks as %s lists %d webhooks, want %d", user, n, want)
		}
	}
}

// Pinned messages and reactions are part of a channel's history: reading them
// needs Read Message History, and shows nothing until the server's rules are
// acknowledged, as GetMessages does.
func TestPinsAndReactionsNeedHistory(t *testing.T) {
	w := newAccessWorld(t)
	noHistory, public := w.text("no-history", false), w.text("public", false)
	w.overrideRole(noHistory, w.serverID, 0, permissions.ReadMessageHistory)
	read := func(channelID string) (pins, reactions string) {
		msg := w.post(channelID, "other")
		w.pin(channelID, msg)
		w.must("AddReaction", w.svc.reactionStore.AddReaction(context.Background(), &models.Reaction{
			ChannelID: channelID, MessageID: msg, UserID: w.users["other"], Emoji: "👍", CreatedAt: time.Now(),
		}))
		return outcome(channelCalls["GetPinnedMessages"](w, w.as("member"), channelID, "", msg)),
			outcome(channelCalls["GetReactions"](w, w.as("member"), channelID, "", msg))
	}

	denied := `permission_denied "missing ReadMessageHistory permission"`
	if pins, reactions := read(noHistory); pins != denied || reactions != denied {
		t.Errorf("without ReadMessageHistory: pins %s, reactions %s; want both %s", pins, reactions, denied)
	}
	w.exec(`UPDATE servers SET rules = 'be nice', rules_required = true WHERE id = $1`, w.serverID)
	if pins, reactions := read(public); pins != errEmpty.Error() || reactions != errEmpty.Error() {
		t.Errorf("before acknowledging the rules: pins %s, reactions %s; want both %s", pins, reactions, errEmpty)
	}
}

// Listing a channel's or category's overrides is for those who can set them,
// which the settings screen already asks for: Manage Roles and, for a channel,
// seeing it. A DM has no overrides, and answers as a target that doesn't exist.
func TestListPermissionOverrides(t *testing.T) {
	w := newAccessWorld(t)
	public, private, category := w.text("public", false), w.text("private", true), w.category("category")
	w.overrideRole(public, w.roleID, permissions.AddReactions, 0)
	dm := w.dm("member", "other", "active")
	notFound := `not_found "target not found"`
	for _, tc := range []struct{ target, caller, want string }{
		{models.NewID(), "member", notFound},
		{dm, "member", notFound},
		{dm, "stranger", notFound},
		{public, "stranger", `permission_denied "not a member of this server"`},
		{public, "member", `permission_denied "missing permission"`},
		{category, "member", `permission_denied "missing permission"`},
		{private, "moderator", `permission_denied "no access to this channel"`},
		{public, "moderator", "ok"},
		{category, "moderator", "ok"},
		{private, "admin", "ok"},
		{private, "owner", "ok"},
	} {
		_, err := w.svc.ListPermissionOverrides(w.as(tc.caller), connect.NewRequest(&v1.ListPermissionOverridesRequest{TargetId: tc.target}))
		if got := outcome(err); got != tc.want {
			t.Errorf("ListPermissionOverrides(%s) as %s = %s, want %s", map[string]string{public: "public", private: "private", category: "category", dm: "DM"}[tc.target], tc.caller, got, tc.want)
		}
	}
}

func outcome(err error) string {
	if err == nil {
		return "ok"
	}
	var ce *connect.Error
	if !errors.As(err, &ce) {
		return err.Error()
	}
	return fmt.Sprintf("%s %q", ce.Code(), ce.Message())
}

// channelCalls are the handlers that act in a channel the caller has to see.
// Each gets a message of the caller's and one of someone else's, both pinned
// where the call is about unpinning.
var channelCalls = map[string]func(w *accessWorld, ctx context.Context, channelID, own, others string) error{
	"SendMessage": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		_, err := w.svc.SendMessage(ctx, connect.NewRequest(&v1.SendMessageRequest{ChannelId: ch, EncryptedContent: []byte("hi")}))
		return err
	},
	"EditMessage": func(w *accessWorld, ctx context.Context, ch, own, _ string) error {
		_, err := w.svc.EditMessage(ctx, connect.NewRequest(&v1.EditMessageRequest{ChannelId: ch, MessageId: own, EncryptedContent: []byte("hi")}))
		return err
	},
	"EditMessage(missing)": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		_, err := w.svc.EditMessage(ctx, connect.NewRequest(&v1.EditMessageRequest{ChannelId: ch, MessageId: models.NewID(), EncryptedContent: []byte("hi")}))
		return err
	},
	"DeleteMessage": func(w *accessWorld, ctx context.Context, ch, own, _ string) error {
		_, err := w.svc.DeleteMessage(ctx, connect.NewRequest(&v1.DeleteMessageRequest{ChannelId: ch, MessageId: own}))
		return err
	},
	"DeleteMessage(other's)": func(w *accessWorld, ctx context.Context, ch, _, others string) error {
		_, err := w.svc.DeleteMessage(ctx, connect.NewRequest(&v1.DeleteMessageRequest{ChannelId: ch, MessageId: others}))
		return err
	},
	"GetMessages": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		resp, err := w.svc.GetMessages(ctx, connect.NewRequest(&v1.GetMessagesRequest{ChannelId: ch}))
		return emptyIf(err, err == nil && len(resp.Msg.Messages) == 0)
	},
	"GetMessagesByIDs": func(w *accessWorld, ctx context.Context, ch, own, others string) error {
		resp, err := w.svc.GetMessagesByIDs(ctx, connect.NewRequest(&v1.GetMessagesByIDsRequest{ChannelId: ch, MessageIds: []string{own, others}}))
		return emptyIf(err, err == nil && len(resp.Msg.Messages) == 0)
	},
	"GetReplies": func(w *accessWorld, ctx context.Context, ch, _, others string) error {
		_, err := w.svc.GetReplies(ctx, connect.NewRequest(&v1.GetRepliesRequest{ChannelId: ch, MessageId: others}))
		return err
	},
	"PinMessage": func(w *accessWorld, ctx context.Context, ch, own, _ string) error {
		_, err := w.svc.PinMessage(ctx, connect.NewRequest(&v1.PinMessageRequest{ChannelId: ch, MessageId: own}))
		return err
	},
	"PinMessage(other's)": func(w *accessWorld, ctx context.Context, ch, _, others string) error {
		_, err := w.svc.PinMessage(ctx, connect.NewRequest(&v1.PinMessageRequest{ChannelId: ch, MessageId: others}))
		return err
	},
	"UnpinMessage": func(w *accessWorld, ctx context.Context, ch, own, _ string) error {
		_, err := w.svc.UnpinMessage(ctx, connect.NewRequest(&v1.UnpinMessageRequest{ChannelId: ch, MessageId: own}))
		return err
	},
	"UnpinMessage(other's)": func(w *accessWorld, ctx context.Context, ch, _, others string) error {
		_, err := w.svc.UnpinMessage(ctx, connect.NewRequest(&v1.UnpinMessageRequest{ChannelId: ch, MessageId: others}))
		return err
	},
	"GetPinnedMessages": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		resp, err := w.svc.GetPinnedMessages(ctx, connect.NewRequest(&v1.GetPinnedMessagesRequest{ChannelId: ch}))
		return emptyIf(err, err == nil && len(resp.Msg.PinnedMessages) == 0)
	},
	"AddReaction": func(w *accessWorld, ctx context.Context, ch, _, others string) error {
		_, err := w.svc.AddReaction(ctx, connect.NewRequest(&v1.AddReactionRequest{ChannelId: ch, MessageId: others, Emoji: "👍"}))
		return err
	},
	"RemoveReaction": func(w *accessWorld, ctx context.Context, ch, _, others string) error {
		_, err := w.svc.RemoveReaction(ctx, connect.NewRequest(&v1.RemoveReactionRequest{ChannelId: ch, MessageId: others, Emoji: "👍"}))
		return err
	},
	"GetReactions": func(w *accessWorld, ctx context.Context, ch, _, others string) error {
		resp, err := w.svc.GetReactions(ctx, connect.NewRequest(&v1.GetReactionsRequest{ChannelId: ch, MessageIds: []string{others}}))
		return emptyIf(err, err == nil && len(resp.Msg.Reactions) == 0)
	},
	"AckMessage": func(w *accessWorld, ctx context.Context, ch, own, _ string) error {
		_, err := w.svc.AckMessage(ctx, connect.NewRequest(&v1.AckMessageRequest{ChannelId: ch, MessageId: own}))
		return err
	},
	"ListChannelMembers": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		_, err := w.svc.ListChannelMembers(ctx, connect.NewRequest(&v1.ListChannelMembersRequest{ChannelId: ch}))
		return err
	},
	"ListPermissionOverrides": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		_, err := w.svc.ListPermissionOverrides(ctx, connect.NewRequest(&v1.ListPermissionOverridesRequest{TargetId: ch}))
		return err
	},
	"GetEffectivePermissions": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		resp, err := w.svc.GetEffectivePermissions(ctx, connect.NewRequest(&v1.GetEffectivePermissionsRequest{ServerId: w.serverID, ChannelId: ch, IncludeSources: true}))
		return emptyIf(err, err == nil && resp.Msg.Permissions == 0 && len(resp.Msg.Sources) == 0)
	},
	"CreateWebhook": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		resp, err := w.svc.CreateWebhook(ctx, connect.NewRequest(&v1.CreateWebhookRequest{ChannelId: ch, Name: "hook"}))
		if err == nil {
			w.exec(`DELETE FROM webhooks WHERE id = $1`, resp.Msg.Webhook.Id)
		}
		return err
	},
	"ListChannelWebhooks": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		_, err := w.svc.ListChannelWebhooks(ctx, connect.NewRequest(&v1.ListChannelWebhooksRequest{ChannelId: ch}))
		return err
	},
	"GetWebhook": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		id := w.webhook(ch)
		defer w.exec(`DELETE FROM webhooks WHERE id = $1`, id)
		_, err := w.svc.GetWebhook(ctx, connect.NewRequest(&v1.GetWebhookRequest{WebhookId: id}))
		return err
	},
	"DeleteWebhook": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		id := w.webhook(ch)
		defer w.exec(`DELETE FROM webhooks WHERE id = $1`, id)
		_, err := w.svc.DeleteWebhook(ctx, connect.NewRequest(&v1.DeleteWebhookRequest{WebhookId: id}))
		return err
	},
	"GetSpace": func(w *accessWorld, ctx context.Context, ch, _, _ string) error {
		resp, err := w.svc.GetSpace(ctx, connect.NewRequest(&v1.GetSpaceRequest{ChannelId: ch}))
		if err != nil {
			return err
		}
		c := resp.Msg.Capabilities
		return fmt.Errorf("ok view=%t upload=%t manage=%t enable=%t", c.CanView, c.CanUpload, c.CanManage, c.CanEnable)
	},
}

// errEmpty is what a call in channelCalls returns when it answered, but with
// nothing in it.
var errEmpty = errors.New("ok, but empty")

func emptyIf(err error, empty bool) error {
	if empty {
		return errEmpty
	}
	return err
}

// What every handler answers in every situation is written down in
// testdata/channel_access.txt, so a change to a check shows up as a diff
// there. Run "go test -run TestChannelAccessMatrix -update" to rewrite it.
func TestChannelAccessMatrix(t *testing.T) {
	w := newAccessWorld(t)
	view := permissions.ViewChannel
	type situation struct{ name, caller, channelID string }
	var all []situation
	add := func(name, channelID string, callers ...string) {
		for _, c := range callers {
			all = append(all, situation{name, c, channelID})
		}
	}
	everyone := []string{"owner", "admin", "member", "timed out", "moderator", "stranger"}

	add("public channel", w.text("public", false), everyone...)
	add("missing channel", models.NewID(), "member")

	private := w.text("private", true)
	add("private channel, not added", private, everyone...)
	shared := w.text("shared", true)
	w.join(shared, "member", "timed out")
	add("private channel, added", shared, "member", "timed out")
	opened := w.text("opened", true)
	w.overrideUser(opened, "member", view, 0)
	add("private channel, not added, user override allows ViewChannel", opened, "member")
	openedToRole := w.text("opened-to-role", true)
	w.overrideRole(openedToRole, w.roleID, view, 0)
	add("private channel, not added, role override allows ViewChannel", openedToRole, "member", "timed out")
	openedToModerators := w.text("opened-to-moderators", true)
	w.overrideRole(openedToModerators, w.moderatorRoleID, view, 0)
	add("private channel, not added, role override allows ViewChannel", openedToModerators, "moderator")
	deniedInside := w.text("denied-inside", true)
	w.join(deniedInside, "member")
	w.overrideUser(deniedInside, "member", 0, view)
	add("private channel, added, user override denies ViewChannel", deniedInside, "member")

	hidden := w.text("hidden", false)
	w.overrideRole(hidden, w.serverID, 0, view)
	add("public channel hidden from @everyone", hidden, everyone...)
	shownToRole := w.text("shown-to-role", false)
	w.overrideRole(shownToRole, w.serverID, 0, view)
	w.overrideRole(shownToRole, w.roleID, view, 0)
	add("public channel hidden from @everyone, role override allows ViewChannel", shownToRole, "member", "timed out")
	hiddenFromUser := w.text("hidden-from-user", false)
	w.overrideRole(hiddenFromUser, w.roleID, view, 0)
	w.overrideUser(hiddenFromUser, "member", 0, view)
	add("public channel, user override denies ViewChannel", hiddenFromUser, "member")
	category := w.category("hidden-category")
	w.overrideRole(category, w.serverID, 0, view)
	inCategory, _ := w.channel("in-category", v1.ChannelType_CHANNEL_TYPE_TEXT, false, category)
	add("public channel in a hidden category", inCategory, "admin", "member")
	w.overrideUser(inCategory, "timed out", view, 0)
	add("public channel in a hidden category, user override allows ViewChannel", inCategory, "timed out")

	readOnly := w.text("read-only", false)
	w.overrideRole(readOnly, w.serverID, 0, permissions.SendMessages|permissions.AddReactions)
	add("channel denying SendMessages and AddReactions", readOnly, "member")
	noHistory := w.text("no-history", false)
	w.overrideRole(noHistory, w.serverID, 0, permissions.ReadMessageHistory)
	add("channel denying ReadMessageHistory", noHistory, "member")
	managed := w.text("managed", false)
	w.overrideUser(managed, "member", permissions.ManageMessages, 0)
	add("channel allowing the caller ManageMessages", managed, "member")

	_, voiceText := w.channel("voice", v1.ChannelType_CHANNEL_TYPE_VOICE, false, "")
	add("text chat of a voice channel", voiceText, "member", "stranger")
	hiddenVoice, hiddenVoiceText := w.channel("hidden-voice", v1.ChannelType_CHANNEL_TYPE_VOICE, false, "")
	w.overrideRole(hiddenVoice, w.serverID, 0, view)
	add("hidden voice channel", hiddenVoice, "admin", "member")
	add("text chat of a hidden voice channel", hiddenVoiceText, "admin", "member")
	privateVoice, privateVoiceText := w.channel("private-voice", v1.ChannelType_CHANNEL_TYPE_VOICE, true, "")
	add("text chat of a private voice channel, not added", privateVoiceText, "other")
	w.join(privateVoice, "member")
	add("text chat of a private voice channel, added", privateVoiceText, "member")

	add("active DM", w.dm("member", "other", "active"), "member", "other", "stranger", "owner")
	pending := w.dm("owner", "member", "pending")
	add("pending DM sent by owner", pending, "owner", "member", "stranger")
	declined := w.dm("admin", "member", "declined")
	add("DM sent by admin, declined", declined, "admin", "member", "stranger")
	blocked := w.dm("member", "timed out", "active")
	w.must("BlockUser", w.svc.blockStore.BlockUser(context.Background(), w.users["timed out"], w.users["member"]))
	add("DM where the other person blocked the caller", blocked, "member")
	group, err := w.svc.chatStore.CreateGroupDMChannel(context.Background(), w.users["owner"], "group", []string{w.users["owner"], w.users["member"], w.users["other"]})
	w.must("CreateGroupDMChannel", err)
	add("group DM", group.ID, "owner", "member", "stranger")

	var got strings.Builder
	run := func(all []situation) {
		for _, s := range all {
			byOutcome := make(map[string][]string)
			for _, name := range slices.Sorted(maps.Keys(channelCalls)) {
				someone := "other"
				if s.caller == someone {
					someone = "member"
				}
				own, others := w.post(s.channelID, s.caller), w.post(s.channelID, someone)
				if !strings.HasPrefix(s.name, "missing") {
					switch {
					case strings.HasPrefix(name, "Unpin"):
						w.pin(s.channelID, own)
						w.pin(s.channelID, others)
					case name == "GetPinnedMessages":
						w.pin(s.channelID, others)
					case name == "GetReactions":
						w.must("AddReaction", w.svc.reactionStore.AddReaction(context.Background(), &models.Reaction{
							ChannelID: s.channelID, MessageID: others, UserID: w.users[someone], Emoji: "👍", CreatedAt: time.Now(),
						}))
					}
				}
				o := outcome(channelCalls[name](w, w.as(s.caller), s.channelID, own, others))
				byOutcome[o] = append(byOutcome[o], name)
			}
			fmt.Fprintf(&got, "%s: %s\n", s.name, s.caller)
			for _, o := range slices.Sorted(maps.Keys(byOutcome)) {
				fmt.Fprintf(&got, "    %s\n        %s\n", o, strings.Join(byOutcome[o], ", "))
			}
		}
	}
	run(all)

	w.exec(`UPDATE servers SET rules = 'be nice', rules_required = true WHERE id = $1`, w.serverID)
	run([]situation{
		{"rules not acknowledged, public channel", "member", all[0].channelID},
		{"rules not acknowledged, private channel, added", "member", shared},
	})

	path := filepath.Join("testdata", "channel_access.txt")
	if *updateGolden {
		w.must("write", os.WriteFile(path, []byte(got.String()), 0o644))
	}
	want, err := os.ReadFile(path)
	w.must("read (run with -update to create)", err)
	wantLines, gotLines := strings.Split(string(want), "\n"), strings.Split(got.String(), "\n")
	for i := range max(len(wantLines), len(gotLines)) {
		line := func(lines []string) string {
			if i < len(lines) {
				return lines[i]
			}
			return "(nothing)"
		}
		if line(wantLines) != line(gotLines) {
			t.Fatalf("%s:%d (run with -update to accept):\n got: %s\nwant: %s", path, i+1, line(gotLines), line(wantLines))
		}
	}
}

// Sending and reading are the hot paths: what they ask Postgres, with the
// caller's permissions cached and not.
func TestChannelAccessQueries(t *testing.T) {
	w := newAccessWorld(t)
	public, private := w.text("public", false), w.text("private", true)
	w.join(private, "member")
	dm := w.dm("member", "other", "active")
	for _, tc := range []struct {
		call, channel, channelID, caller string
		cold, warm                       int64
	}{
		{"SendMessage", "public", public, "member", 4, 1},
		{"SendMessage", "private", private, "member", 4, 1},
		{"SendMessage", "private", private, "admin", 4, 1},
		{"SendMessage", "private", private, "owner", 2, 1},
		{"SendMessage", "DM", dm, "member", 3, 3},
		{"GetMessages", "public", public, "member", 4, 1},
		{"GetMessages", "private", private, "member", 4, 1},
		{"GetMessages", "private", private, "admin", 4, 1},
		{"GetMessages", "DM", dm, "member", 1, 1},
		{"EditMessage", "public", public, "member", 4, 1},
		{"DeleteMessage(other's)", "public", public, "admin", 6, 3},
		{"GetReactions", "public", public, "member", 5, 2},
		{"GetReactions", "private", private, "member", 5, 2},
		{"AckMessage", "public", public, "member", 6, 3},
		{"AckMessage", "private", private, "member", 3, 3},
		{"PinMessage", "public", public, "member", 5, 2},
	} {
		count := func() int64 {
			own, others := w.post(tc.channelID, tc.caller), w.post(tc.channelID, "other")
			before := w.queries.n.Load()
			if err := channelCalls[tc.call](w, w.as(tc.caller), tc.channelID, own, others); err != nil && !errors.Is(err, errEmpty) {
				t.Errorf("%s: %v", tc.call, err)
			}
			return w.queries.n.Load() - before
		}
		w.svc.permCache.InvalidateServer(context.Background(), w.serverID)
		cold, warm := count(), count()
		if cold != tc.cold || warm != tc.warm {
			t.Errorf("%s in a %s channel as %s = %d queries cold, %d warm, want %d and %d", tc.call, tc.channel, tc.caller, cold, warm, tc.cold, tc.warm)
		}
	}
}

// openChannel itself, apart from what handlers do with it.
func TestOpenChannel(t *testing.T) {
	w := newAccessWorld(t)
	view, send := permissions.ViewChannel, permissions.SendMessages
	const (
		missing     = `not_found "channel not found"`
		notMember   = `permission_denied "not a member of this server"`
		noAccess    = `permission_denied "no access to this channel"`
		missingSend = `permission_denied "missing SendMessages permission"`
	)
	type want struct{ see, send string }
	ok, hidden, outside := want{"ok", "ok"}, want{noAccess, noAccess}, want{notMember, notMember}
	readOnly := want{"ok", missingSend}

	private, shared := w.text("private", true), w.text("shared", true)
	w.join(shared, "member", "timed out")
	deniedInside := w.text("denied-inside", true)
	w.join(deniedInside, "member")
	w.overrideUser(deniedInside, "member", 0, view)
	opened := w.text("opened", true)
	w.overrideRole(opened, w.roleID, view, 0)
	w.overrideUser(opened, "other", view, 0)
	byRole := w.text("by-role", false)
	w.overrideRole(byRole, w.serverID, 0, view)
	w.overrideRole(byRole, w.roleID, view, 0)
	byUser := w.text("by-user", false)
	w.overrideUser(byUser, "member", 0, view)
	w.overrideUser(byUser, "other", 0, send)
	_, voiceText := w.channel("voice", v1.ChannelType_CHANNEL_TYPE_VOICE, false, "")
	voice, privateVoiceText := w.channel("private-voice", v1.ChannelType_CHANNEL_TYPE_VOICE, true, "")
	w.join(voice, "member")
	group, err := w.svc.chatStore.CreateGroupDMChannel(context.Background(), w.users["owner"], "group", []string{w.users["owner"], w.users["member"]})
	w.must("CreateGroupDMChannel", err)

	for _, tc := range []struct {
		name, channelID string
		want            map[string]want // by caller
	}{
		{"missing", models.NewID(), map[string]want{"owner": {missing, missing}, "stranger": {missing, missing}}},
		{"public", w.text("public", false), map[string]want{"owner": ok, "admin": ok, "member": ok, "timed out": readOnly, "stranger": outside}},
		{"private", private, map[string]want{"owner": ok, "admin": ok, "member": hidden, "timed out": hidden, "stranger": outside}},
		{"private, added", shared, map[string]want{"member": ok, "timed out": readOnly, "other": hidden}},
		{"private, added but denied ViewChannel", deniedInside, map[string]want{"member": readOnly}},
		{"private, only allowed ViewChannel", opened, map[string]want{"member": hidden, "timed out": hidden, "other": hidden}},
		{"public, shown to a role", byRole, map[string]want{"owner": ok, "admin": ok, "member": ok, "timed out": readOnly, "other": hidden}},
		{"public, member overrides", byUser, map[string]want{"member": hidden, "other": readOnly}},
		{"voice text chat", voiceText, map[string]want{"member": ok, "timed out": readOnly, "stranger": outside}},
		{"private voice text chat", privateVoiceText, map[string]want{"owner": ok, "admin": ok, "member": ok, "other": hidden, "stranger": outside}},
		{"DM", w.dm("member", "other", "active"), map[string]want{"member": ok, "other": ok, "owner": outside, "stranger": outside}},
		{"pending DM", w.dm("owner", "member", "pending"), map[string]want{"owner": ok, "member": ok, "stranger": outside}},
		{"declined DM", w.dm("admin", "member", "declined"), map[string]want{"admin": ok, "member": ok, "stranger": outside}},
		{"group DM", group.ID, map[string]want{"owner": ok, "member": ok, "other": outside}},
	} {
		for caller, want := range tc.want {
			for perm, want := range map[int64]string{0: want.see, send: want.send} {
				ch, err := w.svc.openChannel(context.Background(), w.users[caller], tc.channelID, perm)
				if got := outcome(err); got != want {
					t.Errorf("%s as %s, needing %d = %s, want %s", tc.name, caller, perm, got, want)
				}
				if (ch != nil) != (err == nil) || ch != nil && ch.ID != tc.channelID {
					t.Errorf("%s as %s: channel %v with error %v", tc.name, caller, ch, err)
				}
			}
		}
	}

	// In a DM nobody holds a permission, and none is required.
	dm, err := w.svc.openChannel(context.Background(), w.users["owner"], group.ID, 0)
	w.must("openChannel", err)
	if can, err := dm.can(context.Background(), permissions.ManageMessages); can || err != nil {
		t.Errorf("can in a DM = %v, %v", can, err)
	}
	w.must("require in a DM", dm.require(context.Background(), permissions.ManageMessages))

	// When the database fails nothing is opened.
	w.pool.Close()
	if ch, err := w.svc.openChannel(context.Background(), w.users["owner"], private, 0); ch != nil || err == nil {
		t.Errorf("openChannel without a database = %v, %v", ch, err)
	}
}

// An attachment needs AttachFiles on top of SendMessages, except in a DM.
func TestSendAttachmentNeedsAttachFiles(t *testing.T) {
	w := newAccessWorld(t)
	noFiles := w.text("no-files", false)
	w.overrideRole(noFiles, w.serverID, 0, permissions.AttachFiles)
	for channelID, want := range map[string]string{
		noFiles:                           `permission_denied "missing AttachFiles permission"`,
		w.text("public", false):           `invalid_argument "one or more attachment IDs are invalid"`,
		w.dm("member", "other", "active"): `invalid_argument "one or more attachment IDs are invalid"`,
	} {
		_, err := w.svc.SendMessage(w.as("member"), connect.NewRequest(&v1.SendMessageRequest{
			ChannelId: channelID, EncryptedContent: []byte("hi"), AttachmentIds: []string{models.NewID()},
		}))
		if got := outcome(err); got != want {
			t.Errorf("SendMessage with an attachment = %s, want %s", got, want)
		}
	}
}
