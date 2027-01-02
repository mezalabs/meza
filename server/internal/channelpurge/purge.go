// Package channelpurge deletes a deleted channel's messages from ScyllaDB.
//
// Deleting a channel, on its own or with its server, removes it from
// Postgres, where reactions, pins, read states and the rest go with it by
// cascade and its attachments are released. Its messages are in Scylla,
// which no cascade reaches: the messages partition (channel_id) and one
// message_replies partition per replied-to message ((channel_id,
// reply_to_id)). A trigger queues the channel in channel_message_purges, and
// this job deletes those partitions, and the link previews of its messages,
// which have no foreign key either.
//
// Safety:
//   - Nothing is deleted while the channel is in Postgres. That is checked
//     right before each delete, not only when the channel was queued; a
//     queued channel found to exist is left untouched and parked.
//   - A message a report holds as evidence is kept, with its link previews,
//     until every report listing it has its snapshot purged: the rule for
//     attachments (docs/RUNBOOK_REPORTS.md). Those reported when the channel
//     was deleted are recorded by the trigger, and every message read is
//     checked too. An E2EE message's report snapshot is only a placeholder,
//     so the Scylla row is the evidence.
//   - Every step is idempotent, and progress is saved after each page, so a
//     restart or a failure resumes where the last saved step left off.
//
// Cost: the messages partition goes with one partition tombstone, or, when
// messages are kept, one range tombstone per gap between them. Each reply
// index partition is a partition tombstone. Reads are bounded pages, and a
// tick does a bounded number of them, so a huge channel is purged over
// several ticks rather than in one burst.
//
// Delay: a channel is first taken up an hour after its deletion (due_at, set
// by the trigger). A send that passed its checks just before the delete can
// still write its message, reply index entry, or, through the embed worker
// (up to 30s later), its link previews. An hour is far more than any of
// those take, so the one pass over the channel sees everything, while a
// deleted channel's data is still gone within the hour or so the owner would
// expect. A longer delay would buy no undo: the channel's keys and
// attachments go at once, so its messages can't be restored into a usable
// channel anyway.
package channelpurge

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"time"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
)

const (
	tickInterval = 30 * time.Second
	// lease is how long a claimed channel is kept from other replicas, and
	// so also the wait before a failed step is retried. Comfortably more
	// than a claim's pages take.
	lease = 5 * time.Minute
	// pageSize messages are read at a time, pagesPerClaim per claim, and up
	// to claimsPerTick claims made per tick: at most 25,000 messages read
	// per tick per replica.
	pageSize      = 500
	pagesPerClaim = 10
	claimsPerTick = 5
	// heldRecheck is how often a channel whose messages are kept as evidence
	// is checked for ones no longer held.
	heldRecheck = 24 * time.Hour
)

// EmbedPurger deletes a deleted channel's message link previews
// (store.LinkPreviewStore).
type EmbedPurger interface {
	// DeleteChannelEmbedsExcept deletes the channel's message link
	// previews, all but those of the messages in keep.
	DeleteChannelEmbedsExcept(ctx context.Context, channelID string, keep []string) error
}

// Worker purges queued channels.
type Worker struct {
	queue    store.ChannelPurgeStorer
	messages store.ChannelMessagePurger
	embeds   EmbedPurger
	pageSize int
}

func NewWorker(queue store.ChannelPurgeStorer, messages store.ChannelMessagePurger, embeds EmbedPurger) *Worker {
	return &Worker{queue: queue, messages: messages, embeds: embeds, pageSize: pageSize}
}

// Start runs the worker until ctx is done. Every chat replica runs one; the
// lease keeps them off each other's channels.
func (w *Worker) Start(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(tickInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				w.RunOnce(ctx)
			}
		}
	}()
}

// RunOnce takes up to claimsPerTick due channels and purges each as far as
// one claim goes.
func (w *Worker) RunOnce(ctx context.Context) {
	for range claimsPerTick {
		p, err := w.queue.ClaimDuePurge(ctx, lease)
		if err != nil {
			slog.Error("claiming channel purge", "err", err)
			return
		}
		if p == nil {
			return
		}
		if err := w.purge(ctx, p); err != nil && !errors.Is(err, errParked) {
			// Left claimed: retried from its last saved step when the
			// lease runs out.
			slog.Error("purging deleted channel's messages", "err", err, "channel", p.ChannelID)
		}
	}
}

// stillDeleted reports whether p's channel is still absent from Postgres,
// as it must be before anything of it is deleted. A queued channel that
// exists can only come from outside the app (a restore, a manual insert), so
// it is left as it is, queued but parked until heldRecheck, and logged as an
// error for someone to look at; then it returns errParked.
func (w *Worker) stillDeleted(ctx context.Context, p *models.ChannelPurge) error {
	exists, err := w.queue.ChannelExists(ctx, p.ChannelID)
	if err != nil || !exists {
		return err
	}
	slog.Error("channel queued for message purge exists; not purging it", "channel", p.ChannelID)
	if err := w.queue.SavePurge(ctx, p, heldRecheck); err != nil {
		return err
	}
	return errParked
}

// errParked stops a purge whose channel exists, once it has been parked.
var errParked = errors.New("channel exists; purge parked")

func (w *Worker) purge(ctx context.Context, p *models.ChannelPurge) error {
	for i := 0; i < pagesPerClaim && !p.RepliesDone; i++ {
		if err := w.purgeRepliesPage(ctx, p); err != nil {
			return err
		}
	}
	if !p.RepliesDone {
		return w.queue.SavePurge(ctx, p, 0) // due again at once
	}

	// The held messages as of now, of those ever seen held.
	held, err := w.queue.HeldMessages(ctx, p.HeldMessageIDs)
	if err != nil {
		return err
	}
	if p.MessagesDone && len(held) == len(p.HeldMessageIDs) {
		return w.queue.SavePurge(ctx, p, heldRecheck) // none let go since
	}
	if err := w.stillDeleted(ctx, p); err != nil {
		return err
	}
	if err := w.messages.DeleteChannelMessagesExcept(ctx, p.ChannelID, held); err != nil {
		return err
	}
	if err := w.embeds.DeleteChannelEmbedsExcept(ctx, p.ChannelID, held); err != nil {
		return err
	}
	if len(held) == 0 {
		return w.queue.FinishPurge(ctx, p.ChannelID)
	}
	p.MessagesDone = true
	p.HeldMessageIDs = held
	return w.queue.SavePurge(ctx, p, heldRecheck)
}

// purgeRepliesPage reads the next page of the channel's messages, notes any
// a report holds, deletes the reply index partitions they are listed in and
// saves the cursor.
func (w *Worker) purgeRepliesPage(ctx context.Context, p *models.ChannelPurge) error {
	refs, err := w.messages.ScanChannelMessages(ctx, p.ChannelID, p.ScanCursor, w.pageSize)
	if err != nil {
		return err
	}
	ids := make([]string, len(refs))
	seen := map[string]bool{}
	var replyTo []string
	for i, r := range refs {
		ids[i] = r.MessageID
		if r.ReplyToID != "" && !seen[r.ReplyToID] {
			seen[r.ReplyToID] = true
			replyTo = append(replyTo, r.ReplyToID)
		}
	}
	held, err := w.queue.HeldMessages(ctx, ids)
	if err != nil {
		return err
	}
	for _, id := range held {
		if !slices.Contains(p.HeldMessageIDs, id) {
			p.HeldMessageIDs = append(p.HeldMessageIDs, id)
		}
	}
	if err := w.stillDeleted(ctx, p); err != nil {
		return err
	}
	if err := w.messages.DeleteReplyPartitions(ctx, p.ChannelID, replyTo); err != nil {
		return err
	}
	if len(refs) < w.pageSize {
		p.RepliesDone = true
	} else {
		p.ScanCursor = refs[len(refs)-1].MessageID
	}
	return w.queue.SavePurge(ctx, p, lease)
}
