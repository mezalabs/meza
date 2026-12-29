/**
 * Crypto module public API.
 *
 * Static channel key E2EE: key derivation, identity management,
 * channel key operations, message encrypt/decrypt, and persistence.
 */

export {
  acquireBlobURL,
  acquireCachedBlobURL,
  peekBlobURL,
  releaseAllBlobURLs,
  releaseBlobURL,
  setBlobRetainLimit,
} from './blob-urls.ts';
export {
  ChannelKeyUnavailableError,
  clearChannelKeyCache,
  distributeKeyToMember,
  fetchAndCacheChannelKeys,
  flushChannelKeys,
  getCachedChannelIds,
  getChannelKey,
  getChannelKeysForServer,
  getLatestKeyVersion,
  hasChannelKey,
  importChannelKeys,
  initChannelKeys,
  isBusy,
  lazyInitChannelKey,
  loadCachedChannelKeys,
  provisionChannelKey,
  provisionChannelKeyBatched,
  redistributeChannelKeys,
  rotateChannelKey,
  setKeyRecipientGuard,
  wrapKeyForMembers,
} from './channel-keys.ts';
export {
  createIdentity,
  persistIdentity,
  registerPublicKey,
  restoreIdentity,
} from './credentials.ts';
export {
  decryptAndUpdateMessage,
  decryptAndUpdateMessages,
  decryptFetchedMessages,
} from './decrypt-store.ts';
export {
  deriveVerificationCode,
  generateRecoveryKeypair,
  unwrapIdentityFromRecovery,
  wrapIdentityForRecovery,
} from './device-recovery.ts';
export {
  decryptFile,
  encryptFile,
  generateFileKey,
  unwrapFileKey,
  wrapFileKey,
} from './file-encryption.ts';
export {
  createInviteKeyBundle,
  importInviteKeyBundle,
} from './invite-keys.ts';
export {
  cachePublicKey,
  clearVerification,
  getVerificationStatus,
  isVerificationValid,
  type KeyCacheResult,
  markVerified,
  onKeyChanged,
  pruneStaleVerifications,
} from './key-monitor.ts';
export {
  aesGcmDecrypt,
  aesGcmEncrypt,
  type DerivedKeys,
  deriveKeys,
} from './keys.ts';
export {
  type AttachmentInfo,
  type AttachmentMeta,
  base64ToUint8,
  buildEditedContent,
  buildMessageContent,
  buildSpaceShareContent,
  canEditContent,
  decryptMessage,
  type EncryptedMessage,
  encryptMessage,
  MAX_SPACE_REFS,
  type ParsedMessageContent,
  parseMessageContent,
  type SpaceRef,
  safeParseMessageText,
  uint8ToBase64,
} from './messages.ts';
export {
  clearAesKeyCache,
  decryptPayload,
  deriveVoiceKey,
  deserializeIdentity,
  edToX25519Public,
  edToX25519Secret,
  encryptPayload,
  generateChannelKey,
  generateIdentityKeypair,
  type IdentityKeypair,
  rejectLowOrderPoint,
  serializeIdentity,
  signMessage,
  unwrapChannelKey,
  verifySignature,
  wrapChannelKey,
} from './primitives.ts';
export {
  mayHoldPrivateChannelKey,
  type PrivateChannelAccess,
} from './private-channel-recipients.ts';
export {
  decryptRecoveryBundle,
  deriveRecoveryKey,
  deriveRecoveryVerifier,
  encryptRecoveryBundle,
  generateRecoveryPhrase,
  validateRecoveryPhrase,
} from './recovery.ts';
export {
  computeFingerprint,
  computeSafetyNumber,
  formatSafetyNumber,
} from './safety-number.ts';
export {
  bootstrapSession,
  getIdentity,
  isSessionReady,
  onCrossTabTeardown,
  onSessionReady,
  teardownSession,
} from './session.ts';
export {
  type CachedKeyRecord,
  clearCryptoStorage,
  loadAllVerifications,
  loadChannelKeys,
  loadKeyBundle,
  storeChannelKeys,
  storeKeyBundle,
  type VerificationRecord,
} from './storage.ts';
export {
  generateImageThumbnail,
  generateVideoThumbnail,
} from './thumbnails.ts';
