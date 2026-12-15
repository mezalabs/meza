package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/store"
)

const (
	// First retry of a failed device block; each later one waits twice as
	// long, up to deviceBlockRetryMaxBackoff.
	deviceBlockRetryBaseBackoff = 5 * time.Second
	deviceBlockRetryMaxBackoff  = 5 * time.Minute
	// How often the auth service looks for due retries.
	deviceBlockRetryInterval = 5 * time.Second
	deviceBlockRetryBatch    = 100
)

type deviceBlocker interface {
	BlockDevice(ctx context.Context, deviceID string, ttl time.Duration) error
}

// deviceBlockRetrier blocks a device in the token blocklist and, when that
// fails, persists the block and keeps retrying it with backoff. Logout and
// account recovery succeed for the user either way; the retry closes the
// window in which a signed-out device's access and media tokens still work.
// A pending block is dropped once it succeeds, or once `until` passes and
// every token issued to the device has expired on its own.
type deviceBlockRetrier struct {
	blocker deviceBlocker
	store   store.DeviceBlockRetryStorer // nil: failures are only logged
	now     func() time.Time
}

func newDeviceBlockRetrier(blocker deviceBlocker, st store.DeviceBlockRetryStorer) *deviceBlockRetrier {
	return &deviceBlockRetrier{blocker: blocker, store: st, now: time.Now}
}

// deviceBlockBackoff is the wait after the given number of failed attempts.
func deviceBlockBackoff(attempts int) time.Duration {
	d := deviceBlockRetryBaseBackoff
	for i := 1; i < attempts; i++ {
		d *= 2
		if d >= deviceBlockRetryMaxBackoff {
			return deviceBlockRetryMaxBackoff
		}
	}
	return d
}

// Block blocks the device for auth.RevocationTTL, or persists a retry when
// that fails. It never returns an error: the caller has already ended the
// session and the user must not see a failure.
func (r *deviceBlockRetrier) Block(ctx context.Context, deviceID string) {
	err := r.blocker.BlockDevice(ctx, deviceID, auth.RevocationTTL)
	if err == nil {
		return
	}
	slog.Error("block device failed, will retry", "err", err, "device", deviceID)
	if r.store == nil {
		return
	}
	now := r.now()
	// Detach from the request: the client may already have given up on it.
	enqueueCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := r.store.EnqueueDeviceBlock(enqueueCtx, deviceID, now.Add(auth.RevocationTTL), now.Add(deviceBlockBackoff(1))); err != nil {
		slog.Error("persist device block retry", "err", err, "device", deviceID)
	}
}

// RunOnce retries every due block and returns how many it settled (blocked
// or expired).
func (r *deviceBlockRetrier) RunOnce(ctx context.Context) (int, error) {
	now := r.now()
	due, err := r.store.DueDeviceBlocks(ctx, now, deviceBlockRetryBatch)
	if err != nil {
		return 0, err
	}
	settled := 0
	for _, p := range due {
		remaining := p.Until.Sub(now)
		if remaining <= 0 {
			// Every token issued to the device has expired; nothing to block.
			if err := r.store.DeleteDeviceBlock(ctx, p.DeviceID); err != nil {
				return settled, err
			}
			settled++
			continue
		}
		if err := r.blocker.BlockDevice(ctx, p.DeviceID, remaining); err != nil {
			attempts := p.Attempts + 1
			slog.Warn("device block retry failed", "err", err, "device", p.DeviceID, "attempts", attempts)
			if err := r.store.RescheduleDeviceBlock(ctx, p.DeviceID, attempts, now.Add(deviceBlockBackoff(attempts+1))); err != nil {
				return settled, err
			}
			continue
		}
		if err := r.store.DeleteDeviceBlock(ctx, p.DeviceID); err != nil {
			return settled, err
		}
		slog.Info("device block retry succeeded", "device", p.DeviceID)
		settled++
	}
	return settled, nil
}

// Run retries due blocks every interval until ctx is done.
func (r *deviceBlockRetrier) Run(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if _, err := r.RunOnce(ctx); err != nil && ctx.Err() == nil {
				slog.Error("device block retries", "err", err)
			}
		}
	}
}
