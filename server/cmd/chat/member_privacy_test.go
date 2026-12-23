package main

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/nats-io/nats.go"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

// events returns the events published on subject from now on, one a call;
// nil if none comes within a second.
func (w *accessWorld) events(subject string) func() *v1.Event {
	w.t.Helper()
	sub := w.subscribe(subject)
	w.must("flush", w.svc.nc.Flush())
	return func() *v1.Event {
		w.t.Helper()
		for {
			msg, err := sub.NextMsg(time.Second)
			if errors.Is(err, nats.ErrTimeout) {
				return nil
			}
			w.must("waiting for "+subject, err)
			if len(msg.Data) == 0 {
				continue // a subscription refresh signal
			}
			var ev v1.Event
			w.must("unmarshal", proto.Unmarshal(msg.Data, &ev))
			return &ev
		}
	}
}

// general makes the server's "general" channel its default one, where system
// messages go when there's no mod log, and returns its ID.
func (w *accessWorld) general() string {
	w.t.Helper()
	var id string
	w.must("default channel", w.pool.QueryRow(context.Background(),
		`UPDATE channels SET is_default = true WHERE server_id = $1 AND name = 'general' RETURNING id`, w.serverID).Scan(&id))
	return id
}

// Onboarding and rules progress is the member's own business, and timeouts
// are for moderators: neither the member list nor the MEMBER_UPDATE everyone
// gets hands them to other members.
func TestMemberPrivateFields(t *testing.T) {
	w := newAccessWorld(t)
	member := w.users["member"]
	w.exec(`UPDATE members SET rules_acknowledged_at = now(), onboarding_completed_at = now() WHERE user_id = $1`, member)
	w.grant("moderator", w.role("timeouts", permissions.TimeoutMembers))

	updates := w.events(subjects.ServerMember(w.serverID))
	toModerator := w.events(subjects.UserSubscription(w.users["moderator"]))
	toMember := w.events(subjects.UserSubscription(member))
	toOther := w.events(subjects.UserSubscription(w.users["other"]))
	resp, err := w.svc.TimeoutMember(w.as("moderator"), connect.NewRequest(&v1.TimeoutMemberRequest{
		ServerId: w.serverID, UserId: member, TimedOutUntil: timestamppb.New(time.Now().Add(time.Hour)),
	}))
	w.must("TimeoutMember", err)
	if resp.Msg.Member.TimedOutUntil == nil {
		t.Error("the moderator isn't told when the timeout ends")
	}
	if ev := updates().GetMemberUpdate(); ev.TimedOutUntil != nil || ev.RulesAcknowledgedAt != nil || ev.OnboardingCompletedAt != nil {
		t.Errorf("MEMBER_UPDATE to the whole server = %v, want no timeout, rules or onboarding", ev)
	}
	for who, next := range map[string]func() *v1.Event{"moderator": toModerator, "member": toMember} {
		if ev := next().GetMemberUpdate(); ev.UserId != member || ev.TimedOutUntil.AsTime().Before(time.Now()) {
			t.Errorf("MEMBER_UPDATE to the %s = %v, want the timeout", who, ev)
		}
	}
	if ev := toOther(); ev != nil {
		t.Errorf("a member who may not time others out was sent %v", ev)
	}

	seen := func(viewer string) *v1.Member {
		t.Helper()
		list, err := w.svc.ListMembers(w.as(viewer), connect.NewRequest(&v1.ListMembersRequest{ServerId: w.serverID}))
		w.must("ListMembers", err)
		for _, m := range list.Msg.Members {
			if m.UserId == member {
				return m
			}
		}
		t.Fatalf("%s doesn't see the member", viewer)
		return nil
	}
	for _, tc := range []struct {
		viewer                    string
		timeout, rules, onboarded bool
	}{
		{"member", true, true, true},
		{"moderator", true, false, false},
		{"admin", true, false, false},
		{"owner", true, false, false},
		{"other", false, false, false},
	} {
		m := seen(tc.viewer)
		if (m.TimedOutUntil != nil) != tc.timeout || (m.RulesAcknowledgedAt != nil) != tc.rules || (m.OnboardingCompletedAt != nil) != tc.onboarded {
			t.Errorf("%s sees the member as timeout=%v rules=%v onboarded=%v, want %v %v %v", tc.viewer,
				m.TimedOutUntil != nil, m.RulesAcknowledgedAt != nil, m.OnboardingCompletedAt != nil,
				tc.timeout, tc.rules, tc.onboarded)
		}
	}

	// Lifting it reaches the moderator as a timeout that has ended.
	_, err = w.svc.RemoveTimeout(w.as("moderator"), connect.NewRequest(&v1.RemoveTimeoutRequest{ServerId: w.serverID, UserId: member}))
	w.must("RemoveTimeout", err)
	if ev := toModerator().GetMemberUpdate(); ev.TimedOutUntil == nil || ev.TimedOutUntil.AsTime().After(time.Now()) {
		t.Errorf("lifted timeout to the moderator = %v, want one that has ended", ev.GetTimedOutUntil())
	}
}

// The invite preview is public: it shows the name and icon, not the owner,
// rules or welcome message. Who invited a new member is told to the inviter,
// not the server.
func TestInvitePrivacy(t *testing.T) {
	w := newAccessWorld(t)
	w.exec(`UPDATE servers SET rules = 'no spoilers', welcome_message = 'hi members' WHERE id = $1`, w.serverID)
	inv, err := w.svc.CreateInvite(w.as("other"), connect.NewRequest(&v1.CreateInviteRequest{ServerId: w.serverID}))
	w.must("CreateInvite", err)
	code := inv.Msg.Invite.Code

	preview, err := w.svc.ResolveInvite(context.Background(), connect.NewRequest(&v1.ResolveInviteRequest{Code: code}))
	w.must("ResolveInvite", err)
	if got := preview.Msg.Server; got.Name != "srv" || got.OwnerId != "" || got.Rules != "" || got.WelcomeMessage != "" || got.CreatedAt != nil {
		t.Errorf("ResolveInvite server = %v, want only the id, name and icon", got)
	}

	server := w.events(subjects.ServerMember(w.serverID))
	inviter := w.events(subjects.UserSubscription(w.users["other"]))
	_, err = w.svc.JoinServer(w.as("stranger"), connect.NewRequest(&v1.JoinServerRequest{InviteCode: code}))
	w.must("JoinServer", err)
	if got := server().GetMemberJoin(); got.UserId != w.users["stranger"] || got.InviterUserId != "" {
		t.Errorf("MEMBER_JOIN to the server = %v, want the new member without who invited them", got)
	}
	if got := inviter().GetMemberJoin(); got.UserId != w.users["stranger"] || got.InviterUserId != w.users["other"] {
		t.Errorf("MEMBER_JOIN to the inviter = %v, want it to name them", got)
	}
}

// A ban reason goes to the mod log the admin chose, public or private, never
// to the default channel system messages fall back to.
func TestBanReasonOnlyInModLog(t *testing.T) {
	w := newAccessWorld(t)
	general := w.general()
	reasonIn := func(channelID string) string {
		t.Helper()
		msgs := w.messages.messages[channelID]
		for i := len(msgs) - 1; i >= 0; i-- {
			var c MemberKickContent
			if msgs[i].Type == uint32(v1.MessageType_MESSAGE_TYPE_MEMBER_KICK) && json.Unmarshal(msgs[i].EncryptedContent, &c) == nil && c.Action == "ban" {
				return c.Reason
			}
		}
		t.Fatalf("no ban message in %s", channelID)
		return ""
	}
	ban := func(n string) {
		t.Helper()
		reason := "private note about " + n
		_, err := w.svc.BanMember(w.as("owner"), connect.NewRequest(&v1.BanMemberRequest{ServerId: w.serverID, UserId: w.users[n], Reason: &reason}))
		w.must("BanMember", err)
	}

	ban("member")
	if got := reasonIn(general); got != "" {
		t.Errorf("ban reason in the default channel = %q, want none", got)
	}

	// The server's first system message settings, as the client sends them
	// (no welcome channel is ""): the mod log must stick.
	modLog, _ := w.channel("mod-log", v1.ChannelType_CHANNEL_TYPE_TEXT, true, "")
	none := ""
	_, err := w.svc.chatStore.UpsertSystemMessageConfig(context.Background(), w.serverID, store.UpsertSystemMessageConfigOpts{WelcomeChannelID: &none, ModLogChannelID: &modLog})
	w.must("UpsertSystemMessageConfig", err)
	w.svc.systemMessageConfigCache.Delete(w.serverID)
	ban("other")
	if got := reasonIn(modLog); got != "private note about other" {
		t.Errorf("ban reason in the mod log = %q, want it", got)
	}

	// A public channel the admin chose as the mod log gets it too.
	public, _ := w.channel("public-log", v1.ChannelType_CHANNEL_TYPE_TEXT, false, "")
	_, err = w.svc.chatStore.UpsertSystemMessageConfig(context.Background(), w.serverID, store.UpsertSystemMessageConfigOpts{ModLogChannelID: &public})
	w.must("UpsertSystemMessageConfig", err)
	w.svc.systemMessageConfigCache.Delete(w.serverID)
	ban("timed out")
	if got := reasonIn(public); got != "private note about timed out" {
		t.Errorf("ban reason in a public mod log = %q, want it", got)
	}
}

// A reporter gets their report back without who it's filed against or their
// names: not the creator of a webhook, nor the name of any user ID.
func TestReportReceiptPrivacy(t *testing.T) {
	w := newAccessWorld(t)
	ctx := context.Background()
	w.exec(`UPDATE users SET display_name = 'Secret Name' WHERE id = $1`, w.users["member"])

	user, err := w.svc.ReportUser(w.as("stranger"), connect.NewRequest(&v1.ReportUserRequest{
		UserId: w.users["member"], Category: v1.ReportCategory_REPORT_CATEGORY_SPAM,
	}))
	w.must("ReportUser", err)
	if r := user.Msg.Report; r.SnapshotAuthorUsername != "" || r.SnapshotAuthorDisplayName != "" {
		t.Errorf("ReportUser returned the target's names %q / %q", r.SnapshotAuthorUsername, r.SnapshotAuthorDisplayName)
	}

	general := w.general()
	hook := &models.Webhook{ID: models.NewID(), ChannelID: general, ServerID: w.serverID, Name: "ci", TokenHash: []byte("x"), Source: "generic", CreatedBy: w.users["owner"]}
	w.must("CreateWebhook", w.svc.webhookStore.CreateWebhook(ctx, hook))
	msgID := models.NewID()
	w.must("InsertMessage", w.messages.InsertMessage(ctx, &models.Message{
		ChannelID: general, MessageID: msgID, AuthorID: hook.ID, EncryptedContent: []byte("build failed"),
		Type: uint32(v1.MessageType_MESSAGE_TYPE_WEBHOOK), CreatedAt: time.Now(),
	}))
	msg, err := w.svc.ReportMessage(w.as("other"), connect.NewRequest(&v1.ReportMessageRequest{
		MessageId: msgID, Category: v1.ReportCategory_REPORT_CATEGORY_SPAM,
	}))
	w.must("ReportMessage", err)
	if got := msg.Msg.Report.TargetUserId; got != "" {
		t.Errorf("reporting a webhook message returned its creator %q", got)
	}
}
