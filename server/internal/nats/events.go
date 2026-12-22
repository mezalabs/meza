package nats

import (
	"log/slog"
	"time"

	"github.com/nats-io/nats.go"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
)

// PublishMemberJoined tells a server's members that the user joined it, and
// signals the gateway to subscribe the user's sockets to its channels.
// Best effort, like all of these: the join is already committed. A nil nc
// publishes nothing.
func PublishMemberJoined(nc *nats.Conn, serverID, userID, inviterID string, joinedAt time.Time) {
	member := &v1.Member{
		UserId:        userID,
		ServerId:      serverID,
		RoleIds:       []string{serverID}, // @everyone's role ID is the server ID
		JoinedAt:      timestamppb.New(joinedAt),
		InviterUserId: inviterID,
	}
	publish(nc, subjects.ServerMember(serverID), &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_MEMBER_JOIN,
		Timestamp: member.JoinedAt,
		Payload:   &v1.Event_MemberJoin{MemberJoin: member},
	})
	refreshSubscriptions(nc, userID)
}

// PublishMemberRemoved tells a server's members that the user left it (or was
// kicked or banned), and signals the gateway to re-check which channels the
// user's sockets may follow.
func PublishMemberRemoved(nc *nats.Conn, serverID, userID string) {
	publish(nc, subjects.ServerMember(serverID), &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_MEMBER_REMOVE,
		Timestamp: timestamppb.Now(),
		Payload: &v1.Event_MemberRemove{
			MemberRemove: &v1.MemberRemoveEvent{ServerId: serverID, UserId: userID},
		},
	})
	refreshSubscriptions(nc, userID)
}

func publish(nc *nats.Conn, subject string, event *v1.Event) {
	if nc == nil {
		return
	}
	data, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "type", event.Type, "err", err)
		return
	}
	if err := nc.Publish(subject, data); err != nil {
		slog.Warn("nats publish failed", "subject", subject, "err", err)
	}
}

// refreshSubscriptions sends the gateway's refresh signal (an empty payload)
// for the user.
func refreshSubscriptions(nc *nats.Conn, userID string) {
	if nc == nil {
		return
	}
	if err := nc.Publish(subjects.UserSubscription(userID), nil); err != nil {
		slog.Warn("nats publish failed", "subject", subjects.UserSubscription(userID), "err", err)
	}
}
