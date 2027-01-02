package channelpurge

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// These run against real Postgres and Scylla, as the stores' own tests do.
// Against a worktree's stack, with its migrations applied:
//
//	cd server && eval "$(WORKTREE_ID=<id> bash ../scripts/ports.sh)" && \
//	  MEZA_TEST_POSTGRES_URL=$MEZA_POSTGRES_URL \
//	  MEZA_TEST_SCYLLA_HOSTS=127.0.0.1:$MEZA_SCYLLA_PORT \
//	  go test -count=1 ./internal/channelpurge/

type env struct {
	t        *testing.T
	ctx      context.Context
	pool     *pgxpool.Pool
	queue    *store.ChannelPurgeStore
	messages *store.MessageStore
	embeds   *store.LinkPreviewStore
	chat     *store.ChatStore
	serverID string
	ownerID  string
}

func newEnv(t *testing.T) *env {
	t.Helper()
	session := testutil.NewScylla(t) // first: skips before making a database
	pool := testutil.NewPostgres(t)

	e := &env{
		t: t, ctx: context.Background(), pool: pool,
		queue:    store.NewChannelPurgeStore(pool),
		messages: store.NewMessageStore(session),
		embeds:   store.NewLinkPreviewStore(pool),
		chat:     store.NewChatStore(pool),
		serverID: models.NewID(), ownerID: models.NewID(),
	}
	e.exec(`INSERT INTO users (id, email, username) VALUES ($1, $1 || '@example.test', 'u' || lower($1))`, e.ownerID)
	e.exec(`INSERT INTO servers (id, name, owner_id) VALUES ($1, 'srv', $2)`, e.serverID, e.ownerID)
	e.exec(`INSERT INTO roles (id, server_id, name, permissions) VALUES ($1, $1, '@everyone', $2)`,
		e.serverID, permissions.DefaultEveryonePermissions)
	e.exec(`INSERT INTO members (user_id, server_id) VALUES ($1, $2)`, e.ownerID, e.serverID)
	e.exec(`INSERT INTO link_previews (url_hash, url) VALUES ('h', 'https://example.test') ON CONFLICT DO NOTHING`)
	return e
}

func (e *env) exec(sql string, args ...any) {
	e.t.Helper()
	if _, err := e.pool.Exec(e.ctx, sql, args...); err != nil {
		e.t.Fatalf("exec %q: %v", sql, err)
	}
}

func (e *env) channel() string {
	e.t.Helper()
	id := models.NewID()
	e.exec(`INSERT INTO channels (id, server_id, name, type) VALUES ($1, $2, $3, 1)`, id, e.serverID, "c"+strings.ToLower(id))
	return id
}

// message stores a message with a link preview, as a reply to replyTo if
// that isn't "".
func (e *env) message(channelID, replyTo string) string {
	e.t.Helper()
	time.Sleep(2 * time.Millisecond) // distinct, ordered IDs
	id := models.NewID()
	if err := e.messages.InsertMessage(e.ctx, &models.Message{
		ChannelID: channelID, MessageID: id, AuthorID: e.ownerID, ReplyToID: replyTo,
		EncryptedContent: []byte("ciphertext"), KeyVersion: 1, CreatedAt: time.Now(),
	}); err != nil {
		e.t.Fatalf("InsertMessage: %v", err)
	}
	if replyTo != "" {
		if err := e.messages.InsertReplyIndex(e.ctx, channelID, replyTo, id, e.ownerID, time.Now()); err != nil {
			e.t.Fatalf("InsertReplyIndex: %v", err)
		}
	}
	e.exec(`INSERT INTO message_link_previews (channel_id, message_id, url_hash) VALUES ($1, $2, 'h')`, channelID, id)
	return id
}

// report files a report on a message. A report made in the app always
// names the message's channel; "" stands for one that somehow doesn't.
func (e *env) report(messageID, channelID string) string {
	e.t.Helper()
	id := models.NewID()
	var ch any
	if channelID != "" {
		ch = channelID
	}
	e.exec(`INSERT INTO reports (id, reporter_id, target_message_id, target_channel_id, server_id, snapshot_content, category)
	        VALUES ($1, $2, $3, $4, $5, '[encrypted message]', 'harassment')`,
		id, e.ownerID, messageID, ch, e.serverID)
	return id
}

// thread makes a channel's usual contents: a few messages, some replies.
func (e *env) thread(channelID string) []string {
	e.t.Helper()
	a := e.message(channelID, "")
	b := e.message(channelID, a)
	c := e.message(channelID, "")
	d := e.message(channelID, a)
	f := e.message(channelID, c)
	g := e.message(channelID, "")
	h := e.message(channelID, f)
	return []string{a, b, c, d, f, g, h}
}

func (e *env) remaining(channelID string) []string {
	e.t.Helper()
	refs, err := e.messages.ScanChannelMessages(e.ctx, channelID, "", 1000)
	if err != nil {
		e.t.Fatalf("ScanChannelMessages: %v", err)
	}
	var ids []string
	for _, r := range refs {
		ids = append(ids, r.MessageID)
	}
	slices.Sort(ids)
	return ids
}

func (e *env) replies(channelID, messageID string) int {
	e.t.Helper()
	_, n, err := e.messages.GetReplies(e.ctx, channelID, messageID, 50)
	if err != nil {
		e.t.Fatalf("GetReplies: %v", err)
	}
	return n
}

func (e *env) previews(channelID string) []string {
	e.t.Helper()
	rows, _ := e.pool.Query(e.ctx, `SELECT message_id FROM message_link_previews WHERE channel_id = $1 ORDER BY message_id`, channelID)
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		e.t.Fatalf("query previews: %v", err)
	}
	return ids
}

func (e *env) queued(channelID string) bool {
	e.t.Helper()
	var n int
	if err := e.pool.QueryRow(e.ctx, `SELECT count(*) FROM channel_message_purges WHERE channel_id = $1`, channelID).Scan(&n); err != nil {
		e.t.Fatalf("count queued: %v", err)
	}
	return n == 1
}

func (e *env) dueNow(channelID string) bool {
	e.t.Helper()
	var due bool
	if err := e.pool.QueryRow(e.ctx, `SELECT due_at <= now() FROM channel_message_purges WHERE channel_id = $1`, channelID).Scan(&due); err != nil {
		e.t.Fatalf("read due_at: %v", err)
	}
	return due
}

// due makes every queued channel due now, as time passing would.
func (e *env) due() { e.t.Helper(); e.exec(`UPDATE channel_message_purges SET due_at = now()`) }

// worker is a worker with a small page, so a channel takes several.
func (e *env) worker(queue store.ChannelPurgeStorer, messages store.ChannelMessagePurger) *Worker {
	w := NewWorker(queue, messages, e.embeds)
	w.pageSize = 2
	return w
}

// drain runs w until nothing is due, as ticks would.
func (e *env) drain(w *Worker) {
	e.t.Helper()
	for range 20 {
		w.RunOnce(e.ctx)
		var due int
		if err := e.pool.QueryRow(e.ctx, `SELECT count(*) FROM channel_message_purges WHERE due_at <= now()`).Scan(&due); err != nil {
			e.t.Fatalf("count due: %v", err)
		}
		if due == 0 {
			return
		}
	}
	e.t.Fatal("purge didn't settle")
}

func TestPurgeDeletesDeletedChannelsMessages(t *testing.T) {
	e := newEnv(t)
	gone, kept := e.channel(), e.channel()
	ids := e.thread(gone)
	keptIDs := e.thread(kept)

	if err := e.chat.DeleteChannel(e.ctx, gone); err != nil {
		t.Fatalf("DeleteChannel: %v", err)
	}
	if !e.queued(gone) || e.queued(kept) {
		t.Fatal("want only the deleted channel queued")
	}

	// Not before the delay.
	w := e.worker(e.queue, e.messages)
	w.RunOnce(e.ctx)
	if got := e.remaining(gone); len(got) != len(ids) {
		t.Fatalf("purged before the delay: %d of %d messages left", len(got), len(ids))
	}

	e.due()
	e.drain(w)
	if got := e.remaining(gone); len(got) != 0 {
		t.Errorf("messages left: %v", got)
	}
	for _, id := range ids {
		if n := e.replies(gone, id); n != 0 {
			t.Errorf("reply index of %s has %d entries left", id, n)
		}
	}
	if got := e.previews(gone); len(got) != 0 {
		t.Errorf("link previews left: %v", got)
	}
	if e.queued(gone) {
		t.Error("channel still queued")
	}

	// The other channel is untouched.
	if got := e.remaining(kept); !slices.Equal(got, keptIDs) {
		t.Errorf("other channel's messages = %v, want %v", got, keptIDs)
	}
	if n := e.replies(kept, keptIDs[0]); n != 2 {
		t.Errorf("other channel's reply index has %d entries, want 2", n)
	}
	if got := e.previews(kept); len(got) != len(keptIDs) {
		t.Errorf("other channel has %d link previews, want %d", len(got), len(keptIDs))
	}
}

func TestPurgeDeletedServersChannels(t *testing.T) {
	e := newEnv(t)
	a, b := e.channel(), e.channel()
	e.thread(a)
	e.thread(b)

	if err := e.chat.DeleteServer(e.ctx, e.serverID, e.ownerID); err != nil {
		t.Fatalf("DeleteServer: %v", err)
	}
	if !e.queued(a) || !e.queued(b) {
		t.Fatal("want both channels queued by the server's cascade")
	}
	e.due()
	e.drain(e.worker(e.queue, e.messages))
	if len(e.remaining(a))+len(e.remaining(b)) != 0 {
		t.Error("a deleted server's messages are left")
	}
}

func TestPurgeKeepsReportEvidence(t *testing.T) {
	e := newEnv(t)
	ch := e.channel()
	ids := e.thread(ch)
	reported, unnamed := ids[1], ids[4]
	first := e.report(reported, ch)
	second := e.report(unnamed, "") // found only by reading the channel
	e.report(ids[5], ch)
	e.exec(`UPDATE reports SET snapshot_purged_at = now() WHERE target_message_id = $1`, ids[5])

	if err := e.chat.DeleteChannel(e.ctx, ch); err != nil {
		t.Fatalf("DeleteChannel: %v", err)
	}
	e.due()
	w := e.worker(e.queue, e.messages)
	e.drain(w)

	want := []string{reported, unnamed}
	slices.Sort(want)
	if got := e.remaining(ch); !slices.Equal(got, want) {
		t.Fatalf("messages left = %v, want the held %v", got, want)
	}
	if got := e.previews(ch); !slices.Equal(got, want) {
		t.Errorf("link previews left = %v, want the held messages' %v", got, want)
	}
	if !e.queued(ch) {
		t.Fatal("a channel with held messages must stay queued to be rechecked")
	}

	// Rechecked while still held: nothing changes.
	e.due()
	e.drain(w)
	if got := e.remaining(ch); !slices.Equal(got, want) {
		t.Fatalf("messages left = %v, want %v", got, want)
	}

	// Each goes once no report holds it.
	e.exec(`UPDATE reports SET snapshot_purged_at = now() WHERE id = $1`, first)
	e.due()
	e.drain(w)
	if got := e.remaining(ch); !slices.Equal(got, []string{unnamed}) {
		t.Fatalf("messages left = %v, want %v", got, []string{unnamed})
	}
	e.exec(`UPDATE reports SET snapshot_purged_at = now() WHERE id = $1`, second)
	e.due()
	e.drain(w)
	if got := e.remaining(ch); len(got) != 0 {
		t.Errorf("messages left = %v", got)
	}
	if got := e.previews(ch); len(got) != 0 {
		t.Errorf("link previews left = %v", got)
	}
	if e.queued(ch) {
		t.Error("channel still queued")
	}
}

// A queued channel that exists is never touched, whenever it is found.
func TestPurgeNeverTouchesExistingChannel(t *testing.T) {
	e := newEnv(t)
	ch := e.channel()
	ids := e.thread(ch)
	e.exec(`INSERT INTO channel_message_purges (channel_id, due_at) VALUES ($1, now())`, ch)

	e.drain(e.worker(e.queue, e.messages))
	if got := e.remaining(ch); !slices.Equal(got, ids) {
		t.Errorf("messages = %v, want all of %v", got, ids)
	}
	if n := e.replies(ch, ids[0]); n != 2 {
		t.Errorf("reply index has %d entries, want 2", n)
	}
	if got := e.previews(ch); len(got) != len(ids) {
		t.Errorf("%d link previews, want %d", len(got), len(ids))
	}
	if !e.queued(ch) || e.dueNow(ch) {
		t.Error("an existing channel must stay queued, parked, for someone to look at")
	}
}

// A queued channel that is restored, then deleted again, starts over, with
// what was reported while it was back kept too.
func TestPurgeRequeuesChannelDeletedAgain(t *testing.T) {
	e := newEnv(t)
	ch := e.channel()
	ids := e.thread(ch)
	// What the job leaves of a channel it had scanned, found restored and
	// parked.
	e.exec(`INSERT INTO channel_message_purges (channel_id, due_at, held_message_ids, scan_cursor, replies_done, messages_done)
	        VALUES ($1, now() + interval '1 day', ARRAY[$2], $3, true, true)`, ch, ids[0], ids[3])
	e.report(ids[5], ch)

	if err := e.chat.DeleteChannel(e.ctx, ch); err != nil {
		t.Fatalf("DeleteChannel: %v", err)
	}
	var held []string
	var cursor string
	var repliesDone, messagesDone bool
	var dueIn float64
	if err := e.pool.QueryRow(e.ctx,
		`SELECT held_message_ids, scan_cursor, replies_done, messages_done, EXTRACT(EPOCH FROM due_at - now())
		   FROM channel_message_purges WHERE channel_id = $1`, ch,
	).Scan(&held, &cursor, &repliesDone, &messagesDone, &dueIn); err != nil {
		t.Fatalf("read queue row: %v", err)
	}
	slices.Sort(held)
	if want := []string{ids[0], ids[5]}; !slices.Equal(held, want) {
		t.Errorf("held = %v, want %v", held, want)
	}
	if cursor != "" || repliesDone || messagesDone {
		t.Errorf("progress = (%q, %v, %v), want reset", cursor, repliesDone, messagesDone)
	}
	if dueIn < 50*60 || dueIn > 70*60 {
		t.Errorf("due in %.0fs, want an hour", dueIn)
	}

	e.report(ids[0], "") // the old list held it; a report must too (the channel is gone, so none names it)
	e.due()
	e.drain(e.worker(e.queue, e.messages))
	want := []string{ids[0], ids[5]}
	slices.Sort(want)
	if got := e.remaining(ch); !slices.Equal(got, want) {
		t.Errorf("messages left = %v, want %v", got, want)
	}
	for _, id := range ids {
		if n := e.replies(ch, id); n != 0 {
			t.Errorf("reply index of %s has %d entries left: the scan didn't start over", id, n)
		}
	}
}

// existsAfter reports the channel as existing from its nth check on: it
// stands in for a channel appearing between one delete and the next.
type existsAfter struct {
	*store.ChannelPurgeStore
	n, calls int
}

func (q *existsAfter) ChannelExists(ctx context.Context, id string) (bool, error) {
	q.calls++
	if q.calls >= q.n {
		return true, nil
	}
	return q.ChannelPurgeStore.ChannelExists(ctx, id)
}

func TestPurgeChecksChannelBeforeEachDelete(t *testing.T) {
	e := newEnv(t)
	ch := e.channel()
	ids := e.thread(ch)
	if err := e.chat.DeleteChannel(e.ctx, ch); err != nil {
		t.Fatalf("DeleteChannel: %v", err)
	}
	e.due()
	// The first page's reply partitions go; then the channel "exists".
	e.drain(e.worker(&existsAfter{ChannelPurgeStore: e.queue, n: 2}, e.messages))
	if got := e.remaining(ch); len(got) != len(ids) {
		t.Errorf("%d messages left, want all %d", len(got), len(ids))
	}
	if got := e.previews(ch); len(got) != len(ids) {
		t.Errorf("%d link previews left, want all %d", len(got), len(ids))
	}
	if !e.queued(ch) || e.dueNow(ch) {
		t.Error("want the channel left queued and parked")
	}
}

var errCrash = errors.New("crash")

// crashing fails a step partway: the reply partition deletes from the nth,
// or the delete of the messages.
type crashing struct {
	*store.MessageStore
	replyCallsLeft int
	failMessages   bool
}

func (m *crashing) DeleteReplyPartitions(ctx context.Context, channelID string, replyToIDs []string) error {
	if len(replyToIDs) > 0 {
		if m.replyCallsLeft == 0 {
			return errCrash
		}
		m.replyCallsLeft--
	}
	return m.MessageStore.DeleteReplyPartitions(ctx, channelID, replyToIDs)
}

func (m *crashing) DeleteChannelMessagesExcept(ctx context.Context, channelID string, keep []string) error {
	if m.failMessages {
		return errCrash
	}
	return m.MessageStore.DeleteChannelMessagesExcept(ctx, channelID, keep)
}

func TestPurgeResumesAfterCrash(t *testing.T) {
	e := newEnv(t)
	ch := e.channel()
	ids := e.thread(ch)
	e.report(ids[2], ch)
	if err := e.chat.DeleteChannel(e.ctx, ch); err != nil {
		t.Fatalf("DeleteChannel: %v", err)
	}
	e.due()

	// Dies partway through the reply index.
	e.worker(e.queue, &crashing{MessageStore: e.messages, replyCallsLeft: 1}).RunOnce(e.ctx)
	var cursor string
	var repliesDone bool
	var dueIn time.Duration
	if err := e.pool.QueryRow(e.ctx,
		`SELECT scan_cursor, replies_done, EXTRACT(EPOCH FROM due_at - now())::bigint * 1000000000
		   FROM channel_message_purges WHERE channel_id = $1`, ch,
	).Scan(&cursor, &repliesDone, &dueIn); err != nil {
		t.Fatalf("read progress: %v", err)
	}
	if cursor == "" || repliesDone {
		t.Fatalf("progress = (%q, %v), want a saved cursor partway", cursor, repliesDone)
	}
	if dueIn < lease-time.Minute {
		t.Errorf("due again in %v, want after the lease", dueIn)
	}
	if got := e.remaining(ch); len(got) != len(ids) {
		t.Fatalf("%d messages left, want all %d before the messages step", len(got), len(ids))
	}

	// Dies at the messages, after the reply index.
	e.due()
	e.drain(e.worker(e.queue, &crashing{MessageStore: e.messages, replyCallsLeft: 100, failMessages: true}))
	if got := e.remaining(ch); len(got) != len(ids) {
		t.Fatalf("%d messages left, want all %d", len(got), len(ids))
	}
	if n := e.replies(ch, ids[0]); n != 0 {
		t.Errorf("reply index has %d entries left", n)
	}

	// A fresh worker finishes it from there.
	e.due()
	e.drain(e.worker(e.queue, e.messages))
	if got := e.remaining(ch); !slices.Equal(got, []string{ids[2]}) {
		t.Errorf("messages left = %v, want only the reported %s", got, ids[2])
	}
	for _, id := range ids {
		if n := e.replies(ch, id); n != 0 {
			t.Errorf("reply index of %s has %d entries left", id, n)
		}
	}
}
