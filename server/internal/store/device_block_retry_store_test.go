package store

import (
	"context"
	"testing"
	"time"
)

func TestDeviceBlockRetryStore(t *testing.T) {
	pool := newTestPool(t)
	ctx := context.Background()
	s := NewDeviceBlockRetryStore(pool)
	now := time.Now().UTC().Truncate(time.Microsecond)

	if err := s.EnqueueDeviceBlock(ctx, "dev-a", now.Add(12*time.Hour), now.Add(5*time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := s.EnqueueDeviceBlock(ctx, "dev-b", now.Add(12*time.Hour), now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	// Enqueuing again keeps the later deadline and the earlier next attempt.
	if err := s.EnqueueDeviceBlock(ctx, "dev-a", now.Add(13*time.Hour), now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	due, err := s.DueDeviceBlocks(ctx, now, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(due) != 0 {
		t.Fatalf("due before any next attempt: %+v", due)
	}

	due, err = s.DueDeviceBlocks(ctx, now.Add(10*time.Second), 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(due) != 2 || due[0].DeviceID != "dev-b" || due[1].DeviceID != "dev-a" {
		t.Fatalf("due = %+v, want dev-b then dev-a", due)
	}
	if !due[1].Until.Equal(now.Add(13*time.Hour)) || !due[1].NextAttemptAt.Equal(now.Add(5*time.Second)) {
		t.Fatalf("dev-a after re-enqueue = %+v", due[1])
	}
	if due, err := s.DueDeviceBlocks(ctx, now.Add(10*time.Second), 1); err != nil || len(due) != 1 {
		t.Fatalf("limit 1: %+v, %v", due, err)
	}

	if err := s.RescheduleDeviceBlock(ctx, "dev-b", 3, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteDeviceBlock(ctx, "dev-a"); err != nil {
		t.Fatal(err)
	}
	due, err = s.DueDeviceBlocks(ctx, now.Add(2*time.Hour), 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(due) != 1 || due[0].DeviceID != "dev-b" || due[0].Attempts != 3 || !due[0].NextAttemptAt.Equal(now.Add(time.Hour)) {
		t.Fatalf("after reschedule and delete: %+v", due)
	}
}
