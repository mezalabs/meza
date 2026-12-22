package main

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/permissions"
)

// managementCalls manage a channel in a category, where "member" has been
// added and @everyone has an override.
var managementCalls = map[string]func(w *accessWorld, ctx context.Context, channelID, categoryID string) error{
	"AddChannelMember(self)": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		self, _ := auth.UserIDFromContext(ctx)
		_, err := w.svc.AddChannelMember(ctx, connect.NewRequest(&v1.AddChannelMemberRequest{ChannelId: ch, UserId: self}))
		return err
	},
	"AddChannelMember(someone else)": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		_, err := w.svc.AddChannelMember(ctx, connect.NewRequest(&v1.AddChannelMemberRequest{ChannelId: ch, UserId: w.users["timed out"]}))
		return err
	},
	"RemoveChannelMember(someone else)": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		_, err := w.svc.RemoveChannelMember(ctx, connect.NewRequest(&v1.RemoveChannelMemberRequest{ChannelId: ch, UserId: w.users["member"]}))
		return err
	},
	"UpdateChannel": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		name := "renamed-" + strings.ToLower(ch[len(ch)-8:])
		_, err := w.svc.UpdateChannel(ctx, connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: ch, Name: &name}))
		return err
	},
	"DeleteChannel": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		_, err := w.svc.DeleteChannel(ctx, connect.NewRequest(&v1.DeleteChannelRequest{ChannelId: ch}))
		return err
	},
	"MoveChannel": func(w *accessWorld, ctx context.Context, ch, category string) error {
		_, err := w.svc.MoveChannel(ctx, connect.NewRequest(&v1.MoveChannelRequest{ChannelId: ch, ChannelGroupId: category}))
		return err
	},
	"SetPermissionOverride": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		_, err := w.svc.SetPermissionOverride(ctx, connect.NewRequest(&v1.SetPermissionOverrideRequest{TargetId: ch, RoleId: w.serverID, Allow: permissions.SendMessages}))
		return err
	},
	"DeletePermissionOverride": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		_, err := w.svc.DeletePermissionOverride(ctx, connect.NewRequest(&v1.DeletePermissionOverrideRequest{TargetId: ch, RoleId: w.serverID}))
		return err
	},
	"SyncChannelPermissions": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		_, err := w.svc.SyncChannelPermissions(ctx, connect.NewRequest(&v1.SyncChannelPermissionsRequest{ChannelId: ch}))
		return err
	},
	// In a channel you can't see you may do nothing, whatever overrides it has.
	"GetEffectivePermissions": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		resp, err := w.svc.GetEffectivePermissions(ctx, connect.NewRequest(&v1.GetEffectivePermissionsRequest{ServerId: w.serverID, ChannelId: ch, IncludeSources: true}))
		if err == nil && resp.Msg.Permissions == 0 && len(resp.Msg.Sources) == 0 {
			return errNothing
		}
		return err
	},
	"GetEffectivePermissions(someone else's)": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		_, err := w.svc.GetEffectivePermissions(ctx, connect.NewRequest(&v1.GetEffectivePermissionsRequest{ServerId: w.serverID, ChannelId: ch, UserId: w.users["member"], IncludeSources: true}))
		return err
	},
}

// errNothing is what GetEffectivePermissions answers with no permissions.
var errNothing = errors.New("ok, but nothing")

// Server-level Manage Channels and Manage Roles don't let someone manage a
// private channel they can't see: only its members, the owner and
// administrators can see it (docs/ENCRYPTION.md). Adding themselves would get
// them its history and, from the members' clients, its key.
func TestManagePrivateChannel(t *testing.T) {
	w := newAccessWorld(t)
	w.grant("other", w.role("manager", permissions.ManageChannels|permissions.ManageRoles|permissions.SendMessages))
	const denied = `permission_denied "no access to this channel"`
	want := func(call, caller string, added bool) string {
		switch {
		case caller == "other" && !added && call == "GetEffectivePermissions":
			return errNothing.Error()
		case caller == "other" && !added:
			return denied
		}
		return "ok"
	}

	n := 0
	for _, call := range slices.Sorted(maps.Keys(managementCalls)) {
		for _, tc := range []struct {
			caller string
			added  bool
		}{{"other", false}, {"other", true}, {"admin", false}, {"owner", false}} {
			n++
			category := w.category(fmt.Sprint("category-", n))
			channel, _ := w.channel(fmt.Sprint("private-", n), v1.ChannelType_CHANNEL_TYPE_TEXT, true, category)
			w.join(channel, "member")
			w.overrideRole(channel, w.serverID, permissions.AddReactions, 0)
			if tc.added {
				w.join(channel, tc.caller)
			}
			got := outcome(managementCalls[call](w, w.as(tc.caller), channel, category))
			if want := want(call, tc.caller, tc.added); got != want {
				t.Errorf("%s as %s (added: %t) = %s, want %s", call, tc.caller, tc.added, got, want)
			}
		}
	}
}

// Someone refused adding themselves to a private channel still can't read it.
func TestAddSelfToPrivateChannel(t *testing.T) {
	w := newAccessWorld(t)
	w.grant("other", w.role("manager", permissions.ManageChannels))
	private := w.text("private", true)
	w.post(private, "owner")

	_, err := w.svc.AddChannelMember(w.as("other"), connect.NewRequest(&v1.AddChannelMemberRequest{ChannelId: private, UserId: w.users["other"]}))
	if got, want := outcome(err), `permission_denied "no access to this channel"`; got != want {
		t.Errorf("AddChannelMember = %s, want %s", got, want)
	}
	_, err = w.svc.GetMessages(w.as("other"), connect.NewRequest(&v1.GetMessagesRequest{ChannelId: private}))
	if got, want := outcome(err), `permission_denied "no access to this channel"`; got != want {
		t.Errorf("GetMessages afterwards = %s, want %s", got, want)
	}
}

// Moving a channel renumbers the others, but answers with only those the
// caller can see.
func TestMoveChannelAnswersWithVisibleChannels(t *testing.T) {
	w := newAccessWorld(t)
	first := w.text("first", false)
	private := w.text("private", true)
	last := w.text("last", false)
	w.grant("other", w.role("manager", permissions.ManageChannels))

	for caller, want := range map[string][]string{
		"other": {first, last},
		"admin": {first, private, last},
	} {
		// Moving the first channel to the end moves every channel.
		resp, err := w.svc.MoveChannel(w.as(caller), connect.NewRequest(&v1.MoveChannelRequest{ChannelId: first}))
		if err != nil {
			t.Fatalf("MoveChannel as %s: %v", caller, err)
		}
		var got []string
		for _, c := range resp.Msg.Channels {
			got = append(got, c.Id)
		}
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Errorf("MoveChannel as %s answered with %v, want %v", caller, got, want)
		}
		// Back to the start for the next caller.
		_, err = w.svc.MoveChannel(w.as("owner"), connect.NewRequest(&v1.MoveChannelRequest{ChannelId: first, BeforeChannelId: &private}))
		w.must("MoveChannel back", err)
	}
}
