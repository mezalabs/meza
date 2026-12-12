package main

import (
	"context"
	"errors"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/nats-io/nats.go"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/notifyprefs"
	"github.com/mezalabs/meza/internal/store"
)

// --- applyPreferenceUpdate ---------------------------------------------------

func strp(s string) *string { return &s }
func boolp(b bool) *bool    { return &b }

func basePref(scope string) *models.NotificationPreference {
	return &models.NotificationPreference{UserID: "u1", ScopeType: scope, ScopeID: "x", MobilePush: true}
}

func TestApplyPreferenceUpdate(t *testing.T) {
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	inAnHour := now.Add(time.Hour)

	t.Run("only set fields change", func(t *testing.T) {
		cur := basePref("server")
		cur.Muted, cur.MuteEndsAt, cur.SuppressRoles = true, &inAnHour, true
		next, err := applyPreferenceUpdate(cur, &v1.UpdateNotificationPreferenceRequest{Level: strp("mentions_only")}, now)
		if err != nil {
			t.Fatal(err)
		}
		if next.Level != "mentions_only" || !next.Muted || next.MuteEndsAt == nil || !next.SuppressRoles {
			t.Errorf("level-only update clobbered other fields: %+v", next)
		}
	})

	t.Run("empty level clears it", func(t *testing.T) {
		cur := basePref("channel")
		cur.Level = "nothing"
		next, err := applyPreferenceUpdate(cur, &v1.UpdateNotificationPreferenceRequest{Level: strp("")}, now)
		if err != nil || next.Level != "" {
			t.Fatalf("got %+v, %v", next, err)
		}
		if !next.IsDefault() {
			t.Error("a channel row with nothing set should be deletable")
		}
	})

	t.Run("invalid level", func(t *testing.T) {
		if _, err := applyPreferenceUpdate(basePref("channel"), &v1.UpdateNotificationPreferenceRequest{Level: strp("loud")}, now); err == nil {
			t.Error("want error")
		}
	})

	t.Run("global all is stored as the default", func(t *testing.T) {
		cur := basePref("global")
		cur.Level = "nothing"
		next, _ := applyPreferenceUpdate(cur, &v1.UpdateNotificationPreferenceRequest{Level: strp("all")}, now)
		if next.Level != "" || !next.IsDefault() {
			t.Errorf("got %+v", next)
		}
	})

	t.Run("timed mute", func(t *testing.T) {
		next, err := applyPreferenceUpdate(basePref("channel"), &v1.UpdateNotificationPreferenceRequest{
			Muted: boolp(true), MuteEndsAt: timestamppb.New(inAnHour),
		}, now)
		if err != nil || !next.Muted || next.MuteEndsAt == nil || !next.MuteEndsAt.Equal(inAnHour) {
			t.Fatalf("got %+v, %v", next, err)
		}
	})

	t.Run("indefinite mute", func(t *testing.T) {
		next, err := applyPreferenceUpdate(basePref("category"), &v1.UpdateNotificationPreferenceRequest{Muted: boolp(true)}, now)
		if err != nil || !next.Muted || next.MuteEndsAt != nil {
			t.Fatalf("got %+v, %v", next, err)
		}
	})

	t.Run("unmute clears the end time", func(t *testing.T) {
		cur := basePref("channel")
		cur.Muted, cur.MuteEndsAt = true, &inAnHour
		next, _ := applyPreferenceUpdate(cur, &v1.UpdateNotificationPreferenceRequest{Muted: boolp(false)}, now)
		if next.Muted || next.MuteEndsAt != nil || !next.IsDefault() {
			t.Errorf("got %+v", next)
		}
	})

	t.Run("mute end in the past is rejected", func(t *testing.T) {
		_, err := applyPreferenceUpdate(basePref("channel"), &v1.UpdateNotificationPreferenceRequest{
			Muted: boolp(true), MuteEndsAt: timestamppb.New(now.Add(-time.Second)),
		}, now)
		if err == nil {
			t.Error("want error")
		}
	})

	t.Run("mute end too far ahead is rejected", func(t *testing.T) {
		_, err := applyPreferenceUpdate(basePref("channel"), &v1.UpdateNotificationPreferenceRequest{
			Muted: boolp(true), MuteEndsAt: timestamppb.New(now.Add(400 * 24 * time.Hour)),
		}, now)
		if err == nil {
			t.Error("want error")
		}
	})

	t.Run("an expired stored mute is dropped on the next update", func(t *testing.T) {
		past := now.Add(-time.Minute)
		cur := basePref("channel")
		cur.Muted, cur.MuteEndsAt = true, &past
		next, _ := applyPreferenceUpdate(cur, &v1.UpdateNotificationPreferenceRequest{Level: strp("")}, now)
		if next.Muted || !next.IsDefault() {
			t.Errorf("got %+v", next)
		}
	})

	t.Run("global cannot be muted", func(t *testing.T) {
		if _, err := applyPreferenceUpdate(basePref("global"), &v1.UpdateNotificationPreferenceRequest{Muted: boolp(true)}, now); err == nil {
			t.Error("want error")
		}
	})

	t.Run("server flags only on the server scope", func(t *testing.T) {
		for _, scope := range []string{"global", "category", "channel"} {
			for _, req := range []*v1.UpdateNotificationPreferenceRequest{
				{SuppressEveryone: boolp(true)},
				{SuppressRoles: boolp(true)},
				{MobilePush: boolp(false)},
			} {
				if _, err := applyPreferenceUpdate(basePref(scope), req, now); err == nil {
					t.Errorf("%s accepted %v", scope, req)
				}
			}
		}
		next, err := applyPreferenceUpdate(basePref("server"), &v1.UpdateNotificationPreferenceRequest{
			SuppressEveryone: boolp(true), SuppressRoles: boolp(true), MobilePush: boolp(false),
		}, now)
		if err != nil || !next.SuppressEveryone || !next.SuppressRoles || next.MobilePush {
			t.Fatalf("got %+v, %v", next, err)
		}
	})
}

// --- UpdateNotificationPreference -------------------------------------------

type memPrefStore struct {
	store.NotificationPreferenceStorer
	rows map[string]*models.NotificationPreference
}

func prefKey(userID, scopeType, scopeID string) string {
	return userID + "|" + scopeType + "|" + scopeID
}

func (m *memPrefStore) GetPreference(_ context.Context, userID, scopeType, scopeID string) (*models.NotificationPreference, error) {
	if p := m.rows[prefKey(userID, scopeType, scopeID)]; p != nil {
		cp := *p
		return &cp, nil
	}
	return nil, nil
}

func (m *memPrefStore) UpsertPreference(_ context.Context, p *models.NotificationPreference) error {
	cp := *p
	m.rows[prefKey(p.UserID, p.ScopeType, p.ScopeID)] = &cp
	return nil
}

func (m *memPrefStore) DeletePreference(_ context.Context, userID, scopeType, scopeID string) error {
	delete(m.rows, prefKey(userID, scopeType, scopeID))
	return nil
}

// GetScopedPreferencesForUsers mirrors the SQL store's selection.
func (m *memPrefStore) GetScopedPreferencesForUsers(_ context.Context, userIDs []string, serverID, categoryID, channelID string) (map[string]*notifyprefs.Scoped, error) {
	out := map[string]*notifyprefs.Scoped{}
	for _, uid := range userIDs {
		sc := &notifyprefs.Scoped{
			Global:  m.rows[prefKey(uid, "global", "")],
			Channel: m.rows[prefKey(uid, "channel", channelID)],
		}
		if serverID != "" {
			sc.Server = m.rows[prefKey(uid, "server", serverID)]
		}
		if categoryID != "" {
			sc.Category = m.rows[prefKey(uid, "category", categoryID)]
		}
		if sc.Global != nil || sc.Server != nil || sc.Category != nil || sc.Channel != nil {
			out[uid] = sc
		}
	}
	return out, nil
}

type memChatStore struct {
	store.ChatStorer
	members      map[string][]string // serverID -> user IDs
	channels     map[string]*models.Channel
	participants map[string][]string // DM channelID -> user IDs
	audience     map[string][]string // server channelID -> user IDs who can see it
	roles        map[string][]string // userID -> role IDs
}

func (m *memChatStore) GetMember(_ context.Context, userID, serverID string) (*models.Member, error) {
	for _, u := range m.members[serverID] {
		if u == userID {
			return &models.Member{UserID: userID, ServerID: serverID}, nil
		}
	}
	return nil, errors.New("not found")
}

func (m *memChatStore) GetChannel(_ context.Context, channelID string) (*models.Channel, error) {
	if ch := m.channels[channelID]; ch != nil {
		return ch, nil
	}
	return nil, errors.New("channel not found")
}

func (m *memChatStore) GetChannelAndCheckMembership(ctx context.Context, channelID, userID string) (*models.Channel, bool, error) {
	ch, err := m.GetChannel(ctx, channelID)
	if err != nil {
		return nil, false, err
	}
	list := m.participants[channelID]
	if ch.ServerID != "" {
		list = m.members[ch.ServerID]
	}
	for _, u := range list {
		if u == userID {
			return ch, true, nil
		}
	}
	return ch, false, nil
}

func (m *memChatStore) ListChannelParticipantIDs(_ context.Context, channelID string) ([]string, error) {
	return m.participants[channelID], nil
}

func (m *memChatStore) ListChannelAudienceUserIDs(_ context.Context, channelID string) ([]string, error) {
	return m.audience[channelID], nil
}

func (m *memChatStore) ListUserIDsWithAnyRole(_ context.Context, _ string, roleIDs, userIDs []string) ([]string, error) {
	var out []string
	for _, uid := range userIDs {
	roles:
		for _, have := range m.roles[uid] {
			for _, want := range roleIDs {
				if have == want {
					out = append(out, uid)
					break roles
				}
			}
		}
	}
	return out, nil
}

func (m *memChatStore) GetServer(_ context.Context, serverID string) (*models.Server, error) {
	return &models.Server{ID: serverID, Name: "Meza Dev"}, nil
}

type memGroupStore map[string]*models.ChannelGroup

func (m memGroupStore) GetChannelGroup(_ context.Context, id string) (*models.ChannelGroup, error) {
	if g := m[id]; g != nil {
		return g, nil
	}
	return nil, errors.New("not found")
}

func newPrefTestService(t *testing.T) (*notificationService, *memPrefStore, *memChatStore, *[][]byte) {
	t.Helper()
	ps := &memPrefStore{rows: map[string]*models.NotificationPreference{}}
	cs := &memChatStore{
		members: map[string][]string{"srv1": {"alice", "bob", "carol"}},
		channels: map[string]*models.Channel{
			"general": {ID: "general", ServerID: "srv1", Name: "general", ChannelGroupID: "cat1"},
			"dm1":     {ID: "dm1", Type: 3},
		},
		participants: map[string][]string{"dm1": {"alice", "bob"}},
		audience:     map[string][]string{"general": {"alice", "bob", "carol"}},
		roles:        map[string][]string{},
	}
	s, _ := newDeferTestService(t, &countingUserStore{user: &models.User{DisplayName: "Alice"}}, cs,
		&fakeDeviceStore{devices: map[string][]*models.Device{}}, ps)
	s.recipients = cs
	s.groupStore = memGroupStore{
		"cat1":  {ID: "cat1", ServerID: "srv1"},
		"other": {ID: "other", ServerID: "srv2"},
	}
	var events [][]byte
	var mu sync.Mutex
	s.publish = func(subject string, data []byte) {
		if !strings.HasPrefix(subject, "meza.user.subscription.") {
			t.Errorf("event on %q, want the user's subscription subject", subject)
		}
		mu.Lock()
		events = append(events, data)
		mu.Unlock()
	}
	return s, ps, cs, &events
}

func update(s *notificationService, userID string, req *v1.UpdateNotificationPreferenceRequest) (*v1.NotificationPreference, error) {
	ctx := auth.ContextWithUserID(context.Background(), userID)
	res, err := s.UpdateNotificationPreference(ctx, connect.NewRequest(req))
	if err != nil {
		return nil, err
	}
	return res.Msg.Preference, nil
}

func TestUpdateNotificationPreference_ScopeChecks(t *testing.T) {
	s, _, _, _ := newPrefTestService(t)
	mute := func(scope, id string) *v1.UpdateNotificationPreferenceRequest {
		return &v1.UpdateNotificationPreferenceRequest{ScopeType: scope, ScopeId: id, Muted: boolp(true)}
	}
	cases := []struct {
		name string
		user string
		req  *v1.UpdateNotificationPreferenceRequest
		code connect.Code // 0 = success
	}{
		{"member mutes server", "alice", mute("server", "srv1"), 0},
		{"non-member server", "dave", mute("server", "srv1"), connect.CodeNotFound},
		{"member mutes category", "bob", mute("category", "cat1"), 0},
		{"category in a server the user is not in", "bob", mute("category", "other"), connect.CodeNotFound},
		{"unknown category", "bob", mute("category", "nope"), connect.CodeNotFound},
		{"member mutes server channel", "carol", mute("channel", "general"), 0},
		{"non-member server channel", "dave", mute("channel", "general"), connect.CodeNotFound},
		{"participant mutes DM", "bob", mute("channel", "dm1"), 0},
		{"outsider cannot touch a DM", "carol", mute("channel", "dm1"), connect.CodeNotFound},
		{"bad scope type", "alice", mute("guild", "srv1"), connect.CodeInvalidArgument},
		{"scoped without id", "alice", mute("server", ""), connect.CodeInvalidArgument},
		{"global with id", "alice", &v1.UpdateNotificationPreferenceRequest{ScopeType: "global", ScopeId: "x", Level: strp("nothing")}, connect.CodeInvalidArgument},
		{"global level", "alice", &v1.UpdateNotificationPreferenceRequest{ScopeType: "global", Level: strp("mentions_only")}, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := update(s, tc.user, tc.req)
			if tc.code == 0 {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if connect.CodeOf(err) != tc.code {
				t.Fatalf("code = %v (%v), want %v", connect.CodeOf(err), err, tc.code)
			}
		})
	}
}

func TestUpdateNotificationPreference_StoresDeletesAndPublishes(t *testing.T) {
	s, ps, _, events := newPrefTestService(t)

	pref, err := update(s, "alice", &v1.UpdateNotificationPreferenceRequest{ScopeType: "server", ScopeId: "srv1", Level: strp("mentions_only")})
	if err != nil {
		t.Fatal(err)
	}
	if pref.Level != "mentions_only" || !pref.MobilePush {
		t.Errorf("response = %+v", pref)
	}
	if ps.rows[prefKey("alice", "server", "srv1")] == nil {
		t.Fatal("row not stored")
	}

	// A later mute keeps the level.
	if _, err := update(s, "alice", &v1.UpdateNotificationPreferenceRequest{ScopeType: "server", ScopeId: "srv1", Muted: boolp(true)}); err != nil {
		t.Fatal(err)
	}
	row := ps.rows[prefKey("alice", "server", "srv1")]
	if row.Level != "mentions_only" || !row.Muted {
		t.Errorf("row = %+v", row)
	}

	// Back to defaults: the row goes.
	if _, err := update(s, "alice", &v1.UpdateNotificationPreferenceRequest{ScopeType: "server", ScopeId: "srv1", Muted: boolp(false), Level: strp("")}); err != nil {
		t.Fatal(err)
	}
	if ps.rows[prefKey("alice", "server", "srv1")] != nil {
		t.Error("default row kept")
	}

	if len(*events) != 3 {
		t.Fatalf("published %d events, want 3", len(*events))
	}
	var ev v1.Event
	if err := proto.Unmarshal((*events)[1], &ev); err != nil {
		t.Fatal(err)
	}
	got := ev.GetNotificationPreferenceUpdate().GetPreference()
	if ev.Type != v1.EventType_EVENT_TYPE_NOTIFICATION_PREFERENCE_UPDATE || got.GetScopeId() != "srv1" || !got.GetMuted() {
		t.Errorf("event = %v", &ev)
	}
}

// --- Delivery ----------------------------------------------------------------

type pushLog struct {
	mu   sync.Mutex
	sent map[string]pushTrigger // "user/device" -> trigger
}

func (l *pushLog) record(_ context.Context, d *models.Device, t pushTrigger) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sent[d.UserID+"/"+d.ID] = t
	return nil
}

func (l *pushLog) keys() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []string
	for k := range l.sent {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// newDeliveryTest returns a service where alice, bob and carol each have one
// offline web device, and bob also has an offline iOS device.
func newDeliveryTest(t *testing.T) (*notificationService, *memPrefStore, *memChatStore, *pushLog) {
	s, ps, cs, _ := newPrefTestService(t)
	web := func(u string) *models.Device { return &models.Device{ID: "web", UserID: u, Platform: "web"} }
	s.deviceStore = &fakeDeviceStore{devices: map[string][]*models.Device{
		"alice": {web("alice")},
		"bob":   {web("bob"), {ID: "ios", UserID: "bob", Platform: "ios"}},
		"carol": {web("carol")},
	}}
	log := &pushLog{sent: map[string]pushTrigger{}}
	s.pushSender = log.record
	return s, ps, cs, log
}

func setPref(ps *memPrefStore, p *models.NotificationPreference) {
	ps.rows[prefKey(p.UserID, p.ScopeType, p.ScopeID)] = p
}

func channelMsg(channelID, author string, mod func(*v1.Message)) *nats.Msg {
	m := &v1.Message{Id: "m1", ChannelId: channelID, AuthorId: author}
	if mod != nil {
		mod(m)
	}
	data, _ := proto.Marshal(&v1.Event{Payload: &v1.Event_MessageCreate{MessageCreate: m}})
	return &nats.Msg{Subject: "meza.deliver.channel." + channelID, Data: data}
}

func TestDelivery_ServerChannel(t *testing.T) {
	ctx := context.Background()
	inAnHour := time.Now().Add(time.Hour)
	anHourAgo := time.Now().Add(-time.Hour)

	cases := []struct {
		name  string
		prefs []*models.NotificationPreference
		roles map[string][]string
		msg   func(*v1.Message)
		want  []string
	}{
		{
			name: "defaults notify everyone but the author",
			want: []string{"bob/ios", "bob/web", "carol/web"},
		},
		{
			name: "channel level beats category beats server beats global",
			prefs: []*models.NotificationPreference{
				{UserID: "bob", ScopeType: "global", Level: "nothing", MobilePush: true},
				{UserID: "bob", ScopeType: "server", ScopeID: "srv1", Level: "nothing", MobilePush: true},
				{UserID: "bob", ScopeType: "category", ScopeID: "cat1", Level: "nothing", MobilePush: true},
				{UserID: "bob", ScopeType: "channel", ScopeID: "general", Level: "all", MobilePush: true},
				{UserID: "carol", ScopeType: "server", ScopeID: "srv1", Level: "all", MobilePush: true},
				{UserID: "carol", ScopeType: "category", ScopeID: "cat1", Level: "mentions_only", MobilePush: true},
			},
			want: []string{"bob/ios", "bob/web"},
		},
		{
			name: "global default applies with nothing more specific",
			prefs: []*models.NotificationPreference{
				{UserID: "carol", ScopeType: "global", Level: "mentions_only", MobilePush: true},
			},
			want: []string{"bob/ios", "bob/web"},
		},
		{
			name: "muted channel, category and server are silent",
			prefs: []*models.NotificationPreference{
				{UserID: "bob", ScopeType: "category", ScopeID: "cat1", Muted: true, MobilePush: true},
				{UserID: "carol", ScopeType: "server", ScopeID: "srv1", Muted: true, MuteEndsAt: &inAnHour, MobilePush: true},
			},
		},
		{
			name: "an expired mute notifies again",
			prefs: []*models.NotificationPreference{
				{UserID: "carol", ScopeType: "channel", ScopeID: "general", Muted: true, MuteEndsAt: &anHourAgo, MobilePush: true},
			},
			want: []string{"bob/ios", "bob/web", "carol/web"},
		},
		{
			name: "a direct mention gets through a mute but not through nothing",
			prefs: []*models.NotificationPreference{
				{UserID: "bob", ScopeType: "channel", ScopeID: "general", Muted: true, MobilePush: true},
				{UserID: "carol", ScopeType: "channel", ScopeID: "general", Muted: true, Level: "nothing", MobilePush: true},
			},
			msg:  func(m *v1.Message) { m.MentionedUserIds = []string{"bob", "carol"} },
			want: []string{"bob/ios", "bob/web"},
		},
		{
			name: "role mention reaches holders under mentions only",
			prefs: []*models.NotificationPreference{
				{UserID: "bob", ScopeType: "server", ScopeID: "srv1", Level: "mentions_only", MobilePush: true},
				{UserID: "carol", ScopeType: "server", ScopeID: "srv1", Level: "mentions_only", MobilePush: true},
			},
			roles: map[string][]string{"bob": {"mods"}, "carol": {"artists"}},
			msg:   func(m *v1.Message) { m.MentionedRoleIds = []string{"mods"} },
			want:  []string{"bob/ios", "bob/web"},
		},
		{
			name: "suppressed role mentions do not count",
			prefs: []*models.NotificationPreference{
				{UserID: "bob", ScopeType: "server", ScopeID: "srv1", Level: "mentions_only", SuppressRoles: true, MobilePush: true},
			},
			roles: map[string][]string{"bob": {"mods"}},
			msg:   func(m *v1.Message) { m.MentionedRoleIds = []string{"mods"} },
			want:  []string{"carol/web"},
		},
		{
			name: "a muted role holder stays silent",
			prefs: []*models.NotificationPreference{
				{UserID: "bob", ScopeType: "channel", ScopeID: "general", Muted: true, MobilePush: true},
			},
			roles: map[string][]string{"bob": {"mods"}},
			msg:   func(m *v1.Message) { m.MentionedRoleIds = []string{"mods"} },
			want:  []string{"carol/web"},
		},
		{
			name: "mobile push off skips phones only",
			prefs: []*models.NotificationPreference{
				{UserID: "bob", ScopeType: "server", ScopeID: "srv1", MobilePush: false},
			},
			want: []string{"bob/web", "carol/web"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, ps, cs, log := newDeliveryTest(t)
			for _, p := range tc.prefs {
				setPref(ps, p)
			}
			if tc.roles != nil {
				cs.roles = tc.roles
			}
			s.handleChannelEvent(ctx, channelMsg("general", "alice", tc.msg))
			if got := log.keys(); strings.Join(got, ",") != strings.Join(tc.want, ",") {
				t.Errorf("pushed to %v, want %v", got, tc.want)
			}
		})
	}
}

func TestDelivery_MentionKindFollowsSuppressFlags(t *testing.T) {
	// @everyone under "all" with suppress on: still notifies, as an ordinary message.
	s, ps, _, log := newDeliveryTest(t)
	setPref(ps, &models.NotificationPreference{UserID: "bob", ScopeType: "server", ScopeID: "srv1", SuppressEveryone: true, MobilePush: true})
	s.processServerNotifications(context.Background(), []string{"bob", "carol"},
		serverMessage{categoryID: "cat1", everyone: true}, pushTrigger{Kind: "message", ChannelID: "general", ServerID: "srv1"})
	if got := log.sent["bob/web"]; got.IsMention {
		t.Error("suppressed @everyone was sent as a mention")
	}
	if got := log.sent["carol/web"]; !got.IsMention {
		t.Error("@everyone was not a mention for carol")
	}

	// Under mentions only, suppressed @everyone is silent.
	s, ps, _, log = newDeliveryTest(t)
	setPref(ps, &models.NotificationPreference{UserID: "bob", ScopeType: "server", ScopeID: "srv1", Level: "mentions_only", SuppressEveryone: true, MobilePush: true})
	s.processServerNotifications(context.Background(), []string{"bob"},
		serverMessage{everyone: true}, pushTrigger{Kind: "message", ChannelID: "general", ServerID: "srv1"})
	if len(log.keys()) != 0 {
		t.Errorf("pushed %v, want nothing", log.keys())
	}
}

func TestDelivery_PrivateChannelAudience(t *testing.T) {
	s, _, cs, log := newDeliveryTest(t)
	cs.channels["secret"] = &models.Channel{ID: "secret", ServerID: "srv1", Name: "secret", IsPrivate: true}
	cs.audience["secret"] = []string{"alice", "bob"}
	s.handleChannelEvent(context.Background(), channelMsg("secret", "alice", func(m *v1.Message) {
		m.MentionedUserIds = []string{"carol"}
	}))
	for _, k := range log.keys() {
		if strings.HasPrefix(k, "carol/") {
			t.Fatalf("pushed a private channel to a non-member: %v", log.keys())
		}
	}
	if len(log.keys()) != 2 {
		t.Errorf("pushed %v, want bob's two devices", log.keys())
	}
}

func TestDelivery_DM(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name  string
		prefs []*models.NotificationPreference
		msg   func(*v1.Message)
		want  []string
	}{
		{name: "defaults notify", want: []string{"bob/ios", "bob/web"}},
		{
			name:  "mentions-only default still notifies (DMs count as mentions)",
			prefs: []*models.NotificationPreference{{UserID: "bob", ScopeType: "global", Level: "mentions_only", MobilePush: true}},
			want:  []string{"bob/ios", "bob/web"},
		},
		{
			name:  "nothing default silences DMs",
			prefs: []*models.NotificationPreference{{UserID: "bob", ScopeType: "global", Level: "nothing", MobilePush: true}},
		},
		{
			name:  "muted DM is silent",
			prefs: []*models.NotificationPreference{{UserID: "bob", ScopeType: "channel", ScopeID: "dm1", Muted: true, MobilePush: true}},
		},
		{
			name:  "muted DM with a direct mention notifies",
			prefs: []*models.NotificationPreference{{UserID: "bob", ScopeType: "channel", ScopeID: "dm1", Muted: true, MobilePush: true}},
			msg:   func(m *v1.Message) { m.MentionedUserIds = []string{"bob"} },
			want:  []string{"bob/ios", "bob/web"},
		},
		{
			name: "a server's settings never reach a DM",
			prefs: []*models.NotificationPreference{
				{UserID: "bob", ScopeType: "server", ScopeID: "srv1", Muted: true, MobilePush: false},
			},
			want: []string{"bob/ios", "bob/web"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, ps, _, log := newDeliveryTest(t)
			for _, p := range tc.prefs {
				setPref(ps, p)
			}
			s.handleChannelEvent(ctx, channelMsg("dm1", "alice", tc.msg))
			if got := log.keys(); strings.Join(got, ",") != strings.Join(tc.want, ",") {
				t.Errorf("pushed to %v, want %v", got, tc.want)
			}
		})
	}
}
