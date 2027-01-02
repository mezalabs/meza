export type { Device } from '@meza/gen/meza/v1/auth_pb.ts';
export type {
  FriendRequestEntry,
  ReplyEntry,
  Report,
  Space,
  SpaceCapabilities,
  SpaceEntry,
} from '@meza/gen/meza/v1/chat_pb.ts';
export {
  ReportCategory,
  ReportStatus,
  ResolveAction,
  SpaceEntryKind,
  SpaceRetention,
} from '@meza/gen/meza/v1/chat_pb.ts';
export { UploadPurpose } from '@meza/gen/meza/v1/media_pb.ts';
export type {
  Attachment,
  AuditLogEntry,
  Channel,
  ChannelGroup,
  CustomEmoji,
  DMChannel,
  Invite,
  LinkEmbed,
  Member,
  PermissionOverride,
  Role,
  Server,
  ServerSystemMessageConfig,
  SoundboardSound,
  User,
  Webhook,
  WebhookDelivery,
} from '@meza/gen/meza/v1/models_pb.ts';
// Re-export protobuf enums used by UI
export {
  ChannelType,
  MessageType,
  WebhookDeliveryOutcome,
} from '@meza/gen/meza/v1/models_pb.ts';
export { PresenceStatus } from '@meza/gen/meza/v1/presence_pb.ts';
// API — auth
export { deleteAccount } from './api/account.ts';
export {
  changePassword,
  finalizeRegistration,
  getFreshProfile,
  getProfile,
  getRecoveryBundle,
  getSalt,
  listDevices,
  login,
  logout,
  type OtherDevices,
  ProfileNotFoundError,
  recoverAccount,
  refreshAccessToken,
  refreshOwnProfile,
  register,
  revokeAllOtherDevices,
  revokeDevice,
  toStoredUser,
  updateProfile,
} from './api/auth.ts';
// API — chat
export {
  acceptFriendRequest,
  acceptMessageRequest,
  ackMessage,
  acknowledgeRules,
  addChannelMember,
  addReaction,
  banMember,
  blockUser,
  cancelFriendRequest,
  completeOnboarding,
  createChannel,
  createChannelGroup,
  createEmoji,
  createGroupDMChannel,
  createInvite,
  createOrGetDMChannel,
  createRole,
  createServer,
  createServerFromTemplate,
  createSound,
  // Webhooks
  createWebhook,
  declineFriendRequest,
  declineMessageRequest,
  deleteChannel,
  deleteChannelGroup,
  deleteEmoji,
  deleteMessage,
  deletePermissionOverride,
  deleteRole,
  deleteServer,
  deleteSound,
  deleteWebhook,
  editMessage,
  findMissingChannel,
  getEffectivePermissions,
  getMessages,
  getMessagesByIDs,
  getPinnedMessages,
  getReactions,
  getReplies,
  getServer,
  getSystemMessageConfig,
  getWebhook,
  joinServer,
  kickMember,
  leaveServer,
  listAuditLog,
  listBans,
  listBlocks,
  listChannelGroups,
  listChannelMembers,
  listChannels,
  listChannelWebhooks,
  listDMChannels,
  listEmojis,
  listFriendRequests,
  listFriends,
  listInvites,
  listMembers,
  listMessageRequests,
  listPermissionOverrides,
  listReports,
  listRoles,
  listServerSounds,
  listServers,
  listServerWebhooks,
  listUserEmojis,
  listUserSounds,
  listWebhookDeliveries,
  MEMBER_PAGE_SIZE,
  moveChannel,
  pinCursor,
  pinMessage,
  type ReportCategoryKey,
  refreshFriends,
  regenerateWebhookSecret,
  regenerateWebhookToken,
  removeChannelMember,
  removeFriend,
  removeReaction,
  removeTimeout,
  removeWebhookSecret,
  reorderRoles,
  reportMessage,
  reportUser,
  resolveInvite,
  resolveReport,
  reverseDecline,
  revokeInvite,
  searchMembers,
  sendFriendRequest,
  sendMessage,
  sendTestWebhookMessage,
  setMemberRoles,
  setPermissionOverride,
  setWebhookIncludeExcerpts,
  syncChannelPermissions,
  timeoutMember,
  transferServerOwnership,
  type UploadedFile,
  unbanMember,
  unblockUser,
  unpinMessage,
  updateChannel,
  updateChannelGroup,
  updateEmoji,
  updateMember,
  updateRole,
  updateServer,
  updateSound,
  updateSystemMessageConfig,
  updateWebhook,
} from './api/chat.ts';
// API — federation
export {
  createFederationAssertion,
  federationJoin,
  federationLeave,
  mapFederationError,
  recoverLegacySpoke,
  resolveRemoteInvite,
  resolveSpokeInvitePreview,
  validateFederationUrl,
} from './api/federation.ts';
export {
  spokeAckMessage,
  spokeAddReaction,
  spokeDeleteMessage,
  spokeEditMessage,
  spokeRemoveReaction,
  spokeSendMessage,
} from './api/federation-chat.ts';
export {
  getSpokeTransport,
  removeSpokeTransport,
} from './api/federation-transport.ts';
// API — key distribution
export { getPublicKeys, requestChannelKeys } from './api/keys.ts';
// API — media
export {
  completeUpload,
  createUpload,
  type EncryptedUploadResult,
  fetchEncryptedMedia,
  getDownloadURL,
  getGitHubAvatarURL,
  getMediaURL,
  getWebhookImageURL,
  raiseMediaPriority,
  resolveIconUrl,
  uploadEncryptedFile,
  uploadFile,
} from './api/media.ts';
export {
  MediaPriority,
  type MediaTaskOptions,
  makeMediaQueue,
} from './api/media-queue.ts';
export {
  prefetchMediaToken,
  useMediaTokenStore,
} from './api/media-token.ts';
export {
  beginLatestFetch,
  isLatestFresh,
  markStale,
} from './api/message-freshness.ts';
export {
  loadNewerMessages,
  loadOlderMessages,
} from './api/message-history.ts';
// API — notification
export {
  getNotificationPreferences,
  getVAPIDPublicKey,
  type NotifyPrefPatch,
  updateNotificationPreference,
} from './api/notification.ts';
// API — outbox
export { deliverText, queueText, retryText } from './api/outbox.ts';
// API — presence
export {
  clearStatusOverride,
  getBulkPresence,
  getMyPresence,
  getPresence,
  setStatusOverride,
  updatePresence,
} from './api/presence.ts';
// API — profile
export {
  getMutualFriends,
  getMutualServers,
  getUserVoiceActivity,
  type StoredServer,
  type VoiceActivity,
} from './api/profile.ts';
export { markChannelRead, markMessagesRead } from './api/read-state.ts';
// API — Spaces
export {
  clearSpaceResolveCache,
  createSpaceFolder,
  decryptSpaceAttachment,
  describeSpaceError,
  disableSpace,
  enableSpace,
  loadSpaceFolder,
  moveSpaceEntry,
  refreshOpenSpaces,
  refreshSpace,
  removeSpaceEntry,
  renameSpaceEntry,
  resolveSpaceEntries,
  type SpaceErrorInfo,
  SpaceErrorReason,
  shareSpaceEntries,
  spaceErrorInfo,
  uploadToSpace,
} from './api/spaces.ts';
// API — voice
export {
  getStreamPreviewToken,
  getVoiceChannelState,
  isVoiceAccessDenied,
  joinVoiceChannel,
  leaveVoiceChannel,
  mapVoiceError,
} from './api/voice.ts';
export type { LoginMaterial } from './auth/boundary-storage.ts';
export { prepareLoginMaterial } from './auth/login-material.ts';
export { CapacitorBadgeAdapter } from './badge/capacitor-adapter.ts';
export { ElectronBadgeAdapter } from './badge/electron-adapter.ts';
// Badge
export type { BadgeAdapter } from './badge/sync.ts';
export { startBadgeSync, stopBadgeSync } from './badge/sync.ts';
// Constants
export { LOBBY_SERVER_ID } from './constants.ts';
// Crypto — E2EE static channel key operations
export {
  type AttachmentInfo,
  type AttachmentMeta,
  // File encryption
  acquireBlobURL,
  acquireCachedBlobURL,
  aesGcmDecrypt,
  aesGcmEncrypt,
  base64ToUint8,
  bootstrapSession,
  buildEditedContent,
  buildMessageContent,
  buildSpaceShareContent,
  type CachedKeyRecord,
  ChannelKeyUnavailableError,
  cachePublicKey,
  canEditContent,
  clearChannelKeyCache,
  clearCryptoStorage,
  clearVerification,
  computeFingerprint,
  computeSafetyNumber,
  createIdentity,
  createInviteKeyBundle,
  type DerivedKeys,
  decryptAndUpdateMessage,
  decryptAndUpdateMessages,
  decryptFetchedMessages,
  decryptFile,
  decryptMessage,
  decryptPayload,
  decryptRecoveryBundle,
  deriveKeys,
  deriveRecoveryKey,
  deriveRecoveryVerifier,
  deriveVoiceKey,
  deserializeIdentity,
  distributeKeyToMember,
  type EncryptedMessage,
  edToX25519Public,
  edToX25519Secret,
  encryptFile,
  encryptMessage,
  encryptPayload,
  encryptRecoveryBundle,
  fetchAndCacheChannelKeys,
  flushChannelKeys,
  formatSafetyNumber,
  generateChannelKey,
  generateFileKey,
  generateIdentityKeypair,
  generateImageThumbnail,
  generateRecoveryPhrase,
  generateVideoThumbnail,
  getCachedChannelIds,
  getChannelKey,
  getChannelKeysForServer,
  getIdentity,
  getLatestKeyVersion,
  getVerificationStatus,
  hasChannelKey,
  type IdentityKeypair,
  importChannelKeys,
  importInviteKeyBundle,
  initChannelKeys,
  isSessionReady,
  isVerificationValid,
  type KeyCacheResult,
  lazyInitChannelKey,
  loadAllVerifications,
  loadCachedChannelKeys,
  loadKeyBundle,
  MAX_SPACE_REFS,
  markVerified,
  onCrossTabTeardown,
  onKeyChanged,
  onSessionReady,
  type ParsedMessageContent,
  parseMessageContent,
  peekBlobURL,
  persistIdentity,
  provisionChannelKeyBatched,
  pruneStaleVerifications,
  redistributeChannelKeys,
  registerPublicKey,
  releaseAllBlobURLs,
  releaseBlobURL,
  restoreIdentity,
  rotateChannelKey,
  type SpaceRef,
  safeParseMessageText,
  serializeIdentity,
  signMessage,
  storeKeyBundle,
  teardownSession,
  uint8ToBase64,
  unwrapChannelKey,
  unwrapFileKey,
  type VerificationRecord,
  validateRecoveryPhrase,
  verifySignature,
  wrapChannelKey,
  wrapFileKey,
  wrapKeyForMembers,
} from './crypto/index.ts';
export { replaceIdentityMaterial } from './crypto/session.ts';
// Gateway
export {
  connect as gatewayConnect,
  disconnect as gatewayDisconnect,
  sendTyping as gatewaySendTyping,
} from './gateway/gateway.ts';
// Gateway — spoke
export {
  cleanupSpoke,
  connectSpoke,
  disconnectAllSpokes,
  disconnectSpoke,
  reconnectAllSpokes,
} from './gateway/spoke-gateway.ts';
export * from './keybinds/index.ts';
export type { StoredEmoji } from './lib/emojiCache.ts';
export {
  clearEmojiCache,
  initEmojiCachePersistence,
  loadEmojiCache,
} from './lib/emojiCache.ts';
// Emoji data & search
export type {
  EmojiGroup,
  ShortcodeMap,
  UnicodeEmoji,
} from './lib/emojiData.ts';
export {
  applySkinTone,
  getAllUnicodeEmojis,
  getEmojiGroups,
  getShortcodes,
  loadEmojiData,
} from './lib/emojiData.ts';
export type {
  CustomSearchResult,
  SearchResult,
  UnicodeSearchResult,
} from './lib/emojiSearch.ts';
export { searchEmojis } from './lib/emojiSearch.ts';
export type { FrequentEmojiEntry } from './lib/frequentEmojis.ts';
export {
  clearFrequentEmojis,
  getFrequentEmojis,
  recordUsage,
} from './lib/frequentEmojis.ts';
// Twemoji
export { charToTwemojiFilename, getTwemojiUrl } from './lib/twemoji.ts';
// Notification rules and preferences
export {
  type ChannelPlace,
  channelPlace,
  decideForMessage,
  loadNotificationPreferences,
  resolveChannel,
  scopedPrefs,
  setNotificationPref,
  visibleUnreadCount,
} from './notify/prefs.ts';
export {
  decideNotify,
  defaultPref,
  isMutedAt,
  type NotifyLevel,
  type NotifyPref,
  type NotifyScope,
  prefKey,
  type ResolvedPrefs,
  resolvePrefs,
} from './notify/rules.ts';
// Onboarding templates
export {
  SERVER_TEMPLATES,
  type ServerTemplate,
  type TemplateChannel,
  type TemplateChannelGroup,
  type TemplateRole,
} from './onboarding/templates.ts';
// Push notifications
export { startPushRegistration } from './push/push-manager.ts';
export type { PushAdapter, PushSubscriptionDetails } from './push/types.ts';
// Sound
export type { SoundType } from './sound/catalog.ts';
export {
  deafenSound,
  holdMicSound,
  micSound,
  roomDisconnectedSound,
  SOUND_TYPES,
  streamViewerSound,
} from './sound/catalog.ts';
export { playSound } from './sound/playSound.ts';
export { soundManager } from './sound/SoundManager.ts';
export {
  describeSpaceNameProblem,
  namesForDangerCheck,
  SPACE_MAX_NAME_LENGTH,
  type SpaceNameProblem,
  spaceNameKey,
  suggestFreeName,
  validateSpaceName,
} from './spaces/names.ts';
// Stores
export type {
  AudioSettingsActions,
  AudioSettingsState,
  NoiseCancellationMode,
} from './store/audioSettings.ts';
export {
  participantGain,
  useAudioSettingsStore,
} from './store/audioSettings.ts';
export type {
  AuthActions,
  AuthState,
  ConnectionPlatform,
  StoredUser,
  StoredUserConnection,
} from './store/auth.ts';
export {
  boundOwner,
  currentAuth,
  detachAuth,
  hydrateAuth,
  isClosedBoundary,
  PLATFORM_LABELS,
  useAuthStore,
} from './store/auth.ts';
export type { BlockActions, BlockState } from './store/blocks.ts';
export { useBlockStore } from './store/blocks.ts';
export type {
  ChannelGroupActions,
  ChannelGroupState,
} from './store/channel-groups.ts';
export { useChannelGroupStore } from './store/channel-groups.ts';
export type { ChannelActions, ChannelState } from './store/channels.ts';
export {
  findChannel,
  serverChannelIds,
  useChannelStore,
} from './store/channels.ts';
export type { DMActions, DMState } from './store/dms.ts';
export { useDMStore } from './store/dms.ts';
export type { EmojiActions, EmojiState } from './store/emojis.ts';
export { useEmojiStore } from './store/emojis.ts';
// Stores — federation
export type {
  FederationActions,
  FederationState,
  SpokeConnection,
  SpokeConnectionStatus,
} from './store/federation.ts';
export { useFederationStore } from './store/federation.ts';
export { onServerForgotten } from './store/forget-server.ts';
export type { FriendActions, FriendState } from './store/friends.ts';
export { useFriendStore } from './store/friends.ts';
export type {
  GatewayActions,
  GatewayState,
  GatewayStatus,
} from './store/gateway.ts';
export { useGatewayStore } from './store/gateway.ts';
export type { InviteState } from './store/invite.ts';
export { useInviteStore } from './store/invite.ts';
export type {
  KeybindOverridesActions,
  KeybindOverridesState,
} from './store/keybindOverrides.ts';
export { useKeybindOverridesStore } from './store/keybindOverrides.ts';
export type { LayoutPreferencesState } from './store/layoutPreferences.ts';
export { useLayoutPreferencesStore } from './store/layoutPreferences.ts';
export type { RoleLike, Standing } from './store/memberPermissions.ts';
export {
  assignableRoles,
  canModerate,
  canSetRoles,
  memberStanding,
  roleAssignBlock,
  unassignableHeldRole,
} from './store/memberPermissions.ts';
export type { MemberActions, MemberState } from './store/members.ts';
export { useMemberStore } from './store/members.ts';
export type {
  MessageActions,
  MessageState,
  PagingStatus,
} from './store/messages.ts';
export { useMessageStore } from './store/messages.ts';
export { useNotificationPrefsStore } from './store/notificationPrefs.ts';
export type {
  BadgeMode,
  NotificationSettingsActions,
  NotificationSettingsState,
} from './store/notificationSettings.ts';
export { useNotificationSettingsStore } from './store/notificationSettings.ts';
export { type OutgoingMessage, useOutboxStore } from './store/outbox.ts';
export type {
  PermissionOverrideActions,
  PermissionOverrideState,
} from './store/permission-overrides.ts';
export { usePermissionOverrideStore } from './store/permission-overrides.ts';
export type {
  PermCategory,
  PermissionKey,
} from './store/permissions.ts';
export {
  ALL_PERMISSIONS,
  CATEGORY_META,
  CHANNEL_SCOPED_PERMISSIONS,
  CHANNEL_TYPE_CATEGORIES,
  DEFAULT_EVERYONE_PERMISSIONS,
  hasAllPermissions,
  hasAnyPermission,
  hasPermission,
  PERMISSION_INFO,
  PERMISSIONS_BY_CATEGORY,
  Permissions,
  SAFE_EVERYONE_PERMISSIONS,
  validateChannelScoped,
  validatePermissions,
} from './store/permissions.ts';
export type { PinActions, PinState } from './store/pins.ts';
export { usePinStore } from './store/pins.ts';
export type {
  PresenceActions,
  PresenceState,
  StatusOverride,
} from './store/presence.ts';
export { usePresenceStore } from './store/presence.ts';
export type { ReactionActions, ReactionState } from './store/reactions.ts';
export { useReactionStore } from './store/reactions.ts';
export type { ReadStateActions, ReadStateState } from './store/read-state.ts';
export { useReadStateStore } from './store/read-state.ts';
export type { RoleActions, RoleState } from './store/roles.ts';
export { useRoleStore } from './store/roles.ts';
export type { ServerActions, ServerState } from './store/servers.ts';
export { useServerStore } from './store/servers.ts';
export type { SoundActions, SoundState } from './store/sounds.ts';
export { useSoundStore } from './store/sounds.ts';
export type {
  ChannelSpaceView,
  SpaceActions,
  SpaceFolderView,
  SpaceState,
} from './store/spaces.ts';
export { useSpaceStore } from './store/spaces.ts';
export type {
  ContentHint,
  ScreenSharePresetKey,
  StreamSettingsActions,
  StreamSettingsState,
  TrackContentHint,
  ViewerQuality,
} from './store/streamSettings.ts';
export { useStreamSettingsStore } from './store/streamSettings.ts';
export type {
  Toast,
  ToastActions,
  ToastState,
  ToastVariant,
} from './store/toasts.ts';
export { useToastStore } from './store/toasts.ts';
export type { TypingActions, TypingState } from './store/typing.ts';
export { useTypingStore } from './store/typing.ts';
export type { UsersActions, UsersState } from './store/users.ts';
export { PROFILE_MAX_AGE_MS, useUsersStore } from './store/users.ts';
// Stores — voice
export type {
  VoiceActions,
  VoiceRestore,
  VoiceState,
} from './store/voice.ts';
export { startsMuted, useVoiceStore } from './store/voice.ts';
// Stores — voice participants
export type {
  RoomParticipant,
  SnapshotParticipant,
  VoiceChannelParticipant,
  VoiceParticipantsActions,
  VoiceParticipantsState,
} from './store/voiceParticipants.ts';
export { useVoiceParticipantsStore } from './store/voiceParticipants.ts';
export * from './tiling/index.ts';
// Types — Electron API
export type {
  ElectronAPI,
  OriginalGif,
  ScreenSource,
  UpdateCheckResult,
  UpdateStatus,
  UpdateUrgency,
} from './types/electron.d.ts';
export {
  imageDimensions,
  isAnimatedImageBytes,
} from './utils/animated-image.ts';
export { base64UrlToBytes, bytesToBase64Url } from './utils/base64url.ts';
export type {
  DropOver,
  MovableChannel,
  MoveTarget,
  SidebarSection,
} from './utils/channel-move.ts';
export {
  companionIds,
  dropTarget,
  groupForSidebar,
  isNoopMove,
  keyboardMoveTarget,
  planChannelMove,
  sidebarSections,
} from './utils/channel-move.ts';
export {
  CHAT_IMAGE_MAX_HEIGHT,
  CHAT_IMAGE_MAX_WIDTH,
} from './utils/chat-image-box.ts';
// Utils
export type { DeepLinkInvite } from './utils/deep-link.ts';
export {
  applyDeepLinkInvite,
  buildDeepLinkUrl,
  parseDeepLink,
} from './utils/deep-link.ts';
export { getDMDisplayName, isGroupDM, isSelfDM } from './utils/dm.ts';
export { hapticCommit } from './utils/haptics.ts';
export { canRunGiga, supportsAudioWorklet } from './utils/hardware.ts';
export {
  hideKeyboard,
  onKeyboardWillHide,
  onKeyboardWillShow,
} from './utils/keyboard.ts';
export {
  originMediaQuery,
  resolveMediaUrl,
  useMediaCredential,
} from './utils/media-url.ts';
export type { MessageMentions } from './utils/mentions.ts';
export {
  anchorCorrection,
  anchorRowIndex,
  MESSAGE_PAGE_SIZE,
  MESSAGE_WINDOW_MAX,
  newestMessageId,
  pagingNeed,
  type ScrollAnchor,
} from './utils/message-paging.ts';
export type { DetectedOS } from './utils/os-detection.ts';
export {
  detectOS,
  isMemoryConstrained,
  isMobileOS,
} from './utils/os-detection.ts';
export type { PendingPushNav } from './utils/pending-channel.ts';
export {
  clearPendingPushNav,
  consumePendingPushNav,
  setPendingPushNav,
} from './utils/pending-channel.ts';
export {
  getApiOrigin,
  getAppOrigin,
  getBaseUrl,
  isCapacitor,
  isElectron,
} from './utils/platform.ts';
export {
  needsPortableImage,
  toPortableImage,
} from './utils/portable-image.ts';
export {
  noteAppLeft,
  noteAppResumed,
  useRetrySignal,
} from './utils/retry-signal.ts';
export {
  MAX_FILENAME_LENGTH,
  sanitizeFilename,
  stripInvisibleControls,
  truncateCodePoints,
} from './utils/safeText.ts';
export { formatRelativeTime, toISO } from './utils/time.ts';
// Voice — rejoin after a restart, crash or lost connection
export {
  classifyVoiceRejoinError,
  clearVoiceRejoin,
  isVoiceRejoinFresh,
  loadVoiceRejoin,
  saveVoiceRejoin,
  VOICE_REJOIN_DEADLINE_MS,
  VOICE_REJOIN_HEARTBEAT_MS,
  VOICE_REJOIN_STEP_TIMEOUT_MS,
  type VoiceRejoinRecord,
  voicePresenceOf,
  voiceRejoinDelay,
} from './voice/rejoin.ts';
