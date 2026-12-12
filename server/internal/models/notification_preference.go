package models

import "time"

// Notification scope types, from least to most specific.
const (
	NotifyScopeGlobal   = "global"
	NotifyScopeServer   = "server"
	NotifyScopeCategory = "category"
	NotifyScopeChannel  = "channel" // server channels, DMs and group DMs
)

// Notification levels. An empty Level means "inherit from the scope above".
const (
	NotifyLevelAll          = "all"
	NotifyLevelMentionsOnly = "mentions_only"
	NotifyLevelNothing      = "nothing"
)

// NotificationPreference is one user's settings for one scope.
type NotificationPreference struct {
	UserID    string
	ScopeType string // NotifyScope*
	ScopeID   string // empty for global; server, category (channel group) or channel ID
	Level     string // NotifyLevel*, or "" to inherit

	// Muted silences the scope until MuteEndsAt, or indefinitely when
	// MuteEndsAt is nil. Not valid on the global scope.
	Muted      bool
	MuteEndsAt *time.Time

	// Server scope only.
	SuppressEveryone bool
	SuppressRoles    bool
	MobilePush       bool // default true

	UpdatedAt time.Time
}

// MutedAt reports whether the preference silences its scope at now.
func (p *NotificationPreference) MutedAt(now time.Time) bool {
	if p == nil || !p.Muted {
		return false
	}
	return p.MuteEndsAt == nil || p.MuteEndsAt.After(now)
}

// IsDefault reports whether the row says nothing beyond the defaults, so it
// can be deleted rather than stored.
func (p *NotificationPreference) IsDefault() bool {
	return p.Level == "" && !p.Muted && !p.SuppressEveryone && !p.SuppressRoles && p.MobilePush
}
