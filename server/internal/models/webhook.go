package models

import "time"

// Webhook represents an incoming webhook that can post messages to a channel.
type Webhook struct {
	ID        string
	ChannelID string
	ServerID  string
	Name      string
	AvatarURL string
	TokenHash []byte // SHA-256
	// SigningSecret is the HMAC key for the GitHub-compatible path. Only
	// GetWebhookWithToken loads it; elsewhere it is empty and HasSigningSecret
	// says whether one is set.
	SigningSecret    string
	HasSigningSecret bool
	IncludeExcerpts  bool
	// Source is "generic" or "github": the kind of sender it was set up for.
	Source    string
	CreatedBy string
	CreatedAt time.Time
	UpdatedAt time.Time
	// RecentDeliveries holds the newest deliveries, newest first. Only list
	// queries that ask for them fill it.
	RecentDeliveries []*WebhookDelivery
}

// Webhook sources.
const (
	WebhookSourceGeneric = "generic"
	WebhookSourceGitHub  = "github"
)

// WebhookDelivery records a single webhook POST attempt for debugging.
type WebhookDelivery struct {
	ID                 string
	WebhookID          string
	Success            bool
	ErrorCode          string
	RequestBodyPreview string
	MessageID          string
	SourceIP           string
	LatencyMs          int
	CreatedAt          time.Time
}
