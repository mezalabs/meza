package store

import (
	"context"
	"errors"
	"testing"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
)

// overrideTargets are a voice channel, a text channel and a category: every
// kind of target a user override can have.
func (f *voiceFixture) overrideTargets(t *testing.T) []*models.PermissionOverride {
	t.Helper()
	group := models.NewID()
	f.exec(t, `INSERT INTO channel_groups (id, server_id, name, position) VALUES ($1, $2, 'cat', 0)`, group, f.serverID)
	return []*models.PermissionOverride{{ChannelID: f.voiceID}, {ChannelID: f.channelID}, {ChannelGroupID: group}}
}

func (f *voiceFixture) setUserOverride(target *models.PermissionOverride, userID string, allow, deny int64) (*models.PermissionOverride, error) {
	return f.overrides.SetOverride(context.Background(), &models.PermissionOverride{
		ID: models.NewID(), ChannelID: target.ChannelID, ChannelGroupID: target.ChannelGroupID,
		UserID: userID, Allow: allow, Deny: deny,
	})
}

// allowingOverrides counts the user's overrides in the server that allow
// something, text chats included.
func (f *voiceFixture) allowingOverrides(t *testing.T, userID string) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM permission_overrides
		  WHERE user_id = $1 AND allow <> 0
		    AND (channel_id IN (SELECT id FROM channels WHERE server_id = $2)
		      OR channel_group_id IN (SELECT id FROM channel_groups WHERE server_id = $2))`,
		userID, f.serverID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// A user override allows something only for a member; for anyone else it
// keeps only what it denies, as leaving does, and is not written if that is
// nothing.
func TestSetOverride_UserMustBeMember(t *testing.T) {
	f := newVoiceFixture(t)
	outsider := f.addUser(t, "outsider")
	targets := f.overrideTargets(t)

	for _, target := range targets {
		got, err := f.setUserOverride(target, outsider, permissions.ViewChannel, permissions.SendMessages)
		if err != nil {
			t.Errorf("allow and deny for a non-member on %+v: %v", target, err)
		} else if got.Allow != 0 || got.Deny != permissions.SendMessages {
			t.Errorf("allow and deny for a non-member on %+v: stored allow %d deny %d, want only the deny", target, got.Allow, got.Deny)
		}
		// Allowing alone writes nothing, and leaves their deny as it was.
		if _, err := f.setUserOverride(target, outsider, permissions.ViewChannel, 0); !errors.Is(err, ErrNotFound) {
			t.Errorf("allow for a non-member on %+v: err = %v, want ErrNotFound", target, err)
		}
		if _, err := f.setUserOverride(target, f.alice, permissions.ViewChannel, 0); err != nil {
			t.Errorf("allow for a member on %+v: %v", target, err)
		}
		if _, err := f.overrides.SetOverride(context.Background(), &models.PermissionOverride{
			ID: models.NewID(), ChannelID: target.ChannelID, ChannelGroupID: target.ChannelGroupID,
			RoleID: f.serverID, Allow: permissions.ViewChannel,
		}); err != nil {
			t.Errorf("role override on %+v: %v", target, err)
		}
	}
	if n := f.allowingOverrides(t, outsider); n != 0 {
		t.Errorf("%d overrides allow the non-member something", n)
	}
	var denies int
	if err := f.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM permission_overrides WHERE user_id = $1 AND deny = $2`,
		outsider, permissions.SendMessages).Scan(&denies); err != nil {
		t.Fatal(err)
	}
	if denies != len(targets)+1 { // and the voice channel's text chat
		t.Errorf("%d deny overrides for the non-member, want %d", denies, len(targets)+1)
	}
	f.requireSameRows(t, "after overrides")
}
