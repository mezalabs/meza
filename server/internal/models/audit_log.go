package models

import (
	"encoding/json"
	"time"
)

// AuditLogEntry is one thing an admin or moderator did in a server. Metadata
// never holds message content or anything end-to-end encrypted.
type AuditLogEntry struct {
	ID       string
	ServerID string
	Action   string
	// ActorID is empty once the moderator's account is deleted.
	ActorID    string
	TargetID   *string
	TargetType *string
	Metadata   json.RawMessage
	CreatedAt  time.Time
}
