package main

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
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
	"GetEffectivePermissions(someone else's)": func(w *accessWorld, ctx context.Context, ch, _ string) error {
		_, err := w.svc.GetEffectivePermissions(ctx, connect.NewRequest(&v1.GetEffectivePermissionsRequest{ServerId: w.serverID, ChannelId: ch, UserId: w.users["member"], IncludeSources: true}))
		return err
	},
}

// Server-level Manage Channels and Manage Roles don't let someone manage a
// private channel they can't see: only its members, the owner and
// administrators can see it (docs/ENCRYPTION.md). Adding themselves would get
// them its history and, from the members' clients, its key.
func TestManagePrivateChannel(t *testing.T) {
	w := newAccessWorld(t)
	w.grant("other", w.role("manager", permissions.ManageChannels|permissions.ManageRoles|permissions.SendMessages))
	const denied = `permission_denied "no access to this channel"`
	want := func(caller string, added bool) string {
		if caller == "other" && !added {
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
			if want := want(tc.caller, tc.added); got != want {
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

// Overrides of a category hidden from the caller are as out of reach as those
// of a channel they can't see.
func TestOverridesOfHiddenCategory(t *testing.T) {
	w := newAccessWorld(t)
	hidden := w.category("hidden")
	w.overrideRole(hidden, w.serverID, 0, permissions.ViewChannel)
	calls := map[string]func(ctx context.Context) error{
		"ListPermissionOverrides": func(ctx context.Context) error {
			_, err := w.svc.ListPermissionOverrides(ctx, connect.NewRequest(&v1.ListPermissionOverridesRequest{TargetId: hidden}))
			return err
		},
		"SetPermissionOverride": func(ctx context.Context) error {
			_, err := w.svc.SetPermissionOverride(ctx, connect.NewRequest(&v1.SetPermissionOverrideRequest{TargetId: hidden, RoleId: w.serverID, Deny: permissions.ViewChannel}))
			return err
		},
		"DeletePermissionOverride": func(ctx context.Context) error {
			_, err := w.svc.DeletePermissionOverride(ctx, connect.NewRequest(&v1.DeletePermissionOverrideRequest{TargetId: hidden, RoleId: w.serverID}))
			return err
		},
	}
	for _, call := range []string{"ListPermissionOverrides", "SetPermissionOverride", "DeletePermissionOverride"} {
		// The administrator last: deleting the override shows the category.
		for _, tc := range []struct{ caller, want string }{
			{"moderator", `permission_denied "no access to this category"`},
			{"admin", "ok"},
		} {
			if got := outcome(calls[call](w.as(tc.caller))); got != tc.want {
				t.Errorf("%s as %s = %s, want %s", call, tc.caller, got, tc.want)
			}
		}
	}
}

// A channel can't be put in a category, or next to a channel, the caller can't
// see, nor a category they can't see be renamed or deleted, nor a channel they
// can't see be picked for system messages.
func TestPlaceInHiddenCategoryOrChannel(t *testing.T) {
	w := newAccessWorld(t)
	w.grant("other", w.role("manager", permissions.ManageChannels|permissions.ManageRoles|permissions.ManageServer))
	hidden := w.category("hidden")
	w.overrideRole(hidden, w.serverID, 0, permissions.ViewChannel)
	public, private := w.text("public", false), w.text("private", true)
	name := "renamed"
	noCategory := `permission_denied "no access to this category"`
	noChannel := `permission_denied "no access to this channel"`
	// DeleteChannelGroup last: it takes the category away.
	for _, tc := range []struct {
		name, denied string
		call         func(ctx context.Context) error
	}{
		{"CreateChannel(in hidden category)", noCategory, func(ctx context.Context) error {
			_, err := w.svc.CreateChannel(ctx, connect.NewRequest(&v1.CreateChannelRequest{ServerId: w.serverID, Name: "new-" + strings.ToLower(models.NewID()[20:]), Type: v1.ChannelType_CHANNEL_TYPE_TEXT, ChannelGroupId: &hidden}))
			return err
		}},
		{"MoveChannel(into hidden category)", noCategory, func(ctx context.Context) error {
			_, err := w.svc.MoveChannel(ctx, connect.NewRequest(&v1.MoveChannelRequest{ChannelId: public, ChannelGroupId: hidden}))
			return err
		}},
		{"MoveChannel(before hidden channel)", noChannel, func(ctx context.Context) error {
			_, err := w.svc.MoveChannel(ctx, connect.NewRequest(&v1.MoveChannelRequest{ChannelId: public, BeforeChannelId: &private}))
			return err
		}},
		{"UpdateChannel(into hidden category)", noCategory, func(ctx context.Context) error {
			_, err := w.svc.UpdateChannel(ctx, connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: public, ChannelGroupId: &hidden}))
			return err
		}},
		{"UpdateChannelGroup", noCategory, func(ctx context.Context) error {
			_, err := w.svc.UpdateChannelGroup(ctx, connect.NewRequest(&v1.UpdateChannelGroupRequest{ChannelGroupId: hidden, Name: &name}))
			return err
		}},
		{"UpdateSystemMessageConfig(hidden welcome channel)", `invalid_argument "channel ` + private + ` not found"`, func(ctx context.Context) error {
			_, err := w.svc.UpdateSystemMessageConfig(ctx, connect.NewRequest(&v1.UpdateSystemMessageConfigRequest{ServerId: w.serverID, WelcomeChannelId: &private}))
			return err
		}},
		{"DeleteChannelGroup", noCategory, func(ctx context.Context) error {
			_, err := w.svc.DeleteChannelGroup(ctx, connect.NewRequest(&v1.DeleteChannelGroupRequest{ChannelGroupId: hidden}))
			return err
		}},
	} {
		if got := outcome(tc.call(w.as("other"))); got != tc.denied {
			t.Errorf("%s as other = %s, want %s", tc.name, got, tc.denied)
		}
		if got := outcome(tc.call(w.as("admin"))); got != "ok" {
			t.Errorf("%s as admin = %s, want ok", tc.name, got)
		}
	}
}

// Making a channel private keeps whoever did it in it, as creating a private
// channel does.
func TestMakeChannelPrivateKeepsCaller(t *testing.T) {
	w := newAccessWorld(t)
	w.grant("other", w.role("manager", permissions.ManageChannels))
	ch := w.text("soon-private", false)
	private := true
	_, err := w.svc.UpdateChannel(w.as("other"), connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: ch, IsPrivate: &private}))
	w.must("UpdateChannel", err)
	if _, err := w.svc.openChannel(context.Background(), w.users["other"], ch, 0); err != nil {
		t.Errorf("after making it private, the manager can't see it: %v", err)
	}
	if _, err := w.svc.openChannel(context.Background(), w.users["member"], ch, 0); err == nil {
		t.Error("after making it private, a member who wasn't added still sees it")
	}
}

// Nobody but the owner and administrators can change overrides so that they
// no longer see the channel or category they are changing.
func TestOverrideChangesCantLockCallerOut(t *testing.T) {
	w := newAccessWorld(t)
	view := permissions.ViewChannel
	viewer := w.role("viewer", 0)
	manager := w.role("manager", view|permissions.ManageRoles|permissions.ManageChannels)
	_, err := w.svc.SetMemberRoles(w.as("owner"), connect.NewRequest(&v1.SetMemberRolesRequest{ServerId: w.serverID, UserId: w.users["other"], RoleIds: []string{viewer, manager}}))
	w.must("SetMemberRoles", err)
	w.grant("admin", w.role("top admin", permissions.Administrator)) // above both
	category := w.category("category")
	w.overrideRole(category, w.serverID, 0, view)
	inCategory, _ := w.channel("in-category", v1.ChannelType_CHANNEL_TYPE_TEXT, false, category)
	w.overrideRole(inCategory, viewer, view, 0)
	public := w.text("public", false)
	shown := w.text("shown", false)
	w.overrideRole(shown, w.serverID, 0, view)
	w.overrideRole(shown, viewer, view, 0)

	const (
		channelLockout  = `failed_precondition "this change would remove your own access to the channel"`
		categoryLockout = `failed_precondition "this change would remove your own access to the category"`
	)
	for _, tc := range []struct {
		name string
		call func(ctx context.Context) error
		want string // as "other"; administrators may
	}{
		{"deny ViewChannel to a role of theirs while another allows it", func(ctx context.Context) error {
			_, err := w.svc.SetPermissionOverride(ctx, connect.NewRequest(&v1.SetPermissionOverrideRequest{TargetId: shown, RoleId: w.serverID, Deny: view}))
			return err
		}, "ok"},
		{"deny @everyone ViewChannel", func(ctx context.Context) error {
			_, err := w.svc.SetPermissionOverride(ctx, connect.NewRequest(&v1.SetPermissionOverrideRequest{TargetId: public, RoleId: w.serverID, Deny: view}))
			return err
		}, channelLockout},
		{"delete the allow that shows the channel", func(ctx context.Context) error {
			_, err := w.svc.DeletePermissionOverride(ctx, connect.NewRequest(&v1.DeletePermissionOverrideRequest{TargetId: shown, RoleId: viewer}))
			return err
		}, channelLockout},
		{"sync with a category that hides it", func(ctx context.Context) error {
			_, err := w.svc.SyncChannelPermissions(ctx, connect.NewRequest(&v1.SyncChannelPermissionsRequest{ChannelId: inCategory}))
			return err
		}, channelLockout},
	} { // the allowed change first: the administrator's below hide channels from "other"
		if got := outcome(tc.call(w.as("other"))); got != tc.want {
			t.Errorf("%s as other = %s, want %s", tc.name, got, tc.want)
		}
		if got := outcome(tc.call(w.as("admin"))); got != "ok" {
			t.Errorf("%s as admin = %s, want ok", tc.name, got)
		}
	}

	// A category they see only through a role's allow.
	w.overrideRole(category, viewer, view, 0)
	_, err = w.svc.DeletePermissionOverride(w.as("other"), connect.NewRequest(&v1.DeletePermissionOverrideRequest{TargetId: category, RoleId: viewer}))
	if got := outcome(err); got != categoryLockout {
		t.Errorf("deleting the allow that shows the category = %s, want %s", got, categoryLockout)
	}
}

// Saving system messages checks only the channels it changes: one already set
// may be hidden from whoever saves.
func TestSystemMessageChannelsAlreadySet(t *testing.T) {
	w := newAccessWorld(t)
	w.grant("other", w.role("manager", permissions.ManageServer))
	modLog, hidden := w.text("mod-log", true), w.text("hidden", true)
	_, err := w.svc.UpdateSystemMessageConfig(w.as("owner"), connect.NewRequest(&v1.UpdateSystemMessageConfigRequest{ServerId: w.serverID, ModLogChannelId: &modLog}))
	w.must("UpdateSystemMessageConfig as owner", err)

	off := false
	_, err = w.svc.UpdateSystemMessageConfig(w.as("other"), connect.NewRequest(&v1.UpdateSystemMessageConfigRequest{ServerId: w.serverID, ModLogChannelId: &modLog, JoinEnabled: &off}))
	if got := outcome(err); got != "ok" {
		t.Errorf("saving with the mod-log channel already set = %s, want ok", got)
	}
	_, err = w.svc.UpdateSystemMessageConfig(w.as("other"), connect.NewRequest(&v1.UpdateSystemMessageConfigRequest{ServerId: w.serverID, ModLogChannelId: &hidden}))
	if got, want := outcome(err), `invalid_argument "channel `+hidden+` not found"`; got != want {
		t.Errorf("changing the mod-log channel to a hidden one = %s, want %s", got, want)
	}
}

// The first save of a server's system messages keeps what it says.
func TestFirstSystemMessageConfigSave(t *testing.T) {
	w := newAccessWorld(t)
	welcome := w.text("welcome", false)
	off, template, unset := false, "{user} left", ""
	// The settings page sends "" for a channel that isn't set.
	resp, err := w.svc.UpdateSystemMessageConfig(w.as("owner"), connect.NewRequest(&v1.UpdateSystemMessageConfigRequest{
		ServerId: w.serverID, WelcomeChannelId: &welcome, ModLogChannelId: &unset, JoinEnabled: &off, LeaveTemplate: &template,
	}))
	w.must("UpdateSystemMessageConfig", err)
	got, err := w.svc.GetSystemMessageConfig(w.as("owner"), connect.NewRequest(&v1.GetSystemMessageConfigRequest{ServerId: w.serverID}))
	w.must("GetSystemMessageConfig", err)
	for name, cfg := range map[string]*v1.ServerSystemMessageConfig{"response": resp.Msg.Config, "stored": got.Msg.Config} {
		if cfg.GetWelcomeChannelId() != welcome || cfg.JoinEnabled || cfg.GetLeaveTemplate() != template || !cfg.LeaveEnabled {
			t.Errorf("%s config = %v, want welcome %s, joins off, leave template %q", name, cfg, welcome, template)
		}
	}

	// "" clears a channel that is set.
	resp, err = w.svc.UpdateSystemMessageConfig(w.as("owner"), connect.NewRequest(&v1.UpdateSystemMessageConfigRequest{ServerId: w.serverID, WelcomeChannelId: &unset}))
	w.must("clearing the welcome channel", err)
	if resp.Msg.Config.WelcomeChannelId != nil || resp.Msg.Config.JoinEnabled {
		t.Errorf("after clearing the welcome channel: %v", resp.Msg.Config)
	}
}

// Made public, a channel goes by overrides instead of membership: a manager
// can't make public a channel the overrides would then hide from them.
func TestMakeChannelPublicCantLockCallerOut(t *testing.T) {
	w := newAccessWorld(t)
	w.grant("other", w.role("manager", permissions.ManageChannels))
	hiding := w.category("hiding")
	w.overrideRole(hiding, w.serverID, 0, permissions.ViewChannel)
	open := w.category("open")
	public := false
	privateIn := func(name string) string {
		id, _ := w.channel(name, v1.ChannelType_CHANNEL_TYPE_TEXT, true, hiding)
		w.join(id, "other")
		return id
	}

	stays := privateIn("stays")
	_, err := w.svc.UpdateChannel(w.as("other"), connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: stays, IsPrivate: &public}))
	if got, want := outcome(err), `failed_precondition "this change would remove your own access to the channel"`; got != want {
		t.Errorf("making it public in a category that hides it = %s, want %s", got, want)
	}
	if _, err := w.svc.openChannel(context.Background(), w.users["other"], stays, 0); err != nil {
		t.Errorf("after the refusal the manager can't see it: %v", err)
	}

	// Moved to a category that doesn't hide it in the same request, it stays visible.
	moved := privateIn("moved")
	_, err = w.svc.UpdateChannel(w.as("other"), connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: moved, IsPrivate: &public, ChannelGroupId: &open}))
	w.must("making it public and moving it out", err)
	if _, err := w.svc.openChannel(context.Background(), w.users["other"], moved, 0); err != nil {
		t.Errorf("after making it public in a category that shows it, the manager can't see it: %v", err)
	}

	for _, caller := range []string{"admin", "owner"} {
		id, _ := w.channel("by-"+caller, v1.ChannelType_CHANNEL_TYPE_TEXT, true, hiding)
		_, err := w.svc.UpdateChannel(w.as(caller), connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: id, IsPrivate: &public}))
		if got := outcome(err); got != "ok" {
			t.Errorf("making it public as %s = %s, want ok", caller, got)
		}
	}
}
