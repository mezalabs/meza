package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"connectrpc.com/connect"
	"github.com/nats-io/nats.go"
	"github.com/redis/go-redis/v9"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/email"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

type authService struct {
	store                store.AuthStorer
	deviceStore          store.DeviceStorer
	chatStore            store.ChatStorer
	friendStore          store.FriendStorer
	blockStore           blockChecker         // Hides profiles across a block; nil skips the check
	hmacSecret           string               // HMAC secret for anti-enumeration (fake salts/recovery bundles)
	ed25519Keys          *auth.Ed25519Keys    // Ed25519 keys for JWT signing
	instanceURL          string               // This instance's public URL
	registrationDisabled bool                 // Spoke: block local user registration
	redisClient          *redis.Client        // Optional Redis client for rate limiting
	tokenBlocklist       *auth.TokenBlocklist // Optional blocklist for revoked devices
	blockRetrier         *deviceBlockRetrier  // Blocks ended sessions' devices, retrying failures
	nc                   *nats.Conn           // NATS connection for publishing recovery events
	emailSender          email.Sender         // Email sender for OTP
}

func newAuthService(s store.AuthStorer, ds store.DeviceStorer, hmacSecret string, ed25519Keys *auth.Ed25519Keys) *authService {
	return &authService{store: s, deviceStore: ds, hmacSecret: hmacSecret, ed25519Keys: ed25519Keys}
}

// recoveryRateLimit checks per-email rate limiting for recovery endpoints.
// Returns a connect error if the limit is exceeded, nil otherwise.
const recoveryRateLimitMax = 5
const recoveryRateLimitTTL = 1 * time.Hour

func (s *authService) checkRecoveryRateLimit(ctx context.Context, email, endpoint string) error {
	if s.redisClient == nil {
		return connect.NewError(connect.CodeUnavailable, errors.New("recovery temporarily unavailable"))
	}
	key := fmt.Sprintf("ratelimit:recovery:%s:%s", endpoint, email)
	count, err := s.redisClient.Incr(ctx, key).Result()
	if err != nil {
		slog.Error("recovery rate limit incr", "err", err, "email_hash", hashEmailForLog(email))
		return connect.NewError(connect.CodeUnavailable, errors.New("recovery temporarily unavailable"))
	}
	if count == 1 {
		// Only set TTL on first increment (key creation) to prevent sliding-window TOCTOU
		s.redisClient.Expire(ctx, key, recoveryRateLimitTTL)
	}
	if count > recoveryRateLimitMax {
		return connect.NewError(connect.CodeResourceExhausted, errors.New("too many recovery attempts, try again later"))
	}
	return nil
}

// hashRecoveryVerifier returns the SHA-256 hash of a recovery verifier.
// Returns nil if the verifier is empty (pre-migration client).
func hashRecoveryVerifier(verifier []byte) []byte {
	if len(verifier) == 0 {
		return nil
	}
	h := sha256.Sum256(verifier)
	return h[:]
}

// verifyRecoveryVerifier checks that the submitted verifier matches the stored hash.
// Returns true if the hash is nil (pre-migration account with no verifier set).
func verifyRecoveryVerifier(storedHash, submittedVerifier []byte) bool {
	if storedHash == nil {
		return false // no verifier stored — recovery not available for this account
	}
	if len(submittedVerifier) == 0 {
		return false // verifier required but not provided
	}
	h := sha256.Sum256(submittedVerifier)
	return hmac.Equal(storedHash, h[:])
}

// blockEndedDevices cuts off devices whose sessions have ended, so their
// access and media tokens stop working and their sockets close now rather than
// at expiry. The refresh tokens are already gone, and a block that fails is
// retried in the background; it reports whether none did.
func (s *authService) blockEndedDevices(ctx context.Context, deviceIDs ...string) bool {
	if s.blockRetrier == nil {
		return true
	}
	return s.blockRetrier.Block(ctx, deviceIDs...)
}

// generateTokenPair creates an Ed25519 signed access + refresh JWT pair.
func (s *authService) generateTokenPair(userID, deviceID string) (string, string, error) {
	return auth.GenerateTokenPairEd25519(userID, deviceID, s.ed25519Keys, s.instanceURL, false)
}

func (s *authService) Register(ctx context.Context, req *connect.Request[v1.RegisterRequest]) (*connect.Response[v1.RegisterResponse], error) {
	if s.registrationDisabled {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("registration is disabled on this instance"))
	}
	r := req.Msg
	if r.Email == "" || r.Username == "" || len(r.AuthKey) == 0 || len(r.Salt) == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("email, username, auth_key, and salt are required"))
	}
	if len(r.AuthKey) > 128 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("auth_key too large"))
	}
	if !validateEmail(r.Email) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid email format"))
	}
	if !validateUsername(r.Username) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("username must be 3-20 characters: letters, numbers, underscores only"))
	}
	if len(r.RecoveryVerifier) != 0 && len(r.RecoveryVerifier) != 32 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid recovery_verifier length"))
	}
	authKeyHash, err := auth.HashPassword(string(r.AuthKey))
	if err != nil {
		slog.Error("hashing auth key", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	now := time.Now()
	userID := models.NewID()
	deviceID := models.NewID()

	user := &models.User{
		ID:          userID,
		Email:       r.Email,
		Username:    strings.ToLower(r.Username),
		DisplayName: r.Username,
		CreatedAt:   now,
	}

	encBundle := models.EncryptedBundle{
		EncryptedKeyBundle:         r.EncryptedKeyBundle,
		KeyBundleIV:                r.KeyBundleIv,
		RecoveryEncryptedKeyBundle: r.RecoveryEncryptedKeyBundle,
		RecoveryKeyBundleIV:        r.RecoveryKeyBundleIv,
		RecoveryVerifierHash:       hashRecoveryVerifier(r.RecoveryVerifier),
	}

	user, err = s.store.CreateUser(ctx, user, authKeyHash, r.Salt, encBundle)
	if err != nil {
		if strings.Contains(err.Error(), "duplicate") || strings.Contains(err.Error(), "unique") {
			return nil, connect.NewError(connect.CodeAlreadyExists, errors.New("email or username already taken"))
		}
		slog.Error("creating user", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// The device's name and platform are derived from the User-Agent header.
	ua := req.Header().Get("User-Agent")
	deviceName := auth.DeviceNameFromUA(ua)
	accessToken, refreshToken, err := s.generateTokenPair(userID, deviceID)
	if err != nil {
		slog.Error("generating tokens", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if err := s.store.CreateSession(ctx, &models.Device{
		ID:         deviceID,
		UserID:     userID,
		DeviceName: deviceName,
		Platform:   auth.PlatformFromUA(ua),
	}, authKeyHash, hashToken(refreshToken), time.Now().Add(30*24*time.Hour)); err != nil {
		slog.Error("creating session on register", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	return connect.NewResponse(&v1.RegisterResponse{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		User:         userToProto(user),
	}), nil
}

func (s *authService) Login(ctx context.Context, req *connect.Request[v1.LoginRequest]) (*connect.Response[v1.LoginResponse], error) {
	r := req.Msg
	if r.Identifier == "" || len(r.AuthKey) == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("identifier and auth_key are required"))
	}
	if len(r.AuthKey) > 128 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("auth_key too large"))
	}

	var user *models.User
	var authData *models.AuthData
	var err error
	if isEmail(r.Identifier) {
		user, authData, err = s.store.GetUserByEmail(ctx, r.Identifier)
	} else {
		user, authData, err = s.store.GetUserByUsername(ctx, strings.ToLower(r.Identifier))
	}
	if err != nil {
		// An unknown identifier takes as long to refuse as a wrong password.
		auth.DummyVerify(string(r.AuthKey))
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("invalid credentials"))
	}

	ok, err := auth.VerifyPassword(authData.AuthKeyHash, string(r.AuthKey))
	if err != nil || !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("invalid credentials"))
	}

	deviceID := models.NewID()

	// The device's name and platform are derived from the User-Agent header.
	ua := req.Header().Get("User-Agent")
	deviceName := auth.DeviceNameFromUA(ua)
	accessToken, refreshToken, err := s.generateTokenPair(user.ID, deviceID)
	if err != nil {
		slog.Error("generating tokens", "err", err, "user", user.ID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if err := s.store.CreateSession(ctx, &models.Device{
		ID:         deviceID,
		UserID:     user.ID,
		DeviceName: deviceName,
		Platform:   auth.PlatformFromUA(ua),
	}, authData.AuthKeyHash, hashToken(refreshToken), time.Now().Add(30*24*time.Hour)); errors.Is(err, store.ErrCredentialsChanged) {
		// The password was replaced while this login was being checked.
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("invalid credentials"))
	} else if err != nil {
		slog.Error("creating session on login", "err", err, "user", user.ID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	return connect.NewResponse(&v1.LoginResponse{
		AccessToken:        accessToken,
		RefreshToken:       refreshToken,
		User:               userToProto(user),
		EncryptedKeyBundle: authData.EncryptedKeyBundle,
		KeyBundleIv:        authData.KeyBundleIV,
		Salt:               authData.Salt,
	}), nil
}

func (s *authService) Logout(ctx context.Context, req *connect.Request[v1.LogoutRequest]) (*connect.Response[v1.LogoutResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}
	deviceID, _ := auth.DeviceIDFromContext(ctx)
	if deviceID == "" {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("no current device"))
	}

	// Delete refresh tokens for the current device so they cannot be reused.
	if err := s.store.DeleteRefreshTokensByDevice(ctx, userID, deviceID); err != nil {
		slog.Error("logout: delete refresh tokens", "err", err, "user", userID, "device", deviceID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Block the device ID in the token blocklist (for as long as any token
	// issued to it can be valid) so outstanding access and media tokens are
	// immediately rejected. Logout must not fail for the user, so a block
	// that fails is persisted and retried in the background until it
	// succeeds or the tokens have expired.
	s.blockEndedDevices(ctx, deviceID)

	slog.Info("user logged out", "user", userID, "device", deviceID)
	return connect.NewResponse(&v1.LogoutResponse{}), nil
}

func (s *authService) GetSalt(ctx context.Context, req *connect.Request[v1.GetSaltRequest]) (*connect.Response[v1.GetSaltResponse], error) {
	if req.Msg.Identifier == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("identifier is required"))
	}

	identifier := req.Msg.Identifier
	if !isEmail(identifier) {
		identifier = strings.ToLower(identifier)
	}

	var salt []byte
	var err error
	if isEmail(identifier) {
		salt, err = s.store.GetSalt(ctx, identifier)
	} else {
		salt, err = s.store.GetSaltByUsername(ctx, identifier)
	}
	if err != nil {
		// Return a deterministic fake salt for unknown identifiers to prevent
		// enumeration. The client will derive the wrong key and login will
		// fail with "invalid credentials" — indistinguishable from a wrong password.
		salt = deriveFakeSalt(s.hmacSecret, identifier)
	}

	return connect.NewResponse(&v1.GetSaltResponse{Salt: salt}), nil
}

// deriveFakeSalt produces a deterministic 16-byte salt from a secret and identifier.
// Repeated calls with the same identifier return the same salt.
func deriveFakeSalt(secret, identifier string) []byte {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(identifier))
	h := mac.Sum(nil)
	return h[:16]
}

// recoveryBundleLen is the size of every real recovery bundle: AES-256-GCM
// over the 64-byte identity keypair, with its 16-byte tag.
const recoveryBundleLen = 64 + 16

// deriveFakeRecoveryBundle produces a deterministic fake recovery bundle
// (ciphertext, IV) for an email with no bundle, the same size as a real one,
// so the answer doesn't tell whether the email has an account. HMAC-SHA256
// with domain-separated inputs keeps the outputs independent.
func deriveFakeRecoveryBundle(secret, email string) (ciphertext, iv []byte) {
	derive := func(domain string) []byte {
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte(domain + ":" + email))
		return mac.Sum(nil)
	}
	for i := 0; len(ciphertext) < recoveryBundleLen; i++ {
		ciphertext = append(ciphertext, derive(fmt.Sprintf("recovery-bundle-%d", i))...)
	}
	return ciphertext[:recoveryBundleLen], derive("recovery-iv")[:12]
}

// rotateRefreshToken replaces the old refresh token with the new one. Its
// Connect error is CodeUnauthenticated only when the old token is used,
// expired or unknown, since clients end the session on that; when the
// database can't say, it is CodeUnavailable and the old token still works.
func rotateRefreshToken(ctx context.Context, s store.AuthStorer, oldToken, newToken string) error {
	err := s.RotateRefreshToken(ctx, hashToken(oldToken), hashToken(newToken), time.Now().Add(30*24*time.Hour))
	if errors.Is(err, store.ErrNotFound) {
		return connect.NewError(connect.CodeUnauthenticated, errors.New("refresh token not found or expired"))
	}
	if err != nil {
		slog.Error("rotating refresh token", "err", err)
		return connect.NewError(connect.CodeUnavailable, errors.New("temporarily unavailable"))
	}
	return nil
}

func (s *authService) RefreshToken(ctx context.Context, req *connect.Request[v1.RefreshTokenRequest]) (*connect.Response[v1.RefreshTokenResponse], error) {
	if req.Msg.RefreshToken == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("refresh_token is required"))
	}

	// Validate the JWT itself first
	claims, err := auth.ValidateTokenEd25519(req.Msg.RefreshToken, s.ed25519Keys.PublicKey)
	if err != nil {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("invalid refresh token"))
	}
	if !claims.IsRefresh {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("not a refresh token"))
	}

	newAccess, newRefresh, err := s.generateTokenPair(claims.UserID, claims.DeviceID)
	if err != nil {
		slog.Error("generating tokens", "err", err, "user", claims.UserID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if err := rotateRefreshToken(ctx, s.store, req.Msg.RefreshToken, newRefresh); err != nil {
		return nil, err
	}

	return connect.NewResponse(&v1.RefreshTokenResponse{
		AccessToken:  newAccess,
		RefreshToken: newRefresh,
	}), nil
}

func (s *authService) UpdateProfile(ctx context.Context, req *connect.Request[v1.UpdateProfileRequest]) (*connect.Response[v1.UpdateProfileResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	r := req.Msg

	var displayName *string
	if r.DisplayName != nil {
		trimmed := strings.TrimSpace(*r.DisplayName)
		if len(trimmed) == 0 || len(trimmed) > 32 {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("display_name must be 1-32 characters"))
		}
		displayName = &trimmed
	}

	var avatarURL *string
	if r.AvatarUrl != nil {
		v := *r.AvatarUrl
		if v != "" && !validateMediaURL(v) {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("avatar_url must be a /media/ URL"))
		}
		avatarURL = &v
	}

	var emojiScale *float32
	if r.EmojiScale != nil {
		v := *r.EmojiScale
		if v < 0.5 || v > 5.0 {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("emoji_scale must be between 0.5 and 5.0"))
		}
		emojiScale = &v
	}

	var bio *string
	if r.Bio != nil {
		trimmed := strings.TrimSpace(*r.Bio)
		if len(trimmed) > 1000 {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("bio must be at most 1000 characters"))
		}
		bio = &trimmed
	}

	var pronouns *string
	if r.Pronouns != nil {
		trimmed := strings.TrimSpace(*r.Pronouns)
		if len(trimmed) > 50 {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("pronouns must be at most 50 characters"))
		}
		pronouns = &trimmed
	}

	var bannerURL *string
	if r.BannerUrl != nil {
		v := *r.BannerUrl
		if v != "" && !validateMediaURL(v) {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("banner_url must be a /media/ URL"))
		}
		bannerURL = &v
	}

	var themeColorPrimary *string
	if r.ThemeColorPrimary != nil {
		v := *r.ThemeColorPrimary
		if v != "" && !validateHexColor(v) {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("theme_color_primary must be a 6-character hex color"))
		}
		themeColorPrimary = &v
	}

	var themeColorSecondary *string
	if r.ThemeColorSecondary != nil {
		v := *r.ThemeColorSecondary
		if v != "" && !validateHexColor(v) {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("theme_color_secondary must be a 6-character hex color"))
		}
		themeColorSecondary = &v
	}

	var simpleMode *bool
	if r.SimpleMode != nil {
		v := *r.SimpleMode
		simpleMode = &v
	}

	var audioPrefs *models.AudioPreferences
	if r.AudioPreferences != nil {
		audioPrefs = &models.AudioPreferences{
			NoiseSuppression:      r.AudioPreferences.NoiseSuppression,
			EchoCancellation:      r.AudioPreferences.EchoCancellation,
			AutoGainControl:       r.AudioPreferences.AutoGainControl,
			NoiseCancellationMode: r.AudioPreferences.NoiseCancellationMode,
		}
	}

	var dmPrivacy *string
	if r.DmPrivacy != nil {
		v := *r.DmPrivacy
		switch v {
		case "anyone", "message_requests", "friends", "mutual_servers", "nobody":
		default:
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("dm_privacy must be one of: anyone, message_requests, friends, mutual_servers, nobody"))
		}
		dmPrivacy = &v
	}

	var friendRequestPrivacy *string
	if r.FriendRequestPrivacy != nil {
		v := *r.FriendRequestPrivacy
		switch v {
		case "everyone", "server_co_members", "nobody":
		default:
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("friend_request_privacy must be one of: everyone, server_co_members, nobody"))
		}
		friendRequestPrivacy = &v
	}

	var profilePrivacy *string
	if r.ProfilePrivacy != nil {
		v := *r.ProfilePrivacy
		switch v {
		case "everyone", "server_co_members", "friends", "nobody":
		default:
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("profile_privacy must be one of: everyone, server_co_members, friends, nobody"))
		}
		profilePrivacy = &v
	}

	var connections []models.UserConnection
	if r.ClearConnections || len(r.Connections) > 0 {
		if len(r.Connections) > 10 {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("max 10 connections allowed"))
		}
		validPlatforms := map[string]bool{
			"github": true, "twitter": true, "twitch": true, "youtube": true,
			"linkedin": true, "website": true, "steam": true, "spotify": true,
			"reddit": true, "other": true,
		}
		connections = make([]models.UserConnection, 0, len(r.Connections))
		for _, c := range r.Connections {
			if !validPlatforms[c.Platform] {
				return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("invalid platform: %s", c.Platform))
			}
			if c.Url == "" {
				return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("connection url is required"))
			}
			if len(c.Url) > 2048 {
				return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("connection url must be at most 2048 characters"))
			}
			if !strings.HasPrefix(c.Url, "https://") && !strings.HasPrefix(c.Url, "http://") {
				return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("connection url must start with https:// or http://"))
			}
			if len(c.Label) > 50 {
				return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("connection label must be at most 50 characters"))
			}
			connections = append(connections, models.UserConnection{
				Platform: c.Platform,
				URL:      c.Url,
				Label:    c.Label,
			})
		}
	}

	user, err := s.store.UpdateUser(ctx, store.UpdateUserParams{
		UserID:               userID,
		DisplayName:          displayName,
		AvatarURL:            avatarURL,
		EmojiScale:           emojiScale,
		Bio:                  bio,
		Pronouns:             pronouns,
		BannerURL:            bannerURL,
		ThemeColorPrimary:    themeColorPrimary,
		ThemeColorSecondary:  themeColorSecondary,
		SimpleMode:           simpleMode,
		AudioPreferences:     audioPrefs,
		DMPrivacy:            dmPrivacy,
		Connections:          connections,
		FriendRequestPrivacy: friendRequestPrivacy,
		ProfilePrivacy:       profilePrivacy,
	})
	if err != nil {
		slog.Error("updating profile", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Broadcast profile update to shared-server members via gateway fanout.
	// Everyone there gets the same event, so a profile limited to friends or
	// to nobody goes out without its extended fields; a friend's client asks
	// GetProfile for them.
	pubUser := userToPublicProto(user)
	if user.ProfilePrivacy == "friends" || user.ProfilePrivacy == "nobody" {
		pubUser = &v1.PublicUser{
			Id:             user.ID,
			Username:       user.Username,
			DisplayName:    user.DisplayName,
			AvatarUrl:      user.AvatarURL,
			ProfileLimited: true,
		}
	}
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_USER_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_UserUpdate{
			UserUpdate: &v1.UserUpdateEvent{
				User: pubUser,
			},
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling user update event", "err", err)
	} else {
		if err := s.nc.Publish(subjects.UserUpdate(userID), eventData); err != nil {
			slog.Warn("nats publish failed", "subject", subjects.UserUpdate(userID), "err", err)
		}
	}

	return connect.NewResponse(&v1.UpdateProfileResponse{
		User: userToProto(user),
	}), nil
}

// GetMediaToken returns the caller's media token for the current window (see
// auth.GenerateMediaToken). It is bound to the caller's device, so revoking
// the device or logging out revokes it too.
func (s *authService) GetMediaToken(ctx context.Context, _ *connect.Request[v1.GetMediaTokenRequest]) (*connect.Response[v1.GetMediaTokenResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}
	deviceID, _ := auth.DeviceIDFromContext(ctx)
	if deviceID == "" {
		// Without a device the token could not be revoked with it.
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("token has no device"))
	}
	token, expiresAt, err := auth.GenerateMediaToken(userID, deviceID, s.ed25519Keys, s.instanceURL, time.Now())
	if err != nil {
		slog.Error("generating media token", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	return connect.NewResponse(&v1.GetMediaTokenResponse{
		Token:     token,
		ExpiresAt: timestamppb.New(expiresAt),
	}), nil
}

func (s *authService) GetProfile(ctx context.Context, req *connect.Request[v1.GetProfileRequest]) (*connect.Response[v1.GetProfileResponse], error) {
	callerID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	if req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("user_id is required"))
	}

	user, err := s.store.GetUserByID(ctx, req.Msg.UserId)
	if err != nil {
		if strings.Contains(err.Error(), "not found") {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("user not found"))
		}
		slog.Error("getting profile", "err", err, "target_user", req.Msg.UserId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if callerID == user.ID {
		return connect.NewResponse(&v1.GetProfileResponse{User: userToProto(user)}), nil
	}

	full, err := s.canSeeFullProfile(ctx, callerID, user)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&v1.GetProfileResponse{
		User: otherUserToProto(user, full),
	}), nil
}

// Non-MVP RPCs return Unimplemented.

func (s *authService) RegisterDevice(ctx context.Context, req *connect.Request[v1.RegisterDeviceRequest]) (*connect.Response[v1.RegisterDeviceResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}
	deviceID, _ := auth.DeviceIDFromContext(ctx)
	if deviceID == "" {
		deviceID = models.NewID()
	}

	r := req.Msg
	platform := r.Platform
	if platform == "" {
		platform = "web"
	}
	if platform != "web" && platform != "android" && platform != "ios" && platform != "electron" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("platform must be web, android, ios, or electron"))
	}
	if len(r.DeviceName) > 100 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("device_name must be at most 100 characters"))
	}

	// If the client didn't send a device name, derive one from the User-Agent
	// header so all device-creation paths use the same server-side parser.
	deviceName := r.DeviceName
	if deviceName == "" {
		deviceName = auth.DeviceNameFromUA(req.Header().Get("User-Agent"))
	}

	pushEnabled := false
	if platform == "web" && r.PushEndpoint != nil && *r.PushEndpoint != "" {
		pushEnabled = true
	} else if (platform == "android" || platform == "ios") && r.PushToken != nil && *r.PushToken != "" {
		pushEnabled = true
	}

	device := &models.Device{
		ID:          deviceID,
		UserID:      userID,
		DeviceName:  deviceName,
		Platform:    platform,
		PushEnabled: pushEnabled,
	}
	if r.PushEndpoint != nil {
		device.PushEndpoint = *r.PushEndpoint
	}
	if r.PushP256Dh != nil {
		device.PushP256dh = *r.PushP256Dh
	}
	if r.PushAuth != nil {
		device.PushAuth = *r.PushAuth
	}
	if r.PushToken != nil {
		device.PushToken = *r.PushToken
	}

	if err := s.deviceStore.UpsertDevice(ctx, device); err != nil {
		slog.Error("register device", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	return connect.NewResponse(&v1.RegisterDeviceResponse{
		DeviceId: deviceID,
	}), nil
}

func (s *authService) RevokeDevice(ctx context.Context, req *connect.Request[v1.RevokeDeviceRequest]) (*connect.Response[v1.RevokeDeviceResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}
	if req.Msg.DeviceId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("device_id is required"))
	}

	if err := s.deviceStore.DeleteDevice(ctx, userID, req.Msg.DeviceId); err != nil {
		if strings.Contains(err.Error(), "not found") {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("device not found"))
		}
		slog.Error("revoke device", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if !s.blockEndedDevices(ctx, req.Msg.DeviceId) {
		return nil, connect.NewError(connect.CodeInternal, errors.New("failed to block revoked device"))
	}

	return connect.NewResponse(&v1.RevokeDeviceResponse{}), nil
}

func (s *authService) RevokeAllOtherDevices(ctx context.Context, req *connect.Request[v1.RevokeAllOtherDevicesRequest]) (*connect.Response[v1.RevokeAllOtherDevicesResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}
	currentDeviceID, _ := auth.DeviceIDFromContext(ctx)
	if currentDeviceID == "" {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("no current device"))
	}

	deletedIDs, err := s.deviceStore.DeleteAllOtherDevices(ctx, userID, currentDeviceID)
	if err != nil {
		slog.Error("revoke all other devices", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if !s.blockEndedDevices(ctx, deletedIDs...) {
		return nil, connect.NewError(connect.CodeInternal, errors.New("failed to block revoked device"))
	}

	return connect.NewResponse(&v1.RevokeAllOtherDevicesResponse{
		RevokedCount: int32(len(deletedIDs)),
	}), nil
}

func (s *authService) ListDevices(ctx context.Context, req *connect.Request[v1.ListDevicesRequest]) (*connect.Response[v1.ListDevicesResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	currentDeviceID, _ := auth.DeviceIDFromContext(ctx)

	devices, err := s.deviceStore.GetUserDevices(ctx, userID)
	if err != nil {
		slog.Error("list devices", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	protoDevices := make([]*v1.Device, len(devices))
	for i, d := range devices {
		protoDevices[i] = &v1.Device{
			Id:          d.ID,
			Name:        d.DeviceName,
			Platform:    d.Platform,
			PushEnabled: d.PushEnabled,
			CreatedAt:   timestamppb.New(d.CreatedAt),
			LastSeenAt:  timestamppb.New(d.LastSeenAt),
			IsCurrent:   d.ID == currentDeviceID,
		}
	}

	return connect.NewResponse(&v1.ListDevicesResponse{
		Devices: protoDevices,
	}), nil
}

func (s *authService) ChangePassword(ctx context.Context, req *connect.Request[v1.ChangePasswordRequest]) (*connect.Response[v1.ChangePasswordResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}
	r := req.Msg
	if len(r.OldAuthKey) == 0 || len(r.NewAuthKey) == 0 || len(r.NewSalt) == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("old_auth_key, new_auth_key, and new_salt are required"))
	}
	if len(r.OldAuthKey) > 128 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("auth_key too large"))
	}
	if len(r.NewAuthKey) > 128 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("auth_key too large"))
	}
	if len(r.NewRecoveryVerifier) != 0 && len(r.NewRecoveryVerifier) != 32 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid new_recovery_verifier length"))
	}

	// Verify old password by fetching current auth data.
	ad, err := s.store.GetAuthDataByUserID(ctx, userID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if ok, err := auth.VerifyPassword(ad.AuthKeyHash, string(r.OldAuthKey)); err != nil || !ok {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("invalid old password"))
	}

	// Apps save a new recovery phrase with this call too, sending the current
	// key and salt again. That isn't a password change: keep the hash, which
	// tells the store to leave the sessions alone. A new password always has a
	// new key, as the key is derived from the password and a fresh salt.
	deviceID, _ := auth.DeviceIDFromContext(ctx)
	samePassword := bytes.Equal(r.OldAuthKey, r.NewAuthKey)
	newAuthKeyHash := ad.AuthKeyHash
	if samePassword {
		if !bytes.Equal(r.NewSalt, ad.Salt) {
			// The key wouldn't match what the next login derives.
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("new_salt doesn't match the unchanged auth key"))
		}
	} else {
		if deviceID == "" {
			return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("no current device"))
		}
		if newAuthKeyHash, err = auth.HashPassword(string(r.NewAuthKey)); err != nil {
			slog.Error("hashing new auth key", "err", err)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
	}

	newBundle := models.EncryptedBundle{
		EncryptedKeyBundle:         r.NewEncryptedKeyBundle,
		KeyBundleIV:                r.NewKeyBundleIv,
		RecoveryEncryptedKeyBundle: r.NewRecoveryEncryptedKeyBundle,
		RecoveryKeyBundleIV:        r.NewRecoveryKeyBundleIv,
		RecoveryVerifierHash:       hashRecoveryVerifier(r.NewRecoveryVerifier),
	}

	endedDevices, err := s.store.ChangePassword(ctx, userID, ad.AuthKeyHash, newAuthKeyHash, r.NewSalt, newBundle, deviceID)
	if errors.Is(err, store.ErrCredentialsChanged) {
		// Another password change or a recovery came in between.
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("invalid old password"))
	}
	if err != nil {
		slog.Error("changing password", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if samePassword {
		return connect.NewResponse(&v1.ChangePasswordResponse{}), nil
	}

	blocked := s.blockEndedDevices(ctx, endedDevices...)
	slog.Info("password changed", "user", userID, "ended_devices", len(endedDevices), "blocked", blocked)
	return connect.NewResponse(&v1.ChangePasswordResponse{
		OtherDevicesSignedOut: true,
		SignOutDelayed:        !blocked,
	}), nil
}

func (s *authService) GetKeyBundle(ctx context.Context, req *connect.Request[v1.GetKeyBundleRequest]) (*connect.Response[v1.GetKeyBundleResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("authentication required"))
	}

	bundle, err := s.store.GetKeyBundle(ctx, userID)
	if err != nil {
		slog.Error("getting key bundle", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	return connect.NewResponse(&v1.GetKeyBundleResponse{
		EncryptedKeyBundle: bundle.EncryptedKeyBundle,
		KeyBundleIv:        bundle.KeyBundleIV,
	}), nil
}

func (s *authService) GetRecoveryBundle(ctx context.Context, req *connect.Request[v1.GetRecoveryBundleRequest]) (*connect.Response[v1.GetRecoveryBundleResponse], error) {
	if req.Msg.Email == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("email is required"))
	}

	if err := s.checkRecoveryRateLimit(ctx, req.Msg.Email, "bundle"); err != nil {
		return nil, err
	}

	// No salt in the answer: recovery doesn't use it, and for an unknown email
	// it couldn't match what GetSalt answers without telling the two apart.
	recoveryBundle, recoveryIV, err := s.store.GetRecoveryBundle(ctx, req.Msg.Email)
	switch {
	case err == nil:
	case errors.Is(err, store.ErrNotFound):
		// A deterministic fake for emails with no bundle, as a real one would
		// look: the client fails to decrypt it, as with a wrong phrase.
		recoveryBundle, recoveryIV = deriveFakeRecoveryBundle(s.hmacSecret, req.Msg.Email)
	default:
		slog.Error("getting recovery bundle", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	return connect.NewResponse(&v1.GetRecoveryBundleResponse{
		RecoveryEncryptedKeyBundle: recoveryBundle,
		RecoveryKeyBundleIv:        recoveryIV,
	}), nil
}

func (s *authService) RecoverAccount(ctx context.Context, req *connect.Request[v1.RecoverAccountRequest]) (*connect.Response[v1.RecoverAccountResponse], error) {
	r := req.Msg
	if r.Email == "" || len(r.NewAuthKey) == 0 || len(r.NewSalt) == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("email, new_auth_key, and new_salt are required"))
	}
	if len(r.NewEncryptedKeyBundle) == 0 || len(r.NewKeyBundleIv) == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("new encrypted key bundle is required"))
	}
	if len(r.RecoveryVerifier) != 0 && len(r.RecoveryVerifier) != 32 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid recovery_verifier length"))
	}
	if len(r.NewRecoveryVerifier) != 0 && len(r.NewRecoveryVerifier) != 32 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid new_recovery_verifier length"))
	}

	if err := s.checkRecoveryRateLimit(ctx, r.Email, "account"); err != nil {
		return nil, err
	}

	newAuthKeyHash, err := auth.HashPassword(string(r.NewAuthKey))
	if err != nil {
		slog.Error("hashing new auth key for recovery", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	newBundle := models.EncryptedBundle{
		EncryptedKeyBundle:         r.NewEncryptedKeyBundle,
		KeyBundleIV:                r.NewKeyBundleIv,
		RecoveryEncryptedKeyBundle: r.NewRecoveryEncryptedKeyBundle,
		RecoveryKeyBundleIV:        r.NewRecoveryKeyBundleIv,
		RecoveryVerifierHash:       hashRecoveryVerifier(r.NewRecoveryVerifier),
	}

	// Verifier check happens inside the transaction (FOR UPDATE) to prevent TOCTOU races.
	userID, endedDevices, err := s.store.RecoverAccount(ctx, r.Email, newAuthKeyHash, r.NewSalt, newBundle, func(storedHash []byte) bool {
		return verifyRecoveryVerifier(storedHash, r.RecoveryVerifier)
	})
	if err != nil {
		if errors.Is(err, store.ErrInvalidRecoveryProof) || strings.Contains(err.Error(), "not found") {
			// Same error for not-found and invalid proof — prevent email enumeration
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("recovery failed"))
		}
		slog.Error("recovering account", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Refresh tokens already deleted inside RecoverAccount transaction.
	s.blockEndedDevices(ctx, endedDevices...)
	deviceID := models.NewID()
	ua := req.Header().Get("User-Agent")
	deviceName := auth.DeviceNameFromUA(ua)
	accessToken, refreshToken, err := s.generateTokenPair(userID, deviceID)
	if err != nil {
		slog.Error("generating tokens for recovery", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if err := s.store.CreateSession(ctx, &models.Device{
		ID:         deviceID,
		UserID:     userID,
		DeviceName: deviceName,
		Platform:   auth.PlatformFromUA(ua),
	}, newAuthKeyHash, hashToken(refreshToken), time.Now().Add(30*24*time.Hour)); errors.Is(err, store.ErrCredentialsChanged) {
		// Another recovery or a password change came in between.
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("recovery failed"))
	} else if err != nil {
		slog.Error("creating session on recovery", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	user, err := s.store.GetUserByID(ctx, userID)
	if err != nil {
		slog.Error("getting user after recovery", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	return connect.NewResponse(&v1.RecoverAccountResponse{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		User:         userToProto(user),
	}), nil
}

// blockChecker is the part of store.BlockStorer that GetProfile needs.
type blockChecker interface {
	IsBlockedEither(ctx context.Context, userA, userB string) (bool, error)
}

// canSeeFullProfile reports whether callerID may see target's extended
// profile: bio, pronouns, banner, theme colours, connections and when they
// joined. A block either way hides it, as does target's profile_privacy.
// A failed lookup is an error, never a full profile.
func (s *authService) canSeeFullProfile(ctx context.Context, callerID string, target *models.User) (bool, error) {
	if callerID == target.ID {
		return true, nil
	}
	if s.blockStore != nil {
		blocked, err := s.blockStore.IsBlockedEither(ctx, callerID, target.ID)
		if err != nil {
			slog.Error("checking blocks for profile privacy", "err", err)
			return false, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		if blocked {
			return false, nil
		}
	}
	switch target.ProfilePrivacy {
	case "nobody":
		return false, nil
	case "friends", "server_co_members":
		areFriends, err := s.friendStore.AreFriends(ctx, callerID, target.ID)
		if err != nil {
			slog.Error("checking friendship for profile privacy", "err", err)
			return false, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		if areFriends || target.ProfilePrivacy == "friends" {
			return areFriends, nil
		}
		mutual, err := s.chatStore.ShareAnyServer(ctx, callerID, target.ID)
		if err != nil {
			slog.Error("checking mutual servers for profile privacy", "err", err)
			return false, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		return mutual, nil
	}
	return true, nil
}

// otherUserToProto is target's profile as another user sees it. It never
// carries target's settings (emoji scale, simple mode, audio, privacy); full
// says whether the extended profile is included or withheld.
func otherUserToProto(u *models.User, full bool) *v1.User {
	p := &v1.User{
		Id:          u.ID,
		Username:    u.Username,
		DisplayName: u.DisplayName,
		AvatarUrl:   u.AvatarURL,
	}
	if !full {
		p.ProfileLimited = true
		return p
	}
	p.CreatedAt = timestamppb.New(u.CreatedAt)
	p.Bio = u.Bio
	p.Pronouns = u.Pronouns
	p.BannerUrl = u.BannerURL
	p.ThemeColorPrimary = u.ThemeColorPrimary
	p.ThemeColorSecondary = u.ThemeColorSecondary
	for _, c := range u.Connections {
		p.Connections = append(p.Connections, &v1.UserConnection{
			Platform: c.Platform,
			Url:      c.URL,
			Label:    c.Label,
		})
	}
	return p
}

func userToProto(u *models.User) *v1.User {
	proto := &v1.User{
		Id:                  u.ID,
		Username:            u.Username,
		DisplayName:         u.DisplayName,
		AvatarUrl:           u.AvatarURL,
		EmojiScale:          u.EmojiScale,
		CreatedAt:           timestamppb.New(u.CreatedAt),
		Bio:                 u.Bio,
		Pronouns:            u.Pronouns,
		BannerUrl:           u.BannerURL,
		ThemeColorPrimary:   u.ThemeColorPrimary,
		ThemeColorSecondary: u.ThemeColorSecondary,
		SimpleMode:          u.SimpleMode,
		AudioPreferences: &v1.AudioPreferences{
			NoiseSuppression:      u.AudioPreferences.NoiseSuppression,
			EchoCancellation:      u.AudioPreferences.EchoCancellation,
			AutoGainControl:       u.AudioPreferences.AutoGainControl,
			NoiseCancellationMode: u.AudioPreferences.NoiseCancellationMode,
		},
		DmPrivacy:            u.DMPrivacy,
		FriendRequestPrivacy: u.FriendRequestPrivacy,
		ProfilePrivacy:       u.ProfilePrivacy,
	}
	for _, c := range u.Connections {
		proto.Connections = append(proto.Connections, &v1.UserConnection{
			Platform: c.Platform,
			Url:      c.URL,
			Label:    c.Label,
		})
	}
	return proto
}

func userToPublicProto(u *models.User) *v1.PublicUser {
	return &v1.PublicUser{
		Id:                  u.ID,
		Username:            u.Username,
		DisplayName:         u.DisplayName,
		AvatarUrl:           u.AvatarURL,
		Bio:                 u.Bio,
		Pronouns:            u.Pronouns,
		BannerUrl:           u.BannerURL,
		ThemeColorPrimary:   u.ThemeColorPrimary,
		ThemeColorSecondary: u.ThemeColorSecondary,
	}
}

func hashToken(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

// hashEmailForLog returns a truncated SHA-256 hash of the email for logging
// without exposing PII. First 4 bytes = 8 hex characters.
func hashEmailForLog(email string) string {
	h := sha256.Sum256([]byte(email))
	return hex.EncodeToString(h[:4])
}
