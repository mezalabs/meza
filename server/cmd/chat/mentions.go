package main

import (
	"fmt"

	"connectrpc.com/connect"

	"github.com/mezalabs/meza/internal/permissions"
)

const (
	maxUserMentions = 100
	maxRoleMentions = 50
)

// mentionFields are the mention lists a send or edit request carries.
type mentionFields interface {
	GetMentionedUserIds() []string
	GetMentionedRoleIds() []string
	GetMentionEveryone() bool
}

type messageMentions struct {
	userIDs  []string
	roleIDs  []string
	everyone bool
}

// sanitizeMentions applies the mention rules, the same for a send and an edit.
// IDs must be ULIDs and are deduplicated, and a mention of the author is
// dropped. Outside a server, role and @everyone mentions are dropped; in one,
// @everyone is silently dropped unless channelPerms allow it.
func sanitizeMentions(req mentionFields, authorID string, inServer bool, channelPerms int64) (messageMentions, error) {
	if len(req.GetMentionedUserIds()) > maxUserMentions {
		return messageMentions{}, connect.NewError(connect.CodeInvalidArgument,
			fmt.Errorf("max %d mentions per message", maxUserMentions))
	}
	userIDs, err := uniqueMentionIDs("user", req.GetMentionedUserIds(), authorID)
	if err != nil {
		return messageMentions{}, err
	}
	if !inServer {
		return messageMentions{userIDs: userIDs}, nil
	}

	if len(req.GetMentionedRoleIds()) > maxRoleMentions {
		return messageMentions{}, connect.NewError(connect.CodeInvalidArgument,
			fmt.Errorf("max %d role mentions per message", maxRoleMentions))
	}
	roleIDs, err := uniqueMentionIDs("role", req.GetMentionedRoleIds(), "")
	if err != nil {
		return messageMentions{}, err
	}
	return messageMentions{
		userIDs:  userIDs,
		roleIDs:  roleIDs,
		everyone: req.GetMentionEveryone() && permissions.Has(channelPerms, permissions.MentionEveryone),
	}, nil
}

// uniqueMentionIDs deduplicates ids in order, leaving out skip. kind names
// them in the error for a malformed one.
func uniqueMentionIDs(kind string, ids []string, skip string) ([]string, error) {
	seen := make(map[string]struct{}, len(ids))
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if !validULID.MatchString(id) {
			return nil, connect.NewError(connect.CodeInvalidArgument,
				fmt.Errorf("invalid mention %s ID: %s", kind, id))
		}
		if _, dup := seen[id]; dup || id == skip {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out, nil
}
