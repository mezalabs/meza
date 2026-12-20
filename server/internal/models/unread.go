package models

// Unread is what a reader has left to read in one channel.
type Unread struct {
	Count int32
	// Mentions holds those of the messages that mention the reader by name,
	// everyone or any role. Whether they count for the reader depends on their
	// roles and settings: see notifyprefs.CountMentions.
	Mentions []UnreadMention
}

// UnreadMention says whom one unread message mentions.
type UnreadMention struct {
	Direct   bool // the reader, by name
	Everyone bool
	RoleIDs  []string
}
