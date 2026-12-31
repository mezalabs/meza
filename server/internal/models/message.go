package models

import "time"

// SystemUserID is the pre-seeded user ID for server-generated system messages.
// This user has no credentials and cannot authenticate.
const SystemUserID = "00000000000000000000000000"

// Message represents a chat message stored in ScyllaDB.
type Message struct {
	ChannelID        string
	MessageID        string
	AuthorID         string
	EncryptedContent []byte
	AttachmentIDs    []string
	ReplyToID        string // empty string means "not a reply"
	MentionedUserIDs []string
	MentionedRoleIDs []string
	MentionEveryone  bool
	CreatedAt        time.Time
	EditedAt         time.Time
	Deleted          bool
	KeyVersion       uint32 // Static channel key version (0 = unencrypted)
	Type             uint32 // 0 = default, >0 = system message subtype (see MessageType enum)
}

// ReplyEntry represents a single reply in the message_replies index table.
type ReplyEntry struct {
	MessageID string
	AuthorID  string
	CreatedAt time.Time
}

// SendNonce is a sender's claim on a send nonce: every send by AuthorID with
// Nonce is the message MessageID in ChannelID.
type SendNonce struct {
	AuthorID  string
	Nonce     string
	ChannelID string
	MessageID string
	// ClaimedAt identifies the claim: whoever holds it, and since when.
	ClaimedAt time.Time
	// CreatedAt is set once the message is stored: when it was created.
	CreatedAt time.Time
}
