package store

import (
	"errors"
	"fmt"
	"testing"

	"github.com/mezalabs/meza/internal/models"
)

// fakeChannel is a channel's rows in scan order (newest first, as a
// `before` scan reads them), with a scanner over them like scanOlder's.
type fakeChannel struct {
	rows  []*models.Message
	scans int
}

func newFakeChannel(deleted ...bool) *fakeChannel {
	c := &fakeChannel{}
	for i, d := range deleted {
		c.rows = append(c.rows, &models.Message{MessageID: fmt.Sprintf("m%03d", len(deleted)-i), Deleted: d})
	}
	return c
}

// next scans up to limit rows after cursor in scan order.
func (c *fakeChannel) next(limit int) func(string) ([]*models.Message, error) {
	return func(cursor string) ([]*models.Message, error) {
		c.scans++
		for i, m := range c.rows {
			if m.MessageID == cursor {
				rest := c.rows[i+1:]
				return rest[:min(limit, len(rest))], nil
			}
		}
		return nil, fmt.Errorf("cursor %s not found", cursor)
	}
}

func messageIDs(rows []*models.Message) []string {
	out := make([]string, len(rows))
	for i, m := range rows {
		out[i] = m.MessageID
	}
	return out
}

func repeat(v bool, n int) []bool {
	out := make([]bool, n)
	for i := range out {
		out[i] = v
	}
	return out
}

func TestSkipDeletedRunsLeavesPagesWithLiveRows(t *testing.T) {
	// One live row among deleted ones is enough to page on from.
	c := newFakeChannel(true, true, false, true, true, true)
	rows, err := skipDeletedRuns(c.rows[:3], 3, c.next(3))
	if err != nil {
		t.Fatal(err)
	}
	if c.scans != 0 || len(rows) != 3 {
		t.Fatalf("rescanned a page with a live row: scans=%d rows=%v", c.scans, messageIDs(rows))
	}
}

func TestSkipDeletedRunsLeavesShortPages(t *testing.T) {
	// A short page is the end of the channel, deleted or not.
	c := newFakeChannel(true, true)
	rows, err := skipDeletedRuns(c.rows, 3, c.next(3))
	if err != nil {
		t.Fatal(err)
	}
	if c.scans != 0 || len(rows) != 2 {
		t.Fatalf("scans=%d rows=%v", c.scans, messageIDs(rows))
	}
}

func TestSkipDeletedRunsScansPastABulkDelete(t *testing.T) {
	// Seven deleted rows (a purge), then live history.
	c := newFakeChannel(append(repeat(true, 7), false, false, false, false)...)
	rows, err := skipDeletedRuns(c.rows[:3], 3, c.next(3))
	if err != nil {
		t.Fatal(err)
	}
	// Pages [1-3] and [4-6] are all deleted; [7-9] holds live rows.
	got := messageIDs(rows)
	want := []string{"m005", "m004", "m003"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("rows = %v, want %v", got, want)
	}
	if c.scans != 2 {
		t.Fatalf("scans = %d, want 2", c.scans)
	}
}

func TestSkipDeletedRunsReachesTheEnd(t *testing.T) {
	// Only deleted rows left: the scan runs out, has_more becomes false.
	c := newFakeChannel(repeat(true, 5)...)
	rows, err := skipDeletedRuns(c.rows[:3], 3, c.next(3))
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %v, want the 2-row tail", messageIDs(rows))
	}
}

func TestSkipDeletedRunsIsBounded(t *testing.T) {
	c := newFakeChannel(repeat(true, 3*(maxDeletedRunScans+5))...)
	rows, err := skipDeletedRuns(c.rows[:3], 3, c.next(3))
	if err != nil {
		t.Fatal(err)
	}
	if c.scans != maxDeletedRunScans {
		t.Fatalf("scans = %d, want %d", c.scans, maxDeletedRunScans)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %v", messageIDs(rows))
	}
}

func TestSkipDeletedRunsReturnsScanErrors(t *testing.T) {
	boom := errors.New("boom")
	_, err := skipDeletedRuns(newFakeChannel(true, true).rows, 2, func(string) ([]*models.Message, error) {
		return nil, boom
	})
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want boom", err)
	}
}
