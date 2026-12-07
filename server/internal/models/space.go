package models

import "time"

// ChannelSpace is the one Space a server text channel can own.
type ChannelSpace struct {
	ChannelID         string
	Enabled           bool
	CaptureGeneration int64
	RootEntryID       string
	InboxEntryID      string
	Revision          int64
	FileCount         int
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// SpaceEntry is a node in a Space tree: the root, the /uploads inbox, a
// folder, or a file that points at an existing attachment.
type SpaceEntry struct {
	ID              string
	ChannelID       string
	ParentID        string // empty for the root
	Kind            string
	Name            string
	AttachmentID    string // files only
	Retention       string // files only: inbox or kept
	SourceMessageID string // set while the chat message it came from still exists
	CreatorID       string
	Version         int64
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// Space entry kinds.
const (
	SpaceEntryRoot   = "root"
	SpaceEntryInbox  = "inbox"
	SpaceEntryFolder = "folder"
	SpaceEntryFile   = "file"
)

// Space file retention.
const (
	SpaceRetentionInbox = "inbox"
	SpaceRetentionKept  = "kept"
)

// Space message reference states.
const (
	SpaceRefPending  = "pending"
	SpaceRefLive     = "live"
	SpaceRefDeleting = "deleting"
)

// IsContainer reports whether files and folders can be placed directly in e
// by a person. The inbox is filled only by chat capture.
func (e *SpaceEntry) IsContainer() bool {
	return e.Kind == SpaceEntryRoot || e.Kind == SpaceEntryFolder
}

// SpaceUnsettledMessage is a captured chat message whose cross-database
// write did not finish, found by the reconciler.
type SpaceUnsettledMessage struct {
	ChannelID string
	MessageID string
	State     string
}
