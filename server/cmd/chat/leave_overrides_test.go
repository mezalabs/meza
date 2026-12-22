package main

import (
	"context"
	"slices"
	"testing"

	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
)

// Leaving a server, or being kicked or banned from it, takes away what the
// user's own permission overrides there allowed, so rejoining with any invite
// gives back none of the channels they could see. What the overrides deny
// stays, so leaving doesn't lift a restriction either.
func TestRejoinGetsNoChannelsBack(t *testing.T) {
	for _, tc := range []struct {
		name   string
		remove func(w *accessWorld)
	}{
		{"leave", func(w *accessWorld) {
			_, err := w.svc.LeaveServer(w.as("member"), connect.NewRequest(&v1.LeaveServerRequest{ServerId: w.serverID}))
			w.must("LeaveServer", err)
		}},
		{"kick", func(w *accessWorld) {
			_, err := w.svc.KickMember(w.as("owner"), connect.NewRequest(&v1.KickMemberRequest{ServerId: w.serverID, UserId: w.users["member"]}))
			w.must("KickMember", err)
		}},
		{"ban", func(w *accessWorld) {
			reason := "spam"
			_, err := w.svc.BanMember(w.as("owner"), connect.NewRequest(&v1.BanMemberRequest{ServerId: w.serverID, UserId: w.users["member"], Reason: &reason}))
			w.must("BanMember", err)
			_, err = w.svc.UnbanMember(w.as("owner"), connect.NewRequest(&v1.UnbanMemberRequest{ServerId: w.serverID, UserId: w.users["member"]}))
			w.must("UnbanMember", err)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newAccessWorld(t)
			view, send := permissions.ViewChannel, permissions.SendMessages

			// Channels @everyone can't see, that the member's overrides let
			// them see: one directly, one through its category.
			hidden := w.text("hidden", false)
			w.overrideRole(hidden, w.serverID, 0, view)
			w.overrideUser(hidden, "member", view, 0)
			cat := w.category("staff")
			w.overrideRole(cat, w.serverID, 0, view)
			w.overrideUser(cat, "member", view, 0)
			inCat, _ := w.channel("staff-chat", v1.ChannelType_CHANNEL_TYPE_TEXT, false, cat)
			// A private channel, also with an override on it.
			private := w.text("private", true)
			w.join(private, "member")
			w.overrideUser(private, "member", view|send, 0)
			// A restriction: the member may not post in public.
			public := w.text("public", false)
			w.overrideUser(public, "member", 0, send)

			channels := map[string]string{"hidden": hidden, "in category": inCat, "private": private}
			for name, id := range channels { // also fills the permission cache
				if _, err := w.svc.openChannel(context.Background(), w.users["member"], id, 0); err != nil {
					t.Fatalf("before %s: open %s channel: %v", tc.name, name, err)
				}
			}

			tc.remove(w)
			inv, err := w.svc.CreateInvite(w.as("owner"), connect.NewRequest(&v1.CreateInviteRequest{ServerId: w.serverID}))
			w.must("CreateInvite", err)
			_, err = w.svc.JoinServer(w.as("member"), connect.NewRequest(&v1.JoinServerRequest{InviteCode: inv.Msg.Invite.Code}))
			w.must("JoinServer", err)

			denied := `permission_denied "no access to this channel"`
			for name, id := range channels {
				if _, err := w.svc.openChannel(context.Background(), w.users["member"], id, 0); outcome(err) != denied {
					t.Errorf("after %s and rejoining: open %s channel = %s, want %s", tc.name, name, outcome(err), denied)
				}
			}
			if _, err := w.svc.openChannel(context.Background(), w.users["member"], public, send); outcome(err) == "ok" {
				t.Errorf("after %s and rejoining: may post in public", tc.name)
			}

			list, err := w.svc.ListChannels(w.as("member"), connect.NewRequest(&v1.ListChannelsRequest{ServerId: w.serverID}))
			w.must("ListChannels", err)
			for _, ch := range list.Msg.Channels {
				for name, id := range channels {
					if ch.Id == id {
						t.Errorf("after %s and rejoining: ListChannels has the %s channel", tc.name, name)
					}
				}
			}
			access, categories, err := store.NewChannelPermissionStore(w.pool).AccessibleChannels(context.Background(), []string{w.users["member"]}, w.serverID)
			w.must("AccessibleChannels", err)
			for name, id := range channels {
				if _, ok := access[w.users["member"]][id]; ok {
					t.Errorf("after %s and rejoining: AccessibleChannels has the %s channel", tc.name, name)
				}
			}
			if _, ok := categories[w.users["member"]][cat]; ok {
				t.Errorf("after %s and rejoining: AccessibleChannels has the category", tc.name)
			}

			type override struct {
				Target      string
				Allow, Deny int64
			}
			rows, err := w.pool.Query(context.Background(),
				`SELECT COALESCE(channel_id, channel_group_id), allow, deny FROM permission_overrides WHERE user_id = $1`, w.users["member"])
			w.must("query overrides", err)
			got, err := pgx.CollectRows(rows, pgx.RowToStructByPos[override])
			w.must("collect overrides", err)
			if want := []override{{public, 0, send}}; !slices.Equal(got, want) {
				t.Errorf("after %s: the member's overrides are %v, want %v", tc.name, got, want)
			}
		})
	}
}
