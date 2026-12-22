package main

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// Only the user IDs in MEZA_PLATFORM_ADMIN_IDS may read and resolve the
// platform report queue. Owning a server used to be enough.
func TestPlatformReportQueue(t *testing.T) {
	pool := testutil.NewPostgres(t)
	nc := testutil.StartTestNATS(t)
	users := map[string]string{}
	for _, name := range []string{"reporter", "target", "owner", "admin"} {
		id := models.NewID()
		users[name] = id
		if _, err := pool.Exec(context.Background(), `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`,
			id, id+"@example.test", "u"+strings.ToLower(id)); err != nil {
			t.Fatal(err)
		}
	}
	newService := func(admins ...string) *chatService {
		return newTestChatService(chatServiceConfig{
			Pool:                    pool,
			ChatStore:               store.NewChatStore(pool),
			MessageStore:            newMockMessageStore(),
			RoleStore:               store.NewRoleStore(pool),
			BanStore:                store.NewBanStore(pool),
			InviteStore:             store.NewInviteStore(pool),
			ReportStore:             store.NewReportStore(pool),
			PermissionOverrideStore: store.NewPermissionOverrideStore(pool),
			ChannelGroupStore:       store.NewChannelGroupStore(pool),
			NC:                      nc,
			PermCache:               permissions.NewCache(nil),
			PlatformAdminIDs:        admins,
		})
	}
	withAdmin := newService(" ", users["admin"]+" ")
	noAdmins := newService()
	as := func(name string) context.Context {
		return auth.ContextWithUserID(context.Background(), users[name])
	}

	filed, err := withAdmin.ReportUser(as("reporter"), connect.NewRequest(&v1.ReportUserRequest{
		UserId:   users["target"],
		Category: v1.ReportCategory_REPORT_CATEGORY_ILLEGAL,
		Reason:   "private details only the platform should see",
	}))
	if err != nil {
		t.Fatalf("ReportUser: %v", err)
	}
	reportID := filed.Msg.Report.Id
	if _, err := withAdmin.CreateServer(as("owner"), connect.NewRequest(&v1.CreateServerRequest{Name: "mine"})); err != nil {
		t.Fatalf("CreateServer: %v", err)
	}

	list := func(svc *chatService, name string) ([]*v1.Report, error) {
		resp, err := svc.ListReports(as(name), connect.NewRequest(&v1.ListReportsRequest{}))
		if err != nil {
			return nil, err
		}
		return resp.Msg.Reports, nil
	}
	dismiss := func(svc *chatService, name string) error {
		_, err := svc.ResolveReport(as(name), connect.NewRequest(&v1.ResolveReportRequest{
			ReportId: reportID,
			Action:   v1.ResolveAction_RESOLVE_ACTION_DISMISS,
		}))
		return err
	}

	t.Run("server owner denied", func(t *testing.T) {
		if reports, err := list(withAdmin, "owner"); connect.CodeOf(err) != connect.CodePermissionDenied {
			t.Errorf("ListReports: got %d reports, err %v; want PermissionDenied", len(reports), err)
		}
		if err := dismiss(withAdmin, "owner"); connect.CodeOf(err) != connect.CodePermissionDenied {
			t.Errorf("ResolveReport: err %v; want PermissionDenied", err)
		}
	})

	t.Run("empty allowlist denies everyone", func(t *testing.T) {
		for _, name := range []string{"owner", "admin", "reporter"} {
			if _, err := list(noAdmins, name); connect.CodeOf(err) != connect.CodePermissionDenied {
				t.Errorf("ListReports by %s: err %v; want PermissionDenied", name, err)
			}
			if err := dismiss(noAdmins, name); connect.CodeOf(err) != connect.CodePermissionDenied {
				t.Errorf("ResolveReport by %s: err %v; want PermissionDenied", name, err)
			}
		}
	})

	// Last: the dismissal changes the report.
	t.Run("allowlisted admin", func(t *testing.T) {
		reports, err := list(withAdmin, "admin")
		if err != nil {
			t.Fatalf("ListReports: %v", err)
		}
		if len(reports) != 1 || reports[0].Id != reportID {
			t.Fatalf("got %d reports, want the one filed", len(reports))
		}
		if err := dismiss(withAdmin, "admin"); err != nil {
			t.Errorf("ResolveReport: %v", err)
		}
	})
}
