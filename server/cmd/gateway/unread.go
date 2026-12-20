package main

import (
	"context"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/notifyprefs"
)

// unreadCounter counts what one user has left to read, for the READY payload
// and the updates that follow it.
type unreadCounter struct {
	gw     *Gateway
	userID string
	// The user's, by channel and by server; nil categories or roles are
	// unknown.
	servers, categories map[string]string
	roles               map[string][]string
	// prefs reads the settings once for all channels.
	prefs func() ([]*models.NotificationPreference, error)
}

func (gw *Gateway) newUnreadCounter(ctx context.Context, userID string, servers, categories map[string]string, roles map[string][]string) *unreadCounter {
	return &unreadCounter{
		gw: gw, userID: userID, servers: servers, categories: categories, roles: roles,
		prefs: sync.OnceValues(func() ([]*models.NotificationPreference, error) {
			prefs, err := gw.prefStore.GetPreferences(ctx, userID)
			if err != nil {
				slog.Error("get notification preferences for unread counts", "err", err, "user", userID)
			}
			return prefs, err
		}),
	}
}

// count returns how many messages after the given one are unread, and how many
// of those count as mentions of the user: nil where that can't be told. It is
// false when the messages can't be read.
func (c *unreadCounter) count(ctx context.Context, channelID, after string) (unread int32, mentions *int32, ok bool) {
	u, err := c.gw.messageStore.UnreadAfter(ctx, channelID, after, c.userID)
	if err != nil {
		slog.Error("count unread", "err", err, "user", c.userID, "channel", channelID)
		return 0, nil, false
	}
	return u.Count, c.mentions(channelID, u), true
}

// mentions reads the settings only when a message may be a mention.
func (c *unreadCounter) mentions(channelID string, u models.Unread) *int32 {
	serverID := c.servers[channelID]
	if u.Count == 0 || (serverID != "" && len(u.Mentions) == 0) {
		return new(int32)
	}
	if serverID != "" {
		byRole := slices.ContainsFunc(u.Mentions, func(m models.UnreadMention) bool { return len(m.RoleIDs) > 0 })
		if c.categories == nil || (c.roles == nil && byRole) {
			return nil
		}
	}
	prefs, err := c.prefs()
	if err != nil {
		return nil
	}
	r := notifyprefs.Resolve(notifyprefs.ScopedFor(prefs, serverID, c.categories[channelID], channelID), time.Now())
	n := notifyprefs.CountMentions(r, serverID == "", c.roles[serverID], u)
	return &n
}

// sendUnopened tells the client what is unread in the channels its user has
// never opened. They have no read state for READY to carry, and there can be
// many, so this runs after READY instead of holding it up. Each is an ordinary
// read state update, without a marker: one for a channel read meanwhile has a
// marker, and clients then ignore this one.
func (gw *Gateway) sendUnopened(ctx context.Context, client *Client, counter *unreadCounter, unopened []string) {
	if len(unopened) == 0 {
		return
	}
	starts, err := gw.readStateStore.UnreadStarts(ctx, client.UserID, unopened)
	if err != nil {
		if ctx.Err() == nil {
			slog.Error("get where unread messages start", "err", err, "user", client.UserID)
		}
		return
	}
	var g errgroup.Group
	g.SetLimit(unopenedCountConcurrency)
	for channelID, at := range starts {
		g.Go(func() error {
			if !gw.waitForRoom(ctx, client) {
				return nil
			}
			unread, mentions, ok := counter.count(ctx, channelID, models.FirstIDAt(at))
			// Access may have gone since READY.
			if !ok || unread == 0 || !gw.inChannel(client, channelID) {
				return nil
			}
			event, err := proto.Marshal(&v1.Event{
				Id:        models.NewID(),
				Type:      v1.EventType_EVENT_TYPE_READ_STATE_UPDATE,
				Timestamp: timestamppb.Now(),
				Payload: &v1.Event_ReadStateUpdate{ReadStateUpdate: &v1.ReadState{
					ChannelId: channelID, UnreadCount: unread, MentionCount: mentions,
				}},
			})
			if err == nil {
				event, err = makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, event)
			}
			if err != nil {
				slog.Error("marshaling read state event", "err", err, "user", client.UserID)
				return nil
			}
			gw.sendIfConnected(client, event)
			return nil
		})
	}
	g.Wait()
}

// waitForRoom waits until at least half of the client's send buffer is free: a
// client on a slow link is closed when it fills. It is false once the
// connection ends.
func (gw *Gateway) waitForRoom(ctx context.Context, client *Client) bool {
	for len(client.Send) > sendBufSize/2 {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(20 * time.Millisecond):
		}
	}
	return ctx.Err() == nil
}

// without returns the channels that none of the read states is for.
func without(channels map[string]string, states []models.ReadState) []string {
	rest := maps.Clone(channels)
	for _, rs := range states {
		delete(rest, rs.ChannelID)
	}
	return slices.Collect(maps.Keys(rest))
}
