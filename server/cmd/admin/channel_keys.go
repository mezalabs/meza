package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"text/tabwriter"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/store"
)

// cmdAuditChannelKeys reports private channels whose key envelopes include
// users without access to the channel, and with --delete removes those
// envelopes. See docs/ENCRYPTION.md § Private channel key leaks.
func cmdAuditChannelKeys(ctx context.Context, args []string, pool *pgxpool.Pool) {
	fs := flag.NewFlagSet("audit-channel-keys", flag.ExitOnError)
	del := fs.Bool("delete", false, "delete the envelopes held by users without access")
	fs.Parse(args)

	perms := store.NewChannelPermissionStore(pool)
	var leaks []store.KeyLeak
	var err error
	if *del {
		leaks, err = perms.DeletePrivateChannelKeyLeaks(ctx)
	} else {
		leaks, err = perms.FindPrivateChannelKeyLeaks(ctx)
	}
	if err != nil {
		slog.Error("audit channel keys", "err", err)
		os.Exit(1)
	}
	if len(leaks) == 0 {
		fmt.Println("No private channel has key envelopes for users without access.")
		return
	}

	w := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "SERVER_ID\tCHANNEL_ID\tCHANNEL\tCURRENT\tROTATE\tUSERS (versions)")
	rotate := 0
	for _, l := range leaks {
		var users []string
		for _, u := range l.Users {
			users = append(users, fmt.Sprintf("%s %v", u.Username, u.Versions))
		}
		r := "-"
		if l.NeedsRotation() {
			r = "yes"
			rotate++
		}
		fmt.Fprintf(w, "%s\t%s\t#%s\t%d\t%s\t%s\n", l.ServerID, l.ChannelID, l.ChannelName, l.CurrentVersion, r, strings.Join(users, ", "))
	}
	w.Flush()

	if *del {
		fmt.Printf("\nDeleted those envelopes in %d channel(s).\n", len(leaks))
	} else {
		fmt.Printf("\n%d channel(s). Run with --delete to remove those envelopes.\n", len(leaks))
	}
	if rotate > 0 {
		fmt.Printf("%d channel(s) marked ROTATE gave a user without access the current key:\n"+
			"a channel member must rotate it (RotateChannelKey) so new messages use a key they never had.\n", rotate)
	}
}
