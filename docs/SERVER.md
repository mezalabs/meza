# Server Implementation Guide

## Overview

The Meza server is a set of Go services communicating over NATS. Each service is a
standalone binary in `server/cmd/`. Shared code lives in `server/internal/`.

All services expose health checks. The Gateway service additionally handles
WebSocket connections. All other services expose ConnectRPC endpoints: Auth, Chat, Presence, Media, Voice, Keys, and Notification.

---

## Go Module Layout

```
server/
├── cmd/                            # Service entry points
│   ├── gateway/                    # WebSocket gateway
│   ├── auth/                       # Auth service
│   ├── chat/                       # Chat service (messages, channels, servers, roles, DMs, moderation, etc.)
│   ├── presence/                   # Presence service
│   ├── media/                      # Media service (upload/download, thumbnails)
│   ├── voice/                      # Voice service (LiveKit integration)
│   ├── keys/                       # E2EE key envelope management
│   ├── notification/               # Push notification service
│   └── migrate/                    # Database migration tool
├── internal/                       # Shared internal packages
│   ├── auth/                       # JWT, Argon2id, ConnectRPC interceptor
│   ├── config/                     # Env-based configuration (envconfig)
│   ├── database/                   # PostgreSQL + ScyllaDB connection setup
│   ├── imaging/                    # Image processing (thumbnails via govips)
│   ├── models/                     # ULID generation helpers
│   ├── nats/                       # NATS connection + helpers
│   ├── observability/              # Structured logging (slog) + Prometheus metrics
│   ├── permissions/                # Permission checking logic
│   ├── ratelimit/                  # Per-IP rate limiting
│   ├── redis/                      # Redis client
│   ├── s3/                         # S3-compatible storage client
│   ├── store/                      # Data access layer (interfaces + implementations)
│   ├── subjects/                   # NATS subject helpers
│   ├── embed/                      # Link preview extraction (OpenGraph)
│   ├── federation/                 # Federation assertion verification
│   ├── middleware/                 # Security headers
│   └── testutil/                   # Test helpers
├── migrations/                     # PostgreSQL + ScyllaDB migrations
└── gen/                            # Auto-generated from proto/ (do not edit)
```

---

## Key Dependencies

| Category | Library | Purpose |
|----------|---------|---------|
| API | `connectrpc.com/connect` | ConnectRPC server handlers |
| WebSocket | `github.com/coder/websocket` | Gateway WebSocket connections |
| PostgreSQL | `github.com/jackc/pgx/v5` | PostgreSQL driver + connection pool |
| ScyllaDB | `github.com/gocql/gocql` | ScyllaDB/Cassandra driver |
| Redis | `github.com/redis/go-redis/v9` | Redis client |
| NATS | `github.com/nats-io/nats.go` | NATS messaging |
| JWT | `github.com/golang-jwt/jwt/v5` | JWT creation/validation |
| Crypto | `golang.org/x/crypto` | Argon2id password hashing |
| IDs | `github.com/oklog/ulid/v2` | ULID generation |
| LiveKit | `github.com/livekit/server-sdk-go/v2` | LiveKit server SDK |
| Push | `github.com/SherClockHolmes/webpush-go` | Web Push (VAPID) |
| Imaging | `github.com/davidbyttow/govips/v2` | Image thumbnails (libvips) |
| Config | `github.com/kelseyhightower/envconfig` | Env-based config |
| Metrics | `github.com/prometheus/client_golang` | Prometheus metrics |

---

## Gateway Service

The gateway is the most performance-critical service. It holds all client WebSocket
connections and routes messages between clients and NATS.

### Connection Lifecycle

1. Client connects via WebSocket with JWT (query param or header)
2. JWT validated, WebSocket upgraded with `meza.v1` subprotocol
3. Client registered in memory (`user_id` → `Client`)
4. Gateway loads the user's servers and the channels they have access to, and routes those channels' events and the user's own to the client
5. Read pump and write pump goroutines started (standard Go WebSocket pattern)
6. Read pump: parses binary protobuf envelopes, publishes to appropriate NATS subject
7. Write pump: drains send channel to WebSocket, sends pings every 30s
8. On disconnect, client removed and NATS subscriptions unsubscribed

### Channel Subscriptions

A client gets live events (messages, typing, reactions, pins, Space updates) only from channels its user has access to, under the same rule as channel keys: `ChannelPermissionStore.AccessibleChannels` is `HasChannelAccess` for many users and channels at once. It takes the same seven queries however many servers the user is in. READY's `channel_ids` and `read_states` are limited to those channels too. Each read state has `unread_count` and `mention_count`, how many of the unread messages count as mentions under the rules in `internal/notifyprefs`. Both come from one read of the channel's newest 1000 messages after the marker. `mention_count` is left out when it can't be told; clients then keep the count they made from live messages. `server_channels` says which server and category each channel is in (`{server: {category or "": [channels]}}`), because a client loads a server's channels only when it is opened.

A channel the user never opened has no read state. Right after READY, the gateway counts those too (`server/cmd/gateway/unread.go`) and sends an ordinary read state update, with an empty `last_read_message_id`, for each one with something unread. Messages count from the latest of: when the user joined the server, when they were added to the private channel, DM or group DM, and the time in `unread_counting_start`, which is when the server was migrated to a version that does this. A role or permission that makes a channel visible leaves no date, so there it is when the user joined. Declined DMs are left out.

Subscriptions follow changes while connected (`server/cmd/gateway/subscriptions.go`):

- **An empty `meza.user.subscription.{user_id}`** (joining or leaving a server, a DM or a private channel) reloads that user's connections.
- **`meza.server.access.{server_id}`** (overrides, "Sync permissions", role edits, member roles, a channel's category or privacy, a new channel or category) reloads that server's channels for everyone connected in it, in one batch. It is internal and never forwarded to clients.
- **A NATS reconnect** reloads every connection, about a thousand a second, since signals sent meanwhile were lost.

A new kind of change to who sees a channel or category must publish one of the two signals after it commits. Changes within 150ms share a reload, so a hidden channel stops, and a new one starts, within about that time.

If a reload fails, the gateway drops the subscriptions it was checking (the server's channels, or everything for that user), keeps the connection open and retries with backoff; events sent meanwhile are missed until the client next fetches. If the first load at connect fails, it closes the connection and the client reconnects.

A refused IDENTIFY closes the socket with 1008 (policy violation), or with 1013 (try again later) if the device blocklist can't be read. The client reconnects with backoff after either.

When a device's session ends, its open sockets are closed with 1008 and the reason `session ended`, which also refuses it when it reconnects. The signal is `meza.device.revoked.{device_id}` from the auth service; the gateway checks the blocklist again once a socket is registered and after a NATS reconnect, in case it missed one. The client then renews its session and signs out if the auth service refuses; a closed socket alone never signs it out.

### Channel and Category Visibility

`ListChannels`, the gateway and every check on reading a channel go by the same channel access rule ([ENCRYPTION.md](ENCRYPTION.md)), so a private channel shows only to its members, the server owner and administrators, and a `ViewChannel` override doesn't open it. In permission checks, being a member of a private channel counts as a `ViewChannel` allow on it.

A chat handler that acts in a channel starts with `openChannel` (`server/cmd/chat/channel_access.go`). It loads the channel, checks that the caller is in its server or DM, can see it and, if asked, holds a permission there, and returns the error to answer with. Reading a channel's history, its pins and reactions included, also needs `ReadMessageHistory` and shows nothing until the server's rules are acknowledged. Managing a channel's webhooks and listing its overrides need seeing it too. What every handler answers in every situation is recorded in `server/cmd/chat/testdata/channel_access.txt`.

An event on a `meza.server.*` subject that is about one channel or category (create, update, delete, channel members, overrides, key requests) goes only to the members who can see it; the rest go to the whole server (`server/cmd/gateway/visibility.go`). A new kind of event that names a channel or category must be added to `eventTarget` there. `PERMISSIONS_UPDATED` goes to everyone and never says which channel changed.

After each reload the gateway also tells each client what it gained or lost, since the event itself doesn't reach it: `CHANNEL_CREATE` or `CHANNEL_GROUP_CREATE` for one it can now see, `CHANNEL_DELETE` or `CHANNEL_GROUP_DELETE` for one it no longer can. So a client can't tell a deleted channel from a hidden one, and a new channel reaches everyone but its creator about 150ms later. A member who gains or loses more than 64 channels at once gets one `PERMISSIONS_UPDATED` instead and fetches the list. Nothing is sent on connecting, or on joining or leaving a server, and a failed reload doesn't count as a loss.

### Key Constants

- Max connections per shard: ~5,000
- Max message size: 64KB
- Write timeout: 10s
- Ping interval: 30s
- Send buffer: 256 messages

---

## Chat Service

The chat service processes messages: validates permissions, persists to ScyllaDB, and publishes delivery events to NATS. It also handles channels, servers, roles, invites, DMs, reactions, pins, emojis, soundboard, moderation, read state, friends, and blocks.

### Message Flow

1. Receive `SendMessage` RPC with encrypted content
2. Check `SendMessages` permission for user in channel
3. Generate ULID message ID
4. Persist encrypted message to ScyllaDB
5. Publish delivery event to `meza.deliver.channel.{channel_id}`
6. All gateway instances subscribed to that channel fan out to connected clients

The chat service also runs NATS queue group consumers for background processing (messages routed from gateway).

### Server Ownership

Only a server's owner may delete it (`DeleteServer`) or hand it to another member (`TransferServerOwnership`). Both need the owner's password, sent as the `auth_key` derived for Login and checked like ChangePassword's, as well as their session: deleting can't be undone, and the new owner of a transferred server could delete it. Attempts are limited to 5 per user per 5 minutes. A delete also needs the server's name. The new owner must be a member with an account on this instance, so not a federated shadow user, who has no password here. The owner can't leave until they have done one or the other.

Nor can their account be deleted (see [Account Deletion](#account-deletion)): `DeleteAccount` refuses while they own a server, and `servers.owner_id` is `ON DELETE RESTRICT`, so the database also refuses to delete a `users` row that still owns one, rather than cascading the server away without anything `DeleteServer` does below.

`ChatStore.DeleteServer` works in one transaction. It releases the channels' Spaces as `ReleaseChannel` does, and claims the server's icon, banner, emoji and sound files for media cleanup, unless something outside the server still links to them (another server's icon, banner, emoji or sound, a user's avatar or banner, another server's webhook avatar) or a report holds them as evidence. It also deletes members' notification settings for the server, its categories and its channels, then deletes the server row. Everything else goes by cascade: the channel release trigger claims chat attachments, and reports keep their evidence because `server_id` is `SET NULL`. Its channels' messages are purged from ScyllaDB an hour later, as after `DeleteChannel` (see [Deleted channels' messages](#deleted-channels-messages)).

Deleting one emoji or sound (`DeleteEmoji`, `DeleteSound`) frees its file the same way, with the same check (`releasable` in `chat_store.go`): unless another emoji or sound uses it, any server's icon or banner (this one's included), a user's avatar or banner or a webhook avatar links to it, or a report holds it as evidence. Releases lock the file first (`FOR NO KEY UPDATE`) and emoji and sound creates take it `FOR SHARE`, so a create or another delete racing the release is seen. Setting a user's avatar or banner takes the file `FOR SHARE` too, and refuses one already being freed. Setting a server icon or banner or a webhook avatar URL takes no lock, so such a link set at the same instant as a release can still dangle.

The transfer picker finds members with `SearchMembers`, which matches a server's members by nickname, display name or username (substring, ignoring case, prefix matches first), returns at most 50, and answers only a member of that server about that server. With `local_only` it leaves out federated members, who can't be made owner. It scans the server's members through `idx_members_server` without a text index: about 300 ms for a 200,000-member server on a laptop. Trigram indexes on `users` were slower for one- and two-letter queries, as they match most of the table.

The server's audit log goes with it, so the record of a deletion is the chat service's structured log line `server deleted`, at info level, with `server`, `server_name`, `owner` and `deleted_at`. A transfer is recorded in the server's audit log as `server.ownership_transfer` (see [AUDIT_LOG.md](AUDIT_LOG.md)).

Then `SERVER_DELETE` goes out on `meza.server.meta.{server_id}`. Every connection in the server, federated members' included, receives it, and the gateway then drops the server from those connections in memory, without a reload. A reload that read the server before the delete can't bring it back. The delete also publishes on `meza.server.access.{server_id}`, which starts the voice service's sweep: it closes the rooms of channels that no longer exist. A transfer publishes `SERVER_UPDATE` with the new `owner_id`, and `PERMISSIONS_UPDATED`.

A federated member's server list lives only in their client. READY's `server_ids` lists the servers the user is in, so a client that was away when it was removed, or when the server was deleted, finds out on reconnecting.

### Deleted Channels' Messages

A channel's messages are in ScyllaDB, which no Postgres cascade reaches. Deleting a channel, on its own or with its server, queues it in `channel_message_purges` (a `BEFORE DELETE` trigger on `channels`), and every chat replica runs the purge job (`internal/channelpurge`) every 30 seconds. An hour after the delete, long enough for a send or link preview still in flight to land, the job reads the channel's messages a page at a time, deletes the `message_replies` partitions they are listed in, then deletes the `messages` partition and the messages' link previews (`message_link_previews` has no foreign key). Reactions, pins, read states and the rest go with the channel by cascade, and its attachments are released by their own trigger.

It checks that the channel is absent from Postgres right before each delete. A queued channel that exists (which only a restore or a manual insert could cause) is left untouched, still queued but parked for a day, and logged as an error. If it is then deleted again, the trigger starts its purge over, an hour out, keeping every message held either time. It keeps every message a report holds as evidence, with its link previews, until every report listing it has `snapshot_purged_at` set, as media cleanup does for attachments (see [RUNBOOK_REPORTS.md](RUNBOOK_REPORTS.md)). The trigger records the channel's reported messages before `reports.target_channel_id` is set to NULL, and the job also checks every message it reads. A channel with held messages stays queued and is rechecked daily; once a held message is released, the ranges around those still held are deleted again. Progress (the last message read) is saved after each page and a claim is a 5-minute lease, so a replica that dies or fails is picked up where it left off. Send nonces (`message_nonces`) expire on their own after 7 days.

Tombstones: one partition tombstone for the messages, or one range tombstone per gap between held messages, and one partition tombstone per replied-to message. Channels deleted before this job existed are not queued.

---

## Auth Service

- **Password hashing**: Argon2id (`t=3, m=64MB, p=4`) — hashes the auth key received from the client
- **JWT issuance**: HMAC-SHA256 (legacy) and Ed25519 (federation-ready) dual mode
- **ConnectRPC interceptor**: Validates JWT on all authenticated RPCs

### Auth Interceptor Options

The interceptor supports: user existence checks, Ed25519 dual validation (EdDSA first, HMAC fallback, CVE-2016-5431 prevention), verification caching (SHA-256 keyed, max 50k entries), federation user blocking, device blocklist (Redis-backed), and public procedure bypass.

### Validation Pipeline

1. Extract Bearer token from Authorization header
2. Check verification cache
3. Dual validation: Ed25519 (pinned EdDSA) → HMAC fallback (pinned HS256)
4. Reject refresh tokens and federation assertion tokens
5. Check device blocklist: a revoked device gets `CodeUnauthenticated` (401). If Redis can't be read, the request is still refused, with `CodeUnavailable` (503)
6. Verify user existence (optional)
7. Block federated users (optional)
8. Inject `userID` + `deviceID` into context

---

### Account Deletion

`DeleteAccount` deletes the caller's account. It needs their password as well as their session, as `DeleteServer` does, and shares that rate limit (5 wrong passwords per user per 5 minutes; a confirmed password gives its attempt back, so deleting owned servers first doesn't use it up). A caller without a password here (federated, or already deleted) is told the password is incorrect. `CheckAccountDeletion` refuses as the deletion would, or succeeds, and deletes nothing: the app checks first, then leaves remote servers, then deletes. It is a separate RPC so that a server without it answers `Unimplemented` rather than deleting; the app then deletes first and leaves afterwards, as before. It is refused with `FailedPrecondition`, listing each server by name and ID, while the user owns a server: they transfer or delete each one first. The app lists them with links to Transfer Ownership and Delete Server. Federated shadow users can't call it: the auth service refuses them every identity RPC, and their account is deleted on their home server.

The account isn't deleted row and all. Like Discord's "Deleted User", its `users` row stays as a tombstone, with `deleted_at` set, so that nothing that points at it cascades: messages in ScyllaDB, reactions, pins, emoji and sounds the user added to other people's servers, files they sent, reports by or about them, and audit log entries all keep their author. Everything else goes in one transaction (`AuthStore.DeleteAccount`):

| What | What happens |
|---|---|
| Profile | Email, avatar, banner, bio, pronouns, theme colours, connections: cleared. Username becomes `deleted_user_<id>` (longer than a registered username can be, so never taken) and display name `Deleted User`. The username and email are free to register again. |
| Password, key bundles, recovery bundle | `user_auth` deleted: the server no longer holds their encrypted identity key. The app then signs out as logout does. |
| Sessions | Every device and refresh token deleted (push tokens with them), and the devices blocked, as for a password change: their access and media tokens are refused and their sockets closed at once. Every service's interceptor checks the user exists (chat, media, notification, voice, presence, keys, and the auth and federation handlers), so each refuses the account anyway, even if the blocklist can't be written. Channel access leaves deleted accounts out of the DMs they stay listed in, so no key is wrapped for or served to them. |
| Signing public key | Kept. Others verify the signatures on messages they already have with it, and it identifies nobody. |
| Server memberships | Removed from every server as `LeaveServer` does (roles, private channels, key envelopes, overrides that allow), with a `MEMBER_REMOVE` to each but no leave message: they didn't choose to leave any one server. |
| DMs and group DMs | Kept, with their messages, for the other people in them, who see `Deleted User`. The user stays listed in them, but their key envelopes go, and a 1:1 DM with a deleted account takes no messages or reactions (`checkDMBlock`). A new DM, message request or friend request is refused (`dm_privacy` and `friend_request_privacy` are `nobody`). |
| DMs with nobody left | Their self-DM, and any DM or group DM whose other members are all deleted accounts too, are deleted. That queues their messages' purge from ScyllaDB and releases their attachments, as for any deleted channel (report evidence stays). The deletion locks the user's DMs first, so of two members deleted at the same moment the second waits for the first and then sees its tombstone. |
| Friendships, blocks they made, read states, notification settings | Deleted. Blocks others made of them stay. |
| Personal emoji and sounds | Deleted, their files released for media cleanup with the same check as `DeleteEmoji` (kept if anything else uses them or a report holds them). |
| Avatar and banner files | Every avatar and banner the user ever uploaded, not just the current ones, released the same way: an avatar or banner URL can name any file, so only their own profile uploads count. Changing an avatar or banner (`UpdateUser`) releases the one it replaces the same way, right after saving the profile, so earlier ones don't linger while the account lives either. |
| Emoji and sounds in servers, files sent in channels | Kept: they belong to the server or the conversation now. Files sent in a channel live as long as their channel, and media cleanup frees them when it goes, or when a Space releases them. A report's evidence is kept until the report's snapshot is purged, as before. |
| Reports | Kept, by and about them, with their evidence. |
| Invites they created | Kept: the server's to revoke. |
| Federation | Nothing stored here to delete (the app tracks remote memberships). With no session, they can get no new federation assertion, so a remote instance stops refreshing their tokens. Before deleting, once `CheckAccountDeletion` has passed, the app asks each remote server it knows of to remove them (`FederationLeave`), best effort: an expired remote token is renewed with an assertion from here, which a deleted account can't get. Their shadow user there keeps the name it had, as for anyone who leaves. **Limit:** only the remote servers the deleting device knows of are left, and only if they answer in time. Elsewhere the shadow user stays a member under its old name until that server removes it, and its members' clients may go on wrapping channel keys for it (it can fetch none: its tokens can't be refreshed). A signed "account deleted" notice from here would need this server to record where its users join, which it doesn't yet (`ListFederatedMemberships` is a stub). |

A profile update can't be written onto the tombstone (`UpdateUser` skips deleted rows). A deleted account can't join or own a server, or be added to a DM or group DM: triggers on `members`, `servers` and `channel_members` refuse a deleted `users` row, taking it `FOR SHARE` so they wait for a deletion in progress. This catches a `CreateServer`, `JoinServer` or group DM add racing the deletion and a transfer to the account afterwards. Each server they were in hears a `USER_UPDATE` with the tombstone's name (clients drop the avatar they hold), then the `MEMBER_REMOVE`, on the server's member subject, whether or not the user was online. DM partners who share no server see the tombstone when they next load their DM list or the profile.

## Presence Service

Uses Redis with TTL-based heartbeat:
- `HSET presence:{user_id}` with 60s TTL
- Heartbeat renews the TTL
- Bulk presence lookup pipelines multiple `HGET` commands
- Publishes presence changes to NATS for gateway fan-out

---

## Keys Service

Manages E2EE public keys and channel key envelopes (port 8088). See [ENCRYPTION.md](./ENCRYPTION.md).

- Register user Ed25519 signing public keys
- Store/retrieve ECIES-wrapped channel key envelopes
- Key rotation with optimistic concurrency control
- Rate limit: 20 req/s, burst 40

---

## Configuration

All services use environment variables via `envconfig` with `MEZA_` prefix. No config files in production. Key vars: `LISTEN_ADDR`, `NATS_URL`, `POSTGRES_URL`, `SCYLLA_HOSTS`, `REDIS_URL`, `HMAC_SECRET`, `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.

`IMAGE_PROXY_SECRET` (at least 32 characters, the same value for chat and media) signs the URLs of images that webhook senders link to: `avatar_url` and embed `author.icon_url`. Readers' clients never load those from their own host, which would tell it who reads the channel, and when:

- Chat signs each URL when the message is posted and hands readers `/media/ext/image/{signature}/{url}`. Messages stored with a raw URL, from before this existed or while no secret was set, are signed when they are read.
- Media fetches only URLs with a valid signature: https on port 443, at most 3 redirects, each checked against internal addresses, 5 seconds and 2 MB in total, PNG, JPEG, GIF or WebP up to 2048 px a side. It stores a 96 px WebP in the bucket and redirects to it with a presigned URL.
- The first reader triggers the fetch, so the host sees one request from Meza. A stored image is never fetched again; a sender whose image changes should use a new URL. A failed fetch is retried after an hour, and clients show an initial meanwhile.
- Without the secret, messages arrive without these images. Changing it leaves images on messages already signed as initials.

---

## Observability

- **Logging**: Structured JSON via `slog` (configurable level via `MEZA_LOG_LEVEL`)
- **Metrics**: Prometheus, on every service's `/metrics`. Never put a user, server or channel ID in a label.
  - `meza_requests_total{service,method,code}`: RPCs served by auth (including federation), chat, presence, media, voice, notification and keys. `method` is the procedure (`/meza.v1.ChatService/SendMessage`), `code` the Connect code, or `ok`. A handler that panics counts as `internal`. Auth rejections are counted; requests refused before Connect's interceptors are not (the HTTP rate limiter's 429s, unary bodies that don't decode), nor are plain HTTP routes such as webhooks and media redirects.
  - `meza_request_duration_seconds{service,method}`: histogram of unary RPC time in the handler and interceptors, with buckets from 2.5ms to 2m. Streaming RPCs would be counted above, when they end, but not timed; no service has one today (live events go over the gateway's WebSocket).
  - `meza_gateway_connections`: WebSockets open on that gateway pod, including ones still authenticating. The gateway sets no limit on connections.
- **Health checks**: All services expose `GET /health` for liveness. The gateway's `GET /readyz` checks Redis; chat's checks the ScyllaDB session and fails after 30s of failed probes. Keep Scylla out of liveness: an outage would restart every pod and fix nothing.
- **ScyllaDB session**: chat and gateway probe their session every 5s, export `meza_scylla_session_healthy` (1/0), and log `scylla session unhealthy` / `still unhealthy` (every minute) / `recovered`. With one host in `MEZA_SCYLLA_HOSTS`, the driver is pinned to it, so a Scylla that advertises an unroutable `rpc_address` (its Docker IP, say) doesn't strand the pool after a restart. With several hosts, their `rpc_address` must be routable.

---

## Permission Resolution

Permission enforcement follows a 9-step resolution algorithm:

1. **Owner bypass** → all permissions granted
2. **Base** = @everyone role permissions | all assigned role permissions
3. **Administrator short-circuit** → all permissions granted
4. **Category role overrides** — aggregated allow/deny
5. **Channel role overrides** — more specific than category
6. **Category user override** — per-user at category level
7. **Channel user override** — most specific, wins over every other override
8. **Timeout** → a timed-out member keeps only `ViewChannel | ReadMessageHistory` of what is left
9. **ViewChannel denied** → returns 0

A timeout only ever removes permissions. A channel hidden from a member stays hidden while they are timed out, and one they could see stays visible, so channel keys, media access and gateway subscriptions don't change when a timeout starts or ends.

**Server-level checks** (`requirePermission` in the chat service: kick, ban, timeouts, roles, channels, server settings, invites) use the member's roles, and refuse a member whose timeout is running. So a timed-out moderator can't act against anyone, or lift their own timeout; the owner and administrators are exempt. `SetMemberRoles` checks the timeout again inside its transaction.

**Channel-scoped permissions** (overridable per-channel/category): ManageMessages, ManageEmojis, ManageSoundboard, AddReactions, ViewChannel, SendMessages, Connect, Speak, MentionEveryone, ExemptSlowMode, StreamVideo, EmbedLinks, AttachFiles, ReadMessageHistory, UseExternalEmojis, MuteMembers, DeafenMembers, MoveMembers.

**Server-only permissions** (NOT overridable): Administrator, ManageServer, ManageRoles, ManageChannels, KickMembers, BanMembers, TimeoutMembers, ManageNicknames, ViewAuditLog, ChangeNickname, CreateInvite.

Bits and masks are defined in `server/internal/permissions/permissions.go`.
`go generate` (part of `task gen`) writes them to
`client/packages/core/src/store/permissions.gen.ts`, and the CI `codegen` job
fails if that file is stale. A new bit also needs a `PERMISSION_INFO` entry and
a category in `store/permissions.ts` (the TypeScript check fails without them)
and any validation it calls for.

`permissions.Has(combined, perm)` (`hasPermission` in the client) checks one
permission. For a mask of several, use `HasAll` or `HasAny`
(`hasAllPermissions` / `hasAnyPermission`). All of them treat Administrator as
granting everything, and an empty mask as granting nothing.

---

## Rate Limiting

All services have per-IP rate limiting using in-memory token buckets:

| Endpoint Group | Rate | Burst |
|----------------|------|-------|
| Gateway WebSocket | 10 req/s | 3 |
| Auth endpoints | 5 req/s | 10 |
| Federation endpoints | 3 req/s | 5 |
| Keys endpoints | 20 req/s | 40 |

---

## Error Handling Conventions

- Use ConnectRPC error codes consistently (`CodeUnauthenticated`, `CodePermissionDenied`, `CodeNotFound`, `CodeAlreadyExists`, `CodeInvalidArgument`, `CodeInternal`)
- `CodeUnauthenticated` means the credential itself was checked and refused. When a dependency needed to check it is down, answer `CodeUnavailable`: clients renew or end the session on the former
- Wrap errors with context: `fmt.Errorf("insert message %s: %w", id, err)`
- Never expose internal error messages to clients

---

## Testing Strategy

- **Unit tests**: Table-driven tests in `_test.go` files per package
- **Integration tests**: `testcontainers-go` for PostgreSQL, ScyllaDB, Redis, NATS in Docker. Tag with `//go:build integration`
- **Load tests**: `k6` scripts in `scripts/loadtest/`
- **Security assertions**: `server/security/check-offline.sh` (from the repo
  root) needs no Docker or services. It runs the transport and denial
  classifier tests, the rate-limiter burst test and the completion verifier,
  and compile-checks the integration-tagged live suite without running it. A
  pass is not live acceptance. The live suite needs the full stack, and its
  strict runner is still outstanding work. See
  [server/security/README.md](../server/security/README.md). An inherited
  `GOFLAGS` or `-run` filter can select zero tests and still exit 0, so check
  what actually ran.
- **Vulnerability scan**: `govulncheck` is pinned in `tools/go.mod`, a
  separate module so it stays out of the graph it scans. Run it with
  `go -C tools tool govulncheck -C "$PWD/server" ./...` (from the repo root);
  there is nothing to install. In CI it is advisory: findings show as a
  warning and a PR comment, never a failing check, and the pre-push hook
  doesn't run it. Exit code 3 means
  findings. A panic is no verdict, not a clean scan. govulncheck reports
  reachable vulnerabilities, while Dependabot and `pnpm audit` count the whole
  dependency graph, so the numbers differ.

- **Postgres store tests**: the tests in `server/internal/store` that use
  `newTestPool` run against the Postgres in `MEZA_TEST_POSTGRES_URL`, each in
  its own throwaway database. They skip without it, except in CI (`CI` set),
  where the server job starts a Postgres and a missing URL fails them.

When a test is meant to touch a real database, confirm it actually ran
(`go test -count=1 -v`). Cached or skipped results look like passes.

Live security tests run into the real rate limiter. A 429, 5xx, transport
error or Connect `Unavailable` must never count as an authorization denial:
require the expected Connect code *and* the matching HTTP status.

---

## Build and Run

The Go version (1.27.5) must stay the same in `server/go.mod`, both server
Dockerfiles and the docs; CI reads it from `go.mod`. The media service links
libvips through CGO, so building it needs a C compiler and libvips development
headers. The other services build with `CGO_ENABLED=0`.

```bash
# Build all services
go build -o bin/ ./cmd/...

# Run a service
MEZA_NATS_URL=nats://localhost:4222 ./bin/gateway

# Hot reload (development)
air -c .air.toml
```
