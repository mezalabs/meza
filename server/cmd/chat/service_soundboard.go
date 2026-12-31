package main

import (
	"context"
	"errors"
	"log/slog"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/subjects"
)

const (
	maxPersonalSounds = 6
	maxServerSounds   = 12
)

var soundNameRe = regexp.MustCompile(`^[a-zA-Z0-9 _\-]{2,32}$`)

// customEmojiRe matches a custom emoji token as the emoji picker writes it.
var customEmojiRe = regexp.MustCompile(`^<a?:[A-Za-z0-9_]{1,32}:[0-9A-Za-z]{1,32}>$`)

// validSoundEmoji accepts "" (none), a custom emoji token, or a short run of
// characters with no markup: a Unicode emoji, including ZWJ sequences.
func validSoundEmoji(emoji string) bool {
	if emoji == "" || customEmojiRe.MatchString(emoji) {
		return true
	}
	return utf8.ValidString(emoji) && utf8.RuneCountInString(emoji) <= 16 &&
		!strings.ContainsAny(emoji, "<>:") && strings.TrimSpace(emoji) == emoji
}

func validSoundVolume(v float32) bool {
	return v > 0 && v <= 1 // false for NaN; silence is deleting it
}

// validateSoundFields checks a sound's name, emoji and volume, skipping nil ones.
func validateSoundFields(name, emoji *string, volume *float32) error {
	if name != nil && !soundNameRe.MatchString(*name) {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("name must be 2-32 alphanumeric, space, underscore, or hyphen characters"))
	}
	if emoji != nil && !validSoundEmoji(*emoji) {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("emoji must be a single emoji"))
	}
	if volume != nil && !validSoundVolume(*volume) {
		return connect.NewError(connect.CodeInvalidArgument, errors.New("volume must be above 0 and at most 1"))
	}
	return nil
}

func (s *chatService) CreateSound(ctx context.Context, req *connect.Request[v1.CreateSoundRequest]) (*connect.Response[v1.CreateSoundResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.Name == "" || req.Msg.AttachmentId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("name and attachment_id are required"))
	}
	volume := float32(1)
	if req.Msg.Volume != nil {
		volume = *req.Msg.Volume
	}
	if err := validateSoundFields(&req.Msg.Name, &req.Msg.Emoji, &volume); err != nil {
		return nil, err
	}

	isServerSound := req.Msg.ServerId != ""

	if isServerSound {
		if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
			return nil, err
		}
		perms, permErr := s.resolvePermissions(ctx, userID, req.Msg.ServerId, "")
		if permErr != nil {
			return nil, permErr
		}
		if !permissions.Has(perms, permissions.ManageSoundboard) {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("missing permission"))
		}
	}

	sound := &models.SoundboardSound{
		ID:           models.NewID(),
		UserID:       userID,
		ServerID:     req.Msg.ServerId,
		Name:         req.Msg.Name,
		AttachmentID: req.Msg.AttachmentId,
		Emoji:        req.Msg.Emoji,
		Volume:       volume,
		CreatedAt:    time.Now(),
	}

	created, err := s.soundboardStore.CreateSound(ctx, sound, maxPersonalSounds, maxServerSounds)
	if err != nil {
		if strings.Contains(err.Error(), "duplicate key") || strings.Contains(err.Error(), "unique constraint") {
			return nil, connect.NewError(connect.CodeAlreadyExists, errors.New("a sound with this name already exists"))
		}
		slog.Error("creating sound", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if created == nil {
		// Atomic insert returned no rows: either quota exceeded or attachment invalid.
		return nil, connect.NewError(connect.CodeResourceExhausted, errors.New("sound limit reached or attachment not valid"))
	}
	// Personal sounds have no server and aren't audited.
	s.audit(ctx, auditEntry{
		ServerID: created.ServerID, ActorID: userID, Action: auditSoundCreate,
		TargetType: auditTargetSound, TargetID: created.ID, TargetName: created.Name,
	})

	// Broadcast event for server sounds only.
	if isServerSound {
		event := &v1.Event{
			Id:        models.NewID(),
			Type:      v1.EventType_EVENT_TYPE_SOUND_CREATE,
			Timestamp: timestamppb.New(time.Now()),
			Payload:   &v1.Event_SoundCreate{SoundCreate: soundToProto(created)},
		}
		if data, err := proto.Marshal(event); err != nil {
			slog.Error("marshaling sound event", "err", err)
		} else {
			s.nc.Publish(subjects.ServerSoundboard(req.Msg.ServerId), data)
		}
	}

	return connect.NewResponse(&v1.CreateSoundResponse{
		Sound: soundToProto(created),
	}), nil
}

func (s *chatService) DeleteSound(ctx context.Context, req *connect.Request[v1.DeleteSoundRequest]) (*connect.Response[v1.DeleteSoundResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.SoundId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("sound_id is required"))
	}

	// Look up sound for IDOR prevention — derive server_id from DB record.
	sound, err := s.soundboardStore.GetSound(ctx, req.Msg.SoundId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("sound not found"))
	}

	if sound.ServerID == "" {
		// Personal sound: caller must be the owner.
		if sound.UserID != userID {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("sound not found"))
		}
	} else {
		// Server sound: require membership + ManageSoundboard permission.
		if err := s.requireMembership(ctx, userID, sound.ServerID); err != nil {
			return nil, err
		}
		perms, permErr := s.resolvePermissions(ctx, userID, sound.ServerID, "")
		if permErr != nil {
			return nil, permErr
		}
		if !permissions.Has(perms, permissions.ManageSoundboard) {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("missing permission"))
		}
	}

	if err := s.soundboardStore.DeleteSound(ctx, req.Msg.SoundId); err != nil {
		slog.Error("deleting sound", "err", err, "user", userID, "sound", req.Msg.SoundId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.audit(ctx, auditEntry{
		ServerID: sound.ServerID, ActorID: userID, Action: auditSoundDelete,
		TargetType: auditTargetSound, TargetID: sound.ID, TargetName: sound.Name,
	})

	// Broadcast event for server sounds only.
	if sound.ServerID != "" {
		event := &v1.Event{
			Id:        models.NewID(),
			Type:      v1.EventType_EVENT_TYPE_SOUND_DELETE,
			Timestamp: timestamppb.New(time.Now()),
			Payload: &v1.Event_SoundDelete{SoundDelete: &v1.SoundDeleteEvent{
				SoundId:  req.Msg.SoundId,
				ServerId: sound.ServerID,
			}},
		}
		if data, err := proto.Marshal(event); err != nil {
			slog.Error("marshaling sound event", "err", err)
		} else {
			s.nc.Publish(subjects.ServerSoundboard(sound.ServerID), data)
		}
	}

	return connect.NewResponse(&v1.DeleteSoundResponse{}), nil
}

func (s *chatService) UpdateSound(ctx context.Context, req *connect.Request[v1.UpdateSoundRequest]) (*connect.Response[v1.UpdateSoundResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.SoundId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("sound_id is required"))
	}
	upd := models.SoundboardSoundUpdate{Name: req.Msg.Name, Emoji: req.Msg.Emoji, Volume: req.Msg.Volume}
	if upd.Name == nil && upd.Emoji == nil && upd.Volume == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("nothing to update"))
	}
	if err := validateSoundFields(upd.Name, upd.Emoji, upd.Volume); err != nil {
		return nil, err
	}

	// Look up sound for IDOR prevention.
	sound, err := s.soundboardStore.GetSound(ctx, req.Msg.SoundId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("sound not found"))
	}

	if sound.ServerID == "" {
		if sound.UserID != userID {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("sound not found"))
		}
	} else {
		if err := s.requireMembership(ctx, userID, sound.ServerID); err != nil {
			return nil, err
		}
		perms, permErr := s.resolvePermissions(ctx, userID, sound.ServerID, "")
		if permErr != nil {
			return nil, permErr
		}
		if !permissions.Has(perms, permissions.ManageSoundboard) {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("missing permission"))
		}
	}

	updated, err := s.soundboardStore.UpdateSound(ctx, req.Msg.SoundId, upd)
	if err != nil {
		if strings.Contains(err.Error(), "duplicate key") || strings.Contains(err.Error(), "unique constraint") {
			return nil, connect.NewError(connect.CodeAlreadyExists, errors.New("a sound with this name already exists"))
		}
		slog.Error("updating sound", "err", err, "user", userID, "sound", req.Msg.SoundId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	var soundChanges auditChanges
	diffValue(&soundChanges, "name", sound.Name, updated.Name)
	diffValue(&soundChanges, "emoji", sound.Emoji, updated.Emoji)
	diffValue(&soundChanges, "volume", sound.Volume, updated.Volume)
	s.auditIfChanged(ctx, auditEntry{
		ServerID: sound.ServerID, ActorID: userID, Action: auditSoundUpdate,
		TargetType: auditTargetSound, TargetID: sound.ID, TargetName: updated.Name, Changes: soundChanges,
	})

	// Broadcast event for server sounds only.
	if sound.ServerID != "" {
		event := &v1.Event{
			Id:        models.NewID(),
			Type:      v1.EventType_EVENT_TYPE_SOUND_UPDATE,
			Timestamp: timestamppb.New(time.Now()),
			Payload:   &v1.Event_SoundUpdate{SoundUpdate: soundToProto(updated)},
		}
		if data, err := proto.Marshal(event); err != nil {
			slog.Error("marshaling sound event", "err", err)
		} else {
			s.nc.Publish(subjects.ServerSoundboard(sound.ServerID), data)
		}
	}

	return connect.NewResponse(&v1.UpdateSoundResponse{
		Sound: soundToProto(updated),
	}), nil
}

func (s *chatService) ListUserSounds(ctx context.Context, _ *connect.Request[v1.ListUserSoundsRequest]) (*connect.Response[v1.ListUserSoundsResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}

	sounds, err := s.soundboardStore.ListSoundsByUser(ctx, userID)
	if err != nil {
		slog.Error("listing user sounds", "err", err, "user", userID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	protoSounds := make([]*v1.SoundboardSound, len(sounds))
	for i, snd := range sounds {
		protoSounds[i] = soundToProto(snd)
	}

	return connect.NewResponse(&v1.ListUserSoundsResponse{
		Sounds: protoSounds,
	}), nil
}

func (s *chatService) ListServerSounds(ctx context.Context, req *connect.Request[v1.ListServerSoundsRequest]) (*connect.Response[v1.ListServerSoundsResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id is required"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	sounds, err := s.soundboardStore.ListSoundsByServer(ctx, req.Msg.ServerId)
	if err != nil {
		slog.Error("listing server sounds", "err", err, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	protoSounds := make([]*v1.SoundboardSound, len(sounds))
	for i, snd := range sounds {
		protoSounds[i] = soundToProto(snd)
	}

	return connect.NewResponse(&v1.ListServerSoundsResponse{
		Sounds: protoSounds,
	}), nil
}

// --- Helpers ---

func soundToProto(snd *models.SoundboardSound) *v1.SoundboardSound {
	return &v1.SoundboardSound{
		Id:        snd.ID,
		UserId:    snd.UserID,
		ServerId:  snd.ServerID,
		Name:      snd.Name,
		AudioUrl:  "/media/" + snd.AttachmentID,
		CreatedAt: timestamppb.New(snd.CreatedAt),
		Emoji:     snd.Emoji,
		Volume:    snd.Volume,
	}
}
