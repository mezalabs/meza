// Package protoconv turns stored models into the API messages that more than
// one service sends.
package protoconv

import (
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
)

func Channel(c *models.Channel) *v1.Channel {
	ch := &v1.Channel{
		Id:        c.ID,
		ServerId:  c.ServerID,
		Name:      c.Name,
		Type:      v1.ChannelType(c.Type),
		Topic:     c.Topic,
		Position:  int32(c.Position),
		IsPrivate: c.IsPrivate,
		IsDefault: c.IsDefault,
		CreatedAt: timestamppb.New(c.CreatedAt),
	}
	if c.SlowModeSeconds != nil {
		sm := int32(*c.SlowModeSeconds)
		ch.SlowModeSeconds = &sm
	}
	if c.ChannelGroupID != "" {
		ch.ChannelGroupId = &c.ChannelGroupID
	}
	if c.DMStatus != "" {
		ch.DmStatus = &c.DMStatus
	}
	if c.DMInitiatorID != "" {
		ch.DmInitiatorId = &c.DMInitiatorID
	}
	if c.ContentWarning != "" {
		ch.ContentWarning = &c.ContentWarning
	}
	if c.VoiceTextChannelID != "" {
		ch.VoiceTextChannelId = &c.VoiceTextChannelID
	}
	ch.PermissionsSynced = c.PermissionsSynced
	return ch
}

func ChannelGroup(g *models.ChannelGroup) *v1.ChannelGroup {
	return &v1.ChannelGroup{
		Id:        g.ID,
		ServerId:  g.ServerID,
		Name:      g.Name,
		Position:  int32(g.Position),
		CreatedAt: timestamppb.New(g.CreatedAt),
	}
}
