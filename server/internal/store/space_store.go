package store

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/text/unicode/norm"

	"github.com/mezalabs/meza/internal/models"
)

// Space limits.
const (
	// SpaceMaxDepth bounds folder nesting; the root is depth 0.
	SpaceMaxDepth = 16
	// SpaceMaxFiles bounds the number of files one Space holds.
	SpaceMaxFiles = 50_000
	// SpaceMaxEntries bounds files plus folders in one Space.
	SpaceMaxEntries = 60_000
	// SpaceMaxListLimit bounds one folder page.
	SpaceMaxListLimit = 200
	// SpaceMaxNameLen bounds a display name, in characters.
	SpaceMaxNameLen = 255

	spaceInboxName = "uploads"
	spaceRootName  = "/"
)

// Typed Space errors. The chat service maps each to a connect code and a
// SpaceErrorReason so clients can tell a stale version from a name clash.
var (
	ErrSpaceNotFound          = errors.New("space not found")
	ErrSpaceDisabled          = errors.New("space is disabled")
	ErrSpaceEntryNotFound     = errors.New("space entry not found")
	ErrSpaceStaleVersion      = errors.New("space entry changed since it was read")
	ErrSpaceDuplicateName     = errors.New("an entry with this name already exists in the folder")
	ErrSpaceFolderNotEmpty    = errors.New("folder is not empty")
	ErrSpaceInvalidParent     = errors.New("destination is not a folder that accepts entries")
	ErrSpaceReservedEntry     = errors.New("the root and uploads folders cannot be changed")
	ErrSpaceCycle             = errors.New("a folder cannot be moved into itself")
	ErrSpaceTooDeep           = errors.New("folders are nested too deeply")
	ErrSpaceSourceDeleted     = errors.New("the message this file came from was deleted")
	ErrSpaceInvalidName       = errors.New("invalid name")
	ErrSpaceQuotaExceeded     = errors.New("space is full")
	ErrSpaceUnavailableUpload = errors.New("upload is missing, not yours, not finished, or already used")
	ErrSpaceNotFiled          = errors.New("only kept files can be removed or renamed")
)

// SpaceStaleError carries the entry as it is now, so the client can say where
// it went instead of only that it moved.
type SpaceStaleError struct {
	Current *models.SpaceEntry
}

func (e *SpaceStaleError) Error() string { return ErrSpaceStaleVersion.Error() }
func (e *SpaceStaleError) Unwrap() error { return ErrSpaceStaleVersion }

// SpaceMutation is what a tree change produced: the entry after the change,
// the Space revision it committed at, and the folders whose listings changed.
type SpaceMutation struct {
	Entry             *models.SpaceEntry
	Revision          int64
	AffectedFolderIDs []string
	// Removed is set when the entry no longer exists.
	Removed bool
}

// SpaceAttachUploadParams describes a direct upload into a Space folder.
type SpaceAttachUploadParams struct {
	ChannelID    string
	ParentID     string
	AttachmentID string
	UploaderID   string
	Name         string // optional; defaults to the attachment filename
	ClientOpID   string // optional idempotency key, unique per uploader
}

// SpaceMoveParams moves (and optionally renames) an entry. Moving an inbox
// file anywhere else is what files it.
type SpaceMoveParams struct {
	ChannelID       string
	EntryID         string
	NewParentID     string
	ExpectedVersion int64
	NewName         string // optional
}

// SpaceStore implements SpaceStorer on Postgres.
//
// Lock order, which every write path follows to stay deadlock-free:
// channel_spaces row → space_message_refs → space_entries → attachments.
// Every tree change holds the channel_spaces row FOR UPDATE (it bumps the
// revision there), which also serializes moves so concurrent moves cannot
// form a cycle.
type SpaceStore struct {
	pool *pgxpool.Pool
}

// NewSpaceStore creates a SpaceStore.
func NewSpaceStore(pool *pgxpool.Pool) *SpaceStore {
	return &SpaceStore{pool: pool}
}

const spaceColumns = `channel_id, enabled, capture_generation, root_entry_id, inbox_entry_id, revision, file_count, created_at, updated_at`

func scanSpace(row pgx.Row) (*models.ChannelSpace, error) {
	var sp models.ChannelSpace
	err := row.Scan(&sp.ChannelID, &sp.Enabled, &sp.CaptureGeneration, &sp.RootEntryID, &sp.InboxEntryID,
		&sp.Revision, &sp.FileCount, &sp.CreatedAt, &sp.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &sp, nil
}

const entryColumns = `id, channel_id, COALESCE(parent_id, ''), kind, name, COALESCE(attachment_id, ''), COALESCE(retention, ''), COALESCE(source_message_id, ''), creator_id, version, created_at, updated_at`

func scanEntry(row interface{ Scan(dest ...any) error }) (*models.SpaceEntry, error) {
	var e models.SpaceEntry
	err := row.Scan(&e.ID, &e.ChannelID, &e.ParentID, &e.Kind, &e.Name, &e.AttachmentID, &e.Retention,
		&e.SourceMessageID, &e.CreatorID, &e.Version, &e.CreatedAt, &e.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &e, nil
}

func collectEntries(rows pgx.Rows) ([]*models.SpaceEntry, error) {
	defer rows.Close()
	var out []*models.SpaceEntry
	for rows.Next() {
		e, err := scanEntry(rows)
		if err != nil {
			return nil, fmt.Errorf("scan space entry: %w", err)
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate space entries: %w", err)
	}
	return out, nil
}

// --- Names -------------------------------------------------------------------

// NormalizeSpaceName validates a display name and returns it in NFC with
// surrounding whitespace removed, plus the key used for sibling uniqueness.
// Path separators, control characters, "." and ".." are rejected so a name
// can never be read as a path.
func NormalizeSpaceName(name string) (display, key string, err error) {
	if !utf8.ValidString(name) {
		return "", "", ErrSpaceInvalidName
	}
	name = strings.TrimSpace(norm.NFC.String(name))
	if name == "" || name == "." || name == ".." {
		return "", "", ErrSpaceInvalidName
	}
	if utf8.RuneCountInString(name) > SpaceMaxNameLen {
		return "", "", ErrSpaceInvalidName
	}
	for _, r := range name {
		if r == '/' || r == '\\' || unicode.IsControl(r) || r == utf8.RuneError {
			return "", "", ErrSpaceInvalidName
		}
	}
	return name, spaceNameKey(name), nil
}

func spaceNameKey(display string) string {
	return strings.ToLower(norm.NFC.String(display))
}

// SanitizeCapturedName turns an attachment filename, which was never checked
// against Space rules, into a valid display name. Captured files must always
// land in the inbox, so this never fails.
func SanitizeCapturedName(filename string) string {
	if !utf8.ValidString(filename) {
		filename = strings.ToValidUTF8(filename, "_")
	}
	var b strings.Builder
	for _, r := range strings.TrimSpace(norm.NFC.String(filename)) {
		if r == '/' || r == '\\' || unicode.IsControl(r) {
			b.WriteRune('_')
			continue
		}
		b.WriteRune(r)
	}
	out := b.String()
	if out == "" || out == "." || out == ".." {
		out = "file"
	}
	if utf8.RuneCountInString(out) > SpaceMaxNameLen {
		out = string([]rune(out)[:SpaceMaxNameLen])
	}
	return out
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// --- Enable / disable ----------------------------------------------------------

// EnableSpace creates the channel's Space (root + /uploads) or re-enables a
// disabled one. Re-enabling bumps the capture generation and never imports
// what was posted while disabled. changed is false when it was already on.
func (s *SpaceStore) EnableSpace(ctx context.Context, channelID, actorID string) (sp *models.ChannelSpace, changed bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		existing, err := scanSpace(tx.QueryRow(ctx,
			`SELECT `+spaceColumns+` FROM channel_spaces WHERE channel_id = $1 FOR UPDATE`, channelID))
		if err == nil {
			if existing.Enabled {
				sp = existing
				return nil
			}
			sp, err = scanSpace(tx.QueryRow(ctx,
				`UPDATE channel_spaces
				    SET enabled = true, capture_generation = capture_generation + 1,
				        revision = revision + 1, updated_at = now()
				  WHERE channel_id = $1
				 RETURNING `+spaceColumns, channelID))
			changed = true
			return err
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		rootID, inboxID := models.NewID(), models.NewID()
		sp, err = scanSpace(tx.QueryRow(ctx,
			`INSERT INTO channel_spaces (channel_id, root_entry_id, inbox_entry_id)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (channel_id) DO NOTHING
			 RETURNING `+spaceColumns, channelID, rootID, inboxID))
		if errors.Is(err, pgx.ErrNoRows) {
			// Lost a race with a concurrent enable; it created the Space.
			sp, err = scanSpace(tx.QueryRow(ctx,
				`SELECT `+spaceColumns+` FROM channel_spaces WHERE channel_id = $1`, channelID))
			return err
		}
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO space_entries (id, channel_id, parent_id, kind, name, name_key, creator_id)
			 VALUES ($1, $3, NULL, 'root', $4, $4, $5),
			        ($2, $3, $1, 'inbox', $6, $6, $5)`,
			rootID, inboxID, channelID, spaceRootName, actorID, spaceInboxName,
		); err != nil {
			return fmt.Errorf("create space root: %w", err)
		}
		changed = true
		return nil
	})
	if err != nil {
		return nil, false, fmt.Errorf("enable space: %w", err)
	}
	return sp, changed, nil
}

// DisableSpace stops capture and hides the Space, preserving the tree.
func (s *SpaceStore) DisableSpace(ctx context.Context, channelID string) (*models.ChannelSpace, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	sp, err := scanSpace(s.pool.QueryRow(ctx,
		`UPDATE channel_spaces SET enabled = false, revision = revision + 1, updated_at = now()
		  WHERE channel_id = $1 AND enabled
		 RETURNING `+spaceColumns, channelID))
	if err == nil {
		return sp, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, false, fmt.Errorf("disable space: %w", err)
	}
	sp, err = s.GetSpace(ctx, channelID)
	if err != nil {
		return nil, false, err
	}
	return sp, false, nil
}

// GetSpace returns the channel's Space, enabled or not.
func (s *SpaceStore) GetSpace(ctx context.Context, channelID string) (*models.ChannelSpace, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	sp, err := scanSpace(s.pool.QueryRow(ctx,
		`SELECT `+spaceColumns+` FROM channel_spaces WHERE channel_id = $1`, channelID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrSpaceNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("get space: %w", err)
	}
	return sp, nil
}

// lockEnabledSpace takes the channel_spaces row FOR UPDATE and requires the
// Space to be enabled. Every tree mutation starts here.
func lockEnabledSpace(ctx context.Context, tx pgx.Tx, channelID string) (*models.ChannelSpace, error) {
	sp, err := scanSpace(tx.QueryRow(ctx,
		`SELECT `+spaceColumns+` FROM channel_spaces WHERE channel_id = $1 FOR UPDATE`, channelID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrSpaceNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("lock space: %w", err)
	}
	if !sp.Enabled {
		return nil, ErrSpaceDisabled
	}
	return sp, nil
}

func bumpRevision(ctx context.Context, tx pgx.Tx, channelID string, fileDelta int) (int64, error) {
	var rev int64
	err := tx.QueryRow(ctx,
		`UPDATE channel_spaces SET revision = revision + 1, file_count = file_count + $2, updated_at = now()
		  WHERE channel_id = $1 RETURNING revision`, channelID, fileDelta).Scan(&rev)
	if err != nil {
		return 0, fmt.Errorf("bump space revision: %w", err)
	}
	return rev, nil
}

// --- Reads ---------------------------------------------------------------------

// GetEntry returns one entry of the channel's Space.
func (s *SpaceStore) GetEntry(ctx context.Context, channelID, entryID string) (*models.SpaceEntry, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()
	return getEntry(ctx, s.pool, channelID, entryID, "")
}

type querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func getEntry(ctx context.Context, q querier, channelID, entryID, lock string) (*models.SpaceEntry, error) {
	e, err := scanEntry(q.QueryRow(ctx,
		`SELECT `+entryColumns+` FROM space_entries WHERE channel_id = $1 AND id = $2 `+lock,
		channelID, entryID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrSpaceEntryNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("get space entry: %w", err)
	}
	return e, nil
}

type spaceCursor struct {
	isFile  bool
	nameKey string
	id      string
}

func encodeSpaceCursor(e *models.SpaceEntry) string {
	f := "0"
	if e.Kind == models.SpaceEntryFile {
		f = "1"
	}
	return base64.RawURLEncoding.EncodeToString([]byte(f + "\x00" + spaceNameKey(e.Name) + "\x00" + e.ID))
}

func decodeSpaceCursor(c string) (*spaceCursor, error) {
	raw, err := base64.RawURLEncoding.DecodeString(c)
	if err != nil {
		return nil, ErrSpaceInvalidName
	}
	parts := strings.SplitN(string(raw), "\x00", 3)
	if len(parts) != 3 || (parts[0] != "0" && parts[0] != "1") {
		return nil, fmt.Errorf("invalid cursor")
	}
	return &spaceCursor{isFile: parts[0] == "1", nameKey: parts[1], id: parts[2]}, nil
}

// ListFolder returns one page of a folder: folders first, then files, by
// normalized name with the entry ID as tie-breaker. nextCursor is empty on
// the last page.
func (s *SpaceStore) ListFolder(ctx context.Context, channelID, folderID, cursor string, limit int) (folder *models.SpaceEntry, entries []*models.SpaceEntry, nextCursor string, err error) {
	if limit <= 0 || limit > SpaceMaxListLimit {
		limit = SpaceMaxListLimit
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	folder, err = getEntry(ctx, s.pool, channelID, folderID, "")
	if err != nil {
		return nil, nil, "", err
	}
	if folder.Kind == models.SpaceEntryFile {
		return nil, nil, "", ErrSpaceInvalidParent
	}

	var rows pgx.Rows
	if cursor == "" {
		rows, err = s.pool.Query(ctx,
			`SELECT `+entryColumns+` FROM space_entries
			  WHERE parent_id = $1
			  ORDER BY (kind = 'file'), name_key, id
			  LIMIT $2`, folderID, limit+1)
	} else {
		c, cErr := decodeSpaceCursor(cursor)
		if cErr != nil {
			return nil, nil, "", fmt.Errorf("invalid cursor: %w", cErr)
		}
		rows, err = s.pool.Query(ctx,
			`SELECT `+entryColumns+` FROM space_entries
			  WHERE parent_id = $1 AND ((kind = 'file'), name_key, id) > ($2, $3, $4)
			  ORDER BY (kind = 'file'), name_key, id
			  LIMIT $5`, folderID, c.isFile, c.nameKey, c.id, limit+1)
	}
	if err != nil {
		return nil, nil, "", fmt.Errorf("list space folder: %w", err)
	}
	entries, err = collectEntries(rows)
	if err != nil {
		return nil, nil, "", err
	}
	if len(entries) > limit {
		entries = entries[:limit]
		nextCursor = encodeSpaceCursor(entries[limit-1])
	}
	return folder, entries, nextCursor, nil
}

// GetAncestors returns the path from the root down to and including entryID.
func (s *SpaceStore) GetAncestors(ctx context.Context, channelID, entryID string) ([]*models.SpaceEntry, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()
	return getAncestors(ctx, s.pool, channelID, entryID)
}

func getAncestors(ctx context.Context, q querier, channelID, entryID string) ([]*models.SpaceEntry, error) {
	rows, err := q.Query(ctx,
		`WITH RECURSIVE chain AS (
		     SELECT e.*, 0 AS depth FROM space_entries e WHERE e.channel_id = $1 AND e.id = $2
		     UNION ALL
		     SELECT p.*, c.depth + 1 FROM space_entries p
		       JOIN chain c ON p.id = c.parent_id AND p.channel_id = c.channel_id
		      WHERE c.depth < $3
		 )
		 SELECT `+entryColumns+` FROM chain ORDER BY depth DESC`,
		channelID, entryID, SpaceMaxDepth+2)
	if err != nil {
		return nil, fmt.Errorf("get space ancestors: %w", err)
	}
	out, err := collectEntries(rows)
	if err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return nil, ErrSpaceEntryNotFound
	}
	return out, nil
}

// ResolveEntries returns the entries among ids that exist in the channel's
// Space. Missing IDs are simply absent from the map: an unavailable entry is
// a normal display state, not an error.
func (s *SpaceStore) ResolveEntries(ctx context.Context, channelID string, ids []string) (map[string]*models.SpaceEntry, error) {
	out := make(map[string]*models.SpaceEntry, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	if len(ids) > SpaceMaxListLimit {
		return nil, fmt.Errorf("too many entry IDs: %d", len(ids))
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT `+entryColumns+` FROM space_entries WHERE channel_id = $1 AND id = ANY($2)`, channelID, ids)
	if err != nil {
		return nil, fmt.Errorf("resolve space entries: %w", err)
	}
	entries, err := collectEntries(rows)
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		out[e.ID] = e
	}
	return out, nil
}

// --- Tree mutations ----------------------------------------------------------

// lockContainer locks a destination folder and checks a person may place
// entries in it: the root or a regular folder, never the inbox or a file.
func lockContainer(ctx context.Context, tx pgx.Tx, channelID, parentID string) (*models.SpaceEntry, error) {
	parent, err := getEntry(ctx, tx, channelID, parentID, "FOR SHARE")
	if errors.Is(err, ErrSpaceEntryNotFound) {
		return nil, ErrSpaceInvalidParent
	}
	if err != nil {
		return nil, err
	}
	if !parent.IsContainer() {
		return nil, ErrSpaceInvalidParent
	}
	return parent, nil
}

func entryDepth(ctx context.Context, tx pgx.Tx, channelID, entryID string) (int, error) {
	chain, err := getAncestors(ctx, tx, channelID, entryID)
	if err != nil {
		return 0, err
	}
	return len(chain) - 1, nil
}

func countEntries(ctx context.Context, tx pgx.Tx, channelID string) (int, error) {
	var n int
	err := tx.QueryRow(ctx, `SELECT count(*) FROM space_entries WHERE channel_id = $1`, channelID).Scan(&n)
	return n, err
}

// CreateFolder creates an empty folder under the root or a regular folder.
func (s *SpaceStore) CreateFolder(ctx context.Context, channelID, parentID, name, creatorID string) (*SpaceMutation, error) {
	display, key, err := NormalizeSpaceName(name)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var m *SpaceMutation
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := lockEnabledSpace(ctx, tx, channelID); err != nil {
			return err
		}
		if _, err := lockContainer(ctx, tx, channelID, parentID); err != nil {
			return err
		}
		depth, err := entryDepth(ctx, tx, channelID, parentID)
		if err != nil {
			return err
		}
		if depth+1 > SpaceMaxDepth {
			return ErrSpaceTooDeep
		}
		n, err := countEntries(ctx, tx, channelID)
		if err != nil {
			return fmt.Errorf("count space entries: %w", err)
		}
		if n >= SpaceMaxEntries {
			return ErrSpaceQuotaExceeded
		}
		e, err := scanEntry(tx.QueryRow(ctx,
			`INSERT INTO space_entries (id, channel_id, parent_id, kind, name, name_key, creator_id)
			 VALUES ($1, $2, $3, 'folder', $4, $5, $6)
			 RETURNING `+entryColumns,
			models.NewID(), channelID, parentID, display, key, creatorID))
		if isUniqueViolation(err) {
			return ErrSpaceDuplicateName
		}
		if err != nil {
			return fmt.Errorf("insert folder: %w", err)
		}
		rev, err := bumpRevision(ctx, tx, channelID, 0)
		if err != nil {
			return err
		}
		m = &SpaceMutation{Entry: e, Revision: rev, AffectedFolderIDs: []string{parentID}}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return m, nil
}

// AttachUpload turns a finished upload into a kept file in one transaction:
// it claims the attachment (so the never-linked cleanup cannot take it) and
// inserts the entry. Retrying with the same ClientOpID returns the entry the
// first call made.
func (s *SpaceStore) AttachUpload(ctx context.Context, p SpaceAttachUploadParams) (*SpaceMutation, error) {
	var display, key string
	if p.Name != "" {
		var err error
		if display, key, err = NormalizeSpaceName(p.Name); err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var m *SpaceMutation
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		sp, err := lockEnabledSpace(ctx, tx, p.ChannelID)
		if err != nil {
			return err
		}
		if p.ClientOpID != "" {
			prior, err := scanEntry(tx.QueryRow(ctx,
				`SELECT `+entryColumns+` FROM space_entries
				  WHERE channel_id = $1 AND creator_id = $2 AND client_op_id = $3`,
				p.ChannelID, p.UploaderID, p.ClientOpID))
			if err == nil {
				if prior.AttachmentID != p.AttachmentID {
					return ErrSpaceUnavailableUpload
				}
				m = &SpaceMutation{Entry: prior, Revision: sp.Revision}
				return nil
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("lookup client op: %w", err)
			}
		}
		if _, err := lockContainer(ctx, tx, p.ChannelID, p.ParentID); err != nil {
			return err
		}
		if sp.FileCount >= SpaceMaxFiles {
			return ErrSpaceQuotaExceeded
		}

		// Claim the upload. Every condition is checked under the row lock
		// that cleanup's claim also takes, so the two cannot both win.
		var filename string
		err = tx.QueryRow(ctx,
			`UPDATE attachments
			    SET space_tracked = true, space_released_at = NULL,
			        linked_at = now(), channel_id = $2, updated_at = now()
			  WHERE id = $1 AND uploader_id = $3 AND status = 'completed'
			    AND upload_purpose = 'chat_attachment'
			    AND linked_at IS NULL AND NOT space_tracked
			    AND (channel_id IS NULL OR channel_id = $2)
			 RETURNING filename`,
			p.AttachmentID, p.ChannelID, p.UploaderID).Scan(&filename)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrSpaceUnavailableUpload
		}
		if err != nil {
			return fmt.Errorf("claim upload: %w", err)
		}
		if display == "" {
			display = SanitizeCapturedName(filename)
			key = spaceNameKey(display)
		}

		var clientOp *string
		if p.ClientOpID != "" {
			clientOp = &p.ClientOpID
		}
		e, err := scanEntry(tx.QueryRow(ctx,
			`INSERT INTO space_entries (id, channel_id, parent_id, kind, name, name_key, attachment_id, retention, creator_id, client_op_id)
			 VALUES ($1, $2, $3, 'file', $4, $5, $6, 'kept', $7, $8)
			 RETURNING `+entryColumns,
			models.NewID(), p.ChannelID, p.ParentID, display, key, p.AttachmentID, p.UploaderID, clientOp))
		if isUniqueViolation(err) {
			return ErrSpaceDuplicateName
		}
		if err != nil {
			return fmt.Errorf("insert space file: %w", err)
		}
		rev, err := bumpRevision(ctx, tx, p.ChannelID, 1)
		if err != nil {
			return err
		}
		m = &SpaceMutation{Entry: e, Revision: rev, AffectedFolderIDs: []string{p.ParentID}}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return m, nil
}

// lockEntryForChange locks an entry and checks the caller's expected version.
func lockEntryForChange(ctx context.Context, tx pgx.Tx, channelID, entryID string, expected int64) (*models.SpaceEntry, error) {
	e, err := getEntry(ctx, tx, channelID, entryID, "FOR UPDATE")
	if err != nil {
		return nil, err
	}
	if expected != 0 && e.Version != expected {
		return nil, &SpaceStaleError{Current: e}
	}
	if e.Kind == models.SpaceEntryRoot || e.Kind == models.SpaceEntryInbox {
		return nil, ErrSpaceReservedEntry
	}
	return e, nil
}

// subtreeHeight is the number of folder levels below a folder (0 for a file
// or an empty folder).
func subtreeHeight(ctx context.Context, tx pgx.Tx, entryID string) (int, error) {
	var h int
	err := tx.QueryRow(ctx,
		`WITH RECURSIVE sub AS (
		     SELECT id, 0 AS depth FROM space_entries WHERE id = $1
		     UNION ALL
		     SELECT e.id, s.depth + 1 FROM space_entries e JOIN sub s ON e.parent_id = s.id
		      WHERE s.depth < $2
		 )
		 SELECT COALESCE(max(depth), 0) FROM sub`, entryID, SpaceMaxDepth+1).Scan(&h)
	return h, err
}

// MoveEntry moves an entry to another folder, optionally renaming it. Moving
// an inbox file out of /uploads files it: the same entry becomes kept.
func (s *SpaceStore) MoveEntry(ctx context.Context, p SpaceMoveParams) (*SpaceMutation, error) {
	var display, key string
	if p.NewName != "" {
		var err error
		if display, key, err = NormalizeSpaceName(p.NewName); err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var m *SpaceMutation
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := lockEnabledSpace(ctx, tx, p.ChannelID); err != nil {
			return err
		}
		e, err := lockEntryForChange(ctx, tx, p.ChannelID, p.EntryID, p.ExpectedVersion)
		if err != nil {
			return err
		}
		if _, err := lockContainer(ctx, tx, p.ChannelID, p.NewParentID); err != nil {
			return err
		}

		// The destination's chain must not pass through the entry itself.
		chain, err := getAncestors(ctx, tx, p.ChannelID, p.NewParentID)
		if err != nil {
			return err
		}
		for _, a := range chain {
			if a.ID == e.ID {
				return ErrSpaceCycle
			}
		}
		if e.Kind == models.SpaceEntryFolder {
			h, err := subtreeHeight(ctx, tx, e.ID)
			if err != nil {
				return fmt.Errorf("measure subtree: %w", err)
			}
			if (len(chain)-1)+1+h > SpaceMaxDepth {
				return ErrSpaceTooDeep
			}
		}

		if e.Retention == models.SpaceRetentionInbox {
			// Filing races with source deletion. Deletion removes the
			// inbox row under the same space lock we hold, so an inbox
			// entry here means the source still exists; check the ref
			// anyway so a broken invariant fails closed.
			var state string
			err := tx.QueryRow(ctx,
				`SELECT state FROM space_message_refs
				  WHERE channel_id = $1 AND message_id = $2 AND attachment_id = $3 FOR SHARE`,
				p.ChannelID, e.SourceMessageID, e.AttachmentID).Scan(&state)
			if errors.Is(err, pgx.ErrNoRows) || (err == nil && state != models.SpaceRefLive) {
				return ErrSpaceSourceDeleted
			}
			if err != nil {
				return fmt.Errorf("check source: %w", err)
			}
		}

		if display == "" {
			display = e.Name
			key = spaceNameKey(display)
		}
		updated, err := scanEntry(tx.QueryRow(ctx,
			`UPDATE space_entries
			    SET parent_id = $3, name = $4, name_key = $5,
			        retention = CASE WHEN kind = 'file' THEN 'kept' ELSE NULL END,
			        version = version + 1, updated_at = now()
			  WHERE channel_id = $1 AND id = $2
			 RETURNING `+entryColumns,
			p.ChannelID, e.ID, p.NewParentID, display, key))
		if isUniqueViolation(err) {
			return ErrSpaceDuplicateName
		}
		if err != nil {
			return fmt.Errorf("move space entry: %w", err)
		}
		rev, err := bumpRevision(ctx, tx, p.ChannelID, 0)
		if err != nil {
			return err
		}
		affected := []string{e.ParentID}
		if p.NewParentID != e.ParentID {
			affected = append(affected, p.NewParentID)
		}
		m = &SpaceMutation{Entry: updated, Revision: rev, AffectedFolderIDs: affected}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return m, nil
}

// RenameEntry renames a folder or kept file in place. Inbox files are named
// as they are filed.
func (s *SpaceStore) RenameEntry(ctx context.Context, channelID, entryID string, expectedVersion int64, name string) (*SpaceMutation, error) {
	display, key, err := NormalizeSpaceName(name)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var m *SpaceMutation
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := lockEnabledSpace(ctx, tx, channelID); err != nil {
			return err
		}
		e, err := lockEntryForChange(ctx, tx, channelID, entryID, expectedVersion)
		if err != nil {
			return err
		}
		if e.Retention == models.SpaceRetentionInbox {
			return ErrSpaceNotFiled
		}
		updated, err := scanEntry(tx.QueryRow(ctx,
			`UPDATE space_entries SET name = $3, name_key = $4, version = version + 1, updated_at = now()
			  WHERE channel_id = $1 AND id = $2
			 RETURNING `+entryColumns, channelID, entryID, display, key))
		if isUniqueViolation(err) {
			return ErrSpaceDuplicateName
		}
		if err != nil {
			return fmt.Errorf("rename space entry: %w", err)
		}
		rev, err := bumpRevision(ctx, tx, channelID, 0)
		if err != nil {
			return err
		}
		m = &SpaceMutation{Entry: updated, Revision: rev, AffectedFolderIDs: []string{e.ParentID}}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return m, nil
}

// RemoveEntry removes a kept file or an empty folder. Removing a file only
// drops the Space's reference: if its chat message still exists, the file
// keeps working there.
func (s *SpaceStore) RemoveEntry(ctx context.Context, channelID, entryID string, expectedVersion int64) (*SpaceMutation, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var m *SpaceMutation
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := lockEnabledSpace(ctx, tx, channelID); err != nil {
			return err
		}
		e, err := lockEntryForChange(ctx, tx, channelID, entryID, expectedVersion)
		if err != nil {
			return err
		}
		fileDelta := 0
		switch e.Kind {
		case models.SpaceEntryFile:
			if e.Retention != models.SpaceRetentionKept {
				return ErrSpaceNotFiled
			}
			fileDelta = -1
		case models.SpaceEntryFolder:
			var hasChild bool
			if err := tx.QueryRow(ctx,
				`SELECT EXISTS(SELECT 1 FROM space_entries WHERE parent_id = $1)`, e.ID).Scan(&hasChild); err != nil {
				return fmt.Errorf("check folder children: %w", err)
			}
			if hasChild {
				return ErrSpaceFolderNotEmpty
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM space_entries WHERE channel_id = $1 AND id = $2`, channelID, e.ID); err != nil {
			return fmt.Errorf("delete space entry: %w", err)
		}
		rev, err := bumpRevision(ctx, tx, channelID, fileDelta)
		if err != nil {
			return err
		}
		m = &SpaceMutation{Entry: e, Revision: rev, AffectedFolderIDs: []string{e.ParentID}, Removed: true}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return m, nil
}

// --- Chat capture ----------------------------------------------------------------

// ReserveCapture runs before a message's Scylla insert. If the channel's
// Space is enabled it durably records one pending reference per attachment
// and marks the attachments tracked; the capture decision is taken here, at
// send time. captured is false when the Space is absent or disabled, in
// which case nothing was written and the send proceeds exactly as before.
func (s *SpaceStore) ReserveCapture(ctx context.Context, channelID, messageID, authorID string, attachmentIDs []string) (captured bool, err error) {
	if len(attachmentIDs) == 0 {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var enabled bool
		var generation int64
		err := tx.QueryRow(ctx,
			`SELECT enabled, capture_generation FROM channel_spaces WHERE channel_id = $1 FOR SHARE`,
			channelID).Scan(&enabled, &generation)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read space for capture: %w", err)
		}
		if !enabled {
			return nil
		}
		for i, aid := range attachmentIDs {
			// Re-lock and re-check the attachment: cleanup may have
			// claimed it since the caller validated it.
			tag, err := tx.Exec(ctx,
				`UPDATE attachments SET space_tracked = true, space_released_at = NULL, updated_at = now()
				  WHERE id = $1 AND status = 'completed' AND (channel_id IS NULL OR channel_id = $2)`,
				aid, channelID)
			if err != nil {
				return fmt.Errorf("track attachment: %w", err)
			}
			if tag.RowsAffected() == 0 {
				return ErrSpaceUnavailableUpload
			}
			if _, err := tx.Exec(ctx,
				`INSERT INTO space_message_refs (channel_id, message_id, attachment_id, author_id, position, state, capture_generation)
				 VALUES ($1, $2, $3, $4, $5, 'pending', $6)
				 ON CONFLICT DO NOTHING`,
				channelID, messageID, aid, authorID, i, generation); err != nil {
				return fmt.Errorf("reserve capture: %w", err)
			}
		}
		captured = true
		return nil
	})
	if err != nil {
		return false, err
	}
	return captured, nil
}

// FinalizeCapture runs after the Scylla insert succeeded. It promotes the
// message's pending references to live and adds one inbox entry per
// attachment. It is idempotent, and it only acts on references still
// pending, so a late finalize can never recreate an entry for a message
// whose deletion has already begun. It returns nil when there was nothing
// to do.
func (s *SpaceStore) FinalizeCapture(ctx context.Context, channelID, messageID string) (*SpaceMutation, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var m *SpaceMutation
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var inboxID string
		err := tx.QueryRow(ctx,
			`SELECT inbox_entry_id FROM channel_spaces WHERE channel_id = $1 FOR UPDATE`, channelID).Scan(&inboxID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("lock space for finalize: %w", err)
		}
		rows, err := tx.Query(ctx,
			`UPDATE space_message_refs r SET state = 'live', updated_at = now()
			   FROM attachments a
			  WHERE r.channel_id = $1 AND r.message_id = $2 AND r.state = 'pending' AND a.id = r.attachment_id
			 RETURNING r.attachment_id, r.author_id, r.position, a.filename`,
			channelID, messageID)
		if err != nil {
			return fmt.Errorf("promote capture: %w", err)
		}
		type promoted struct {
			attachmentID, authorID, filename string
			position                         int16
		}
		var ps []promoted
		for rows.Next() {
			var p promoted
			if err := rows.Scan(&p.attachmentID, &p.authorID, &p.position, &p.filename); err != nil {
				rows.Close()
				return fmt.Errorf("scan promoted ref: %w", err)
			}
			ps = append(ps, p)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return fmt.Errorf("iterate promoted refs: %w", err)
		}
		if len(ps) == 0 {
			return nil
		}
		inserted := 0
		for _, p := range ps {
			name := SanitizeCapturedName(p.filename)
			tag, err := tx.Exec(ctx,
				`INSERT INTO space_entries (id, channel_id, parent_id, kind, name, name_key, attachment_id, retention, source_message_id, creator_id)
				 VALUES ($1, $2, $3, 'file', $4, $5, $6, 'inbox', $7, $8)
				 ON CONFLICT (channel_id, source_message_id, attachment_id) WHERE source_message_id IS NOT NULL DO NOTHING`,
				models.NewID(), channelID, inboxID, name, spaceNameKey(name), p.attachmentID, messageID, p.authorID)
			if err != nil {
				return fmt.Errorf("insert inbox entry: %w", err)
			}
			inserted += int(tag.RowsAffected())
		}
		rev, err := bumpRevision(ctx, tx, channelID, inserted)
		if err != nil {
			return err
		}
		m = &SpaceMutation{Revision: rev, AffectedFolderIDs: []string{inboxID}}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return m, nil
}

// AbandonCapture undoes a reservation whose message was never committed to
// Scylla. Attachments that nothing else references return to untracked, so
// the existing never-linked cleanup collects them as it always has.
func (s *SpaceStore) AbandonCapture(ctx context.Context, channelID, messageID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx,
			`DELETE FROM space_message_refs WHERE channel_id = $1 AND message_id = $2 AND state = 'pending'
			 RETURNING attachment_id`, channelID, messageID)
		if err != nil {
			return fmt.Errorf("abandon capture: %w", err)
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(ids) == 0 {
			return nil
		}
		_, err = tx.Exec(ctx,
			`UPDATE attachments a SET space_tracked = false, space_released_at = NULL, updated_at = now()
			  WHERE a.id = ANY($1) AND a.linked_at IS NULL AND a.status = 'completed'
			    AND NOT EXISTS (SELECT 1 FROM space_message_refs r WHERE r.attachment_id = a.id)
			    AND NOT EXISTS (SELECT 1 FROM space_entries e WHERE e.attachment_id = a.id)`, ids)
		if err != nil {
			return fmt.Errorf("untrack abandoned attachments: %w", err)
		}
		return nil
	})
}

// BeginSourceDeletion runs before a message's Scylla delete clears its
// attachment IDs. It marks the message's references deleting, removes its
// unfiled inbox entries, and detaches kept entries from it (they lose
// "Show in chat" but stay). tracked is false for messages no Space
// captured; the caller then deletes exactly as before.
func (s *SpaceStore) BeginSourceDeletion(ctx context.Context, channelID, messageID string) (tracked bool, m *SpaceMutation, err error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var exists bool
		err := tx.QueryRow(ctx,
			`SELECT true FROM channel_spaces WHERE channel_id = $1 FOR UPDATE`, channelID).Scan(&exists)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("lock space for deletion: %w", err)
		}
		tag, err := tx.Exec(ctx,
			`UPDATE space_message_refs SET state = 'deleting', updated_at = now()
			  WHERE channel_id = $1 AND message_id = $2`, channelID, messageID)
		if err != nil {
			return fmt.Errorf("mark source deleting: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return nil
		}
		tracked = true

		affected := map[string]struct{}{}
		removed := 0
		rows, err := tx.Query(ctx,
			`DELETE FROM space_entries
			  WHERE channel_id = $1 AND source_message_id = $2 AND retention = 'inbox'
			 RETURNING parent_id`, channelID, messageID)
		if err != nil {
			return fmt.Errorf("remove inbox entries: %w", err)
		}
		for rows.Next() {
			var pid string
			if err := rows.Scan(&pid); err != nil {
				rows.Close()
				return err
			}
			affected[pid] = struct{}{}
			removed++
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		rows, err = tx.Query(ctx,
			`UPDATE space_entries SET source_message_id = NULL, updated_at = now()
			  WHERE channel_id = $1 AND source_message_id = $2
			 RETURNING parent_id`, channelID, messageID)
		if err != nil {
			return fmt.Errorf("detach kept entries: %w", err)
		}
		for rows.Next() {
			var pid string
			if err := rows.Scan(&pid); err != nil {
				rows.Close()
				return err
			}
			affected[pid] = struct{}{}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(affected) == 0 {
			return nil
		}
		rev, err := bumpRevision(ctx, tx, channelID, -removed)
		if err != nil {
			return err
		}
		m = &SpaceMutation{Revision: rev}
		for id := range affected {
			m.AffectedFolderIDs = append(m.AffectedFolderIDs, id)
		}
		return nil
	})
	if err != nil {
		return false, nil, err
	}
	return tracked, m, nil
}

// CompleteSourceDeletion runs after the Scylla delete. Dropping the
// references lets the release trigger mark any attachment nothing else
// holds, for media cleanup to collect.
func (s *SpaceStore) CompleteSourceDeletion(ctx context.Context, channelID, messageID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`DELETE FROM space_message_refs WHERE channel_id = $1 AND message_id = $2 AND state = 'deleting'`,
		channelID, messageID)
	if err != nil {
		return fmt.Errorf("complete source deletion: %w", err)
	}
	return nil
}

// ListUnsettled returns captured messages left pending or deleting for
// longer than olderThan, oldest first, for the reconciler.
func (s *SpaceStore) ListUnsettled(ctx context.Context, olderThan time.Time, limit int) ([]models.SpaceUnsettledMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT channel_id, message_id, max(state)
		   FROM space_message_refs
		  WHERE state <> 'live' AND updated_at < $1
		  GROUP BY channel_id, message_id
		  ORDER BY min(updated_at)
		  LIMIT $2`, olderThan, limit)
	if err != nil {
		return nil, fmt.Errorf("list unsettled captures: %w", err)
	}
	defer rows.Close()
	var out []models.SpaceUnsettledMessage
	for rows.Next() {
		var u models.SpaceUnsettledMessage
		if err := rows.Scan(&u.ChannelID, &u.MessageID, &u.State); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// OldestUnsettledAge reports how long the oldest unsettled reference has
// waited, for monitoring. Zero when there is none.
func (s *SpaceStore) OldestUnsettledAge(ctx context.Context) (time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()
	var oldest *time.Time
	if err := s.pool.QueryRow(ctx,
		`SELECT min(updated_at) FROM space_message_refs WHERE state <> 'live'`).Scan(&oldest); err != nil {
		return 0, err
	}
	if oldest == nil {
		return 0, nil
	}
	return time.Since(*oldest), nil
}

// TouchUnsettled pushes a message's unsettled references back in the
// reconciler queue after a failed attempt.
func (s *SpaceStore) TouchUnsettled(ctx context.Context, channelID, messageID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()
	_, err := s.pool.Exec(ctx,
		`UPDATE space_message_refs SET updated_at = now()
		  WHERE channel_id = $1 AND message_id = $2 AND state <> 'live'`, channelID, messageID)
	return err
}

// ReleaseChannel removes a channel's Space before the channel is deleted:
// the tree and every message reference go at once, which ends media access
// through the Space immediately; the release trigger queues the bytes for
// cleanup.
func (s *SpaceStore) ReleaseChannel(ctx context.Context, channelID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		return releaseSpaces(ctx, tx, `channel_id = $1`, channelID)
	})
}

// releaseSpaces is ReleaseChannel for the Spaces of the channels that where,
// with one argument, picks from channel_spaces.
func releaseSpaces(ctx context.Context, tx pgx.Tx, where, arg string) error {
	// Take the Space rows first, as every other mutation does, so this
	// cannot deadlock against a concurrent capture or source deletion.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM channel_spaces WHERE `+where+` ORDER BY channel_id FOR UPDATE`, arg); err != nil {
		return fmt.Errorf("lock space: %w", err)
	}
	// Delete children explicitly, leaves first, so each release check sees
	// the final state rather than racing cascade order.
	if _, err := tx.Exec(ctx, `DELETE FROM space_message_refs WHERE `+where, arg); err != nil {
		return fmt.Errorf("release refs: %w", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM space_entries WHERE kind = 'file' AND `+where, arg); err != nil {
		return fmt.Errorf("release files: %w", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM channel_spaces WHERE `+where, arg); err != nil {
		return fmt.Errorf("release space: %w", err)
	}
	return nil
}
