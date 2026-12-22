package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"connectrpc.com/connect"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
	"github.com/nats-io/nats.go"
	"google.golang.org/protobuf/proto"
)

// pairSet answers "are a and b related?" for unordered pairs.
type pairSet map[[2]string]bool

func (p pairSet) has(a, b string) bool { return p[[2]string{a, b}] || p[[2]string{b, a}] }

type fakeFriends struct {
	store.FriendStorer
	pairs pairSet
}

func (f fakeFriends) AreFriends(_ context.Context, a, b string) (bool, error) {
	return f.pairs.has(a, b), nil
}

type fakeChat struct {
	store.ChatStorer
	pairs pairSet
}

func (f fakeChat) ShareAnyServer(_ context.Context, a, b string) (bool, error) {
	return f.pairs.has(a, b), nil
}

type fakeBlocks struct{ pairs pairSet }

func (f fakeBlocks) IsBlockedEither(_ context.Context, a, b string) (bool, error) {
	return f.pairs.has(a, b), nil
}

type visibilityWorld struct {
	client                    mezav1connect.AuthServiceClient
	store                     *mockAuthStore
	friends, servers, blocked pairSet
	nc                        *nats.Conn
}

func setupVisibility(t *testing.T) *visibilityWorld {
	t.Helper()
	w := &visibilityWorld{store: newMockAuthStore(), friends: pairSet{}, servers: pairSet{}, blocked: pairSet{}}
	svc := newAuthService(w.store, w.store.devices, testutil.TestHMACSecret, testutil.TestEd25519Keys)
	svc.friendStore = fakeFriends{pairs: w.friends}
	svc.chatStore = fakeChat{pairs: w.servers}
	svc.blockStore = fakeBlocks{pairs: w.blocked}
	w.nc = testutil.StartTestNATS(t)
	svc.nc = w.nc

	mux := http.NewServeMux()
	path, handler := mezav1connect.NewAuthServiceHandler(svc,
		connect.WithInterceptors(auth.NewOptionalConnectInterceptor(testutil.TestEd25519Keys.PublicKey)),
	)
	mux.Handle(path, handler)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	w.client = mezav1connect.NewAuthServiceClient(http.DefaultClient, srv.URL)
	return w
}

// addUser stores a user with a full profile and every setting set.
func (w *visibilityWorld) addUser(privacy string) *models.User {
	u := &models.User{
		ID:                   models.NewID(),
		Email:                models.NewID() + "@example.com",
		Username:             "u" + models.NewID()[:8],
		DisplayName:          "Someone",
		AvatarURL:            "/media/avatar",
		Bio:                  "about me",
		Pronouns:             "they/them",
		BannerURL:            "/media/banner",
		ThemeColorPrimary:    "112233",
		ThemeColorSecondary:  "445566",
		EmojiScale:           2,
		SimpleMode:           true,
		AudioPreferences:     models.AudioPreferences{NoiseSuppression: true, EchoCancellation: true},
		DMPrivacy:            "friends",
		FriendRequestPrivacy: "nobody",
		ProfilePrivacy:       privacy,
		Connections:          []models.UserConnection{{Platform: "github", URL: "https://github.com/x", Label: "x"}},
		CreatedAt:            time.Now().Add(-time.Hour),
	}
	w.store.mu.Lock()
	w.store.users[u.ID] = u
	w.store.mu.Unlock()
	return u
}

func (w *visibilityWorld) view(t *testing.T, callerID, targetID string) *v1.User {
	t.Helper()
	resp, err := w.client.GetProfile(context.Background(), testutil.AuthedRequest(t, callerID, &v1.GetProfileRequest{UserId: targetID}))
	if err != nil {
		t.Fatalf("GetProfile: %v", err)
	}
	return resp.Msg.User
}

func assertNoSettings(t *testing.T, u *v1.User) {
	t.Helper()
	if u.EmojiScale != 0 || u.SimpleMode || u.AudioPreferences != nil {
		t.Errorf("another user's settings leaked: emoji_scale=%v simple_mode=%v audio=%v", u.EmojiScale, u.SimpleMode, u.AudioPreferences)
	}
	if u.DmPrivacy != "" || u.FriendRequestPrivacy != "" || u.ProfilePrivacy != "" {
		t.Errorf("privacy settings leaked: %q %q %q", u.DmPrivacy, u.FriendRequestPrivacy, u.ProfilePrivacy)
	}
}

func assertFull(t *testing.T, u *v1.User) {
	t.Helper()
	assertNoSettings(t, u)
	if u.ProfileLimited {
		t.Error("profile_limited = true, want the full profile")
	}
	if u.Bio != "about me" || u.Pronouns != "they/them" || u.BannerUrl != "/media/banner" ||
		u.ThemeColorPrimary != "112233" || len(u.Connections) != 1 || u.CreatedAt == nil {
		t.Errorf("extended profile missing: %+v", u)
	}
}

func assertLimited(t *testing.T, u *v1.User) {
	t.Helper()
	assertNoSettings(t, u)
	if !u.ProfileLimited {
		t.Error("profile_limited = false, want true")
	}
	if u.Bio != "" || u.Pronouns != "" || u.BannerUrl != "" || u.ThemeColorPrimary != "" ||
		u.ThemeColorSecondary != "" || len(u.Connections) != 0 || u.CreatedAt != nil {
		t.Errorf("extended profile leaked: %+v", u)
	}
	if u.Username == "" || u.DisplayName == "" || u.AvatarUrl == "" {
		t.Errorf("identity missing from a limited profile: %+v", u)
	}
}

func TestGetProfileVisibility(t *testing.T) {
	w := setupVisibility(t)
	viewer := models.NewID()

	everyone := w.addUser("everyone")
	assertFull(t, w.view(t, viewer, everyone.ID))

	nobody := w.addUser("nobody")
	w.friends[[2]string{viewer, nobody.ID}] = true
	assertLimited(t, w.view(t, viewer, nobody.ID))

	friendsOnly := w.addUser("friends")
	assertLimited(t, w.view(t, viewer, friendsOnly.ID))
	w.friends[[2]string{viewer, friendsOnly.ID}] = true
	assertFull(t, w.view(t, viewer, friendsOnly.ID))

	coMembers := w.addUser("server_co_members")
	assertLimited(t, w.view(t, viewer, coMembers.ID))
	w.servers[[2]string{coMembers.ID, viewer}] = true
	assertFull(t, w.view(t, viewer, coMembers.ID))
}

// A block either way hides the extended profile, whatever its privacy says.
func TestGetProfileHiddenAcrossBlock(t *testing.T) {
	w := setupVisibility(t)
	viewer := models.NewID()

	blockedViewer := w.addUser("everyone")
	w.blocked[[2]string{blockedViewer.ID, viewer}] = true
	assertLimited(t, w.view(t, viewer, blockedViewer.ID))

	blockedByViewer := w.addUser("everyone")
	w.blocked[[2]string{viewer, blockedByViewer.ID}] = true
	assertLimited(t, w.view(t, viewer, blockedByViewer.ID))
}

// Your own profile keeps everything, settings included.
func TestGetProfileSelfKeepsSettings(t *testing.T) {
	w := setupVisibility(t)
	me := w.addUser("nobody")
	w.blocked[[2]string{me.ID, me.ID}] = true // never consulted for yourself

	u := w.view(t, me.ID, me.ID)
	if u.ProfileLimited || u.Bio != "about me" || u.EmojiScale != 2 || !u.SimpleMode ||
		u.ProfilePrivacy != "nobody" || u.DmPrivacy != "friends" || u.AudioPreferences == nil {
		t.Errorf("own profile incomplete: %+v", u)
	}
}

// The profile update broadcast goes to everyone in the user's servers alike,
// so a profile limited to friends or to nobody leaves its extended fields out.
func TestUpdateProfileBroadcastRespectsPrivacy(t *testing.T) {
	for _, tc := range []struct {
		privacy string
		limited bool
	}{
		{"everyone", false},
		{"server_co_members", false},
		{"friends", true},
		{"nobody", true},
	} {
		t.Run(tc.privacy, func(t *testing.T) {
			w := setupVisibility(t)
			u := w.addUser(tc.privacy)

			sub, err := w.nc.SubscribeSync(subjects.UserUpdate(u.ID))
			if err != nil {
				t.Fatalf("subscribe: %v", err)
			}
			bio := "new bio"
			if _, err := w.client.UpdateProfile(context.Background(), testutil.AuthedRequest(t, u.ID, &v1.UpdateProfileRequest{Bio: &bio})); err != nil {
				t.Fatalf("UpdateProfile: %v", err)
			}
			msg, err := sub.NextMsg(2 * time.Second)
			if err != nil {
				t.Fatalf("no broadcast: %v", err)
			}
			var event v1.Event
			if err := proto.Unmarshal(msg.Data, &event); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			pu := event.GetUserUpdate().GetUser()
			if pu.ProfileLimited != tc.limited {
				t.Errorf("profile_limited = %v, want %v", pu.ProfileLimited, tc.limited)
			}
			wantBio := bio
			if tc.limited {
				wantBio = ""
			}
			if pu.Bio != wantBio || (tc.limited && (pu.Pronouns != "" || pu.BannerUrl != "" || pu.ThemeColorPrimary != "")) {
				t.Errorf("broadcast = %+v", pu)
			}
			if pu.DisplayName != u.DisplayName || pu.AvatarUrl != u.AvatarURL {
				t.Errorf("identity missing: %+v", pu)
			}
		})
	}
}
