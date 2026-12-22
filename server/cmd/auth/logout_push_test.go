package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5/pgxpool"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

type pushTestEnv struct {
	pool    *pgxpool.Pool
	devices *store.DeviceStore
	client  mezav1connect.AuthServiceClient
}

func newPushTestEnv(t *testing.T) *pushTestEnv {
	t.Helper()
	pool := testutil.NewPostgres(t)
	devices := store.NewDeviceStore(pool)
	svc := newAuthService(store.NewAuthStore(pool), devices, testutil.TestHMACSecret, testutil.TestEd25519Keys)
	svc.blockRetrier = newTestRetrier(&fakeBlocker{}, newFakeRetryStore(), newClock())
	mux := http.NewServeMux()
	path, h := mezav1connect.NewAuthServiceHandler(svc,
		connect.WithInterceptors(auth.NewOptionalConnectInterceptor(testutil.TestEd25519Keys.PublicKey)))
	mux.Handle(path, h)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &pushTestEnv{pool: pool, devices: devices, client: mezav1connect.NewAuthServiceClient(http.DefaultClient, srv.URL)}
}

func (e *pushTestEnv) newUser(t *testing.T) string {
	t.Helper()
	userID := models.NewID()
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`,
		userID, userID+"@example.test", "u"+strings.ToLower(userID)); err != nil {
		t.Fatal(err)
	}
	return userID
}

func (e *pushTestEnv) pushDevices(t *testing.T, userID string) []*models.Device {
	t.Helper()
	push, err := e.devices.GetPushEnabledDevicesForUsers(context.Background(), []string{userID})
	if err != nil {
		t.Fatal(err)
	}
	return push[userID]
}

// After Logout the signed-out device must stop getting the account's pushes
// (DM sender names, "#channel · Server"): nobody is signed in to it.
func TestLogout_StopsDevicePush(t *testing.T) {
	e := newPushTestEnv(t)
	ctx := context.Background()
	userID, deviceID := e.newUser(t), models.NewID()
	if err := e.devices.UpsertDevice(ctx, &models.Device{
		ID: deviceID, UserID: userID, DeviceName: "phone", Platform: "android",
		PushToken: "fcm-token", PushEnabled: true,
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := e.client.Logout(ctx, testutil.AuthedDeviceRequest(t, userID, deviceID, &v1.LogoutRequest{})); err != nil {
		t.Fatalf("Logout: %v", err)
	}

	if n := len(e.pushDevices(t, userID)); n != 0 {
		t.Fatalf("after logout %d device(s) still push-enabled", n)
	}
	// The device row goes too, so the signed-out device isn't listed as a
	// session either.
	devices, err := e.devices.GetUserDevices(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 0 {
		t.Fatalf("after logout the account still has %d device(s)", len(devices))
	}
}

// A push token or web-push endpoint belongs to one install. When another
// account registers it (B signs in on the phone A used), A's device row must
// give it up, or A's pushes land on B's phone.
func TestRegisterDevice_TakesPushTokenFromOtherAccounts(t *testing.T) {
	ctx := context.Background()
	str := func(s string) *string { return &s }
	cases := []struct {
		name string
		req  *v1.RegisterDeviceRequest
	}{
		{"fcm token", &v1.RegisterDeviceRequest{Platform: "android", PushToken: str("shared-fcm-token")}},
		{"web push endpoint", &v1.RegisterDeviceRequest{Platform: "web",
			PushEndpoint: str("https://push.example.test/shared"), PushP256Dh: str("p256dh"), PushAuth: str("auth")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newPushTestEnv(t)
			userA, deviceA := e.newUser(t), models.NewID()
			userB, deviceB := e.newUser(t), models.NewID()

			if _, err := e.client.RegisterDevice(ctx, testutil.AuthedDeviceRequest(t, userA, deviceA, tc.req)); err != nil {
				t.Fatalf("RegisterDevice A: %v", err)
			}
			if n := len(e.pushDevices(t, userA)); n != 1 {
				t.Fatalf("A has %d push devices after registering, want 1", n)
			}
			if _, err := e.client.RegisterDevice(ctx, testutil.AuthedDeviceRequest(t, userB, deviceB, tc.req)); err != nil {
				t.Fatalf("RegisterDevice B: %v", err)
			}

			if n := len(e.pushDevices(t, userA)); n != 0 {
				t.Fatalf("A still has %d push device(s) using the token B registered; A's pushes reach B's device", n)
			}
			if n := len(e.pushDevices(t, userB)); n != 1 {
				t.Fatalf("B has %d push devices, want 1", n)
			}
			a, err := e.devices.GetDevice(ctx, userA, deviceA)
			if err != nil {
				t.Fatal(err)
			}
			if a.PushToken != "" || a.PushEndpoint != "" {
				t.Fatalf("A's device still holds the push address: token=%q endpoint=%q", a.PushToken, a.PushEndpoint)
			}

			// Re-registering the same device keeps its own token.
			if _, err := e.client.RegisterDevice(ctx, testutil.AuthedDeviceRequest(t, userB, deviceB, tc.req)); err != nil {
				t.Fatalf("RegisterDevice B again: %v", err)
			}
			if n := len(e.pushDevices(t, userB)); n != 1 {
				t.Fatalf("B has %d push devices after re-registering, want 1", n)
			}
		})
	}
}
