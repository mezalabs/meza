package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

var updateGolden = flag.Bool("update", false, "rewrite testdata/github/golden from the formatter's output")

// githubCase formats one fixture. Fixtures are GitHub's own sample payloads
// (testdata/github/README.md); mutate derives the states the samples lack,
// such as a merged pull request or a failed workflow run, with the smallest
// edit to a real payload.
type githubCase struct {
	name     string
	event    string
	fixture  string
	mutate   func(p map[string]any)
	excerpts bool

	wantPost    bool
	wantSummary string
}

func githubCases() []githubCase {
	return []githubCase{
		{name: "ping", event: "ping", fixture: "ping.json", wantSummary: "ping · ok · Octocoders/Hello-World"},
		{name: "ping_org", event: "ping", fixture: "ping.with-organization.json", wantSummary: "ping · ok · Octocoders"},

		// push
		{name: "push_new_branch", event: "push", fixture: "push.with-new-branch.json",
			wantPost: true, wantSummary: "push · master · 1 commit"},
		{name: "push_commits", event: "push", fixture: "push.with-new-branch.json", mutate: pushCommits(3),
			wantPost: true, wantSummary: "push · master · 3 commits"},
		{name: "push_many_commits", event: "push", fixture: "push.with-new-branch.json", mutate: pushCommits(14),
			wantPost: true, wantSummary: "push · master · 14 commits"},
		{name: "push_forced", event: "push", fixture: "push.with-new-branch.json",
			mutate:   func(p map[string]any) { pushCommits(2)(p); p["forced"] = true; p["created"] = false },
			wantPost: true, wantSummary: "push · master · 2 commits · forced"},
		{name: "push_tag_deleted", event: "push", fixture: "push.json",
			wantSummary: "push · ignored (tag; use the create or release event)"},
		{name: "push_branch_deleted", event: "push", fixture: "push.with-new-branch.json",
			mutate: func(p map[string]any) {
				p["deleted"], p["created"], p["commits"], p["head_commit"] = true, false, []any{}, nil
			},
			wantSummary: "push · ignored (branch deleted; use the delete event)"},

		// pull_request
		{name: "pr_opened", event: "pull_request", fixture: "pull_request.opened.json",
			wantPost: true, wantSummary: "pull_request.opened · #2"},
		{name: "pr_opened_excerpt", event: "pull_request", fixture: "pull_request.opened.json", excerpts: true,
			wantPost: true, wantSummary: "pull_request.opened · #2"},
		{name: "pr_opened_draft", event: "pull_request", fixture: "pull_request.opened.json",
			mutate:   func(p map[string]any) { obj(p, "pull_request")["draft"] = true },
			wantPost: true, wantSummary: "pull_request.opened · #2"},
		{name: "pr_closed", event: "pull_request", fixture: "pull_request.closed.json",
			wantPost: true, wantSummary: "pull_request.closed · #2"},
		{name: "pr_merged", event: "pull_request", fixture: "pull_request.closed.json",
			mutate: func(p map[string]any) {
				pr := obj(p, "pull_request")
				pr["merged"], pr["merged_by"] = true, p["sender"]
			},
			wantPost: true, wantSummary: "pull_request.merged · #2"},
		{name: "pr_reopened", event: "pull_request", fixture: "pull_request.reopened.json",
			wantPost: true, wantSummary: "pull_request.reopened · #2"},
		{name: "pr_ready_for_review", event: "pull_request", fixture: "pull_request.ready_for_review.json",
			wantPost: true, wantSummary: "pull_request.ready_for_review · #2"},
		{name: "pr_synchronize", event: "pull_request", fixture: "pull_request.synchronize.json",
			wantSummary: "pull_request.synchronize · ignored"},

		// issues
		{name: "issue_opened", event: "issues", fixture: "issues.opened.json",
			wantPost: true, wantSummary: "issues.opened · #1"},
		{name: "issue_opened_excerpt", event: "issues", fixture: "issues.opened.json", excerpts: true,
			wantPost: true, wantSummary: "issues.opened · #1"},
		{name: "issue_closed", event: "issues", fixture: "issues.reopened.json",
			mutate: func(p map[string]any) {
				p["action"] = "closed"
				obj(p, "issue")["state_reason"] = "completed"
			},
			wantPost: true, wantSummary: "issues.closed · #1"},
		{name: "issue_closed_not_planned", event: "issues", fixture: "issues.reopened.json",
			mutate: func(p map[string]any) {
				p["action"] = "closed"
				obj(p, "issue")["state_reason"] = "not_planned"
			},
			wantPost: true, wantSummary: "issues.closed · #1"},
		{name: "issue_reopened", event: "issues", fixture: "issues.reopened.json",
			wantPost: true, wantSummary: "issues.reopened · #1"},
		{name: "issue_labeled", event: "issues", fixture: "issues.labeled.json",
			wantSummary: "issues.labeled · ignored"},

		// issue_comment
		{name: "issue_comment", event: "issue_comment", fixture: "issue_comment.created.json",
			wantPost: true, wantSummary: "issue_comment.created · #1"},
		{name: "issue_comment_excerpt", event: "issue_comment", fixture: "issue_comment.created.json", excerpts: true,
			wantPost: true, wantSummary: "issue_comment.created · #1"},
		{name: "issue_comment_on_pr", event: "issue_comment", fixture: "issue_comment.created.json",
			mutate:   func(p map[string]any) { obj(p, "issue")["pull_request"] = map[string]any{"url": "x"} },
			wantPost: true, wantSummary: "issue_comment.created · #1"},

		// pull_request_review
		{name: "review_comment_only", event: "pull_request_review", fixture: "pull_request_review.submitted.json",
			wantSummary: "pull_request_review.submitted · ignored (comment-only review)"},
		{name: "review_approved", event: "pull_request_review", fixture: "pull_request_review.submitted.json",
			mutate:   func(p map[string]any) { obj(p, "review")["state"] = "approved" },
			wantPost: true, wantSummary: "pull_request_review.approved · #2"},
		{name: "review_changes_requested_excerpt", event: "pull_request_review", fixture: "pull_request_review.submitted.json",
			excerpts: true,
			mutate: func(p map[string]any) {
				r := obj(p, "review")
				r["state"], r["body"] = "changes_requested", "Please add tests for the [edge case](javascript:alert(1)) <@01ABCDEFGHJKMNPQRSTVWXYZ01> @everyone"
			},
			wantPost: true, wantSummary: "pull_request_review.changes_requested · #2"},
		{name: "review_dismissed", event: "pull_request_review", fixture: "pull_request_review.dismissed.json",
			wantSummary: "pull_request_review.dismissed · ignored"},

		// release
		{name: "release_published", event: "release", fixture: "release.published.json",
			wantPost: true, wantSummary: "release.published · 0.0.1"},
		{name: "release_prerelease_excerpt", event: "release", fixture: "release.published.json", excerpts: true,
			mutate: func(p map[string]any) {
				r := obj(p, "release")
				r["prerelease"], r["name"], r["body"] = true, "v0.1.0-rc.1", "## What's changed\n* First release candidate"
			},
			wantPost: true, wantSummary: "release.published · 0.0.1"},
		{name: "release_created", event: "release", fixture: "release.created.json",
			wantSummary: "release.created · ignored"},

		// workflow_run
		{name: "workflow_run_success", event: "workflow_run", fixture: "workflow_run.completed.json",
			wantSummary: "workflow_run.completed · ignored (success)"},
		{name: "workflow_run_failure", event: "workflow_run", fixture: "workflow_run.completed.json",
			mutate: func(p map[string]any) {
				run := obj(p, "workflow_run")
				run["conclusion"], run["name"] = "failure", "CI"
			},
			wantPost: true, wantSummary: "workflow_run.completed · master · failure"},
		{name: "workflow_run_timed_out_retry", event: "workflow_run", fixture: "workflow_run.completed.with-pull-requests.json",
			mutate: func(p map[string]any) {
				run := obj(p, "workflow_run")
				run["conclusion"], run["run_attempt"] = "timed_out", 2
			},
			wantPost: true, wantSummary: "workflow_run.completed · master · timed_out"},
		{name: "workflow_run_requested", event: "workflow_run", fixture: "workflow_run.requested.json",
			wantSummary: "workflow_run.requested · ignored"},

		// check_suite
		{name: "check_suite_success", event: "check_suite", fixture: "check_suite.completed.json",
			wantSummary: "check_suite.completed · ignored (success)"},
		{name: "check_suite_failure", event: "check_suite", fixture: "check_suite.completed.json",
			mutate:   func(p map[string]any) { obj(p, "check_suite")["conclusion"] = "failure" },
			wantPost: true, wantSummary: "check_suite.completed · changes · failure"},
		{name: "check_suite_actions_failure", event: "check_suite", fixture: "check_suite.completed.json",
			mutate: func(p map[string]any) {
				cs := obj(p, "check_suite")
				cs["conclusion"] = "failure"
				obj(cs, "app")["slug"] = "github-actions"
			},
			wantSummary: "check_suite.completed · ignored (GitHub Actions; use workflow_run)"},

		// create / delete / star
		{name: "create_tag", event: "create", fixture: "create.json",
			wantPost: true, wantSummary: "create · tag simple-tag"},
		{name: "create_branch", event: "create", fixture: "create.json",
			mutate:   func(p map[string]any) { p["ref"], p["ref_type"] = "feature/login-fix", "branch" },
			wantPost: true, wantSummary: "create · branch feature/login-fix"},
		{name: "delete_tag", event: "delete", fixture: "delete.json",
			wantPost: true, wantSummary: "delete · tag simple-tag"},
		{name: "star_created", event: "star", fixture: "star.created.json",
			wantPost: true, wantSummary: "star.created"},
		{name: "star_deleted", event: "star", fixture: "star.deleted.json",
			wantSummary: "star.deleted · ignored"},

		// Events outside the supported set are acknowledged, not rejected.
		{name: "unsupported_event", event: "fork", fixture: "star.created.json",
			mutate:      func(p map[string]any) { delete(p, "action") },
			wantSummary: "fork · ignored"},
		{name: "org_event_without_repository", event: "member", fixture: "ping.with-organization.json",
			mutate:      func(p map[string]any) { p["action"] = "added" },
			wantSummary: "member.added · ignored (no repository)"},
	}
}

func TestFormatGitHubEvent(t *testing.T) {
	for _, tc := range githubCases() {
		t.Run(tc.name, func(t *testing.T) {
			p := loadGitHubFixture(t, tc.fixture, tc.mutate)
			got := formatGitHubEvent(tc.event, p, githubFormatOptions{IncludeExcerpts: tc.excerpts})

			if got.Post != tc.wantPost {
				t.Fatalf("Post = %v, want %v (summary %q)", got.Post, tc.wantPost, got.Summary)
			}
			if got.Summary != tc.wantSummary {
				t.Errorf("Summary = %q, want %q", got.Summary, tc.wantSummary)
			}
			if !got.Post {
				if len(got.Message.Embeds) != 0 || got.Message.Content != "" {
					t.Errorf("ignored event produced a message: %+v", got.Message)
				}
				return
			}

			// Every posted message must pass the generic path's validation,
			// so the GitHub path can't store what the generic one rejects.
			msg := got.Message
			if err := validateWebhookPayload(&msg); err != nil {
				t.Fatalf("formatted message fails validation: %v", err)
			}
			if len(msg.Embeds) != 1 {
				t.Fatalf("want exactly one embed, got %d", len(msg.Embeds))
			}
			if msg.AvatarURL != "" || msg.Embeds[0].Author != nil && msg.Embeds[0].Author.IconURL != "" {
				t.Errorf("message carries an image URL; GitHub-hosted images must not be loaded by readers")
			}

			checkGolden(t, tc.name, got)
		})
	}
}

// TestGitHubExcerptsOptIn checks that body text reaches the message only when
// the webhook opts in to excerpts.
func TestGitHubExcerptsOptIn(t *testing.T) {
	bodies := []struct {
		event, fixture, bodyPath string
	}{
		{"pull_request", "pull_request.opened.json", "pull_request"},
		{"issues", "issues.opened.json", "issue"},
		{"issue_comment", "issue_comment.created.json", "comment"},
		{"release", "release.published.json", "release"},
		{"pull_request_review", "pull_request_review.submitted.json", "review"},
	}
	const marker = "PRIVATEBODYMARKER"
	for _, b := range bodies {
		t.Run(b.event, func(t *testing.T) {
			mutate := func(p map[string]any) {
				obj(p, b.bodyPath)["body"] = "Secret plans " + marker
				if b.event == "pull_request_review" {
					obj(p, "review")["state"] = "approved"
				}
			}
			for _, excerpts := range []bool{false, true} {
				p := loadGitHubFixture(t, b.fixture, mutate)
				got := formatGitHubEvent(b.event, p, githubFormatOptions{IncludeExcerpts: excerpts})
				if !got.Post {
					t.Fatalf("expected a message, got %q", got.Summary)
				}
				raw, _ := json.Marshal(got.Message)
				if has := bytes.Contains(raw, []byte(marker)); has != excerpts {
					t.Errorf("IncludeExcerpts=%v: body in message = %v", excerpts, has)
				}
				if strings.Contains(got.Summary, marker) {
					t.Errorf("summary leaks body: %q", got.Summary)
				}
			}
		})
	}
}

func TestGitHubMarkdownEscaping(t *testing.T) {
	cases := []struct {
		in, want string
	}{
		{"plain words", "plain words"},
		{"[click](javascript:alert(1))", `\[click\]\(javascript\:alert\(1\)\)`},
		{"# heading *bold* _em_ `code`", `\# heading \*bold\* \_em\_ \` + "`" + `code\` + "`"},
		{"<@01ABCDEFGHJKMNPQRSTVWXYZ01>", "\\<@\u206001ABCDEFGHJKMNPQRSTVWXYZ01\\>"},
		{"ping @everyone", "ping @\u2060everyone"},
		{"nul\x00byte\x07bell", "nulbytebell"},
		{"line one\nline two", "line one\nline two"},
		{"naïve ünïcödé — ✓", "naïve ünïcödé — ✓"},
	}
	for _, tc := range cases {
		if got := md(tc.in); got != tc.want {
			t.Errorf("md(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestGitHubSafeURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://github.com/o/r/pull/1":        "https://github.com/o/r/pull/1",
		"http://ghe.internal/o/r":              "",
		"javascript:alert(1)":                  "",
		"https://user:pass@github.com/o/r":     "",
		"https://" + strings.Repeat("a", 2100): "",
		"":                                     "",
	} {
		if got := safeURL(in); got != want {
			t.Errorf("safeURL(%q) = %q, want %q", in, got, want)
		}
	}
	if got := mdLink("x", "https://example.com/a)b"); got != "x" {
		t.Errorf("mdLink with ')' in URL = %q, want bare text", got)
	}
}

func TestEllipsize(t *testing.T) {
	if got := ellipsize("short", 10); got != "short" {
		t.Errorf("got %q", got)
	}
	if got := ellipsize("ünïcödé text here", 8); got != "ünïcödé…" {
		t.Errorf("got %q", got)
	}
	if got := ellipsize("word word word", 6); got != "word…" {
		t.Errorf("got %q", got)
	}
}

// --- helpers ---

func loadGitHubFixture(t *testing.T, name string, mutate func(map[string]any)) *ghPayload {
	t.Helper()
	raw := fixture(t, name)
	if mutate != nil {
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		mutate(m)
		var err error
		if raw, err = json.Marshal(m); err != nil {
			t.Fatal(err)
		}
	}
	var p ghPayload
	if err := json.Unmarshal(raw, &p); err != nil {
		t.Fatalf("decode %s: %v", name, err)
	}
	return &p
}

// obj returns m[key] as an object, failing loudly if a fixture lacks it.
func obj(m map[string]any, key string) map[string]any {
	v, ok := m[key].(map[string]any)
	if !ok {
		panic("fixture has no object " + key)
	}
	return v
}

// pushCommits turns a push into one of n distinct commits on an existing
// branch, derived from the payload's own commit.
func pushCommits(n int) func(map[string]any) {
	messages := []string{
		"Fix login redirect loop on expired sessions\n\nThe refresh handler retried forever.",
		"Add retry with backoff to the upload client",
		"Bump version to 0.4.1",
		"Handle **markdown** and [links](https://example.com) in commit titles",
	}
	return func(p map[string]any) {
		base := p["commits"].([]any)[0].(map[string]any)
		commits := make([]any, n)
		for i := range n {
			c := map[string]any{}
			for k, v := range base {
				c[k] = v
			}
			id := strings.Repeat(string("0123456789abcdef"[i%16]), 40)
			c["id"] = id
			c["url"] = "https://github.com/Codertocat/Hello-World/commit/" + id
			c["message"] = messages[i%len(messages)]
			if i%3 == 1 {
				c["author"] = map[string]any{"name": "Mona Lisa", "email": "mona@example.com"}
			}
			commits[i] = c
		}
		p["commits"] = commits
		p["created"] = false
		p["compare"] = "https://github.com/Codertocat/Hello-World/compare/a10867b14bb7...6113728f27ae"
	}
}

// checkGolden compares the formatted message with testdata/github/golden.
// Run "go test -run TestFormatGitHubEvent -update" to rewrite them.
func checkGolden(t *testing.T, name string, got githubFormatted) {
	t.Helper()
	path := filepath.Join("testdata", "github", "golden", name+".json")
	gotJSON, err := json.MarshalIndent(got.Message, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	gotJSON = append(gotJSON, '\n')
	if *updateGolden {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, gotJSON, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden (run with -update to create): %v", err)
	}
	if !bytes.Equal(gotJSON, want) {
		t.Errorf("message differs from %s (run with -update to accept):\n got: %s\nwant: %s", path, gotJSON, want)
	}
}

// TestGitHubOversizedPayloadsStayValid feeds the formatters inputs at the
// edge of what GitHub sends: long repository names, punctuation-heavy commit
// subjects that escaping doubles, and enormous author names. Each must still
// produce a message validateWebhookPayload accepts, never a 500.
func TestGitHubOversizedPayloadsStayValid(t *testing.T) {
	longName := strings.Repeat("r", 100)
	subject := strings.Repeat("[x]`*", 40) // 200 runes, every one escaped
	hugeAuthor := strings.Repeat("A", 5000)

	push := loadGitHubFixture(t, "push.with-new-branch.json", func(p map[string]any) {
		pushCommits(12)(p)
		for _, c := range p["commits"].([]any) {
			c := c.(map[string]any)
			c["message"] = subject
			c["url"] = "https://github.com/" + longName + "/" + longName + "/commit/" + c["id"].(string)
			c["author"] = map[string]any{"name": hugeAuthor}
		}
	})
	out := formatGitHubEvent("push", push, githubFormatOptions{})
	if !out.Post {
		t.Fatalf("push not posted: %s", out.Summary)
	}
	if err := validateWebhookPayload(&out.Message); err != nil {
		t.Fatalf("push: %v", err)
	}
	if d := out.Message.Embeds[0].Description; !strings.Contains(d, "more") {
		t.Errorf("push description lists every commit; want a trailing \"…and N more\":\n%s", d)
	}

	run := loadGitHubFixture(t, "workflow_run.completed.with-pull-requests.json", func(p map[string]any) {
		r := obj(p, "workflow_run")
		r["conclusion"], r["event"], r["name"] = "failure", strings.Repeat("e", 5000), strings.Repeat("n", 5000)
		obj(r, "head_commit")["author"] = map[string]any{"name": hugeAuthor}
	})
	out = formatGitHubEvent("workflow_run", run, githubFormatOptions{})
	if err := validateWebhookPayload(&out.Message); err != nil {
		t.Fatalf("workflow_run: %v", err)
	}
}

func TestExcerptMarkdown(t *testing.T) {
	const wj = "⁠"
	cases := []struct {
		name, in, want string
	}{
		{"plain", "plain words", "plain words"},
		{"headings", "# One\n## Two\n###### Six\n####### seven", "# One\n## Two\n###### Six\n\\#\\#\\#\\#\\#\\#\\# seven"},
		{"hash without space", "#123 is fixed", "\\#123 is fixed"},
		{"lists", "- a\n* b\n+ c\n1. d\n2) e", "- a\n* b\n+ c\n1. d\n2) e"},
		{"nested list", "- a\n  - b\n    - c", "- a\n  - b\n    - c"},
		{"task boxes", "- [ ] todo\n- [x] done\n- [X] Done", "- [ ] todo\n- [x] done\n- [X] Done"},
		{"quote", "> quoted *text*\n> > nested", "> quoted *text*\n> > nested"},
		{"heading in quote", "> ## Title", "> ## Title"},
		{"emphasis", "*bold* _em_ **strong** ~~gone~~", "*bold* _em_ **strong** ~~gone~~"},
		{"thematic break", "a\n\n---\n\nb", "a\n\n---\n\nb"},
		{"code span kept", "run `go test ./...` now", "run `go test ./...` now"},
		{"code span with link and mention", "`[x](https://e.com) @everyone <b>`", "`[x](https://e.com) @everyone <b>`"},
		{"double backtick span", "``a ` b``", "``a ` b``"},
		{"unmatched backtick", "it`s", "it\\`s"},
		{"fenced code kept", "```go\nfmt.Println(\"<@x>\")\n```\nafter [x](y)", "```go\nfmt.Println(\"<@x>\")\n```\nafter \\[x\\]\\(y\\)"},
		{"fence cut short is closed", "```\nopen code", "```\nopen code\n```"},
		{"fence info sanitised", "```js onload=alert(1)\nx\n```", "```js\nx\n```"},
		{"fence info dropped", "```<script>\nx\n```", "```\nx\n```"},
		{"tilde fence", "~~~\n[x](y)\n~~~", "~~~\n[x](y)\n~~~"},
		{"link", "[click](javascript:alert(1))", "\\[click\\]\\(javascript\\:alert\\(1\\)\\)"},
		{"image", "![pixel](https://t.example/p.gif)", "\\!\\[pixel\\]\\(https\\:\\/\\/t\\.example\\/p\\.gif\\)"},
		{"autolink", "<https://e.com>", "\\<https\\:\\/\\/e\\.com\\>"},
		{"bare url", "see https://e.com and www.e.com", "see https\\:\\/\\/e\\.com and www\\.e\\.com"},
		{"html", "<img src=x onerror=alert(1)>", "\\<img src\\=x onerror\\=alert\\(1\\)\\>"},
		{"entity", "&lt;b&gt; &#x40;", `\&lt\;b\&gt\; \&\#x40\;`},
		{"mention", "ping @everyone and <@01ABC>", "ping @" + wj + "everyone and \\<@" + wj + "01ABC\\>"},
		{"mention in heading", "# @here", "# @" + wj + "here"},
		{"reference link", "[a]: https://e.com", "\\[a\\]\\: https\\:\\/\\/e\\.com"},
		{"footnote", "[^1]", `\[\^1\]`},
		{"table pipes", "| a | b |", "\\| a \\| b \\|"},
		{"setext h1 neutral", "Title\n===", "Title\n\\=\\=\\="},
		{"indented code becomes text", "    not code [x](y)", "not code \\[x\\]\\(y\\)"},
		{"backslash", `a\[b`, `a\\\[b`},
		{"unicode", "naïve — ✓", "naïve — ✓"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := excerptMarkdown(tc.in); got != tc.want {
				t.Errorf("excerptMarkdown(%q)\n got %q\nwant %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestExcerptTruncatesBeforeEscaping(t *testing.T) {
	body := strings.Repeat("[x](y) ", 200)
	got := excerpt(body)
	if n := utf8.RuneCountInString(got); n > webhookMaxDescriptionLen {
		t.Fatalf("excerpt is %d runes, over %d", n, webhookMaxDescriptionLen)
	}
	if strings.Contains(got, "](") {
		t.Fatalf("excerpt kept a link: %q", got)
	}
}

func TestWebhookEmbedIconAndFooterValidation(t *testing.T) {
	valid := func(e webhookEmbed) error {
		return validateWebhookPayload(&webhookExecuteRequest{Embeds: []webhookEmbed{e}})
	}
	for icon := range webhookEmbedIcons {
		if err := valid(webhookEmbed{Title: "t", Icon: icon}); err != nil {
			t.Errorf("icon %q: %v", icon, err)
		}
	}
	for _, icon := range []string{"rocket", "COMMIT", "commit ", "https://e.com/i.png", "../x"} {
		if err := valid(webhookEmbed{Title: "t", Icon: icon}); err == nil {
			t.Errorf("icon %q accepted", icon)
		}
	}
	if err := valid(webhookEmbed{Title: "t", Footer: strings.Repeat("é", webhookMaxFooterLen)}); err != nil {
		t.Errorf("footer at the limit: %v", err)
	}
	if err := valid(webhookEmbed{Title: "t", Footer: strings.Repeat("é", webhookMaxFooterLen+1)}); err == nil {
		t.Error("footer over the limit accepted")
	}
	if err := valid(webhookEmbed{Title: "t", Footer: "a\x00b"}); err == nil {
		t.Error("footer with NUL accepted")
	}
}

// Every icon the GitHub formatter uses must be in the vocabulary the
// validator accepts; TestFormatGitHubEvent validates each golden message, and
// this checks the footer never carries a newline.
func TestGitHubFooterIsOneLine(t *testing.T) {
	p := &ghPayload{
		Action:     "opened",
		Repository: &ghRepository{Name: "r", FullName: "o/r\nspoof"},
		Issue:      &ghIssue{Number: 1, Title: "t"},
		Sender:     &ghUser{ID: 1, Login: "u"},
	}
	got := formatGitHubEvent("issues", p, githubFormatOptions{})
	if f := got.Message.Embeds[0].Footer; strings.ContainsAny(f, "\n\r") {
		t.Fatalf("footer %q has a line break", f)
	}
}
