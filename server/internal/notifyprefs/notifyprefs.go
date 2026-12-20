// Package notifyprefs resolves a user's notification settings for one message.
//
// Settings live at four scopes: global, server, category and channel (DMs and
// group DMs are channels with no server). The level comes from the most
// specific scope that sets one: channel > category > server > global, and
// "all" when none does. A mute on the channel, its category or its server
// silences the message. The server scope also carries the mention suppress
// flags and the mobile push switch.
//
// The same rules are mirrored on the client (unread badges, sounds, desktop
// notifications); keep the two in step.
package notifyprefs

import (
	"slices"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

// Scoped holds the rows that apply to one user for one channel. Any may be nil.
type Scoped struct {
	Global   *models.NotificationPreference
	Server   *models.NotificationPreference
	Category *models.NotificationPreference
	Channel  *models.NotificationPreference
}

// ScopedFor picks from all of one user's rows those that apply to a channel.
// serverID and categoryID are empty for a DM.
func ScopedFor(prefs []*models.NotificationPreference, serverID, categoryID, channelID string) Scoped {
	var s Scoped
	for _, p := range prefs {
		switch {
		case p.ScopeType == models.NotifyScopeGlobal:
			s.Global = p
		case p.ScopeType == models.NotifyScopeServer && serverID != "" && p.ScopeID == serverID:
			s.Server = p
		case p.ScopeType == models.NotifyScopeCategory && categoryID != "" && p.ScopeID == categoryID:
			s.Category = p
		case p.ScopeType == models.NotifyScopeChannel && p.ScopeID == channelID:
			s.Channel = p
		}
	}
	return s
}

// Resolved is the user's effective setting for the channel.
type Resolved struct {
	Level            string
	Muted            bool
	SuppressEveryone bool
	SuppressRoles    bool
	MobilePush       bool
}

// Resolve applies precedence and mute expiry at now.
func Resolve(s Scoped, now time.Time) Resolved {
	r := Resolved{Level: models.NotifyLevelAll, MobilePush: true}
	for _, p := range []*models.NotificationPreference{s.Channel, s.Category, s.Server, s.Global} {
		if p != nil && p.Level != "" {
			r.Level = p.Level
			break
		}
	}
	r.Muted = s.Channel.MutedAt(now) || s.Category.MutedAt(now) || s.Server.MutedAt(now)
	if s.Server != nil {
		r.SuppressEveryone = s.Server.SuppressEveryone
		r.SuppressRoles = s.Server.SuppressRoles
		r.MobilePush = s.Server.MobilePush
	}
	return r
}

// Message describes how a message relates to one recipient.
type Message struct {
	IsDM          bool // DM or group DM: every message counts as a mention
	DirectMention bool // @you by name
	Everyone      bool // @everyone
	RoleMention   bool // a role the recipient has was mentioned
}

// Decision says whether to notify the recipient and whether as a mention.
type Decision struct {
	Notify  bool
	Mention bool
}

// Decide applies the level, mute and suppress rules to one message.
//
//   - A level of "nothing" never notifies.
//   - A muted scope notifies only for a direct @mention of the recipient
//     (Discord's rule); @everyone, role mentions and DMs stay silent.
//   - "mentions_only" notifies for mentions; DMs count as mentions.
//   - "all" notifies for everything.
//
// Suppressed @everyone and role mentions count as ordinary messages.
func Decide(r Resolved, m Message) Decision {
	mention := m.IsDM || m.DirectMention ||
		(m.Everyone && !r.SuppressEveryone) ||
		(m.RoleMention && !r.SuppressRoles)

	switch {
	case r.Level == models.NotifyLevelNothing:
		return Decision{}
	case r.Muted:
		if m.DirectMention {
			return Decision{Notify: true, Mention: true}
		}
		return Decision{}
	case r.Level == models.NotifyLevelMentionsOnly:
		return Decision{Notify: mention, Mention: mention}
	default:
		return Decision{Notify: true, Mention: mention}
	}
}

// CountMentions says how many unread messages count as mentions, by the same
// rules as Decide. In a DM every message is one. roleIDs are the roles the
// reader holds in the channel's server.
func CountMentions(r Resolved, isDM bool, roleIDs []string, u models.Unread) int32 {
	var n int32
	if Decide(r, Message{IsDM: isDM}).Mention {
		n = u.Count - int32(len(u.Mentions))
	}
	for _, m := range u.Mentions {
		if Decide(r, Message{
			IsDM:          isDM,
			DirectMention: m.Direct,
			Everyone:      !isDM && m.Everyone,
			RoleMention: !isDM && slices.ContainsFunc(m.RoleIDs, func(id string) bool {
				return slices.Contains(roleIDs, id)
			}),
		}).Mention {
			n++
		}
	}
	return n
}

// MobilePlatform reports whether a device platform is covered by the server's
// "Mobile push notifications" switch.
func MobilePlatform(platform string) bool {
	return platform == "ios" || platform == "android"
}
