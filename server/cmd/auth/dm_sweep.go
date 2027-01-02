package main

import (
	"context"
	"log/slog"
	"time"
)

// abandonedDMSweepInterval is how often DMs left with only deleted accounts
// in them are looked for.
const abandonedDMSweepInterval = time.Hour

// abandonedDMDeleter is store.AuthStore's DeleteAbandonedDMs.
type abandonedDMDeleter interface {
	DeleteAbandonedDMs(ctx context.Context) (int64, error)
}

// sweepAbandonedDMs deletes, at start and then every interval until ctx is
// done, the DMs DeleteAccount left behind because their members were deleted
// at the same moment. Every auth replica runs it; the deletes don't conflict.
func sweepAbandonedDMs(ctx context.Context, st abandonedDMDeleter, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		if n, err := st.DeleteAbandonedDMs(ctx); err != nil && ctx.Err() == nil {
			slog.Error("sweeping abandoned DMs", "err", err)
		} else if n > 0 {
			slog.Info("deleted abandoned DMs", "count", n)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
