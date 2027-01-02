package models

import "time"

// PinnedMessage represents a pinned message reference in PostgreSQL.
type PinnedMessage struct {
	ChannelID string
	MessageID string
	PinnedBy  *string // nil if pinner's account was deleted
	PinnedAt  time.Time
}

// PinnedByID is the pinner's ID, or "" if their account was deleted.
func (p *PinnedMessage) PinnedByID() string {
	if p.PinnedBy == nil {
		return ""
	}
	return *p.PinnedBy
}
