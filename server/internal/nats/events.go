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
// Who invited them goes only to the inviter (pass "" if they're no longer a
// member), whose client hands the new member the channel keys at once; the
// others wait a moment as backup.
// Best effort, like all of these: the join is already committed. A nil nc
// publishes nothing.
func PublishMemberJoined(nc *nats.Conn, serverID, userID, inviterID string, joinedAt time.Time) {
	event := func(inviter string) *v1.Event {
		member := &v1.Member{
			UserId:        userID,
			ServerId:      serverID,
			RoleIds:       []string{serverID}, // @everyone's role ID is the server ID
			JoinedAt:      timestamppb.New(joinedAt),
			InviterUserId: inviter,
		}
		return &v1.Event{
			Id:        models.NewID(),
			Type:      v1.EventType_EVENT_TYPE_MEMBER_JOIN,
			Timestamp: member.JoinedAt,
			Payload:   &v1.Event_MemberJoin{MemberJoin: member},
		}
	}
	publish(nc, subjects.ServerMember(serverID), event(""))
	if inviterID != "" && inviterID != userID {
		publish(nc, subjects.UserSubscription(inviterID), event(inviterID))
	}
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

// PublishUserUpdate sends a USER_UPDATE carrying u on subject.
func PublishUserUpdate(nc *nats.Conn, subject string, u *v1.PublicUser) {
	publish(nc, subject, &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_USER_UPDATE,
		Timestamp: timestamppb.Now(),
		Payload:   &v1.Event_UserUpdate{UserUpdate: &v1.UserUpdateEvent{User: u}},
	})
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
