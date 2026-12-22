package profilevis

import (
	"context"
	"errors"
	"testing"

	"github.com/mezalabs/meza/internal/models"
)

type fakeLookups struct {
	blocked, friends, shared bool
	err                      error
}

func (f fakeLookups) IsBlockedEither(context.Context, string, string) (bool, error) {
	return f.blocked, f.err
}
func (f fakeLookups) AreFriends(context.Context, string, string) (bool, error) {
	return f.friends, nil
}
func (f fakeLookups) ShareAnyServer(context.Context, string, string) (bool, error) {
	return f.shared, nil
}

func TestCanSeeFull(t *testing.T) {
	cases := []struct {
		name    string
		privacy string
		l       fakeLookups
		want    bool
	}{
		{"everyone", "everyone", fakeLookups{}, true},
		{"unset means everyone", "", fakeLookups{}, true},
		{"nobody, even a friend", "nobody", fakeLookups{friends: true, shared: true}, false},
		{"friends: a friend", "friends", fakeLookups{friends: true}, true},
		{"friends: a co-member", "friends", fakeLookups{shared: true}, false},
		{"co-members: a co-member", "server_co_members", fakeLookups{shared: true}, true},
		{"co-members: a friend", "server_co_members", fakeLookups{friends: true}, true},
		{"co-members: a stranger", "server_co_members", fakeLookups{}, false},
		{"a block beats everyone", "everyone", fakeLookups{blocked: true}, false},
		{"a block beats friendship", "friends", fakeLookups{blocked: true, friends: true}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := CanSeeFull(context.Background(), tc.l, "caller", &models.User{ID: "target", ProfilePrivacy: tc.privacy})
			if err != nil || got != tc.want {
				t.Fatalf("CanSeeFull = %v, %v; want %v", got, err, tc.want)
			}
		})
	}
}

func TestCanSeeFullSelfAndErrors(t *testing.T) {
	ctx := context.Background()
	if ok, _ := CanSeeFull(ctx, fakeLookups{blocked: true}, "me", &models.User{ID: "me", ProfilePrivacy: "nobody"}); !ok {
		t.Fatal("you always see your own profile")
	}
	ok, err := CanSeeFull(ctx, fakeLookups{err: errors.New("down")}, "caller", &models.User{ID: "target"})
	if err == nil || ok {
		t.Fatalf("a failed lookup must hide the profile and say why; got %v, %v", ok, err)
	}
}
