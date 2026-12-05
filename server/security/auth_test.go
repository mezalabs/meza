//go:build integration

package security

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
)

// A previously usable device token must stop working on both services.
func TestRevokedDeviceTokenStillValid(t *testing.T) {
	suffix := uniqueSuffix(t)
	user := registerUser(t, suffix)
	ctx := context.Background()

	// 1. Verify the token works before revocation.
	authClient := newAuthClient()
	_, err := authClient.GetProfile(ctx, authedRequest(user.AccessToken, &v1.GetProfileRequest{
		UserId: user.UserID,
	}))
	if err != nil {
		t.Fatalf("GetProfile before revocation should succeed: %v", err)
	}

	// Use the same accessible chat resource before and after revocation.
	chat := newChatClient()
	serverID := mustCreateServer(t, user.AccessToken)
	getServer := func(token string) error {
		_, err := chat.GetServer(ctx, authedRequest(token, &v1.GetServerRequest{ServerId: serverID}))
		return err
	}
	if err := getServer(user.AccessToken); err != nil {
		t.Fatalf("GetServer before revocation: %v", err)
	}

	// 2. List devices to find the device ID.
	devicesResp, err := authClient.ListDevices(ctx, authedRequest(user.AccessToken, &v1.ListDevicesRequest{}))
	if err != nil {
		t.Fatalf("ListDevices: %v", err)
	}
	if len(devicesResp.Msg.Devices) != 1 || !devicesResp.Msg.Devices[0].IsCurrent {
		t.Fatal("expected the single registered device")
	}
	deviceID := devicesResp.Msg.Devices[0].Id

	// Sign in to the *same* account on a second device before revoking the
	// first. Account-wide invalidation is not a device-scoped decision.
	login := connect.NewRequest(&v1.LoginRequest{Identifier: user.Email, AuthKey: user.AuthKey})
	login.Header().Set("User-Agent", "Firefox/100.0 (security control)")
	other, err := authClient.Login(ctx, login)
	if err != nil {
		t.Fatalf("second device login: %v", err)
	}
	control := other.Msg.AccessToken
	if other.Msg.GetUser().GetId() != user.UserID || control == "" || control == user.AccessToken {
		t.Fatal("invalid same-account login control")
	}
	devices, err := authClient.ListDevices(ctx, authedRequest(control, &v1.ListDevicesRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	var distinct bool
	for _, device := range devices.Msg.Devices {
		if device.IsCurrent && device.Id != "" && device.Id != deviceID {
			distinct = true
		}
	}
	if len(devices.Msg.Devices) != 2 || !distinct {
		t.Fatal("second token does not identify a distinct current device")
	}

	// 3. Revoke the device.
	_, err = authClient.RevokeDevice(ctx, authedRequest(user.AccessToken, &v1.RevokeDeviceRequest{
		DeviceId: deviceID,
	}))
	if err != nil {
		t.Fatalf("RevokeDevice: %v", err)
	}

	// 4. Neither service should accept the same token after revocation.
	_, err = authClient.GetProfile(ctx, authedRequest(user.AccessToken, &v1.GetProfileRequest{
		UserId: user.UserID,
	}))
	requireRPCCode(t, "GetProfile after revocation", err, connect.CodeUnauthenticated)
	requireRPCCode(t, "GetServer after revocation", getServer(user.AccessToken), connect.CodeUnauthenticated)
	// A blocklist outage denies all devices. The other device must still work
	// on the same auth endpoint and the same chat resource after revocation.
	if _, err := authClient.GetProfile(ctx, authedRequest(control, &v1.GetProfileRequest{UserId: user.UserID})); err != nil {
		t.Fatalf("unrevoked GetProfile: %v", err)
	}
	if err := getServer(control); err != nil {
		t.Fatalf("unrevoked GetServer: %v", err)
	}
}

// A real Redis outage is a separate disruptive, manual check.
func TestAccountRecoveryFailsOpenWithoutRedis(t *testing.T) {
	t.Skip(`MANUAL on a disposable owned stack: verify the recovery rate limit while Redis is healthy. Stop only that stack's Redis, check RecoverAccount returns Unavailable rather than proceeding, then restore Redis.`)
}

// TestArgon2idParametersBelowOWASP is a regression test confirming the Argon2id
// time parameter meets OWASP recommendations.
//
// Severity: REGRESSION
// Finding: REMEDIATED — argonTime is now 3 (server/internal/auth/argon2.go:14),
// meeting the OWASP-recommended minimum. This test ensures the parameter does
// not regress below the required threshold.
//
// Original issue: The Argon2id configuration previously used time=2, which was
// below the OWASP-recommended minimum of time=3.
func TestArgon2idParametersBelowOWASP(t *testing.T) {
	// Hash a test password and inspect the parameters encoded in the hash.
	hash, err := auth.HashPassword("test-password-for-parameter-check")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}

	// Argon2id hash format: $argon2id$v=19$m=65536,t=2,p=4$<salt>$<hash>
	// Check that the time parameter (t) is at least 3.
	if !strings.Contains(hash, ",t=3,") && !strings.Contains(hash, ",t=4,") && !strings.Contains(hash, ",t=5,") {
		t.Errorf("FINDING: Argon2id time parameter below OWASP minimum (expected t>=3): %s", hash)
	} else {
		t.Log("Argon2id time parameter meets OWASP minimum")
	}
}
