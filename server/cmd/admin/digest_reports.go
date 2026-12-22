package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"text/tabwriter"
	"time"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
)

// cmdDigestReports prints a summary of open reports in the platform queue,
// suitable for piping into an ops notification channel (Slack, PagerDuty,
// email, etc.) from an external scheduler such as a Kubernetes CronJob.
//
// Designed to be invoked as `meza-admin digest-reports` daily. The output is
// stable, machine-friendly text. There is intentionally no Slack webhook
// integration here — different operators have different escalation paths,
// and adding a webhook coupling means another env var, secret rotation,
// retry policy, and unit-test surface area we don't need.
func cmdDigestReports(ctx context.Context, args []string, reportStore store.ReportStorer) {
	fs := flag.NewFlagSet("digest-reports", flag.ExitOnError)
	fs.Parse(args)
	if err := digestReports(ctx, os.Stdout, reportStore, time.Now()); err != nil {
		fmt.Fprintf(os.Stderr, "list reports: %v\n", err)
		os.Exit(1)
	}
}

// digestReports writes the digest of every open report in the platform
// queue, reading it a page at a time: the store hands out at most 100 a call.
func digestReports(ctx context.Context, w io.Writer, reportStore store.ReportStorer, now time.Time) error {
	// V1 only digests the platform queue (server_id IS NULL). Per-server
	// digests are server-mod responsibility, surfaced via the in-app
	// ReportsSection panel.
	var reports []*models.Report
	for cursor := ""; ; {
		page, next, err := reportStore.ListPlatformReports(ctx, models.ReportStatusOpen, cursor, 100)
		if err != nil {
			return err
		}
		reports = append(reports, page...)
		if next == "" {
			break
		}
		cursor = next
	}

	if len(reports) == 0 {
		fmt.Fprintln(w, "No open reports in the platform queue.")
		return nil
	}

	// Aggregate by category.
	byCategory := make(map[string]int)
	oldest := reports[0]
	for _, r := range reports {
		byCategory[r.Category]++
		if r.CreatedAt.Before(oldest.CreatedAt) {
			oldest = r
		}
	}

	fmt.Fprintf(w, "Meza reports digest — %s\n\n", now.UTC().Format(time.RFC3339))
	fmt.Fprintf(w, "Total open in platform queue: %d\n", len(reports))
	age := now.Sub(oldest.CreatedAt).Truncate(time.Minute)
	fmt.Fprintf(w, "Oldest open report: %s ago (%s)\n\n", age, oldest.ID)

	// Print sorted breakdown by category.
	type cat struct {
		name  string
		count int
	}
	var cats []cat
	for k, v := range byCategory {
		cats = append(cats, cat{k, v})
	}
	sort.Slice(cats, func(i, j int) bool { return cats[i].count > cats[j].count })

	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "Category\tCount")
	fmt.Fprintln(tw, "--------\t-----")
	for _, c := range cats {
		fmt.Fprintf(tw, "%s\t%d\n", c.name, c.count)
	}
	tw.Flush()

	fmt.Fprintf(w, "\nReview at: <your-app-url>/settings/platform/reports\n")
	return nil
}
