package main

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"maps"
	"slices"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/protoconv"
)

// What clients are told about a server's channels and categories.
//
// An event about one goes only to the clients that can see it, whatever
// subject it came on (broadcast). That leaves out whoever just gained or lost
// it, so after each reload the gateway tells each client what changed for it,
// in events every released client handles: CHANNEL_CREATE or
// CHANNEL_GROUP_CREATE for one it can now see, CHANNEL_DELETE or
// CHANNEL_GROUP_DELETE for one it no longer can. A new channel reaches
// everyone but its creator this way.
//
// Client.told is what the client knows of. It is not Client.Channels: a failed
// reload empties that, and the client must not take it for a loss.

// maxChannelSignals is how many channels a client is told about one by one.
// More, and it is told to fetch the list instead: the events could fill its
// send buffer, which would disconnect it.
const maxChannelSignals = sendBufSize / 4

// sees reports whether the client can see a channel or category now. Call with
// Gateway.mu held.
func (c *Client) sees(id string) bool {
	_, channel := c.Channels[id]
	_, category := c.Categories[id]
	return channel || category
}

// eventTarget returns the ID of the channel or category an event is about, or
// "" if it is about neither.
func eventTarget(e *v1.Event) string {
	switch p := e.Payload.(type) {
	case *v1.Event_ChannelCreate:
		return p.ChannelCreate.GetId()
	case *v1.Event_ChannelUpdate:
		return p.ChannelUpdate.GetId()
	case *v1.Event_ChannelDelete:
		return p.ChannelDelete.GetChannelId()
	case *v1.Event_ChannelMemberAdd:
		return p.ChannelMemberAdd.GetChannelId()
	case *v1.Event_ChannelMemberRemove:
		return p.ChannelMemberRemove.GetChannelId()
	case *v1.Event_ChannelGroupCreate:
		return p.ChannelGroupCreate.GetId()
	case *v1.Event_ChannelGroupUpdate:
		return p.ChannelGroupUpdate.GetId()
	case *v1.Event_ChannelGroupDelete:
		return p.ChannelGroupDelete.GetChannelGroupId()
	case *v1.Event_PermissionOverrideUpdate:
		return p.PermissionOverrideUpdate.GetOverride().GetTargetId()
	case *v1.Event_PermissionOverrideDelete:
		return p.PermissionOverrideDelete.GetTargetId()
	case *v1.Event_KeyRequest:
		return p.KeyRequest.GetChannelId()
	}
	return ""
}

// broadcast sends a server's event to its clients: those who can see the
// channel or category it is about, or all of them if it is about neither. The
// publisher may have named that target, else it is read from the event.
func (gw *Gateway) broadcast(serverID, target string, data []byte) {
	var event v1.Event
	if err := proto.Unmarshal(data, &event); err != nil {
		slog.Error("decoding server event", "err", err, "server", serverID)
		return
	}
	if target == "" {
		target = eventTarget(&event)
	}
	envelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, data)
	if err != nil {
		slog.Error("marshaling server event envelope", "err", err, "server", serverID)
		return
	}
	gw.mu.RLock()
	defer gw.mu.RUnlock()
	for client := range gw.serverClients[serverID] {
		if target == "" || client.sees(target) {
			gw.sendLocked(client, envelope)
		}
	}
}

// sendLocked queues an envelope for a client, or disconnects one too slow to
// keep up. Call with gw.mu held, for a client not removed.
func (gw *Gateway) sendLocked(client *Client, envelope []byte) {
	select {
	case client.Send <- envelope:
	default:
		go gw.closeSlowConsumer(client)
	}
}

// settleLocked compares what the client can see in the given servers, just
// reloaded, with what it knows of. It tells it what it lost, and returns what
// it gained, for announce. Call with gw.mu held.
//
// In a server that is new to the client it returns nothing: the client fetches
// the channels itself when it connects or joins.
func (gw *Gateway) settleLocked(client *Client, inScope func(serverID string) bool) (gained []string) {
	if client.removed {
		return nil
	}
	fresh := make(map[string]bool)
	for _, srv := range client.Servers {
		if client.told[srv] == nil && inScope(srv) {
			client.told[srv] = make(map[string]bool)
			fresh[srv] = true
		}
	}
	for srv, told := range client.told {
		if !inScope(srv) {
			continue
		}
		if !slices.Contains(client.Servers, srv) { // left it
			delete(client.told, srv)
			continue
		}
		var channels, categories [][]byte
		for id, category := range told {
			switch {
			case client.sees(id):
				continue
			case category:
				categories = append(categories, signalEnvelope(&v1.Event{
					Type:    v1.EventType_EVENT_TYPE_CHANNEL_GROUP_DELETE,
					Payload: &v1.Event_ChannelGroupDelete{ChannelGroupDelete: &v1.ChannelGroupDeleteEvent{ServerId: srv, ChannelGroupId: id}},
				}))
			default:
				channels = append(channels, signalEnvelope(&v1.Event{
					Type:    v1.EventType_EVENT_TYPE_CHANNEL_DELETE,
					Payload: &v1.Event_ChannelDelete{ChannelDelete: &v1.ChannelDeleteEvent{ServerId: srv, ChannelId: id}},
				}))
			}
			delete(told, id)
		}
		gw.signalLocked(client, srv, channels, categories)
	}
	check := func(ids map[string]string, category bool) {
		for id, srv := range ids {
			told := client.told[srv]
			if told == nil || !inScope(srv) { // a DM, or not settled yet
				continue
			}
			if _, known := told[id]; known {
				continue
			}
			if fresh[srv] {
				told[id] = category
			} else {
				gained = append(gained, id)
			}
		}
	}
	check(client.Channels, false)
	check(client.Categories, true)
	return gained
}

// announce tells clients about the channels and categories they gained.
func (gw *Gateway) announce(ctx context.Context, gained map[*Client][]string) error {
	ids := make(map[string]struct{})
	for _, g := range gained {
		for _, id := range g {
			ids[id] = struct{}{}
		}
	}
	if len(ids) == 0 {
		return nil
	}
	all := slices.Collect(maps.Keys(ids))
	channels, categories, err := gw.access.GetChannelsAndCategories(ctx, all, all)
	if err != nil {
		return fmt.Errorf("load gained channels: %w", err)
	}
	// A voice channel after its text chat, which clients look up by its ID.
	slices.SortStableFunc(channels, func(a, b *models.Channel) int {
		return cmp.Compare(len(a.VoiceTextChannelID), len(b.VoiceTextChannelID))
	})
	// Each a signal to send, to whoever gained it.
	type created struct {
		id, serverID string
		category     bool
		envelope     []byte
	}
	var creates []created
	for _, g := range categories {
		creates = append(creates, created{g.ID, g.ServerID, true, signalEnvelope(&v1.Event{
			Type:    v1.EventType_EVENT_TYPE_CHANNEL_GROUP_CREATE,
			Payload: &v1.Event_ChannelGroupCreate{ChannelGroupCreate: protoconv.ChannelGroup(g)},
		})})
	}
	for _, c := range channels {
		creates = append(creates, created{c.ID, c.ServerID, false, signalEnvelope(&v1.Event{
			Type:    v1.EventType_EVENT_TYPE_CHANNEL_CREATE,
			Payload: &v1.Event_ChannelCreate{ChannelCreate: protoconv.Channel(c)},
		})})
	}

	gw.mu.Lock()
	defer gw.mu.Unlock()
	for client := range gained {
		if client.removed {
			continue
		}
		type signals struct{ channels, categories [][]byte }
		byServer := make(map[string]*signals)
		for _, c := range creates {
			// Lost, or told of it, since it was read.
			told := client.told[c.serverID]
			if _, known := told[c.id]; known || told == nil || !client.sees(c.id) {
				continue
			}
			told[c.id] = c.category
			s := byServer[c.serverID]
			if s == nil {
				s = &signals{}
				byServer[c.serverID] = s
			}
			if c.category {
				s.categories = append(s.categories, c.envelope)
			} else {
				s.channels = append(s.channels, c.envelope)
			}
		}
		for srv, s := range byServer {
			gw.signalLocked(client, srv, s.channels, s.categories)
		}
	}
	return nil
}

// signalLocked sends a client signals about one server's channels and
// categories. Call with gw.mu held.
func (gw *Gateway) signalLocked(client *Client, serverID string, channels, categories [][]byte) {
	if len(channels) > maxChannelSignals {
		channels = [][]byte{signalEnvelope(&v1.Event{
			Type:    v1.EventType_EVENT_TYPE_PERMISSIONS_UPDATED,
			Payload: &v1.Event_PermissionsUpdated{PermissionsUpdated: &v1.PermissionsUpdatedEvent{ServerId: serverID}},
		})}
	}
	for _, envelope := range slices.Concat(categories, channels) {
		gw.sendLocked(client, envelope)
	}
}

// signalEnvelope puts an event the gateway itself sends in an envelope.
func signalEnvelope(event *v1.Event) []byte {
	event.Id = models.NewID()
	event.Timestamp = timestamppb.Now()
	data, err := proto.Marshal(event)
	if err == nil {
		data, err = makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, data)
	}
	if err != nil { // only for invalid UTF-8, which Postgres doesn't store
		slog.Error("marshaling signal", "err", err, "type", event.Type)
	}
	return data
}
