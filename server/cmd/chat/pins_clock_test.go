package main

import (
	"slices"
	"testing"
	"time"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
)

// A pin's time is Postgres's, and the chat server's clock may lag it (a VM's
// drifts, a replica's is set apart). A pin made a moment ago is still listed,
// and the time it's reported with pages the rest.
func TestPinsListedWhenPostgresClockIsAhead(t *testing.T) {
	w := newAccessWorld(t)
	w.exec(`ALTER TABLE pinned_messages ALTER COLUMN pinned_at SET DEFAULT now() + interval '1 second'`)
	channel := w.text("public", false)
	older, newer := w.post(channel, "owner"), w.post(channel, "owner")

	var pinnedAt [2]time.Time
	for i, msg := range []string{older, newer} {
		resp, err := w.svc.PinMessage(w.as("owner"), connect.NewRequest(&v1.PinMessageRequest{ChannelId: channel, MessageId: msg}))
		w.must("PinMessage", err)
		pinnedAt[i] = resp.Msg.PinnedMessage.PinnedAt.AsTime()
	}

	list := func(before string) []string {
		t.Helper()
		resp, err := w.svc.GetPinnedMessages(w.as("member"), connect.NewRequest(&v1.GetPinnedMessagesRequest{ChannelId: channel, Before: before, Limit: 1}))
		w.must("GetPinnedMessages", err)
		var ids []string
		for _, p := range resp.Msg.PinnedMessages {
			ids = append(ids, p.Message.Id)
		}
		return ids
	}
	if got := list(""); !slices.Equal(got, []string{newer}) {
		t.Fatalf("first page = %v, want the newest pin %s", got, newer)
	}
	if got := list(pinnedAt[1].Format(time.RFC3339Nano)); !slices.Equal(got, []string{older}) {
		t.Errorf("page before the newest pin's time = %v, want the older pin %s", got, older)
	}
	if got := list(pinnedAt[0].Format(time.RFC3339Nano)); len(got) != 0 {
		t.Errorf("page before the older pin's time = %v, want none", got)
	}

	// Pinning again changes nothing, and answers with the pin as it is.
	again, err := w.svc.PinMessage(w.as("owner"), connect.NewRequest(&v1.PinMessageRequest{ChannelId: channel, MessageId: older}))
	w.must("PinMessage again", err)
	if got := again.Msg.PinnedMessage.PinnedAt.AsTime(); !got.Equal(pinnedAt[0]) {
		t.Errorf("pinned again at %v, want the first time %v", got, pinnedAt[0])
	}
}
