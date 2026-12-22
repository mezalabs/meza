package main

import (
	"context"
	"io/fs"
	"slices"
	"testing"

	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/migrations"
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

			if got, want := w.userOverrides("member"), []override{{public, 0, send}}; !slices.Equal(got, want) {
				t.Errorf("after %s: the member's overrides are %v, want %v", tc.name, got, want)
			}
		})
	}
}

// Users who left before leaving cleared their overrides get theirs cleared by
// migration 1776900000 the same way: what they allowed goes, what they denied
// stays, and nobody else's are touched. Private channel memberships and key
// envelopes left behind (FederationLeave kept them) go too.
func TestDepartedMemberOverridesMigration(t *testing.T) {
	w := newAccessWorld(t)
	view, send := permissions.ViewChannel, permissions.SendMessages
	hidden := w.text("hidden", false)
	w.overrideRole(hidden, w.serverID, 0, view)
	w.overrideUser(hidden, "member", view, 0)
	w.overrideUser(hidden, "other", view, 0)
	cat := w.category("staff")
	w.overrideRole(cat, w.serverID, 0, view)
	w.overrideUser(cat, "member", view|send, send)
	voice, chat := w.channel("lounge", v1.ChannelType_CHANNEL_TYPE_VOICE, false, "")
	w.overrideRole(voice, w.serverID, 0, view)
	w.overrideUser(voice, "member", view, 0)
	private, privateChat := w.channel("private", v1.ChannelType_CHANNEL_TYPE_VOICE, true, "")
	w.join(private, "member")
	w.exec(`INSERT INTO channel_key_envelopes (channel_id, user_id, key_version, envelope)
		VALUES ($1, $2, 1, decode(repeat('01', 93), 'hex'))`, privateChat, w.users["member"])

	// Left before this release: the member row went, the overrides stayed.
	w.exec(`DELETE FROM members WHERE user_id = $1 AND server_id = $2`, w.users["member"], w.serverID)
	sql, err := fs.ReadFile(migrations.PostgresFS, "1776900000_clear_departed_member_overrides.up.sql")
	w.must("read migration", err)
	w.exec(string(sql))

	if got, want := w.userOverrides("member"), []override{{cat, 0, send}}; !slices.Equal(got, want) {
		t.Errorf("the departed member's overrides are %v, want %v", got, want)
	}
	if got, want := w.userOverrides("other"), []override{{hidden, view, 0}}; !slices.Equal(got, want) {
		t.Errorf("a current member's overrides are %v, want %v", got, want)
	}

	inv, err := w.svc.CreateInvite(w.as("owner"), connect.NewRequest(&v1.CreateInviteRequest{ServerId: w.serverID}))
	w.must("CreateInvite", err)
	_, err = w.svc.JoinServer(w.as("member"), connect.NewRequest(&v1.JoinServerRequest{InviteCode: inv.Msg.Invite.Code}))
	w.must("JoinServer", err)
	var envelopes int
	w.must("count envelopes", w.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM channel_key_envelopes WHERE user_id = $1`, w.users["member"]).Scan(&envelopes))
	if envelopes != 0 {
		t.Errorf("the departed member still has %d key envelopes", envelopes)
	}
	denied := `permission_denied "no access to this channel"`
	for name, id := range map[string]string{"hidden": hidden, "voice": voice, "voice chat": chat, "private": private, "private chat": privateChat} {
		if _, err := w.svc.openChannel(context.Background(), w.users["member"], id, 0); outcome(err) != denied {
			t.Errorf("after rejoining: open %s channel = %s, want %s", name, outcome(err), denied)
		}
	}
}

type override struct {
	Target      string
	Allow, Deny int64
}

// userOverrides returns the user's permission overrides, by target.
func (w *accessWorld) userOverrides(user string) []override {
	w.t.Helper()
	rows, err := w.pool.Query(context.Background(),
		`SELECT COALESCE(channel_id, channel_group_id), allow, deny FROM permission_overrides
		 WHERE user_id = $1 ORDER BY 1`, w.users[user])
	w.must("query overrides", err)
	got, err := pgx.CollectRows(rows, pgx.RowToStructByPos[override])
	w.must("collect overrides", err)
	return got
}
