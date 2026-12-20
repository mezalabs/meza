package main

import (
	"context"

	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
)

// newTestChatService is newChatService with ChannelAccess filled in when the
// test leaves it out: the real one on Postgres, or one over the test's mocks.
func newTestChatService(cfg chatServiceConfig) *chatService {
	if cfg.ChannelAccess == nil {
		if cfg.Pool != nil {
			cfg.ChannelAccess = store.NewChannelPermissionStore(cfg.Pool)
		} else {
			cfg.ChannelAccess = &fakeChannelAccess{chat: cfg.ChatStore, roles: cfg.RoleStore, overrides: cfg.PermissionOverrideStore}
		}
	}
	return newChatService(cfg)
}

// fakeChannelAccess answers from mock stores. The real rule is tested on
// Postgres, in channel_access_test.go and the store package.
type fakeChannelAccess struct {
	chat      store.ChatStorer
	roles     store.RoleStorer
	overrides store.PermissionOverrideStorer
}

// channelOverrider is a mock override store with overrides on a channel.
type channelOverrider interface {
	GetAllOverridesForChannel(ctx context.Context, channelID string, roleIDs []string, userID string) (*store.ChannelOverrides, error)
}

func (f *fakeChannelAccess) GetChannelView(ctx context.Context, channelID, userID string) (*store.ChannelView, error) {
	ch, isMember, err := f.chat.GetChannelAndCheckMembership(ctx, channelID, userID)
	if err != nil {
		return nil, store.ErrNotFound
	}
	v := &store.ChannelView{Channel: ch, Member: isMember}
	if ch.ServerID == "" || !isMember {
		return v, nil
	}
	srv, err := f.chat.GetServer(ctx, ch.ServerID)
	if err != nil {
		return nil, err
	}
	v.RulesRequired = srv.RulesRequired
	if !ch.IsPrivate {
		return v, nil
	}
	added, err := f.chat.IsChannelMember(ctx, channelID, userID)
	if err != nil {
		return nil, err
	}
	input, err := f.PermissionInput(ctx, userID, ch.ServerID, "")
	if err != nil {
		return nil, err
	}
	held := input.EveryonePerms
	for _, p := range input.RolePerms {
		held |= p
	}
	v.PrivateAccess = added || input.IsOwner || permissions.Has(held, permissions.Administrator)
	return v, nil
}

func (f *fakeChannelAccess) PermissionInput(ctx context.Context, userID, serverID, channelID string) (*store.PermissionInput, error) {
	srv, err := f.chat.GetServer(ctx, serverID)
	if err != nil {
		return nil, err
	}
	everyone, err := f.roles.GetRole(ctx, serverID)
	if err != nil {
		return nil, err
	}
	member, err := f.chat.GetMember(ctx, userID, serverID)
	if err != nil {
		return nil, err
	}
	input := &store.PermissionInput{}
	input.IsOwner = srv.OwnerID == userID
	input.EveryoneName, input.EveryonePerms = "@everyone", everyone.Permissions
	if member.TimedOutUntil != nil {
		input.TimedOutUntil = member.TimedOutUntil.Unix()
	}
	roles, err := f.roles.GetRolesByIDs(ctx, member.RoleIDs, serverID)
	if err != nil {
		return nil, err
	}
	for _, r := range roles {
		input.RoleIDs = append(input.RoleIDs, r.ID)
		input.RoleNames = append(input.RoleNames, r.Name)
		input.RolePerms = append(input.RolePerms, r.Permissions)
	}
	if channelID == "" {
		return input, nil
	}
	if o, ok := f.overrides.(channelOverrider); ok {
		on, err := o.GetAllOverridesForChannel(ctx, channelID, append([]string{serverID}, member.RoleIDs...), userID)
		if err != nil {
			return nil, err
		}
		input.GroupRoleOverrides, input.ChannelRoleOverrides = on.GroupRoleOverrides, on.ChannelRoleOverrides
		input.GroupUserOverride, input.ChannelUserOverride = on.GroupUserOverride, on.ChannelUserOverride
	}
	ch, err := f.chat.GetChannel(ctx, channelID)
	if err != nil {
		return nil, err
	}
	if ch.IsPrivate {
		added, err := f.chat.IsChannelMember(ctx, channelID, userID)
		if err != nil {
			return nil, err
		}
		if added {
			input.ChannelRoleOverrides = append(input.ChannelRoleOverrides, permissions.Override{Allow: permissions.ViewChannel})
		}
	}
	return input, nil
}
