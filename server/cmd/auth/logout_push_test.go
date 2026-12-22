package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5/pgxpool"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
	"google.golang.org/protobuf/proto"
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

// signIn creates a user with one signed-in device (a live refresh token).
func (e *pushTestEnv) signIn(t *testing.T) (userID, deviceID string) {
	t.Helper()
	ctx := context.Background()
	userID, deviceID = models.NewID(), models.NewID()
	if _, err := e.pool.Exec(ctx, `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`,
		userID, userID+"@example.test", "u"+strings.ToLower(userID)); err != nil {
		t.Fatal(err)
	}
	if err := store.NewAuthStore(e.pool).StoreRefreshToken(ctx, models.NewID(), userID, deviceID, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	return userID, deviceID
}

func (e *pushTestEnv) register(t *testing.T, userID, deviceID string, req *v1.RegisterDeviceRequest) error {
	t.Helper()
	_, err := e.client.RegisterDevice(context.Background(), testutil.AuthedDeviceRequest(t, userID, deviceID, req))
	return err
}

func (e *pushTestEnv) pushDevices(t *testing.T, userID string) []*models.Device {
	t.Helper()
	push, err := e.devices.GetPushEnabledDevicesForUsers(context.Background(), []string{userID})
	if err != nil {
		t.Fatal(err)
	}
	return push[userID]
}

var fcmRegistration = &v1.RegisterDeviceRequest{Platform: "android", PushToken: proto.String("fcm-token")}

// After Logout the signed-out device must stop getting the account's pushes
// (DM sender names, "#channel · Server"): nobody is signed in to it.
func TestLogout_StopsDevicePush(t *testing.T) {
	e := newPushTestEnv(t)
	ctx := context.Background()
	userID, deviceID := e.signIn(t)
	if err := e.register(t, userID, deviceID, fcmRegistration); err != nil {
		t.Fatalf("RegisterDevice: %v", err)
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

	// A registration that was in flight during Logout (its access token was
	// checked before the device was blocked) must not bring the row back.
	if err := e.register(t, userID, deviceID, fcmRegistration); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("RegisterDevice after logout: got %v, want Unauthenticated", err)
	}
	if n := len(e.pushDevices(t, userID)); n != 0 {
		t.Fatalf("RegisterDevice after logout re-enabled push on %d device(s)", n)
	}
}

// A push token or web-push endpoint belongs to one install. When another
// account registers it (B signs in on the phone A used), A's device row must
// give it up, or A's pushes land on B's phone.
func TestRegisterDevice_TakesPushTokenFromOtherAccounts(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name string
		req  *v1.RegisterDeviceRequest
	}{
		{"fcm token", fcmRegistration},
		{"web push endpoint", &v1.RegisterDeviceRequest{Platform: "web",
			PushEndpoint: proto.String("https://push.example.test/shared"), PushP256Dh: proto.String("p256dh"), PushAuth: proto.String("auth")}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newPushTestEnv(t)
			userA, deviceA := e.signIn(t)
			userB, deviceB := e.signIn(t)

			if err := e.register(t, userA, deviceA, tc.req); err != nil {
				t.Fatalf("RegisterDevice A: %v", err)
			}
			if n := len(e.pushDevices(t, userA)); n != 1 {
				t.Fatalf("A has %d push devices after registering, want 1", n)
			}
			if err := e.register(t, userB, deviceB, tc.req); err != nil {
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
			if err := e.register(t, userB, deviceB, tc.req); err != nil {
				t.Fatalf("RegisterDevice B again: %v", err)
			}
			if n := len(e.pushDevices(t, userB)); n != 1 {
				t.Fatalf("B has %d push devices after re-registering, want 1", n)
			}
		})
	}
}

// Web-push endpoints up to the cap register and are released like short
// ones (the index is a hash, so it takes any length); longer ones are
// refused.
func TestRegisterDevice_PushEndpointLength(t *testing.T) {
	e := newPushTestEnv(t)
	userA, deviceA := e.signIn(t)
	userB, deviceB := e.signIn(t)
	endpoint := func(n int) *v1.RegisterDeviceRequest {
		url := "https://push.example.test/"
		return &v1.RegisterDeviceRequest{Platform: "web",
			PushEndpoint: proto.String(url + strings.Repeat("x", n-len(url))),
			PushP256Dh:   proto.String("p256dh"), PushAuth: proto.String("auth")}
	}

	long := endpoint(maxPushEndpointLen)
	if err := e.register(t, userA, deviceA, long); err != nil {
		t.Fatalf("RegisterDevice with a %d-byte endpoint: %v", maxPushEndpointLen, err)
	}
	if err := e.register(t, userB, deviceB, long); err != nil {
		t.Fatalf("RegisterDevice B: %v", err)
	}
	if n := len(e.pushDevices(t, userA)); n != 0 {
		t.Fatalf("A still has %d push device(s) on the endpoint B registered", n)
	}

	err := e.register(t, userA, deviceA, endpoint(maxPushEndpointLen+1))
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("RegisterDevice with a too-long endpoint: got %v, want InvalidArgument", err)
	}
	tooLongToken := &v1.RegisterDeviceRequest{Platform: "android", PushToken: proto.String(strings.Repeat("t", maxPushTokenLen+1))}
	if err := e.register(t, userA, deviceA, tooLongToken); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("RegisterDevice with a too-long token: got %v, want InvalidArgument", err)
	}
}

// The push service reporting an old token dead must not clear the token
// the device registered since.
func TestDisablePush_OnlyForTheFailedAddress(t *testing.T) {
	e := newPushTestEnv(t)
	ctx := context.Background()
	userID, deviceID := e.signIn(t)
	if err := e.register(t, userID, deviceID, &v1.RegisterDeviceRequest{Platform: "android", PushToken: proto.String("old-token")}); err != nil {
		t.Fatal(err)
	}
	if err := e.register(t, userID, deviceID, &v1.RegisterDeviceRequest{Platform: "android", PushToken: proto.String("new-token")}); err != nil {
		t.Fatal(err)
	}

	if err := e.devices.DisablePush(ctx, userID, deviceID, "old-token"); err != nil {
		t.Fatal(err)
	}
	push := e.pushDevices(t, userID)
	if len(push) != 1 || push[0].PushToken != "new-token" {
		t.Fatalf("a late failure for the old token disabled the new one: %+v", push)
	}

	if err := e.devices.DisablePush(ctx, userID, deviceID, "new-token"); err != nil {
		t.Fatal(err)
	}
	if n := len(e.pushDevices(t, userID)); n != 0 {
		t.Fatalf("after the current token failed, %d device(s) still push-enabled", n)
	}
}
