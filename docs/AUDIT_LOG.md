# Server Audit Log

A history of what admins and moderators changed in a server: who did what, to
what, and what the changed fields were before and after. Members with
**View Audit Log** (and the owner and administrators) read it under Server
Settings → Audit Log, through `ListAuditLog`.

It is separate from the optional mod-log channel, where kicks, bans and
timeouts are also posted as system messages
([`system_messages.go`](../server/cmd/chat/system_messages.go)). That
channel is configured per server and can be off; the audit log always records.

## What is recorded

| Action | Target | Metadata |
| --- | --- | --- |
| `member.kick` | user | — |
| `member.ban` | user | `options.reason` when one was given |
| `member.unban` | user | — |
| `member.timeout` | user | `options.until` (RFC 3339) |
| `member.timeout_remove` | user | — |
| `member.update` | user | `nickname` change; only when changing someone else's |
| `member.roles_update` | user | `options.added`, `options.removed`: `{id, name}` for each role |
| `message.delete` | the author (user) | `options.channel_id`, `channel_name`, `message_id`; only when deleting someone else's message |
| `role.create` / `role.update` / `role.delete` | role | `name`, `permissions`, `color`, `is_self_assignable` |
| `role.reorder` | — | — |
| `channel.create` / `channel.update` / `channel.delete` | channel | `name`, `type`, `topic`, `is_private`, `is_default`, `category_id`, `content_warning`, `slow_mode_seconds`, `space_enabled`; a move into another category (MoveChannel) records `category_id` |
| `channel.override_update` / `channel.override_delete` | channel or category | `allow`, `deny`; `options.role_id` or `options.user_id` |
| `channel.override_sync` | channel | `options.category_id` |
| `channel.member_add` / `channel.member_remove` | user | `options.channel_id`, `channel_name` (private channel membership) |
| `category.create` / `category.update` / `category.delete` | category | `name` |
| `server.update` | server | server settings, onboarding, and system message settings that changed; `icon` and `banner` only as changed |
| `invite.create` / `invite.delete` | invite (its code's first four characters: the whole code joins) | `options.max_uses`, `expires_at`; `creator_id` on revoke; only when revoking someone else's |
| `emoji.create` / `emoji.update` / `emoji.delete` | emoji | `name` (server emojis only) |
| `sound.create` / `sound.update` / `sound.delete` | sound | `name`, `emoji`, `volume` (server sounds only) |
| `webhook.create` / `webhook.update` / `webhook.delete` | webhook | `name`, `include_excerpts`, `avatar`, `token`, `signing_secret` (only that they changed); `options.channel_id` |
| `server.ownership_transfer` | the new owner (user) | `options.previous_owner_id` |
| `server.delete` | — | reserved, not written; see below |

Reordering channels, categories and roles' positions inside a list isn't
recorded beyond `role.reorder`: it is layout, not moderation.

`metadata` is JSON:

```json
{
  "target_name": "general",
  "changes": [{ "key": "name", "old": "general", "new": "lobby" }],
  "options": { "reason": "spam" }
}
```

- `target_name` is the target's name when the entry was written, shown once
  the target is deleted. Users have none; their names are looked up by ID.
- `changes` lists only fields that changed. `old` is null on a create, `new`
  on a delete. A create's name is its `target_name`, not a change. Text is
  cut to 100 characters. Permission bits are decimal
  strings, as JavaScript numbers lose bits past 2^53.
- `options` holds facts about the action that aren't a changed field.
  `private_channel: true` marks an entry about a channel that was private
  then. Build entries about a channel with `channelAuditEntry(ch, …)` (the
  channel is the target) or `channelOpts(ch)` (it is where the action
  happened), which set it.

### Never recorded

Message content, attachment names, or anything end-to-end encrypted. A
moderator's message delete records whose message it was and where, not what
it said. Invite entries hold the code, never the channel key bundle (its
secret lives in the link's fragment, which the server doesn't see). Webhook
entries never hold the token or signing secret.

## Recording an action

Call `s.audit` from a chat service handler once the change has been written
([`server/cmd/chat/audit.go`](../server/cmd/chat/audit.go)):

```go
var c auditChanges
diffField(&c, "name", role.Name, req.Msg.Name)         // old value, *new value; recorded only if changed
diffPermissions(&c, "permissions", role.Permissions, req.Msg.Permissions)
s.audit(ctx, auditEntry{
	ServerID:   role.ServerID,
	ActorID:    userID,
	Action:     auditRoleUpdate,
	TargetType: auditTargetRole,
	TargetID:   role.ID,
	TargetName: role.Name,
	Changes:    c,
	Options:    map[string]any{"reason": reason},
})
```

- Add the action as a constant in `audit.go`, a row in the table above, a
  label in `AUDIT_ACTION_LABELS` and a sentence in `describeAuditEntry`
  ([`auditLog.ts`](../client/packages/ui/src/components/settings/auditLog.ts)).
  An action the client doesn't know shows by its name.
- Copy the object before updating it (`before := *role`) if the store might
  return the same pointer, so the diff sees the old values.
- Use `s.auditIfChanged` for an update, so nothing is written when nothing
  changed. `diffValue` and `diffPtr` compare values that aren't a request's
  optional field.
- `TestAuditActionsHaveClientLabels` fails if the client doesn't know an
  action.

`s.audit` never fails the action. The first write waits at most a second, on a
context the caller's disconnect doesn't cancel; if it fails, it is retried twice in the background
(after 1s and 5s) and then logged as `audit log entry lost`. Retrying is safe:
the entry keeps its ID and a repeated insert does nothing. The action and its
entry are not one transaction, so a crash between them, or an outage outlasting
the retries, loses the entry. The alternative, failing the action or writing
in each store's transaction, would let an audit outage block moderation or
touch every store.

### Ownership transfer and server deletion

`TransferServerOwnership` records `server.ownership_transfer`: the old owner
is the actor and `options.previous_owner_id`, the new owner the target.

A deleted server's `audit_log` rows go with it (`ON DELETE CASCADE`), so an
entry for the deletion would vanish at once. `auditServerDelete` stays
defined but unwritten. The record of a deletion is the chat service's
structured log line `server deleted` instead, at info level: `server`,
`server_name`, `owner` (who deleted it) and `deleted_at`. Nothing of the
server's content is in it.

## Reading

`ListAuditLog(server_id, cursor, limit, action, actor_id)` returns entries
newest first. `cursor` is the last entry ID of the previous page (IDs are
ULIDs, so they sort by time); `has_more` says whether another page follows.
`limit` defaults to 50 and is at most 100. `action` and `actor_id` filter.
The caller must be a member with View Audit Log; a timed-out moderator is
refused, as for other moderation reads. An entry about a channel (its target, or
`options.channel_id`) that the caller can't see now comes with its metadata cut
to `{"options":{"private_channel":true}}`, so no channel or member names leak;
the client shows it as "a private channel". This goes by the channel as it is
when read, not as it was; a deleted channel goes by `private_channel`, and
administrators see everything.

## Retention

Entries are kept for **90 days**, twice Discord's 45: long enough to cover a
28-day timeout and the appeal or dispute that follows it, or a monthly review
of the moderators' work; short enough that a record of who was banned and why
doesn't outlive its use. Each chat service replica deletes expired entries
hourly, in batches of 1000, by comparing IDs with the first ULID of the
cutoff (`DeleteEntriesBefore`).

When a moderator's account is deleted, their entries stay with no actor
(`actor_id` is `ON DELETE SET NULL`) and show as "A deleted user".
