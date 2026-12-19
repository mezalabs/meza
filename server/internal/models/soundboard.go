package models

import "time"

// SoundboardSound represents a personal or server soundboard sound.
type SoundboardSound struct {
	ID           string
	UserID       string
	ServerID     string // empty for personal sounds
	Name         string
	AttachmentID string
	Emoji        string  // a Unicode emoji or a custom emoji token; empty for none
	Volume       float32 // playback volume, 0 to 1
	CreatedAt    time.Time
}

// SoundboardSoundUpdate holds the fields UpdateSound changes; nil leaves one as it is.
type SoundboardSoundUpdate struct {
	Name   *string
	Emoji  *string
	Volume *float32
}
