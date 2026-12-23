package main

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// The digest counts the whole open platform queue and finds its oldest
// report, past the 100 the store hands out a call.
func TestDigestReportsReadsWholeQueue(t *testing.T) {
	pool := testutil.NewPostgres(t)
	ctx := context.Background()
	reports := store.NewReportStore(pool)
	reporter, target := models.NewID(), models.NewID()
	for _, id := range []string{reporter, target} {
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`, id, id+"@example.test", "u"+strings.ToLower(id)); err != nil {
			t.Fatal(err)
		}
	}
	const total = 230
	var oldestID string
	for i := range total {
		r, err := reports.CreateReport(ctx, store.CreateReportOpts{
			ID: models.NewID(), ReporterID: reporter, TargetUserID: target, Category: models.ReportCategorySpam,
		})
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			oldestID = r.ID
		}
	}
	now := time.Now()
	if _, err := pool.Exec(ctx, `UPDATE reports SET created_at = $2 WHERE id = $1`, oldestID, now.Add(-72*time.Hour)); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	if err := digestReports(ctx, &out, reports, now); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Total open in platform queue: 230\n", "Oldest open report: 72h0m0s ago (" + oldestID + ")"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("digest lacks %q:\n%s", want, out.String())
		}
	}
}
