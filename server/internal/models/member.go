package models

import "time"

// Member represents a server member with their role assignments.
type Member struct {
	UserID                string
	ServerID              string
	RoleIDs               []string
	Nickname              string
	JoinedAt              time.Time
	TimedOutUntil         *time.Time
	OnboardingCompletedAt *time.Time
	RulesAcknowledgedAt   *time.Time
}

// IsTimedOut reports whether the member's timeout is still running, to the
// second, as permissions.ResolveEffective decides it.
func (m *Member) IsTimedOut(now time.Time) bool {
	return m.TimedOutUntil != nil && now.Unix() < m.TimedOutUntil.Unix()
}
