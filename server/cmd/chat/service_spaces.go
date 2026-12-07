package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"connectrpc.com/connect"
	"github.com/gocql/gocql"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

// channelTypeText is CHANNEL_TYPE_TEXT; Spaces exist only on server text
// channels in v1.
const channelTypeText = 1

// spaceCaller is what one request may do in one channel's Space.
type spaceCaller struct {
	userID string
	ch     *models.Channel
	perms  int64
	caps   *v1.SpaceCapabilities
}

// hasBit tests one permission bit. permissions.Has is true for a combined
// mask if any bit matches, so each requirement is checked on its own.
func hasBit(perms, bit int64) bool { return permissions.Has(perms, bit) }

// spaceCallerFor resolves the caller's capabilities in a channel. It reports
// a channel the caller cannot see as not found, never as forbidden.
func (s *chatService) spaceCallerFor(ctx context.Context, channelID string, withUpload bool) (*spaceCaller, error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if channelID == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("channel_id is required"))
	}
	notFound := connect.NewError(connect.CodeNotFound, errors.New("channel not found"))
	ch, isMember, err := s.chatStore.GetChannelAndCheckMembership(ctx, channelID, userID)
	if err != nil || !isMember {
		return nil, notFound
	}
	if s.isServerlessChannel(ch) || ch.Type != channelTypeText {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("spaces are only available in server text channels"))
	}
	if err := s.requireChannelAccess(ctx, ch, userID); err != nil {
		return nil, notFound
	}
	perms, err := s.resolvePermissions(ctx, userID, ch.ServerID, ch.ID)
	if err != nil {
		return nil, err
	}
	canView := hasBit(perms, permissions.ViewChannel) && hasBit(perms, permissions.ReadMessageHistory)
	caps := &v1.SpaceCapabilities{
		CanView:   canView,
		CanManage: canView && hasBit(perms, permissions.ManageSpace),
		CanEnable: hasBit(perms, permissions.ManageChannels),
	}
	if withUpload && canView && hasBit(perms, permissions.SendMessages) && hasBit(perms, permissions.AttachFiles) {
		srv, err := s.chatStore.GetServer(ctx, ch.ServerID)
		if err != nil {
			slog.Error("getting server for space upload check", "err", err, "server", ch.ServerID)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		ack, err := s.checkRulesAcknowledged(ctx, userID, ch.ServerID, srv.RulesRequired)
		if err != nil {
			return nil, err
		}
		caps.CanUpload = ack
	}
	return &spaceCaller{userID: userID, ch: ch, perms: perms, caps: caps}, nil
}

func (c *spaceCaller) requireView() error {
	if !c.caps.CanView {
		return connect.NewError(connect.CodeNotFound, errors.New("channel not found"))
	}
	return nil
}

func (c *spaceCaller) requireManage() error {
	if err := c.requireView(); err != nil {
		return err
	}
	if !c.caps.CanManage {
		return connect.NewError(connect.CodePermissionDenied, errors.New("missing ManageSpace permission"))
	}
	return nil
}

// enabledSpace loads the channel's Space for a reader. A disabled Space is
// reported as not enabled: it is hidden, not an error state.
func (s *chatService) enabledSpace(ctx context.Context, channelID string) (*models.ChannelSpace, error) {
	sp, err := s.spaceStore.GetSpace(ctx, channelID)
	if err != nil {
		return nil, spaceError(err)
	}
	if !sp.Enabled {
		return nil, spaceError(store.ErrSpaceDisabled)
	}
	return sp, nil
}

// spaceError maps a store error to a connect error carrying a SpaceError
// detail with a typed reason.
func spaceError(err error) error {
	var stale *store.SpaceStaleError
	reason := v1.SpaceErrorReason_SPACE_ERROR_REASON_UNSPECIFIED
	code := connect.CodeInternal
	detail := &v1.SpaceError{}
	switch {
	case errors.As(err, &stale):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_STALE_VERSION, connect.CodeAborted
		detail.Current = spaceEntryToProto(stale.Current, nil)
	case errors.Is(err, store.ErrSpaceNotFound):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_NOT_ENABLED, connect.CodeFailedPrecondition
	case errors.Is(err, store.ErrSpaceDisabled):
		// Reported like a missing Space: only GetSpace, for callers who
		// could re-enable it, reveals that a disabled one exists.
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_NOT_ENABLED, connect.CodeFailedPrecondition
	case errors.Is(err, store.ErrSpaceEntryNotFound):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_ENTRY_NOT_FOUND, connect.CodeNotFound
	case errors.Is(err, store.ErrSpaceDuplicateName):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_DUPLICATE_NAME, connect.CodeAlreadyExists
	case errors.Is(err, store.ErrSpaceFolderNotEmpty):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_FOLDER_NOT_EMPTY, connect.CodeFailedPrecondition
	case errors.Is(err, store.ErrSpaceInvalidParent):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_INVALID_DESTINATION, connect.CodeInvalidArgument
	case errors.Is(err, store.ErrSpaceReservedEntry):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_RESERVED_ENTRY, connect.CodeFailedPrecondition
	case errors.Is(err, store.ErrSpaceCycle):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_CYCLE, connect.CodeInvalidArgument
	case errors.Is(err, store.ErrSpaceTooDeep):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_TOO_DEEP, connect.CodeFailedPrecondition
	case errors.Is(err, store.ErrSpaceSourceDeleted):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_SOURCE_DELETED, connect.CodeFailedPrecondition
	case errors.Is(err, store.ErrSpaceInvalidName):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_INVALID_NAME, connect.CodeInvalidArgument
	case errors.Is(err, store.ErrSpaceQuotaExceeded):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_QUOTA_EXCEEDED, connect.CodeResourceExhausted
	case errors.Is(err, store.ErrSpaceUnavailableUpload):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_UPLOAD_UNAVAILABLE, connect.CodeFailedPrecondition
	case errors.Is(err, store.ErrSpaceNotFiled):
		reason, code = v1.SpaceErrorReason_SPACE_ERROR_REASON_NOT_FILED, connect.CodeFailedPrecondition
	default:
		slog.Error("space operation failed", "err", err)
		return connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	detail.Reason = reason
	msg := err.Error()
	if stale != nil {
		msg = store.ErrSpaceStaleVersion.Error()
	}
	cerr := connect.NewError(code, errors.New(msg))
	if d, dErr := connect.NewErrorDetail(detail); dErr == nil {
		cerr.AddDetail(d)
	}
	return cerr
}

func spaceToProto(sp *models.ChannelSpace) *v1.Space {
	return &v1.Space{
		ChannelId:    sp.ChannelID,
		Enabled:      sp.Enabled,
		RootEntryId:  sp.RootEntryID,
		InboxEntryId: sp.InboxEntryID,
		Revision:     sp.Revision,
		FileCount:    int32(sp.FileCount),
	}
}

var spaceKindToProto = map[string]v1.SpaceEntryKind{
	models.SpaceEntryRoot:   v1.SpaceEntryKind_SPACE_ENTRY_KIND_ROOT,
	models.SpaceEntryInbox:  v1.SpaceEntryKind_SPACE_ENTRY_KIND_INBOX,
	models.SpaceEntryFolder: v1.SpaceEntryKind_SPACE_ENTRY_KIND_FOLDER,
	models.SpaceEntryFile:   v1.SpaceEntryKind_SPACE_ENTRY_KIND_FILE,
}

var spaceRetentionToProto = map[string]v1.SpaceRetention{
	models.SpaceRetentionInbox: v1.SpaceRetention_SPACE_RETENTION_INBOX,
	models.SpaceRetentionKept:  v1.SpaceRetention_SPACE_RETENTION_KEPT,
}

func spaceEntryToProto(e *models.SpaceEntry, attachments map[string]*models.Attachment) *v1.SpaceEntry {
	if e == nil {
		return nil
	}
	out := &v1.SpaceEntry{
		Id:              e.ID,
		ChannelId:       e.ChannelID,
		ParentId:        e.ParentID,
		Kind:            spaceKindToProto[e.Kind],
		Name:            e.Name,
		Retention:       spaceRetentionToProto[e.Retention],
		SourceMessageId: e.SourceMessageID,
		CreatorId:       e.CreatorID,
		Version:         e.Version,
		CreatedAt:       timestamppb.New(e.CreatedAt),
		UpdatedAt:       timestamppb.New(e.UpdatedAt),
	}
	if a, ok := attachments[e.AttachmentID]; ok && e.AttachmentID != "" {
		out.Attachment = attachmentToProto(a)
	}
	return out
}

// spaceEntriesToProto hydrates file entries with their attachment metadata
// in one query per page.
func (s *chatService) spaceEntriesToProto(ctx context.Context, entries []*models.SpaceEntry) ([]*v1.SpaceEntry, error) {
	var ids []string
	for _, e := range entries {
		if e.AttachmentID != "" {
			ids = append(ids, e.AttachmentID)
		}
	}
	attachments, err := s.mediaStore.GetAttachmentsByIDs(ctx, ids)
	if err != nil {
		slog.Error("hydrating space attachments", "err", err)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	out := make([]*v1.SpaceEntry, 0, len(entries))
	for _, e := range entries {
		out = append(out, spaceEntryToProto(e, attachments))
	}
	return out, nil
}

func (s *chatService) spaceEntryResponse(ctx context.Context, e *models.SpaceEntry) (*v1.SpaceEntry, error) {
	out, err := s.spaceEntriesToProto(ctx, []*models.SpaceEntry{e})
	if err != nil {
		return nil, err
	}
	return out[0], nil
}

// publishSpaceUpdate tells the channel's clients which folders to refetch.
// It carries IDs and the revision only, never names.
func (s *chatService) publishSpaceUpdate(channelID string, m *store.SpaceMutation, spaceChanged bool, revision int64) {
	if s.nc == nil {
		return
	}
	ev := &v1.SpaceUpdateEvent{ChannelId: channelID, SpaceChanged: spaceChanged, Revision: revision}
	if m != nil {
		ev.Revision = m.Revision
		ev.AffectedFolderIds = m.AffectedFolderIDs
	}
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_SPACE_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload:   &v1.Event_SpaceUpdate{SpaceUpdate: ev},
	}
	data, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling space update event", "err", err)
		return
	}
	if err := s.nc.Publish(subjects.DeliverChannel(channelID), data); err != nil {
		slog.Warn("nats publish failed", "subject", subjects.DeliverChannel(channelID), "err", err)
	}
}

// --- RPCs ----------------------------------------------------------------------

func (s *chatService) EnableSpace(ctx context.Context, req *connect.Request[v1.EnableSpaceRequest]) (*connect.Response[v1.EnableSpaceResponse], error) {
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, false)
	if err != nil {
		return nil, err
	}
	if !c.caps.CanEnable {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("missing ManageChannels permission"))
	}
	sp, changed, err := s.spaceStore.EnableSpace(ctx, c.ch.ID, c.userID)
	if err != nil {
		return nil, spaceError(err)
	}
	if changed {
		s.publishSpaceUpdate(c.ch.ID, nil, true, sp.Revision)
	}
	return connect.NewResponse(&v1.EnableSpaceResponse{Space: spaceToProto(sp)}), nil
}

func (s *chatService) DisableSpace(ctx context.Context, req *connect.Request[v1.DisableSpaceRequest]) (*connect.Response[v1.DisableSpaceResponse], error) {
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, false)
	if err != nil {
		return nil, err
	}
	if !c.caps.CanEnable {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("missing ManageChannels permission"))
	}
	sp, changed, err := s.spaceStore.DisableSpace(ctx, c.ch.ID)
	if err != nil {
		return nil, spaceError(err)
	}
	if changed {
		s.publishSpaceUpdate(c.ch.ID, nil, true, sp.Revision)
	}
	return connect.NewResponse(&v1.DisableSpaceResponse{Space: spaceToProto(sp)}), nil
}

func (s *chatService) GetSpace(ctx context.Context, req *connect.Request[v1.GetSpaceRequest]) (*connect.Response[v1.GetSpaceResponse], error) {
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, true)
	if err != nil {
		return nil, err
	}
	resp := &v1.GetSpaceResponse{Capabilities: c.caps}
	sp, err := s.spaceStore.GetSpace(ctx, c.ch.ID)
	switch {
	case errors.Is(err, store.ErrSpaceNotFound):
	case err != nil:
		return nil, spaceError(err)
	case sp.Enabled && c.caps.CanView:
		resp.Space = spaceToProto(sp)
	case !sp.Enabled && c.caps.CanEnable:
		// Only someone who could re-enable it learns a disabled Space exists.
		resp.Space = &v1.Space{ChannelId: sp.ChannelID, Enabled: false, Revision: sp.Revision}
	}
	return connect.NewResponse(resp), nil
}

func (s *chatService) ListSpaceFolder(ctx context.Context, req *connect.Request[v1.ListSpaceFolderRequest]) (*connect.Response[v1.ListSpaceFolderResponse], error) {
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, false)
	if err != nil {
		return nil, err
	}
	if err := c.requireView(); err != nil {
		return nil, err
	}
	sp, err := s.enabledSpace(ctx, c.ch.ID)
	if err != nil {
		return nil, err
	}
	folderID := req.Msg.FolderId
	if folderID == "" {
		folderID = sp.RootEntryID
	}
	folder, entries, next, err := s.spaceStore.ListFolder(ctx, c.ch.ID, folderID, req.Msg.Cursor, int(req.Msg.Limit))
	if err != nil {
		return nil, spaceError(err)
	}
	crumbs, err := s.spaceStore.GetAncestors(ctx, c.ch.ID, folder.ID)
	if err != nil {
		return nil, spaceError(err)
	}
	protoEntries, err := s.spaceEntriesToProto(ctx, entries)
	if err != nil {
		return nil, err
	}
	resp := &v1.ListSpaceFolderResponse{
		Folder:     spaceEntryToProto(folder, nil),
		Entries:    protoEntries,
		NextCursor: next,
		Revision:   sp.Revision,
	}
	for _, e := range crumbs {
		resp.Breadcrumbs = append(resp.Breadcrumbs, spaceEntryToProto(e, nil))
	}
	return connect.NewResponse(resp), nil
}

func (s *chatService) ResolveSpaceEntries(ctx context.Context, req *connect.Request[v1.ResolveSpaceEntriesRequest]) (*connect.Response[v1.ResolveSpaceEntriesResponse], error) {
	if len(req.Msg.EntryIds) > store.SpaceMaxListLimit {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("too many entry IDs"))
	}
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, false)
	if err != nil {
		return nil, err
	}
	if err := c.requireView(); err != nil {
		return nil, err
	}
	// A disabled Space resolves nothing: references show as unavailable.
	if _, err := s.enabledSpace(ctx, c.ch.ID); err != nil {
		return connect.NewResponse(&v1.ResolveSpaceEntriesResponse{}), nil
	}
	found, err := s.spaceStore.ResolveEntries(ctx, c.ch.ID, req.Msg.EntryIds)
	if err != nil {
		return nil, spaceError(err)
	}
	// Share references point at kept files only; anything else resolves
	// as unavailable so an inbox item cannot be shared around its message.
	entries := make([]*models.SpaceEntry, 0, len(found))
	for _, id := range req.Msg.EntryIds {
		if e, ok := found[id]; ok && (e.Kind != models.SpaceEntryFile || e.Retention == models.SpaceRetentionKept) {
			entries = append(entries, e)
			delete(found, id)
		}
	}
	out, err := s.spaceEntriesToProto(ctx, entries)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&v1.ResolveSpaceEntriesResponse{Entries: out}), nil
}

func (s *chatService) CreateSpaceFolder(ctx context.Context, req *connect.Request[v1.CreateSpaceFolderRequest]) (*connect.Response[v1.CreateSpaceFolderResponse], error) {
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, false)
	if err != nil {
		return nil, err
	}
	if err := c.requireManage(); err != nil {
		return nil, err
	}
	m, err := s.spaceStore.CreateFolder(ctx, c.ch.ID, req.Msg.ParentId, req.Msg.Name, c.userID)
	if err != nil {
		return nil, spaceError(err)
	}
	s.publishSpaceUpdate(c.ch.ID, m, false, 0)
	return connect.NewResponse(&v1.CreateSpaceFolderResponse{Entry: spaceEntryToProto(m.Entry, nil), Revision: m.Revision}), nil
}

func (s *chatService) AttachSpaceUpload(ctx context.Context, req *connect.Request[v1.AttachSpaceUploadRequest]) (*connect.Response[v1.AttachSpaceUploadResponse], error) {
	if len(req.Msg.ClientOpId) > 64 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("client_op_id too long"))
	}
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, true)
	if err != nil {
		return nil, err
	}
	if err := c.requireView(); err != nil {
		return nil, err
	}
	if !c.caps.CanUpload {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot upload files in this channel"))
	}
	m, err := s.spaceStore.AttachUpload(ctx, store.SpaceAttachUploadParams{
		ChannelID:    c.ch.ID,
		ParentID:     req.Msg.ParentId,
		AttachmentID: req.Msg.AttachmentId,
		UploaderID:   c.userID,
		Name:         req.Msg.Name,
		ClientOpID:   req.Msg.ClientOpId,
	})
	if err != nil {
		return nil, spaceError(err)
	}
	if len(m.AffectedFolderIDs) > 0 {
		s.publishSpaceUpdate(c.ch.ID, m, false, 0)
	}
	entry, err := s.spaceEntryResponse(ctx, m.Entry)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&v1.AttachSpaceUploadResponse{Entry: entry, Revision: m.Revision}), nil
}

func (s *chatService) MoveSpaceEntry(ctx context.Context, req *connect.Request[v1.MoveSpaceEntryRequest]) (*connect.Response[v1.MoveSpaceEntryResponse], error) {
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, false)
	if err != nil {
		return nil, err
	}
	if err := c.requireManage(); err != nil {
		return nil, err
	}
	m, err := s.spaceStore.MoveEntry(ctx, store.SpaceMoveParams{
		ChannelID:       c.ch.ID,
		EntryID:         req.Msg.EntryId,
		NewParentID:     req.Msg.NewParentId,
		ExpectedVersion: req.Msg.ExpectedVersion,
		NewName:         req.Msg.NewName,
	})
	if err != nil {
		return nil, spaceError(err)
	}
	s.publishSpaceUpdate(c.ch.ID, m, false, 0)
	entry, err := s.spaceEntryResponse(ctx, m.Entry)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&v1.MoveSpaceEntryResponse{Entry: entry, Revision: m.Revision}), nil
}

func (s *chatService) RenameSpaceEntry(ctx context.Context, req *connect.Request[v1.RenameSpaceEntryRequest]) (*connect.Response[v1.RenameSpaceEntryResponse], error) {
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, false)
	if err != nil {
		return nil, err
	}
	if err := c.requireManage(); err != nil {
		return nil, err
	}
	m, err := s.spaceStore.RenameEntry(ctx, c.ch.ID, req.Msg.EntryId, req.Msg.ExpectedVersion, req.Msg.Name)
	if err != nil {
		return nil, spaceError(err)
	}
	s.publishSpaceUpdate(c.ch.ID, m, false, 0)
	entry, err := s.spaceEntryResponse(ctx, m.Entry)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&v1.RenameSpaceEntryResponse{Entry: entry, Revision: m.Revision}), nil
}

func (s *chatService) RemoveSpaceEntry(ctx context.Context, req *connect.Request[v1.RemoveSpaceEntryRequest]) (*connect.Response[v1.RemoveSpaceEntryResponse], error) {
	c, err := s.spaceCallerFor(ctx, req.Msg.ChannelId, false)
	if err != nil {
		return nil, err
	}
	if err := c.requireManage(); err != nil {
		return nil, err
	}
	m, err := s.spaceStore.RemoveEntry(ctx, c.ch.ID, req.Msg.EntryId, req.Msg.ExpectedVersion)
	if err != nil {
		return nil, spaceError(err)
	}
	s.publishSpaceUpdate(c.ch.ID, m, false, 0)
	return connect.NewResponse(&v1.RemoveSpaceEntryResponse{Revision: m.Revision}), nil
}

// --- Capture and recovery --------------------------------------------------------

const (
	// spaceReconcileInterval is how often the reconciler looks for
	// captures left unsettled by a crash or a failed cross-database write.
	spaceReconcileInterval = time.Minute
	// spaceReconcileAfter is how long a reference may stay pending or
	// deleting before the reconciler takes it over. Comfortably longer
	// than a request, so it never races a send still in flight.
	spaceReconcileAfter = 5 * time.Minute
	spaceReconcileBatch = 100
)

// finalizeSpaceCapture promotes a send's reservation after its Scylla insert
// succeeded. Failure is logged and left to the reconciler: the reservation
// is durable, so the inbox entry still appears, only later.
func (s *chatService) finalizeSpaceCapture(ctx context.Context, channelID, messageID string) {
	for attempt := range 3 {
		m, err := s.spaceStore.FinalizeCapture(ctx, channelID, messageID)
		if err == nil {
			if m != nil {
				s.publishSpaceUpdate(channelID, m, false, 0)
			}
			return
		}
		slog.Error("finalizing space capture", "err", err, "channel", channelID, "message", messageID, "attempt", attempt+1)
		time.Sleep(time.Duration(attempt+1) * 100 * time.Millisecond)
	}
}

// startSpaceReconciler resumes captures and deletions interrupted between
// Postgres and Scylla.
func (s *chatService) startSpaceReconciler(ctx context.Context) {
	if s.spaceStore == nil {
		return
	}
	go func() {
		ticker := time.NewTicker(spaceReconcileInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.reconcileSpaces(ctx)
			}
		}
	}()
}

func (s *chatService) reconcileSpaces(ctx context.Context) {
	unsettled, err := s.spaceStore.ListUnsettled(ctx, time.Now().Add(-spaceReconcileAfter), spaceReconcileBatch)
	if err != nil {
		slog.Error("listing unsettled space captures", "err", err)
		return
	}
	for _, u := range unsettled {
		if err := s.reconcileSpaceMessage(ctx, u); err != nil {
			slog.Error("reconciling space capture", "err", err, "channel", u.ChannelID, "message", u.MessageID, "state", u.State)
			_ = s.spaceStore.TouchUnsettled(ctx, u.ChannelID, u.MessageID)
		}
	}
	if age, err := s.spaceStore.OldestUnsettledAge(ctx); err == nil && age > 3*spaceReconcileAfter {
		slog.Warn("space reconciliation backlog", "oldest_age", age.String(), "batch", len(unsettled))
	}
}

func (s *chatService) reconcileSpaceMessage(ctx context.Context, u models.SpaceUnsettledMessage) error {
	msg, getErr := s.messageStore.GetMessage(ctx, u.ChannelID, u.MessageID)
	missing := errors.Is(getErr, gocql.ErrNotFound)
	if getErr != nil && !missing {
		// A read error is not an absence: the message may exist and its
		// attachment may already be linked. Abandoning here would release
		// the bytes of a live message. Leave it for the next pass.
		return fmt.Errorf("reading message for space reconciliation: %w", getErr)
	}
	exists := getErr == nil && msg != nil
	switch u.State {
	case models.SpaceRefPending:
		switch {
		case !exists:
			// The Scylla insert definitely never happened.
			return s.spaceStore.AbandonCapture(ctx, u.ChannelID, u.MessageID)
		case msg.Deleted:
			return s.settleSpaceDeletion(ctx, u.ChannelID, u.MessageID, false)
		default:
			if err := s.mediaStore.LinkAttachments(ctx, msg.AttachmentIDs, u.ChannelID); err != nil {
				return err
			}
			m, err := s.spaceStore.FinalizeCapture(ctx, u.ChannelID, u.MessageID)
			if err != nil {
				return err
			}
			if m != nil {
				s.publishSpaceUpdate(u.ChannelID, m, false, 0)
			}
			return nil
		}
	case models.SpaceRefDeleting:
		// Re-run the Scylla delete only for a message that still exists;
		// an UPDATE on a missing row would create a ghost.
		return s.settleSpaceDeletion(ctx, u.ChannelID, u.MessageID, exists && !msg.Deleted)
	}
	return nil
}

func (s *chatService) settleSpaceDeletion(ctx context.Context, channelID, messageID string, deleteInScylla bool) error {
	_, m, err := s.spaceStore.BeginSourceDeletion(ctx, channelID, messageID)
	if err != nil {
		return err
	}
	if m != nil {
		s.publishSpaceUpdate(channelID, m, false, 0)
	}
	if deleteInScylla {
		if err := s.messageStore.DeleteMessage(ctx, channelID, messageID); err != nil {
			return err
		}
	}
	return s.spaceStore.CompleteSourceDeletion(ctx, channelID, messageID)
}
