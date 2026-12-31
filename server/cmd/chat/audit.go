package main

// The server audit log: what admins and moderators changed in a server,
// readable by members with View Audit Log (ListAuditLog). docs/AUDIT_LOG.md
// lists every action and what its entry carries.
//
// To record an action, call s.audit once the change has been written:
//
//	var c auditChanges
//	diffField(&c, "name", role.Name, req.Msg.Name)
//	s.audit(ctx, auditEntry{
//		ServerID: role.ServerID, ActorID: userID, Action: auditRoleUpdate,
//		TargetType: auditTargetRole, TargetID: role.ID, TargetName: role.Name,
//		Changes: c,
//	})
//
// Rules for what goes in an entry:
//   - Never message content, attachment names, or anything end-to-end
//     encrypted. Record IDs and the settings that changed.
//   - Changes hold only fields that changed, old and new. Long text is cut
//     to auditTextLimit runes.
//   - TargetName is the target's name as it was, shown once it is deleted.
//     Users have none: their names are looked up by ID.
//
// s.audit never fails the action. A failed write is retried in the
// background (it is idempotent: the entry keeps its ID) and logged if it
// still fails, so an outage can lose entries but never blocks moderation.
// The entry isn't in the action's transaction: a process that stops between
// the two, or before its retries finish, loses the entry too.

import (
	"context"
	"encoding/json"
	"log/slog"
	"strconv"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

// Actions. Stored as text and shown by the client (auditLog.ts), so renaming
// one orphans the entries already written.
const (
	auditServerUpdate            = "server.update"
	auditServerDelete            = "server.delete"
	auditServerOwnershipTransfer = "server.ownership_transfer"

	auditChannelCreate = "channel.create"
	auditChannelUpdate = "channel.update"
	auditChannelDelete = "channel.delete"

	auditCategoryCreate = "category.create"
	auditCategoryUpdate = "category.update"
	auditCategoryDelete = "category.delete"

	auditOverrideUpdate = "channel.override_update"
	auditOverrideDelete = "channel.override_delete"
	auditOverrideSync   = "channel.override_sync"

	auditChannelMemberAdd    = "channel.member_add"
	auditChannelMemberRemove = "channel.member_remove"

	auditRoleCreate  = "role.create"
	auditRoleUpdate  = "role.update"
	auditRoleDelete  = "role.delete"
	auditRoleReorder = "role.reorder"

	auditMemberUpdate        = "member.update"
	auditMemberRolesUpdate   = "member.roles_update"
	auditMemberKick          = "member.kick"
	auditMemberBan           = "member.ban"
	auditMemberUnban         = "member.unban"
	auditMemberTimeout       = "member.timeout"
	auditMemberTimeoutRemove = "member.timeout_remove"

	auditMessageDelete = "message.delete"

	auditEmojiCreate = "emoji.create"
	auditEmojiUpdate = "emoji.update"
	auditEmojiDelete = "emoji.delete"

	auditSoundCreate = "sound.create"
	auditSoundUpdate = "sound.update"
	auditSoundDelete = "sound.delete"

	auditInviteCreate = "invite.create"
	auditInviteDelete = "invite.delete"

	auditWebhookCreate = "webhook.create"
	auditWebhookUpdate = "webhook.update"
	auditWebhookDelete = "webhook.delete"
)

// Target types.
const (
	auditTargetServer   = "server"
	auditTargetChannel  = "channel"
	auditTargetCategory = "category"
	auditTargetRole     = "role"
	auditTargetUser     = "user"
	auditTargetEmoji    = "emoji"
	auditTargetSound    = "sound"
	auditTargetInvite   = "invite"
	auditTargetWebhook  = "webhook"
)

const (
	// auditRetention is how long entries are kept. Twice Discord's 45 days:
	// long enough to cover a 28-day timeout and the appeal or dispute that
	// follows it, or a monthly moderation review; short enough that a
	// record of who was banned and why doesn't outlive its use.
	auditRetention = 90 * 24 * time.Hour
	// auditPurgeInterval is how often expired entries are deleted, in
	// batches of auditPurgeBatch.
	auditPurgeInterval = time.Hour
	auditPurgeBatch    = 1000
	// auditTextLimit cuts long text (a topic, the rules) in a change.
	auditTextLimit = 100
	// auditWriteTimeout bounds the write the action waits for; retries run
	// in the background.
	auditWriteTimeout = time.Second
	// auditPrivateOption marks an entry about a channel that was private
	// then: once the channel is deleted, ListAuditLog goes by it.
	auditPrivateOption = "private_channel"
)

// defaultAuditRetryDelays are the waits before each background retry of a
// failed write.
var defaultAuditRetryDelays = []time.Duration{time.Second, 5 * time.Second}

// auditEntry is one action to record. ServerID, ActorID and Action are
// required; the rest are optional.
type auditEntry struct {
	ServerID   string
	ActorID    string
	Action     string
	TargetType string
	TargetID   string
	TargetName string
	Changes    auditChanges
	// Options are facts about the action that aren't a changed field: a ban
	// reason, a timeout's end, the channel a message was deleted in.
	Options map[string]any
}

// auditChange is one field an action changed. Old or New is null when the
// field had or has no value (a create has no Old, a delete no New).
type auditChange struct {
	Key string `json:"key"`
	Old any    `json:"old"`
	New any    `json:"new"`
}

type auditChanges []auditChange

// add records a change of key from old to new, cutting long text.
func (c *auditChanges) add(key string, old, new any) {
	*c = append(*c, auditChange{Key: key, Old: auditValue(old), New: auditValue(new)})
}

// diffField records key's change when next is set and differs from old: the
// shape of an update request's optional fields.
func diffField[T comparable](c *auditChanges, key string, old T, next *T) {
	if next != nil && *next != old {
		c.add(key, old, *next)
	}
}

// diffPermissions is diffField for a permission bitfield, written as a
// decimal string: JSON numbers lose bits past 2^53 in JavaScript.
func diffPermissions(c *auditChanges, key string, old int64, next *int64) {
	if next != nil && *next != old {
		c.add(key, permString(old), permString(*next))
	}
}

// diffValue records key's change from old to new when they differ.
func diffValue[T comparable](c *auditChanges, key string, old, new T) {
	diffField(c, key, old, &new)
}

// diffPtr is diffValue for optional fields, nil counting as the zero value.
func diffPtr[T comparable](c *auditChanges, key string, old, new *T) {
	var zero T
	diffValue(c, key, derefOr(old, zero), derefOr(new, zero))
}

func permString(p int64) string { return strconv.FormatInt(p, 10) }

func auditValue(v any) any {
	s, ok := v.(string)
	if !ok {
		return v
	}
	return truncateRunes(s, auditTextLimit)
}

type auditMetadata struct {
	TargetName string         `json:"target_name,omitempty"`
	Changes    auditChanges   `json:"changes,omitempty"`
	Options    map[string]any `json:"options,omitempty"`
}

// auditIfChanged records e when it has changes: an update that changed
// nothing isn't one.
func (s *chatService) auditIfChanged(ctx context.Context, e auditEntry) {
	if len(e.Changes) > 0 {
		s.audit(ctx, e)
	}
}

// auditInviteCode is enough of an invite's code to tell it apart in the
// log. The whole code joins the server, and those who can read the log
// needn't be able to see others' invites.
func auditInviteCode(code string) string {
	const shown = 4
	if len(code) <= shown {
		return code
	}
	return truncateRunes(code, shown) + "…"
}

// channelOpts names the channel an action happened in, for entries whose
// target is something else.
func channelOpts(ch *models.Channel) map[string]any {
	opts := map[string]any{"channel_id": ch.ID, "channel_name": ch.Name}
	if ch.IsPrivate {
		opts[auditPrivateOption] = true
	}
	return opts
}

// channelAuditEntry is an entry whose target is ch; add Changes or Options.
func channelAuditEntry(ch *models.Channel, actorID, action string) auditEntry {
	e := auditEntry{
		ServerID: ch.ServerID, ActorID: actorID, Action: action,
		TargetType: auditTargetChannel, TargetID: ch.ID, TargetName: ch.Name,
		Options: map[string]any{},
	}
	if ch.IsPrivate {
		e.Options[auditPrivateOption] = true
	}
	return e
}

// redactedAuditMetadata replaces the metadata of an entry about a channel
// its reader can't see.
var redactedAuditMetadata = func() string {
	b, _ := json.Marshal(auditMetadata{Options: map[string]any{auditPrivateOption: true}})
	return string(b)
}()

// audit records e in the server's audit log. It never fails the caller: see
// the comment at the top of this file.
func (s *chatService) audit(ctx context.Context, e auditEntry) {
	if s.auditStore == nil || e.ServerID == "" {
		return
	}
	var meta json.RawMessage
	if e.TargetName != "" || len(e.Changes) > 0 || len(e.Options) > 0 {
		b, err := json.Marshal(auditMetadata{
			TargetName: truncateRunes(e.TargetName, auditTextLimit),
			Changes:    e.Changes,
			Options:    e.Options,
		})
		if err != nil {
			slog.Error("encoding audit log entry", "err", err, "server", e.ServerID, "action", e.Action)
			return
		}
		meta = b
	}
	entry := &models.AuditLogEntry{
		ID:        models.NewID(),
		ServerID:  e.ServerID,
		Action:    e.Action,
		ActorID:   e.ActorID,
		Metadata:  meta,
		CreatedAt: time.Now(),
	}
	if e.TargetID != "" {
		entry.TargetID = &e.TargetID
		entry.TargetType = &e.TargetType
	}

	// The action has happened: its client leaving mustn't drop the record,
	// and a slow database mustn't hold the action up for long.
	wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), auditWriteTimeout)
	err := s.auditStore.CreateEntry(wctx, entry)
	cancel()
	if err == nil {
		return
	}
	delays := s.auditRetryDelays
	if delays == nil {
		delays = defaultAuditRetryDelays
	}
	slog.Warn("writing audit log entry, retrying", "err", err, "server", e.ServerID, "action", e.Action, "actor", e.ActorID)
	go func() {
		for _, d := range delays {
			time.Sleep(d)
			if err = s.auditStore.CreateEntry(context.Background(), entry); err == nil {
				return
			}
		}
		slog.Error("audit log entry lost", "err", err, "server", e.ServerID, "action", e.Action, "actor", e.ActorID, "id", entry.ID)
	}()
}

// startAuditRetention deletes entries older than auditRetention, hourly.
// Every chat replica runs it; the deletes don't conflict.
func (s *chatService) startAuditRetention(ctx context.Context) {
	if s.auditStore == nil {
		return
	}
	go func() {
		ticker := time.NewTicker(auditPurgeInterval)
		defer ticker.Stop()
		for {
			s.purgeAuditLog(ctx)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}

func (s *chatService) purgeAuditLog(ctx context.Context) {
	cutoff := time.Now().Add(-auditRetention)
	for ctx.Err() == nil {
		n, err := s.auditStore.DeleteEntriesBefore(ctx, cutoff, auditPurgeBatch)
		if err != nil {
			slog.Error("purging audit log", "err", err)
			return
		}
		if n < auditPurgeBatch {
			return
		}
	}
}

// channelChanges is what an update changed in a channel. Position is left
// out: reordering isn't a moderation change.
func channelChanges(old, new *models.Channel) auditChanges {
	var c auditChanges
	diffValue(&c, "name", old.Name, new.Name)
	diffValue(&c, "topic", old.Topic, new.Topic)
	diffValue(&c, "is_private", old.IsPrivate, new.IsPrivate)
	diffValue(&c, "is_default", old.IsDefault, new.IsDefault)
	diffValue(&c, "category_id", old.ChannelGroupID, new.ChannelGroupID)
	diffValue(&c, "content_warning", old.ContentWarning, new.ContentWarning)
	// Unset (off) and 0 (read-only) differ, so not diffPtr.
	if derefOr(old.SlowModeSeconds, -1) != derefOr(new.SlowModeSeconds, -1) {
		c.add("slow_mode_seconds", old.SlowModeSeconds, new.SlowModeSeconds)
	}
	return c
}

// serverChanges is what an update changed in a server's settings. The icon
// and banner are recorded as changed, without their URLs.
func serverChanges(old, new *models.Server) auditChanges {
	var c auditChanges
	diffValue(&c, "name", old.Name, new.Name)
	if derefOr(old.IconURL, "") != derefOr(new.IconURL, "") {
		c.add("icon", nil, nil)
	}
	if derefOr(old.BannerURL, "") != derefOr(new.BannerURL, "") {
		c.add("banner", nil, nil)
	}
	diffPtr(&c, "welcome_message", old.WelcomeMessage, new.WelcomeMessage)
	diffPtr(&c, "rules", old.Rules, new.Rules)
	diffValue(&c, "onboarding_enabled", old.OnboardingEnabled, new.OnboardingEnabled)
	diffValue(&c, "rules_required", old.RulesRequired, new.RulesRequired)
	diffValue(&c, "default_channel_privacy", old.DefaultChannelPrivacy, new.DefaultChannelPrivacy)
	return c
}

// systemMessageChanges is what an update changed in a server's system
// message settings.
func systemMessageChanges(old, new *models.ServerSystemMessageConfig) auditChanges {
	var c auditChanges
	diffPtr(&c, "welcome_channel_id", old.WelcomeChannelID, new.WelcomeChannelID)
	diffPtr(&c, "mod_log_channel_id", old.ModLogChannelID, new.ModLogChannelID)
	diffValue(&c, "join_enabled", old.JoinEnabled, new.JoinEnabled)
	diffPtr(&c, "join_template", old.JoinTemplate, new.JoinTemplate)
	diffValue(&c, "leave_enabled", old.LeaveEnabled, new.LeaveEnabled)
	diffPtr(&c, "leave_template", old.LeaveTemplate, new.LeaveTemplate)
	diffValue(&c, "kick_enabled", old.KickEnabled, new.KickEnabled)
	diffPtr(&c, "kick_template", old.KickTemplate, new.KickTemplate)
	diffValue(&c, "ban_enabled", old.BanEnabled, new.BanEnabled)
	diffPtr(&c, "ban_template", old.BanTemplate, new.BanTemplate)
	diffValue(&c, "timeout_enabled", old.TimeoutEnabled, new.TimeoutEnabled)
	diffPtr(&c, "timeout_template", old.TimeoutTemplate, new.TimeoutTemplate)
	return c
}

// defaultSystemMessageConfig is a server's system message settings before it
// saves any: the server_system_message_config column defaults.
func defaultSystemMessageConfig(serverID string) *models.ServerSystemMessageConfig {
	return &models.ServerSystemMessageConfig{
		ServerID: serverID, JoinEnabled: true, LeaveEnabled: true,
		KickEnabled: true, BanEnabled: true, TimeoutEnabled: true,
	}
}

func derefOr[T any](p *T, def T) T {
	if p == nil {
		return def
	}
	return *p
}
