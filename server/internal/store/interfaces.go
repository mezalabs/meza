package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/notifyprefs"
	"github.com/mezalabs/meza/internal/permissions"
)

// ErrNotFound is a sentinel error returned when a requested entity does not exist.
var ErrNotFound = models.ErrNotFound

// ErrFileUnavailable refuses an avatar or banner URL naming a file that is
// being freed.
var ErrFileUnavailable = errors.New("file is no longer available")

// ErrAlreadyExists is a sentinel error returned when a unique constraint is violated.
var ErrAlreadyExists = errors.New("already exists")

// ErrInvalidTransition is a sentinel error returned when a state-machine
// transition is rejected (e.g. resolving an already-resolved report).
var ErrInvalidTransition = errors.New("invalid state transition")

// ErrUnknownRole is returned by SetMemberRoles when a requested role is not
// one of the server's roles.
var ErrUnknownRole = errors.New("unknown role")

// ErrOwnershipChanged is returned by DeleteServer and TransferServerOwnership
// when the caller no longer owns the server, or, for a transfer, the new owner
// is no longer a member with a local account.
var ErrOwnershipChanged = errors.New("server ownership changed")

// ErrMemberIsOwner is returned by RemoveMember and CreateBanAndRemoveMember
// when the user to remove owns the server, as they may since a transfer the
// caller's own check didn't see.
var ErrMemberIsOwner = errors.New("member owns the server")

// ErrRolesChanged is returned by SetMemberRoles when it loses a lock conflict
// with a concurrent change; retrying is safe.
var ErrRolesChanged = errors.New("roles changed concurrently")

// RoleChange is what SetMemberRoles authorizes, read inside its transaction
// with the server's roles and both members locked, so no role edit, reorder or
// role assignment can land between the check and the write.
type RoleChange struct {
	Caller    []*models.Role // the caller's roles (@everyone is never among them)
	Held      []*models.Role // the target's roles now
	Requested []*models.Role // the target's roles after the change

	CallerTimedOut bool // the caller's timeout is running
}

// UpdateUserParams holds parameters for updating a user's profile.
type UpdateUserParams struct {
	UserID               string
	DisplayName          *string
	AvatarURL            *string
	EmojiScale           *float32
	Bio                  *string
	Pronouns             *string
	BannerURL            *string
	ThemeColorPrimary    *string
	ThemeColorSecondary  *string
	SimpleMode           *bool
	AudioPreferences     *models.AudioPreferences
	DMPrivacy            *string
	Connections          []models.UserConnection
	FriendRequestPrivacy *string
	ProfilePrivacy       *string
}

// AuthStorer provides access to user authentication data in Postgres.
type AuthStorer interface {
	CreateUser(ctx context.Context, user *models.User, authKeyHash string, salt []byte, encryptedBundle models.EncryptedBundle) (*models.User, error)
	// GetUserByID returns an error wrapping ErrNotFound if there is no such user.
	GetUserByID(ctx context.Context, userID string) (*models.User, error)
	GetUsersByIDs(ctx context.Context, userIDs []string) ([]*models.User, error)
	// GetUserDisplayName returns just display name and username for a user — a
	// narrow PK lookup that skips the JSONB decodes GetUserByID does. Used on
	// the notification hot path where only these fields are needed.
	GetUserDisplayName(ctx context.Context, userID string) (displayName, username string, err error)
	UpdateUser(ctx context.Context, params UpdateUserParams) (*models.User, error)
	GetAuthDataByUserID(ctx context.Context, userID string) (*models.AuthData, error)
	GetUserByEmail(ctx context.Context, email string) (*models.User, *models.AuthData, error)
	GetUserByUsername(ctx context.Context, username string) (*models.User, *models.AuthData, error)
	GetSalt(ctx context.Context, email string) ([]byte, error)
	GetSaltByUsername(ctx context.Context, username string) ([]byte, error)
	// CreateSession stores a signed-in device and its refresh token together, so
	// that a revocation sees both or neither. authKeyHash is the one the sign-in
	// was checked against; if it has been replaced since, nothing is stored and
	// ErrCredentialsChanged is returned.
	CreateSession(ctx context.Context, device *models.Device, authKeyHash, tokenHash string, expiresAt time.Time) error
	// StoreRefreshToken is for sessions without a device row (federation); other
	// sign-ins use CreateSession.
	StoreRefreshToken(ctx context.Context, tokenHash, userID, deviceID string, expiresAt time.Time) error
	// RotateRefreshToken replaces a refresh token with a new one for the same
	// user and device, atomically: if it fails, the old token still works.
	// Returns an error wrapping ErrNotFound if the old token is unknown, used
	// or expired; any other error says nothing about the token.
	RotateRefreshToken(ctx context.Context, oldHash, newHash string, expiresAt time.Time) error
	DeleteRefreshTokensByUser(ctx context.Context, userID string) error
	GetKeyBundle(ctx context.Context, userID string) (*models.EncryptedBundle, error)
	// ChangePassword replaces the credentials and, in the same transaction, ends
	// every session except keepDeviceID's. It returns the devices signed out,
	// whose access and media tokens the caller must block. Pass the same hash
	// twice to keep the password and its sessions and only save new bundles.
	// Returns ErrCredentialsChanged if oldAuthKeyHash is no longer current.
	ChangePassword(ctx context.Context, userID, oldAuthKeyHash, newAuthKeyHash string, newSalt []byte, newBundle models.EncryptedBundle, keepDeviceID string) (endedDevices []string, err error)
	GetRecoveryBundle(ctx context.Context, email string) (recoveryBundle, recoveryIV []byte, err error)
	// RecoverAccount atomically verifies the recovery verifier and resets credentials.
	// verifyVerifier is called with the stored hash inside the transaction; if it returns
	// false, the transaction is rolled back and ErrInvalidRecoveryProof is returned.
	// It ends every session except the excluded devices', like ChangePassword.
	RecoverAccount(ctx context.Context, email, newAuthKeyHash string, newSalt []byte, newBundle models.EncryptedBundle, verifyVerifier func(storedHash []byte) bool, excludeDeviceIDs ...string) (userID string, endedDevices []string, err error)
	// DeleteAccount deletes a local account, keeping its users row as a
	// tombstone; see the implementation and docs/SERVER.md (Account Deletion).
	DeleteAccount(ctx context.Context, userID, authKeyHash string) (*DeletedAccount, error)
	// CheckAccountDeletable refuses as DeleteAccount would for servers the
	// user still owns (*OwnsServersError), deleting nothing.
	CheckAccountDeletable(ctx context.Context, userID string) error
}

// ChatStorer provides access to server/channel/member data in Postgres.
type ChatStorer interface {
	CreateServer(ctx context.Context, name, ownerID string, iconURL *string, defaultChannelPrivacy bool) (*models.Server, error)
	GetServer(ctx context.Context, serverID string) (*models.Server, error)
	UpdateServer(ctx context.Context, serverID string, name, iconURL, welcomeMessage, rules *string, onboardingEnabled, rulesRequired, defaultChannelPrivacy *bool, bannerURL *string) (*models.Server, error)
	// DeleteServer deletes ownerID's server and, by cascade, everything in
	// it; reports keep their evidence (server_id SET NULL). In the same
	// transaction it releases the channels' Spaces and claims the server's
	// own files (icon, banner, emoji, sounds) for media cleanup. Returns
	// ErrOwnershipChanged unless ownerID owns serverID.
	DeleteServer(ctx context.Context, serverID, ownerID string) error
	// TransferServerOwnership makes newOwnerID the owner of fromOwnerID's
	// server: it returns ErrOwnershipChanged unless fromOwnerID owns the
	// server and newOwnerID is a member with a local (non-federated) account
	// at that moment. A removal of newOwnerID racing it either goes first,
	// or returns ErrMemberIsOwner (see refuseOwner).
	TransferServerOwnership(ctx context.Context, serverID, fromOwnerID, newOwnerID string) (*models.Server, error)
	ListServers(ctx context.Context, userID string) ([]*models.Server, error)
	ListAllServers(ctx context.Context) ([]*models.Server, error)
	CreateChannel(ctx context.Context, serverID, name string, channelType int, isPrivate bool, channelGroupID string) (*models.Channel, error)
	GetChannel(ctx context.Context, channelID string) (*models.Channel, error)
	GetChannelAndCheckMembership(ctx context.Context, channelID, userID string) (*models.Channel, bool, error)
	ListChannels(ctx context.Context, serverID, userID string) ([]*models.Channel, error)
	UpdateChannel(ctx context.Context, channelID string, name, topic *string, position *int, isPrivate *bool, slowModeSeconds *int, isDefault *bool, channelGroupID, contentWarning *string) (*models.Channel, error)
	// UpdateChannelPrivacy atomically updates the channel and manages the
	// ViewChannel permission override on @everyone. When toggling to private it
	// upserts a deny override; when toggling to public it removes it. Both
	// operations run in a single transaction so the channel state and permission
	// overrides are always consistent.
	UpdateChannelPrivacy(ctx context.Context, channelID string, name, topic *string, position *int, isPrivate *bool, slowModeSeconds *int, isDefault *bool, channelGroupID, contentWarning *string, oldIsPrivate bool, everyoneRoleID string, viewChannelPerm int64, memberID string) (*models.Channel, error)
	// MoveChannel moves a channel into a category ("" for none) before
	// another channel ("" for last) and renumbers the server's positions
	// atomically. It returns every channel it changed. See ChatStore.MoveChannel.
	MoveChannel(ctx context.Context, serverID, channelID, groupID, beforeID string, mayCopyOverrides bool) ([]*models.Channel, error)
	DeleteChannel(ctx context.Context, channelID string) error
	// CreateVoiceChannelWithCompanion atomically creates a voice channel and its companion text channel.
	CreateVoiceChannelWithCompanion(ctx context.Context, serverID, name string, isPrivate bool, channelGroupID string) (voiceCh *models.Channel, textCh *models.Channel, err error)
	// DeleteChannelWithCompanion deletes a voice channel and its companion text channel atomically.
	DeleteChannelWithCompanion(ctx context.Context, voiceChannelID, companionChannelID string) error
	// IsVoiceTextCompanion checks if a channel is a companion text channel for a voice channel.
	IsVoiceTextCompanion(ctx context.Context, channelID string) (bool, error)
	// UpdateCompanionChannel copies a voice channel's name and topic to its companion text channel.
	UpdateCompanionChannel(ctx context.Context, companionID string, name, topic *string) error
	AddMember(ctx context.Context, userID, serverID string) error
	// RemoveMember also drops the user's channel memberships and key envelopes
	// in the server, atomically.
	RemoveMember(ctx context.Context, userID, serverID string) error
	IsMember(ctx context.Context, userID, serverID string) (bool, error)
	GetMemberCount(ctx context.Context, serverID string) (int, error)
	ListMembers(ctx context.Context, serverID string, after string, limit int) ([]*models.Member, error)
	// SearchMembers finds members by nickname, display name or username,
	// prefix matches first, at most limit (DefaultMemberSearchResults if 0,
	// capped at MaxMemberSearchResults).
	SearchMembers(ctx context.Context, serverID, query string, limit int, localOnly bool) ([]*models.Member, error)
	GetUserChannels(ctx context.Context, userID string) ([]string, error)
	GetMember(ctx context.Context, userID, serverID string) (*models.Member, error)
	ListMemberUserIDs(ctx context.Context, serverID string) ([]string, error)
	// DM channel operations.
	CreateDMChannel(ctx context.Context, userID1, userID2, dmStatus, dmInitiatorID string) (*models.Channel, bool, error)
	ListDMChannelsWithParticipants(ctx context.Context, userID string) ([]*models.DMChannelWithParticipants, error)
	CreateGroupDMChannel(ctx context.Context, creatorID, name string, participantIDs []string) (*models.Channel, error)
	GetDMChannelByPairKey(ctx context.Context, userID1, userID2 string) (*models.Channel, error)
	UpdateDMStatus(ctx context.Context, channelID, status string) error
	ListPendingDMRequests(ctx context.Context, recipientID string) ([]*models.DMChannelWithParticipants, error)
	ShareAnyServer(ctx context.Context, userID1, userID2 string) (bool, error)
	GetMutualServers(ctx context.Context, userID1, userID2 string) ([]*models.Server, error)
	// GetDMOtherParticipantID also says whether their account was deleted.
	GetDMOtherParticipantID(ctx context.Context, channelID, userID string) (otherID string, deleted bool, err error)
	// Channel member operations for private channels.
	AddChannelMember(ctx context.Context, channelID, userID string) error
	RemoveChannelMember(ctx context.Context, channelID, userID string) error
	ListChannelMembers(ctx context.Context, channelID string) ([]*models.Member, error)
	ListChannelParticipantIDs(ctx context.Context, channelID string) ([]string, error)
	CountChannelMembers(ctx context.Context, channelID string) (int, error)
	IsChannelMember(ctx context.Context, channelID, userID string) (bool, error)
	ClearChannelMembers(ctx context.Context, channelID string) error
	SetMemberTimeout(ctx context.Context, serverID, userID string, timedOutUntil *time.Time) error
	SetMemberNickname(ctx context.Context, serverID, userID, nickname string) error
	// Onboarding operations.
	AcknowledgeRules(ctx context.Context, userID, serverID string) (time.Time, error)
	CompleteOnboarding(ctx context.Context, userID, serverID string, channelIDs, roleIDs []string) (time.Time, []string, []string, error)
	CheckRulesAcknowledged(ctx context.Context, userID, serverID string) (bool, error)
	GetDefaultChannels(ctx context.Context, serverID string) ([]*models.Channel, error)
	GetSelfAssignableRoles(ctx context.Context, serverID string) ([]*models.Role, error)
	CreateServerFromTemplate(ctx context.Context, params CreateServerFromTemplateParams) (*models.Server, []*models.Channel, []*models.Role, []*models.ChannelGroup, error)
	SetPermissionsSynced(ctx context.Context, channelID string, synced bool) error
	// SyncChannelToCategory atomically deletes all channel-level overrides and
	// marks the channel as synced.
	SyncChannelToCategory(ctx context.Context, channelID string) error
	DeleteChannelGroupWithSnapshot(ctx context.Context, channelGroupID string) error
	// System message configuration.
	GetSystemMessageConfig(ctx context.Context, serverID string) (*models.ServerSystemMessageConfig, error)
	UpsertSystemMessageConfig(ctx context.Context, serverID string, opts UpsertSystemMessageConfigOpts) (*models.ServerSystemMessageConfig, error)
}

// UpsertSystemMessageConfigOpts holds optional fields for upserting system message config.
type UpsertSystemMessageConfigOpts struct {
	WelcomeChannelID *string
	ModLogChannelID  *string
	JoinEnabled      *bool
	JoinTemplate     *string
	LeaveEnabled     *bool
	LeaveTemplate    *string
	KickEnabled      *bool
	KickTemplate     *string
	BanEnabled       *bool
	BanTemplate      *string
	TimeoutEnabled   *bool
	TimeoutTemplate  *string
}

// InviteStorer provides access to invite data in Postgres.
type InviteStorer interface {
	CreateInvite(ctx context.Context, serverID, creatorID string, maxUses int, expiresAt *time.Time, encryptedChannelKeys, channelKeysIV []byte) (*models.Invite, error)
	GetInvite(ctx context.Context, code string) (*models.Invite, error)
	ConsumeInvite(ctx context.Context, code string) (*models.Invite, error)
	RevokeInvite(ctx context.Context, code string) error
	ListInvites(ctx context.Context, serverID string) ([]*models.Invite, error)
}

// RoleStorer provides access to role data in Postgres.
type RoleStorer interface {
	CreateRole(ctx context.Context, role *models.Role) (*models.Role, error)
	GetRole(ctx context.Context, roleID string) (*models.Role, error)
	GetRolesByIDs(ctx context.Context, roleIDs []string, serverID string) ([]*models.Role, error)
	ListRoles(ctx context.Context, serverID string) ([]*models.Role, error)
	UpdateRole(ctx context.Context, roleID string, name *string, permissions *int64, color *int, isSelfAssignable *bool) (*models.Role, error)
	DeleteRole(ctx context.Context, roleID string) error
	ReorderRoles(ctx context.Context, serverID string, roleIDs []string, callerPosition int) ([]*models.Role, error)
	GetMemberRoles(ctx context.Context, userID, serverID string) ([]*models.Role, error)
	// RoleHoldersOf returns the members of serverID with an assigned role
	// granting perm or Administrator. Neither @everyone nor ownership counts.
	RoleHoldersOf(ctx context.Context, serverID string, perm int64) ([]string, error)
	// SetMemberRoles replaces userID's roles with roleIDs on behalf of
	// callerID. A non-nil authorize runs inside the transaction, against the
	// locked state; its error is returned as is and nothing is written.
	SetMemberRoles(ctx context.Context, callerID, userID, serverID string, roleIDs []string, authorize func(RoleChange) error) error
}

// BlockStorer provides access to user block data in Postgres.
type BlockStorer interface {
	BlockUser(ctx context.Context, blockerID, blockedID string) error
	BlockUserTx(ctx context.Context, tx pgx.Tx, blockerID, blockedID string) error
	UnblockUser(ctx context.Context, blockerID, blockedID string) error
	IsBlockedEither(ctx context.Context, userA, userB string) (bool, error)
	// ListBlockedEither returns everyone userID blocked or was blocked by.
	ListBlockedEither(ctx context.Context, userID string) ([]string, error)
	ListBlocks(ctx context.Context, blockerID string) ([]string, error)
	ListBlocksWithUsers(ctx context.Context, blockerID string) ([]*models.User, error)
}

// CreateReportOpts holds inputs for inserting a report row.
type CreateReportOpts struct {
	ID                        string
	ReporterID                string
	TargetUserID              string
	TargetMessageID           string
	TargetChannelID           string
	ServerID                  string
	SnapshotContent           string
	SnapshotAuthorUsername    string
	SnapshotAuthorDisplayName string
	SnapshotAttachments       []byte // marshaled JSONB
	SnapshotMessageEditedAt   *time.Time
	Category                  string
	Reason                    string
	IdempotencyKey            string
}

// AppendResolutionOpts holds inputs for appending a row to report_resolutions.
type AppendResolutionOpts struct {
	ID          string
	ReportID    string
	ModeratorID string
	Action      string // resolved | dismissed | reopen
	Note        string
}

// ReportStorer provides access to in-app content report data in Postgres.
type ReportStorer interface {
	// CreateReport inserts a single report row. Returns ErrAlreadyExists if
	// the partial-unique guard on (reporter, target_message_id) WHERE status='open'
	// is hit, OR if an idempotency_key collision is detected.
	CreateReport(ctx context.Context, opts CreateReportOpts) (*models.Report, error)
	GetReport(ctx context.Context, id string) (*models.Report, error)
	ListReportsByServer(ctx context.Context, serverID, status, cursor string, limit int) ([]*models.Report, string, error)
	ListPlatformReports(ctx context.Context, status, cursor string, limit int) ([]*models.Report, string, error)
	ListReportsByReporter(ctx context.Context, reporterID, cursor string, limit int) ([]*models.Report, string, error)
	// ResolveReport selects-for-update inside an internally-managed transaction,
	// verifies the current status, updates the row to the new status (clearing
	// claimed_by/claimed_at on resolve/dismiss), and appends a resolution audit row.
	ResolveReport(ctx context.Context, reportID, moderatorID, action, note string) (*models.Report, error)
	// AcknowledgeReport sets acknowledged_at to now if currently null.
	AcknowledgeReport(ctx context.Context, reportID, moderatorID string) error
	ListResolutions(ctx context.Context, reportID string) ([]*models.ReportResolution, error)
}

// FriendStorer provides access to friendship data in Postgres.
type FriendStorer interface {
	SendFriendRequest(ctx context.Context, requesterID, addresseeID string) (autoAccepted bool, err error)
	AcceptFriendRequest(ctx context.Context, addresseeID, requesterID string) error
	DeclineFriendRequest(ctx context.Context, addresseeID, requesterID string) error
	CancelFriendRequest(ctx context.Context, requesterID, addresseeID string) error
	RemoveFriend(ctx context.Context, userA, userB string) error
	AreFriends(ctx context.Context, userA, userB string) (bool, error)
	ListFriendsWithUsers(ctx context.Context, userID string) ([]*models.User, error)
	ListIncomingRequestsWithUsers(ctx context.Context, userID string) ([]*models.FriendRequest, error)
	ListOutgoingRequestsWithUsers(ctx context.Context, userID string) ([]*models.FriendRequest, error)
	CountPendingOutgoingRequests(ctx context.Context, userID string) (int, error)
	RemoveFriendshipsByUser(ctx context.Context, userID, otherID string) error
	RemoveFriendshipsByUserTx(ctx context.Context, tx pgx.Tx, userID, otherID string) error
	GetMutualFriends(ctx context.Context, userID1, userID2 string) ([]*models.User, error)
}

// BanStorer provides access to ban data in Postgres.
type BanStorer interface {
	// CreateBanAndRemoveMember atomically bans a user AND removes their membership.
	// This crosses the member domain but is necessary for atomicity.
	// callerPosition is re-checked inside the transaction to prevent TOCTOU races.
	CreateBanAndRemoveMember(ctx context.Context, ban *models.Ban, callerPosition int) error
	CreateBan(ctx context.Context, ban *models.Ban) (bool, error)
	IsBanned(ctx context.Context, serverID, userID string) (bool, error)
	DeleteBan(ctx context.Context, serverID, userID string) error
	ListBans(ctx context.Context, serverID string) ([]*models.Ban, error)
}

// PinStorer provides access to pinned message data in Postgres.
type PinStorer interface {
	// PinMessage pins the message unless it already is, and returns the pin as
	// stored: its time is the database's, the clock GetPinnedMessages pages by.
	PinMessage(ctx context.Context, channelID, messageID, pinnedBy string) (*models.PinnedMessage, error)
	UnpinMessage(ctx context.Context, channelID, messageID string) error
	// GetPinnedMessages pages newest first, before the given time or, if nil,
	// from the newest. A first-page bound from the app server's clock would
	// hide new pins whenever the database's clock runs ahead of it.
	GetPinnedMessages(ctx context.Context, channelID string, before *time.Time, limit int) ([]*models.PinnedMessage, error)
	IsPinned(ctx context.Context, channelID, messageID string) (bool, error)
}

// EmojiStorer provides access to custom emoji data in Postgres.
type EmojiStorer interface {
	CreateEmoji(ctx context.Context, emoji *models.Emoji, maxPersonal, maxServer int) (*models.Emoji, error)
	GetEmoji(ctx context.Context, emojiID string) (*models.Emoji, error)
	GetEmojisByIDs(ctx context.Context, emojiIDs []string) ([]*models.Emoji, error)
	ListEmojis(ctx context.Context, serverID string) ([]*models.Emoji, error)
	ListEmojisByUser(ctx context.Context, userID string) ([]*models.Emoji, error)
	UpdateEmoji(ctx context.Context, emojiID string, name *string) (*models.Emoji, error)
	DeleteEmoji(ctx context.Context, emojiID string) error
	CountEmojisByServer(ctx context.Context, serverID string) (int, error)
	CountEmojisByUser(ctx context.Context, userID string) (int, error)
}

// SoundboardStorer provides access to soundboard sound data in Postgres.
type SoundboardStorer interface {
	CreateSound(ctx context.Context, sound *models.SoundboardSound, maxPersonal, maxServer int) (*models.SoundboardSound, error)
	GetSound(ctx context.Context, soundID string) (*models.SoundboardSound, error)
	ListSoundsByUser(ctx context.Context, userID string) ([]*models.SoundboardSound, error)
	ListSoundsByServer(ctx context.Context, serverID string) ([]*models.SoundboardSound, error)
	UpdateSound(ctx context.Context, soundID string, upd models.SoundboardSoundUpdate) (*models.SoundboardSound, error)
	DeleteSound(ctx context.Context, soundID string) error
}

// ReactionStorer provides access to message reaction data in Postgres.
type ReactionStorer interface {
	AddReaction(ctx context.Context, r *models.Reaction) error
	RemoveReaction(ctx context.Context, channelID, messageID, userID, emoji string) error
	GetReactionGroups(ctx context.Context, channelID string, messageIDs []string, callerID string) (map[string][]*models.ReactionGroup, error)
	CountUniqueEmojis(ctx context.Context, channelID, messageID string) (int, error)
	RemoveAllMessageReactions(ctx context.Context, channelID, messageID string) error
}

// GetMessagesOpts holds cursor and limit options for GetMessages.
type GetMessagesOpts struct {
	Before string
	After  string
	Around string
	Limit  int
}

// MessageStorer provides access to message data in ScyllaDB.
type MessageStorer interface {
	InsertMessage(ctx context.Context, msg *models.Message) error
	GetMessage(ctx context.Context, channelID, messageID string) (*models.Message, error)
	GetMessages(ctx context.Context, channelID string, opts GetMessagesOpts) ([]*models.Message, bool, error)
	EditMessage(ctx context.Context, channelID, messageID string, encryptedContent []byte, mentionedUserIDs, mentionedRoleIDs []string, mentionEveryone bool, editedAt time.Time, keyVersion uint32) error
	DeleteMessage(ctx context.Context, channelID, messageID string) error
	BulkDeleteMessages(ctx context.Context, channelID string, messageIDs []string) error
	GetMessagesByIDs(ctx context.Context, channelID string, messageIDs []string) (map[string]*models.Message, error)
	LatestMessageID(ctx context.Context, channelID string) (string, error)
	UnreadAfter(ctx context.Context, channelID, afterMessageID, userID string) (models.Unread, error)
	InsertReplyIndex(ctx context.Context, channelID, replyToID, messageID, authorID string, createdAt time.Time) error
	DeleteReplyIndex(ctx context.Context, channelID, replyToID, messageID string) error
	GetReplies(ctx context.Context, channelID, messageID string, limit int) ([]*models.ReplyEntry, int, error)

	// ClaimSendNonce claims a send nonce for its sender, atomically: of any
	// number of concurrent claims, one wins. When an earlier claim holds the
	// nonce it is returned instead, with claimed false.
	ClaimSendNonce(ctx context.Context, claim *models.SendNonce) (held *models.SendNonce, claimed bool, err error)
	// GetSendNonce reads the claim on a nonce, nil for none. Unlike a claim it
	// takes no transaction, for a repeat waiting on another send.
	GetSendNonce(ctx context.Context, authorID, nonce string) (*models.SendNonce, error)
	// MarkSendNonceStored records that the claim's message is stored, and
	// when it was created, for repeats to be answered with.
	MarkSendNonceStored(ctx context.Context, claim *models.SendNonce, createdAt time.Time) error
	// TakeOverSendNonce makes held the caller's claim from claimedAt, keeping
	// its message ID, if held is still the claim on its nonce.
	TakeOverSendNonce(ctx context.Context, held *models.SendNonce, claimedAt time.Time) (bool, error)
	// ReleaseSendNonce drops claim, if it is still the claim on its nonce.
	ReleaseSendNonce(ctx context.Context, claim *models.SendNonce) error
}

// ChannelPurgeStorer is the Postgres side of purging deleted channels'
// messages: the queue of channels to purge (channel_message_purges) and the
// checks made before anything is deleted.
type ChannelPurgeStorer interface {
	// ClaimDuePurge takes up the channel that has been due longest, keeping
	// other callers off it for lease. It returns nil when none is due.
	ClaimDuePurge(ctx context.Context, lease time.Duration) (*models.ChannelPurge, error)
	// SavePurge records p's progress and makes it due again after dueIn.
	SavePurge(ctx context.Context, p *models.ChannelPurge, dueIn time.Duration) error
	// FinishPurge drops a channel from the queue.
	FinishPurge(ctx context.Context, channelID string) error
	// ChannelExists reports whether the channel is still in Postgres.
	ChannelExists(ctx context.Context, channelID string) (bool, error)
	// HeldMessages returns those of messageIDs that a report still holds as
	// evidence: listed by a report whose snapshot has not been purged.
	HeldMessages(ctx context.Context, messageIDs []string) ([]string, error)
}

// ChannelMessagePurger deletes a deleted channel's messages from Scylla. It
// never checks the channel is gone: its caller must.
type ChannelMessagePurger interface {
	// ScanChannelMessages reads up to limit of the channel's messages older
	// than before ("" for the newest), newest first.
	ScanChannelMessages(ctx context.Context, channelID, before string, limit int) ([]models.MessageRef, error)
	// DeleteReplyPartitions deletes the reply index partitions of the
	// channel's replied-to messages replyToIDs.
	DeleteReplyPartitions(ctx context.Context, channelID string, replyToIDs []string) error
	// DeleteChannelMessagesExcept deletes every message of the channel but
	// those in keep: the whole partition when keep is empty.
	DeleteChannelMessagesExcept(ctx context.Context, channelID string, keep []string) error
}

// ReadStateStorer provides access to channel read state data in Postgres.
type ReadStateStorer interface {
	UpsertReadState(ctx context.Context, userID, channelID, messageID string) error
	GetReadState(ctx context.Context, userID, channelID string) (*models.ReadState, error)
	GetReadStates(ctx context.Context, userID string) ([]models.ReadState, error)
	// UnreadStarts says, for channels the user has no read state in, from when
	// on messages count as unread. Channels where none do are left out.
	UnreadStarts(ctx context.Context, userID string, channelIDs []string) (map[string]time.Time, error)
	MarkServerAsRead(ctx context.Context, userID string, channelIDs []string, messageIDs []string) error
}

// AuditLogFilter narrows ListEntries. Empty fields don't filter.
type AuditLogFilter struct {
	Before  string // only entries with an ID below this (the paging cursor)
	Action  string // only this action
	ActorID string // only this moderator's entries
}

// AuditLogStorer provides access to audit log data in Postgres.
type AuditLogStorer interface {
	CreateEntry(ctx context.Context, entry *models.AuditLogEntry) error
	ListEntries(ctx context.Context, serverID string, filter AuditLogFilter, limit int) ([]*models.AuditLogEntry, error)
	DeleteEntriesBefore(ctx context.Context, cutoff time.Time, limit int) (int64, error)
}

// DeviceStorer provides access to device/push-token data in Postgres.
type DeviceStorer interface {
	// UpsertDevice saves a device of a live session; it returns
	// ErrSessionEnded if the device has no live refresh token.
	UpsertDevice(ctx context.Context, device *models.Device) error
	GetDevice(ctx context.Context, userID, deviceID string) (*models.Device, error)
	GetUserDevices(ctx context.Context, userID string) ([]*models.Device, error)
	GetPushEnabledDevices(ctx context.Context, userID string) ([]*models.Device, error)
	GetPushEnabledDevicesForUsers(ctx context.Context, userIDs []string) (map[string][]*models.Device, error)
	// DeleteDevice and DeleteAllOtherDevices also delete the devices' refresh
	// tokens, which would otherwise outlive the blocklist entry.
	DeleteDevice(ctx context.Context, userID, deviceID string) error
	DeleteAllOtherDevices(ctx context.Context, userID, currentDeviceID string) ([]string, error)
	// DisablePush turns push off for a device and clears its push token and
	// web-push subscription, once the push service has dropped address (its
	// token or endpoint). It does nothing if the device has moved on to
	// another address since.
	DisablePush(ctx context.Context, userID, deviceID, address string) error
	TouchLastSeen(ctx context.Context, userID, deviceID string) error
	PruneStaleWebDevices(ctx context.Context, olderThan time.Duration) (int64, error)
}

// DeviceBlockRetryStorer persists device blocks that failed, for retry.
type DeviceBlockRetryStorer interface {
	EnqueueDeviceBlock(ctx context.Context, deviceID string, until, nextAttempt time.Time) error
	DueDeviceBlocks(ctx context.Context, now time.Time, limit int) ([]PendingDeviceBlock, error)
	RescheduleDeviceBlock(ctx context.Context, deviceID string, attempts int, nextAttempt time.Time) error
	DeleteDeviceBlock(ctx context.Context, deviceID string) error
}

// NotificationPreferenceStorer provides access to notification preference data in Postgres.
type NotificationPreferenceStorer interface {
	GetPreferences(ctx context.Context, userID string) ([]*models.NotificationPreference, error)
	GetPreference(ctx context.Context, userID, scopeType, scopeID string) (*models.NotificationPreference, error)
	GetScopedPreferencesForUsers(ctx context.Context, userIDs []string, serverID, categoryID, channelID string) (map[string]*notifyprefs.Scoped, error)
	UpsertPreference(ctx context.Context, pref *models.NotificationPreference) error
	DeletePreference(ctx context.Context, userID, scopeType, scopeID string) error
}

// LinkPreviewStorer provides access to link preview data in Postgres.
type LinkPreviewStorer interface {
	UpsertLinkPreview(ctx context.Context, lp *models.LinkPreview) error
	GetLinkPreviewsByHashes(ctx context.Context, urlHashes []string) (map[string]*models.LinkPreview, error)
	SetMessageEmbeds(ctx context.Context, channelID, messageID string, urlHashes []string) error
	DeleteMessageEmbeds(ctx context.Context, channelID, messageID string) error
	BulkDeleteMessageEmbeds(ctx context.Context, channelID string, messageIDs []string) error
	GetEmbedsForMessages(ctx context.Context, channelID string, messageIDs []string) (map[string][]*models.LinkPreview, error)
}

// ChannelGroupStorer provides access to channel group data in Postgres.
type ChannelGroupStorer interface {
	CreateChannelGroup(ctx context.Context, group *models.ChannelGroup) (*models.ChannelGroup, error)
	GetChannelGroup(ctx context.Context, groupID string) (*models.ChannelGroup, error)
	ListChannelGroups(ctx context.Context, serverID string) ([]*models.ChannelGroup, error)
	UpdateChannelGroup(ctx context.Context, groupID string, name *string, position *int) (*models.ChannelGroup, error)
	DeleteChannelGroup(ctx context.Context, groupID string) error
}

// ChannelOverrides holds the separated override data for permission resolution.
type ChannelOverrides struct {
	GroupRoleOverrides   []permissions.Override // category-level role overrides
	ChannelRoleOverrides []permissions.Override // channel-level role overrides
	GroupUserOverride    *permissions.Override  // category-level user override (at most one per user)
	ChannelUserOverride  *permissions.Override  // channel-level user override (at most one per user)
}

// PermissionOverrideStorer provides access to permission override data in Postgres.
type PermissionOverrideStorer interface {
	SetOverride(ctx context.Context, override *models.PermissionOverride) (*models.PermissionOverride, error)
	DeleteOverride(ctx context.Context, targetID, roleID string) error
	DeleteOverrideByUser(ctx context.Context, targetID, userID string) error
	ListOverridesByTarget(ctx context.Context, targetID string) ([]*models.PermissionOverride, error)
	DeleteAllChannelOverrides(ctx context.Context, channelID string) error
	CopyCategoryOverridesToChannel(ctx context.Context, channelGroupID, channelID string) error
	// GetOverridesForChannelGroups returns the role- and user-scoped overrides
	// targeting each channel group, keyed by group ID. Only the Group* fields of
	// ChannelOverrides are populated. Used to resolve ViewChannel at the
	// category level so gated categories can be filtered from ListChannelGroups.
	GetOverridesForChannelGroups(ctx context.Context, groupIDs []string, roleIDs []string, userID string) (map[string]*ChannelOverrides, error)
}

// ChannelAccessStorer says who may see a channel, and what members' permissions
// resolve from. ChannelPermissionStore implements it, with the one channel
// access rule.
type ChannelAccessStorer interface {
	GetChannelView(ctx context.Context, channelID, userID string) (*ChannelView, error)
	PermissionInput(ctx context.Context, userID, serverID, channelID string) (*PermissionInput, error)
}

// FederationStorer provides access to federation data in Postgres.
type FederationStorer interface {
	// IsFederatedUser checks if a user ID belongs to a federated shadow user.
	IsFederatedUser(ctx context.Context, userID string) (bool, error)

	// LookupShadowUserID returns the local user ID for a federated shadow user
	// identified by (homeServer, remoteUserID). Returns "", nil if not found.
	LookupShadowUserID(ctx context.Context, homeServer, remoteUserID string) (string, error)

	// FederationJoinTx atomically creates/updates a shadow user, checks bans,
	// and adds guild membership; joined reports whether it is a new member.
	// Returns store.ErrBannedFromServer if banned.
	FederationJoinTx(ctx context.Context, homeServer, remoteUserID, displayName, avatarURL, serverID string) (user *models.User, joined bool, err error)

	// UpdateShadowUserProfile updates the display name and avatar URL on a shadow user.
	UpdateShadowUserProfile(ctx context.Context, userID, displayName, avatarURL string) error
}

// KeyEnvelope represents a single ECIES-wrapped channel key for a user.
type KeyEnvelope struct {
	UserID   string
	Envelope []byte // 93 bytes: version(1) || ephemeral_pub(32) || nonce(12) || wrapped_key(48)
}

// VersionedEnvelope is a key envelope tagged with its version.
type VersionedEnvelope struct {
	KeyVersion uint32
	Envelope   []byte
}

// KeyEnvelopeStorer provides access to static channel key envelope data in Postgres.
type KeyEnvelopeStorer interface {
	RegisterPublicKey(ctx context.Context, userID string, publicKey []byte) error
	GetPublicKeys(ctx context.Context, userIDs []string) (map[string][]byte, error)
	StoreKeyEnvelopes(ctx context.Context, channelID string, version uint32, envelopes []KeyEnvelope) error
	GetKeyEnvelopes(ctx context.Context, channelID string, userID string) ([]VersionedEnvelope, error)
	// RotateChannelKey atomically increments the key version and stores new envelopes.
	// Returns the new version. Fails if expectedVersion doesn't match current.
	RotateChannelKey(ctx context.Context, channelID string, expectedVersion uint32, envelopes []KeyEnvelope) (uint32, error)
	// HasChannelKeyVersion reports whether the channel has at least one key version
	// entry, meaning it has been set up for E2EE encryption.
	HasChannelKeyVersion(ctx context.Context, channelID string) (bool, error)
}

// WebhookStorer provides access to webhook data in Postgres.
type WebhookStorer interface {
	CreateWebhook(ctx context.Context, webhook *models.Webhook) error
	GetWebhook(ctx context.Context, webhookID string) (*models.Webhook, error)
	GetWebhookWithToken(ctx context.Context, webhookID string) (*models.Webhook, error)
	UpdateWebhook(ctx context.Context, webhookID string, name, avatarURL *string, includeExcerpts *bool) (*models.Webhook, error)
	// RenameWebhookFrom renames a webhook only while its name is still from,
	// so it never overwrites a name someone chose. Reports whether it did.
	RenameWebhookFrom(ctx context.Context, webhookID, from, to string) (bool, error)
	DeleteWebhook(ctx context.Context, webhookID string) error
	ListByChannel(ctx context.Context, channelID string) ([]*models.Webhook, error)
	ListByServer(ctx context.Context, serverID string) ([]*models.Webhook, error)
	UpdateTokenHash(ctx context.Context, webhookID string, newHash []byte) error
	SetSigningSecret(ctx context.Context, webhookID, secret string) error
	CountByChannel(ctx context.Context, channelID string) (int, error)
	CountByServer(ctx context.Context, serverID string) (int, error)
	// Delivery logs
	InsertDelivery(ctx context.Context, delivery *models.WebhookDelivery) error
	ListDeliveries(ctx context.Context, webhookID string, limit int) ([]*models.WebhookDelivery, error)
	RecentDeliveries(ctx context.Context, webhookIDs []string, perWebhook int) (map[string][]*models.WebhookDelivery, error)
	CleanupOldDeliveries(ctx context.Context, webhookID string, keepCount int) error
}

// MediaAccessChecker verifies whether a user may access (download) an attachment.
// Returns nil if access is allowed, store.ErrNotFound if denied (to avoid leaking
// existence), or another error on unexpected failures.
type MediaAccessChecker interface {
	CheckAttachmentAccess(ctx context.Context, attachment *models.Attachment, userID string) error
}

// SpaceStorer provides access to Spaces: the channel file index, its tree,
// and the message references that decide how long a captured file lives.
type SpaceStorer interface {
	EnableSpace(ctx context.Context, channelID, actorID string) (*models.ChannelSpace, bool, error)
	DisableSpace(ctx context.Context, channelID string) (*models.ChannelSpace, bool, error)
	GetSpace(ctx context.Context, channelID string) (*models.ChannelSpace, error)
	GetEntry(ctx context.Context, channelID, entryID string) (*models.SpaceEntry, error)
	ListFolder(ctx context.Context, channelID, folderID, cursor string, limit int) (*models.SpaceEntry, []*models.SpaceEntry, string, error)
	GetAncestors(ctx context.Context, channelID, entryID string) ([]*models.SpaceEntry, error)
	ResolveEntries(ctx context.Context, channelID string, ids []string) (map[string]*models.SpaceEntry, error)
	CreateFolder(ctx context.Context, channelID, parentID, name, creatorID string) (*SpaceMutation, error)
	AttachUpload(ctx context.Context, p SpaceAttachUploadParams) (*SpaceMutation, error)
	MoveEntry(ctx context.Context, p SpaceMoveParams) (*SpaceMutation, error)
	RenameEntry(ctx context.Context, channelID, entryID string, expectedVersion int64, name string) (*SpaceMutation, error)
	RemoveEntry(ctx context.Context, channelID, entryID string, expectedVersion int64) (*SpaceMutation, error)
	ReserveCapture(ctx context.Context, channelID, messageID, authorID string, attachmentIDs []string) (bool, error)
	FinalizeCapture(ctx context.Context, channelID, messageID string) (*SpaceMutation, error)
	AbandonCapture(ctx context.Context, channelID, messageID string) error
	BeginSourceDeletion(ctx context.Context, channelID, messageID string) (bool, *SpaceMutation, error)
	CompleteSourceDeletion(ctx context.Context, channelID, messageID string) error
	ListUnsettled(ctx context.Context, olderThan time.Time, limit int) ([]models.SpaceUnsettledMessage, error)
	TouchUnsettled(ctx context.Context, channelID, messageID string) error
	OldestUnsettledAge(ctx context.Context) (time.Duration, error)
	ReleaseChannel(ctx context.Context, channelID string) error
}

// MediaStorer provides access to attachment data in Postgres.
type MediaStorer interface {
	CreateAttachment(ctx context.Context, attachment *models.Attachment) (*models.Attachment, error)
	GetAttachment(ctx context.Context, id string) (*models.Attachment, error)
	GetAttachmentsByIDs(ctx context.Context, attachmentIDs []string) (map[string]*models.Attachment, error)
	CountPendingByUploader(ctx context.Context, uploaderID string) (int, error)
	TransitionToProcessing(ctx context.Context, id, uploaderID string) (*models.Attachment, error)
	UpdateAttachmentCompleted(ctx context.Context, id string, sizeBytes int64, contentType string, width, height int, thumbnailKey string, microThumbnailData string, encryptedKey []byte, isSpoiler bool) error
	DeleteAttachment(ctx context.Context, id string) error
	FindOrphanedUploads(ctx context.Context, before time.Time, limit int) ([]*models.Attachment, error)
	ResetAttachmentToPending(ctx context.Context, id string) error
	LinkAttachments(ctx context.Context, ids []string, channelID string) error
	ClaimUnlinkedAttachments(ctx context.Context, olderThan time.Time, limit int) ([]*models.Attachment, error)
	ClaimReleasedAttachments(ctx context.Context, releasedBefore time.Time, limit int) ([]*models.Attachment, error)
	FindStaleDeletingAttachments(ctx context.Context, before time.Time, limit int) ([]*models.Attachment, error)
	DeleteClaimedAttachment(ctx context.Context, id string) error
	ReleaseMessageAttachments(ctx context.Context, channelID string, ids []string) error
}
