package main

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"connectrpc.com/connect"

	"github.com/mezalabs/meza/internal/models"
)

// nonceStaleAfter is how old a claim not marked stored must be before a
// repeat takes it over: its send died before storing its message, or after
// but before marking it. Longer than a client waits for an answer (20s), so
// a send still running is not taken for dead. A takeover keeps the claim's
// message ID, so a send that was only slow, or did store, writes the same row
// and never a second message. Each send writes at its own start
// (InsertMessage), so a slow one's late write loses to the takeover's and to
// any delete or edit since, and a send that ran this long checks whether it
// was taken over before announcing its message (SendMessage). That relies on
// the takeover starting later than the send it takes over, by at least
// nonceStaleAfter - nonceWait (25s), more than any clock skew between chat
// instances. A variable for tests.
var nonceStaleAfter = 30 * time.Second

const (
	// maxNonceLen bounds a send nonce. Clients send a UUID or a hex digest.
	maxNonceLen = 64
	// nonceWait is how long a repeat waits for the send holding its nonce
	// before asking the client to try again.
	nonceWait = 5 * time.Second
	// noncePollMax caps the backoff between looks at that send's claim.
	noncePollMax = 400 * time.Millisecond
)

// claimNonce makes this send the one for its nonce, or finds the earlier
// send that is. It returns the claim that holds: this send's, one it took
// over (tookOver), or an earlier send's whose message is stored (CreatedAt
// set). The claim's message ID is the one to store.
func (s *chatService) claimNonce(ctx context.Context, claim *models.SendNonce) (held *models.SendNonce, tookOver bool, err error) {
	deadline := time.Now().Add(nonceWait)
	delay := 25 * time.Millisecond
	for {
		held, claimed, err := s.messageStore.ClaimSendNonce(ctx, claim)
		if err != nil {
			return nil, false, nonceInternal("claiming send nonce", claim, err)
		}
		if claimed {
			return claim, false, nil
		}
		// Wait for the send holding it with plain reads, until its message is
		// stored, or it is released or goes stale.
		for held != nil {
			switch {
			case held.ChannelID != claim.ChannelID:
				return nil, false, connect.NewError(connect.CodeInvalidArgument, errors.New("nonce was already used in another channel"))
			case !held.CreatedAt.IsZero():
				return held, false, nil
			case time.Since(held.ClaimedAt) > nonceStaleAfter:
				now := time.Now()
				took, err := s.messageStore.TakeOverSendNonce(ctx, held, now)
				if err != nil {
					return nil, false, nonceInternal("taking over send nonce", claim, err)
				}
				if took {
					held.ClaimedAt = now
					return held, true, nil
				}
			case time.Now().After(deadline):
				return nil, false, connect.NewError(connect.CodeUnavailable, errors.New("an earlier attempt at this send is still in progress"))
			default:
				select {
				case <-ctx.Done():
					return nil, false, connect.NewError(connect.CodeCanceled, ctx.Err())
				case <-time.After(delay):
				}
				delay = min(delay*2, noncePollMax)
			}
			if held, err = s.messageStore.GetSendNonce(ctx, claim.AuthorID, claim.Nonce); err != nil {
				return nil, false, nonceInternal("reading send nonce", claim, err)
			}
		}
		// Released: claim it again.
	}
}

func nonceInternal(msg string, claim *models.SendNonce, err error) error {
	slog.Error(msg, "err", err, "user", claim.AuthorID)
	return connect.NewError(connect.CodeInternal, errors.New("internal error"))
}

// releaseNonce gives up a claim whose send failed before trying to store its
// message, so sending again doesn't wait for it to go stale.
func (s *chatService) releaseNonce(ctx context.Context, claim *models.SendNonce) {
	if err := s.messageStore.ReleaseSendNonce(context.WithoutCancel(ctx), claim); err != nil {
		slog.Error("releasing send nonce", "err", err, "user", claim.AuthorID)
	}
}
