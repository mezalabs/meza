package main

import (
	"bytes"
	"context"
	"slices"
	"testing"
	"time"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/store"
)

func (o *outage) changePassword(oldKey, newKey string, salt byte) (*v1.ChangePasswordResponse, error) {
	req := connect.NewRequest(&v1.ChangePasswordRequest{
		OldAuthKey: []byte(oldKey), NewAuthKey: []byte(newKey), NewSalt: []byte{salt},
		NewEncryptedKeyBundle: []byte{2}, NewKeyBundleIv: []byte{2},
	})
	req.Header().Set("Authorization", "Bearer "+o.access)
	res, err := o.client.ChangePassword(context.Background(), req)
	if err != nil {
		return nil, err
	}
	return res.Msg, nil
}

// wantPassword checks which password is current.
func (o *outage) wantPassword(t *testing.T, want string) {
	t.Helper()
	ad, err := store.NewAuthStore(o.pool).GetAuthDataByUserID(context.Background(), o.userID)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := auth.VerifyPassword(ad.AuthKeyHash, want); err != nil || !ok {
		t.Errorf("%q is not the password (%v)", want, err)
	}
}

func (o *outage) wantSession(t *testing.T, device, access, refresh string) {
	t.Helper()
	if err := o.listDevices(access); err != nil {
		t.Errorf("%s: request: %v", device, err)
	}
	if _, err := o.rotate(refresh); err != nil {
		t.Errorf("%s: refresh: %v", device, err)
	}
}

func (o *outage) wantSignedOut(t *testing.T, device, access, refresh string) {
	t.Helper()
	wantCode(t, device+": request", o.listDevices(access), connect.CodeUnauthenticated)
	_, err := o.rotate(refresh)
	wantCode(t, device+": refresh", err, connect.CodeUnauthenticated)
}

func TestChangePasswordSignsOutOtherDevices(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "old password")
	var closed []string
	o.svc.blockRetrier.closeSockets = func(id string) { closed = append(closed, id) }
	laptopAccess, laptopRefresh := o.signIn(t, "laptop")
	// A session without a device row: its row was pruned, or it never had one.
	prunedAccess, prunedRefresh := o.signIn(t, "pruned")
	if _, err := o.pool.Exec(context.Background(), `DELETE FROM devices WHERE id = 'pruned'`); err != nil {
		t.Fatal(err)
	}

	res, err := o.changePassword("old password", "new password", 2)
	if err != nil {
		t.Fatal(err)
	}
	if !res.OtherDevicesSignedOut || res.SignOutDelayed {
		t.Errorf("response = %v, want the others signed out without delay", res)
	}
	o.wantPassword(t, "new password")
	o.wantSignedOut(t, "laptop", laptopAccess, laptopRefresh)
	o.wantSignedOut(t, "pruned", prunedAccess, prunedRefresh)
	o.wantSession(t, "own device", o.access, o.refresh)
	if slices.Sort(closed); !slices.Equal(closed, []string{"laptop", "pruned"}) {
		t.Errorf("closed the sockets of %v, want laptop and pruned", closed)
	}
}

// Apps save a new recovery phrase by "changing" the password to the same one.
func TestNewRecoveryPhraseKeepsDevices(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "password")
	access, refresh := o.signIn(t, "laptop")
	before, err := store.NewAuthStore(o.pool).GetAuthDataByUserID(context.Background(), o.userID)
	if err != nil {
		t.Fatal(err)
	}

	// With another salt the key couldn't be derived again: no more logins.
	_, err = o.changePassword("password", "password", 9)
	wantCode(t, "same key, other salt", err, connect.CodeInvalidArgument)

	res, err := o.changePassword("password", "password", 1)
	if err != nil {
		t.Fatal(err)
	}
	if res.OtherDevicesSignedOut || res.SignOutDelayed {
		t.Errorf("response = %v, want no device signed out", res)
	}
	after, err := store.NewAuthStore(o.pool).GetAuthDataByUserID(context.Background(), o.userID)
	if err != nil {
		t.Fatal(err)
	}
	// A new hash would refuse a login being checked against the old one.
	if after.AuthKeyHash != before.AuthKeyHash || !bytes.Equal(after.Salt, before.Salt) {
		t.Error("credentials changed")
	}
	if !bytes.Equal(after.EncryptedKeyBundle, []byte{2}) {
		t.Error("new bundle not saved")
	}
	o.wantSession(t, "laptop", access, refresh)
	o.wantSession(t, "own device", o.access, o.refresh)
}

func TestWrongPasswordSignsNobodyOut(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "password")
	access, refresh := o.signIn(t, "laptop")
	_, err := o.changePassword("wrong", "new password", 2)
	wantCode(t, "wrong password", err, connect.CodePermissionDenied)
	o.wantSession(t, "laptop", access, refresh)
}

// The sessions can't be ended, so the password stays too.
func TestFailedSignOutKeepsOldPassword(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "old password")
	access, refresh := o.signIn(t, "laptop")
	ctx := context.Background()
	if _, err := o.pool.Exec(ctx, `
		CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$;
		CREATE TRIGGER refuse BEFORE DELETE ON devices FOR EACH ROW EXECUTE FUNCTION refuse()`); err != nil {
		t.Fatal(err)
	}
	_, err := o.changePassword("old password", "new password", 2)
	wantCode(t, "change", err, connect.CodeInternal)
	o.wantPassword(t, "old password")
	o.wantSession(t, "laptop", access, refresh)
}

// Redis is down: the change is refused as a whole, as its own device can't be
// checked either.
func TestChangePasswordWithoutRedisChangesNothing(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "old password")
	access, refresh := o.signIn(t, "laptop")
	o.redis.Close()
	_, err := o.changePassword("old password", "new password", 2)
	wantCode(t, "change", err, connect.CodeUnavailable)
	if err := o.redis.Restart(); err != nil {
		t.Fatal(err)
	}
	o.wantPassword(t, "old password")
	o.wantSession(t, "laptop", access, refresh)
}

// Redis goes down once the request is let in: the password and the sessions
// have changed, the answer says the cut-off is late, and a retry catches up.
func TestChangePasswordWhileBlockFails(t *testing.T) {
	o := newOutage(t)
	o.setPassword(t, "old password")
	retrier := o.svc.blockRetrier
	redis := retrier.blocker
	failing := &fakeBlocker{fail: true}
	retrier.blocker = failing
	closed := 0
	retrier.closeSockets = func(string) { closed++ }
	access, refresh := o.signIn(t, "laptop")
	o.signIn(t, "tablet")

	res, err := o.changePassword("old password", "new password", 2)
	if err != nil {
		t.Fatal(err)
	}
	if !res.OtherDevicesSignedOut || !res.SignOutDelayed {
		t.Errorf("response = %v, want signed out, delayed", res)
	}
	if len(failing.calls) != 1 {
		t.Errorf("tried Redis %d times, want to stop at the first failure", len(failing.calls))
	}
	if closed != 2 {
		t.Errorf("closed the sockets of %d devices, want 2", closed)
	}
	o.wantPassword(t, "new password")
	_, err = o.rotate(refresh)
	wantCode(t, "refresh", err, connect.CodeUnauthenticated)

	retrier.blocker = redis
	retrier.now = func() time.Time { return time.Now().Add(deviceBlockRetryBaseBackoff) }
	if n, err := retrier.RunOnce(context.Background()); err != nil || n != 2 {
		t.Fatalf("retry settled %d, %v, want 2", n, err)
	}
	o.wantSignedOut(t, "laptop", access, refresh)
	if closed != 4 {
		t.Errorf("sockets closed %d times, want again after the retry", closed)
	}
	if err := o.listDevices(o.access); err != nil {
		t.Errorf("own device: %v", err)
	}
}
