package embed

import (
	"context"
	"testing"
	"time"

	"github.com/nats-io/nats.go"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
)

type fakeChannels map[string]*models.Channel

func (f fakeChannels) GetChannel(_ context.Context, id string) (*models.Channel, error) {
	return f[id], nil
}

type fakeMessages map[string]*models.Message

func (f fakeMessages) GetMessage(_ context.Context, _, id string) (*models.Message, error) {
	return f[id], nil
}

// An embeds update goes where its message went: to the channel, except in a
// declined message request, where it reaches only the author's own devices.
func TestEmbedsUpdateFollowsTheMessage(t *testing.T) {
	nc := testutil.StartTestNATS(t)
	w := NewWorker(nc,
		nil,
		fakeChannels{
			"open":     {ID: "open", Type: 3, DMStatus: "active"},
			"declined": {ID: "declined", Type: 3, DMStatus: "declined"},
		},
		fakeMessages{"m1": {AuthorID: "alice"}},
	)
	subscribe := func(subject string) *nats.Subscription {
		t.Helper()
		sub, err := nc.SubscribeSync(subject)
		if err != nil {
			t.Fatal(err)
		}
		return sub
	}
	got := func(sub *nats.Subscription) bool {
		t.Helper()
		if err := nc.Flush(); err != nil {
			t.Fatal(err)
		}
		_, err := sub.NextMsg(200 * time.Millisecond)
		return err == nil
	}
	open, declined, alice := subscribe(subjects.DeliverChannel("open")), subscribe(subjects.DeliverChannel("declined")), subscribe(subjects.UserSubscription("alice"))

	w.publishEmbedsUpdate(context.Background(), "open", "m1", nil)
	if !got(open) || got(alice) {
		t.Error("active DM: the update should go to the channel only")
	}
	w.publishEmbedsUpdate(context.Background(), "declined", "m1", nil)
	if got(declined) || !got(alice) {
		t.Error("declined DM: the update should go to the author's own devices only")
	}
}
