// Package profilevis decides who sees a user's extended profile: bio,
// pronouns, banner, theme colours, connections and when they joined. Name,
// username and avatar are always visible. GetProfile (auth) and the
// ListMembers sidecar (chat) both ask here, so the rule lives in one place.
package profilevis

import (
	"context"
	"fmt"

	"github.com/mezalabs/meza/internal/models"
)

// Lookups answers the questions the rule asks about caller and target.
type Lookups interface {
	IsBlockedEither(ctx context.Context, userA, userB string) (bool, error)
	AreFriends(ctx context.Context, userA, userB string) (bool, error)
	ShareAnyServer(ctx context.Context, userA, userB string) (bool, error)
}

// CanSeeFull reports whether callerID may see target's extended profile. A
// block either way hides it, then target's profile_privacy decides. A failed
// lookup is an error; callers must treat it as hidden.
func CanSeeFull(ctx context.Context, l Lookups, callerID string, target *models.User) (bool, error) {
	if callerID == target.ID {
		return true, nil
	}
	blocked, err := l.IsBlockedEither(ctx, callerID, target.ID)
	if err != nil {
		return false, fmt.Errorf("checking blocks: %w", err)
	}
	if blocked {
		return false, nil
	}
	switch target.ProfilePrivacy {
	case "nobody":
		return false, nil
	case "friends":
		return areFriends(ctx, l, callerID, target.ID)
	case "server_co_members":
		shared, err := l.ShareAnyServer(ctx, callerID, target.ID)
		if err != nil {
			return false, fmt.Errorf("checking shared servers: %w", err)
		}
		if shared {
			return true, nil
		}
		return areFriends(ctx, l, callerID, target.ID)
	}
	return true, nil
}

func areFriends(ctx context.Context, l Lookups, callerID, targetID string) (bool, error) {
	ok, err := l.AreFriends(ctx, callerID, targetID)
	if err != nil {
		return false, fmt.Errorf("checking friendship: %w", err)
	}
	return ok, nil
}

// Stores adapts the three stores to Lookups.
type Stores struct {
	Blocks interface {
		IsBlockedEither(ctx context.Context, userA, userB string) (bool, error)
	}
	Friends interface {
		AreFriends(ctx context.Context, userA, userB string) (bool, error)
	}
	Servers interface {
		ShareAnyServer(ctx context.Context, userA, userB string) (bool, error)
	}
}

func (s Stores) IsBlockedEither(ctx context.Context, a, b string) (bool, error) {
	return s.Blocks.IsBlockedEither(ctx, a, b)
}

func (s Stores) AreFriends(ctx context.Context, a, b string) (bool, error) {
	return s.Friends.AreFriends(ctx, a, b)
}

func (s Stores) ShareAnyServer(ctx context.Context, a, b string) (bool, error) {
	return s.Servers.ShareAnyServer(ctx, a, b)
}
