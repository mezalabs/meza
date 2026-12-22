package main

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/mezalabs/meza/internal/models"
)

// staticBlocks: who has a block with whom, either way.
type staticBlocks map[string][]string

func (b staticBlocks) ListBlockedEither(_ context.Context, userID string) ([]string, error) {
	return b[userID], nil
}

// downBlocks can't be read.
type downBlocks struct{}

func (downBlocks) ListBlockedEither(context.Context, string) ([]string, error) {
	return nil, errors.New("down")
}

// A message pushes to nobody with a block between them and its sender, in a
// server channel, a group DM or a 1:1 DM; when blocks can't be read, it pushes
// to nobody at all.
func TestDelivery_SkipsBlockedRecipients(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name    string
		channel string
		blocks  blockLister
		want    []string
	}{
		{"server channel", "general", staticBlocks{"alice": {"carol"}}, []string{"bob/ios", "bob/web"}},
		{"group DM", "group1", staticBlocks{"alice": {"bob"}}, []string{"carol/web"}},
		{"DM", "dm1", staticBlocks{"alice": {"bob"}}, nil},
		{"blocks unreadable", "general", downBlocks{}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _, cs, log := newDeliveryTest(t)
			cs.channels["group1"] = &models.Channel{ID: "group1", Type: 4}
			cs.participants["group1"] = []string{"alice", "bob", "carol"}
			s.blocks = tc.blocks
			s.handleChannelEvent(ctx, channelMsg(tc.channel, "alice", nil))
			if got := log.keys(); strings.Join(got, ",") != strings.Join(tc.want, ",") {
				t.Errorf("pushed to %v, want %v", got, tc.want)
			}
		})
	}
}
