package main

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// The channel and category lists, the checks on reading a channel, and the
// gateway (AccessibleChannels) agree on what each member sees, through the real
// handlers, on Postgres and with the permission cache on.
func TestChannelVisibilityMatchesGateway(t *testing.T) {
	pool := testutil.NewPostgres(t)
	ctx := context.Background()
	rdb := redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	t.Cleanup(func() { _ = rdb.Close() })
	chat, access := store.NewChatStore(pool), store.NewChannelPermissionStore(pool)
	svc := newTestChatService(chatServiceConfig{
		Pool:                    pool,
		ChatStore:               chat,
		MessageStore:            newMockMessageStore(),
		RoleStore:               store.NewRoleStore(pool),
		ReactionStore:           store.NewReactionStore(pool),
		AuditStore:              store.NewAuditLogStore(pool),
		ChannelGroupStore:       store.NewChannelGroupStore(pool),
		PermissionOverrideStore: store.NewPermissionOverrideStore(pool),
		NC:                      testutil.StartTestNATS(t),
		RDB:                     rdb,
		PermCache:               permissions.NewCache(rdb),
	})

	users := make(map[string]string)
	names := []string{"owner", "admin", "member", "override", "other"}
	for _, n := range names {
		id := models.NewID()
		users[n] = id
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`,
			id, id+"@example.test", strings.ToLower(n+id[len(id)-6:])); err != nil {
			t.Fatal(err)
		}
	}
	as := func(n string) context.Context { return auth.ContextWithUserID(ctx, users[n]) }
	owner := as("owner")
	must := func(what string, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	}

	srv, err := svc.CreateServer(owner, connect.NewRequest(&v1.CreateServerRequest{Name: "srv"}))
	must("CreateServer", err)
	serverID := srv.Msg.Server.Id
	for _, n := range names[1:] {
		must("AddMember", chat.AddMember(ctx, users[n], serverID))
	}
	role, err := svc.CreateRole(owner, connect.NewRequest(&v1.CreateRoleRequest{ServerId: serverID, Name: "admin", Permissions: permissions.Administrator}))
	must("CreateRole", err)
	_, err = svc.SetMemberRoles(owner, connect.NewRequest(&v1.SetMemberRolesRequest{ServerId: serverID, UserId: users["admin"], RoleIds: []string{role.Msg.Role.Id}}))
	must("SetMemberRoles", err)

	// A category hidden from @everyone, holding a private voice channel; and a
	// private text channel outside it. The voice channel has a text chat.
	group, err := svc.CreateChannelGroup(owner, connect.NewRequest(&v1.CreateChannelGroupRequest{ServerId: serverID, Name: "mods"}))
	must("CreateChannelGroup", err)
	groupID := group.Msg.ChannelGroup.Id
	override := func(target, roleID, userID string, allow, deny int64) {
		t.Helper()
		_, err := svc.SetPermissionOverride(owner, connect.NewRequest(&v1.SetPermissionOverrideRequest{
			TargetId: target, RoleId: roleID, UserId: userID, Allow: allow, Deny: deny,
		}))
		must("SetPermissionOverride", err)
	}
	override(groupID, serverID, "", 0, permissions.ViewChannel)
	text, err := svc.CreateChannel(owner, connect.NewRequest(&v1.CreateChannelRequest{ServerId: serverID, Name: "secret", Type: v1.ChannelType_CHANNEL_TYPE_TEXT, IsPrivate: true}))
	must("CreateChannel", err)
	voice, err := svc.CreateChannel(owner, connect.NewRequest(&v1.CreateChannelRequest{ServerId: serverID, Name: "war-room", Type: v1.ChannelType_CHANNEL_TYPE_VOICE, IsPrivate: true, ChannelGroupId: &groupID}))
	must("CreateChannel(voice)", err)
	channels := map[string]string{
		"text":       text.Msg.Channel.Id,
		"voice":      voice.Msg.Channel.Id,
		"voice chat": voice.Msg.Channel.GetVoiceTextChannelId(),
	}
	if channels["voice chat"] == "" {
		t.Fatal("the voice channel has no text chat")
	}

	// check compares every list and check for each user with whether they should
	// see the private channels.
	check := func(when string, sees map[string]bool) {
		t.Helper()
		for _, n := range names {
			visible, categories, err := access.AccessibleChannels(ctx, []string{users[n]}, serverID)
			must("AccessibleChannels", err)
			resp, err := svc.ListChannels(as(n), connect.NewRequest(&v1.ListChannelsRequest{ServerId: serverID}))
			must("ListChannels", err)
			listed := make(map[string]bool)
			for _, ch := range resp.Msg.Channels {
				listed[ch.Id] = true
				if _, ok := visible[users[n]][ch.Id]; !ok {
					t.Errorf("%s: %s is listed %s, which the gateway hides", when, n, ch.Name)
				}
			}
			if len(listed) != len(visible[users[n]]) {
				t.Errorf("%s: %s is listed %d channels, the gateway has %d", when, n, len(listed), len(visible[users[n]]))
			}
			for name, id := range channels {
				if listed[id] != sees[n] {
					t.Errorf("%s: ListChannels(%s) has %s = %v, want %v", when, n, name, listed[id], sees[n])
				}
				_, err := svc.GetMessages(as(n), connect.NewRequest(&v1.GetMessagesRequest{ChannelId: id}))
				if (err == nil) != sees[n] {
					t.Errorf("%s: GetMessages(%s, %s) = %v, want allowed = %v", when, n, name, err, sees[n])
				}
				_, err = svc.SendMessage(as(n), connect.NewRequest(&v1.SendMessageRequest{ChannelId: id, EncryptedContent: []byte("hi")}))
				if (err == nil) != sees[n] {
					t.Errorf("%s: SendMessage(%s, %s) = %v, want allowed = %v", when, n, name, err, sees[n])
				}
				perms, err := svc.GetEffectivePermissions(as(n), connect.NewRequest(&v1.GetEffectivePermissionsRequest{ServerId: serverID, ChannelId: id, IncludeSources: true}))
				must("GetEffectivePermissions", err)
				if !sees[n] {
					// Not even what an override allows them, nor where it comes from.
					if perms.Msg.Permissions != 0 || len(perms.Msg.Sources) != 0 {
						t.Errorf("%s: %s may do %d in %s (%d sources), want nothing", when, n, perms.Msg.Permissions, name, len(perms.Msg.Sources))
					}
					continue
				}
				var granted int64
				for _, src := range perms.Msg.Sources {
					if src.Granted {
						granted |= src.Permission
					}
				}
				want := permissions.ViewChannel | permissions.SendMessages
				if !permissions.Has(perms.Msg.Permissions, want) || !permissions.Has(granted, want) {
					t.Errorf("%s: %s may do %d (sources %d) in %s, want to view and send", when, n, perms.Msg.Permissions, granted, name)
				}
			}

			groups, err := svc.ListChannelGroups(as(n), connect.NewRequest(&v1.ListChannelGroupsRequest{ServerId: serverID}))
			must("ListChannelGroups", err)
			if len(groups.Msg.ChannelGroups) != len(categories[users[n]]) {
				t.Errorf("%s: %s is listed %d categories, the gateway has %d", when, n, len(groups.Msg.ChannelGroups), len(categories[users[n]]))
			}
		}
	}
	check("created", map[string]bool{"owner": true, "admin": true})

	// A ViewChannel override doesn't open a private channel; being added does.
	for _, id := range []string{channels["text"], channels["voice"]} {
		override(id, "", users["override"], permissions.ViewChannel, 0)
	}
	check("overridden", map[string]bool{"owner": true, "admin": true})
	for _, id := range []string{channels["text"], channels["voice"]} {
		_, err := svc.AddChannelMember(owner, connect.NewRequest(&v1.AddChannelMemberRequest{ChannelId: id, UserId: users["member"]}))
		must("AddChannelMember", err)
	}
	check("shared", map[string]bool{"owner": true, "admin": true, "member": true})

	// Being added lets a member do there what their roles let them do anywhere
	// in the server, and nothing more: no managing.
	refused := func(what string, err error) {
		t.Helper()
		if connect.CodeOf(err) != connect.CodePermissionDenied {
			t.Errorf("%s as a member = %v, want PermissionDenied", what, err)
		}
	}
	effective := func(channelID string) int64 {
		t.Helper()
		resp, err := svc.GetEffectivePermissions(as("member"), connect.NewRequest(&v1.GetEffectivePermissionsRequest{ServerId: serverID, ChannelId: channelID}))
		must("GetEffectivePermissions", err)
		return resp.Msg.Permissions
	}
	for name, id := range channels {
		if got := effective(id); got != effective("") || got != permissions.DefaultEveryonePermissions {
			t.Errorf("member may do %b in %s, want what @everyone may: %b", got, name, permissions.DefaultEveryonePermissions)
		}
		if name == "voice chat" {
			continue // changed only through its voice channel, by anyone
		}
		renamed := "renamed"
		_, err := svc.UpdateChannel(as("member"), connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: id, Name: &renamed}))
		refused("UpdateChannel "+name, err)
		_, err = svc.SetPermissionOverride(as("member"), connect.NewRequest(&v1.SetPermissionOverrideRequest{TargetId: id, UserId: users["other"], Allow: permissions.ViewChannel}))
		refused("SetPermissionOverride "+name, err)
	}
	_, err = svc.AddChannelMember(as("member"), connect.NewRequest(&v1.AddChannelMemberRequest{ChannelId: channels["text"], UserId: users["other"]}))
	refused("AddChannelMember", err)
	_, err = svc.DeleteChannel(as("member"), connect.NewRequest(&v1.DeleteChannelRequest{ChannelId: channels["text"]}))
	refused("DeleteChannel", err)

	// A channel that denies sending still does, though they can read it.
	override(channels["text"], serverID, "", 0, permissions.ViewChannel|permissions.SendMessages)
	if got, want := effective(channels["text"]), permissions.DefaultEveryonePermissions&^permissions.SendMessages; got != want {
		t.Errorf("member may do %b in a read-only channel, want %b", got, want)
	}
	_, err = svc.GetMessages(as("member"), connect.NewRequest(&v1.GetMessagesRequest{ChannelId: channels["text"]}))
	must("GetMessages in a read-only channel", err)
	_, err = svc.SendMessage(as("member"), connect.NewRequest(&v1.SendMessageRequest{ChannelId: channels["text"], EncryptedContent: []byte("hi")}))
	refused("SendMessage in a read-only channel", err)
	override(channels["text"], serverID, "", 0, permissions.ViewChannel)

	for _, id := range []string{channels["text"], channels["voice"]} {
		_, err := svc.RemoveChannelMember(owner, connect.NewRequest(&v1.RemoveChannelMemberRequest{ChannelId: id, UserId: users["member"]}))
		must("RemoveChannelMember", err)
	}
	check("removed", map[string]bool{"owner": true, "admin": true})

	// Administrator through @everyone counts as well.
	_, err = pool.Exec(ctx, `UPDATE roles SET permissions = permissions | $2 WHERE id = $1`, serverID, permissions.Administrator)
	must("make everyone an administrator", err)
	svc.permCache.InvalidateServer(ctx, serverID)
	check("everyone an administrator", map[string]bool{"owner": true, "admin": true, "member": true, "override": true, "other": true})
}
