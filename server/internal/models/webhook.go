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
	CreatedBy        string
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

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
