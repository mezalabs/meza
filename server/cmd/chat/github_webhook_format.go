package main

import (
	"fmt"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"
)

// GitHub webhook formatting: pure functions that turn a GitHub delivery
// (X-GitHub-Event plus JSON payload) into the message a generic webhook would
// post. Nothing here touches the network or the database, so each event is
// covered by table tests over real GitHub sample payloads in
// testdata/github/.
//
// The output is stored unencrypted (webhook messages have KeyVersion 0), so it
// carries only what the alert needs. Issue, pull request, comment, review and
// release bodies are left out unless the webhook opts in to excerpts. No image
// URLs are set: GitHub-hosted avatars would make every reader's client fetch
// from GitHub. The author carries the sender's numeric user ID instead, and
// readers load the avatar through Meza's media service.

// Embed colors (GitHub's Primer palette).
const (
	ghColorGreen  uint32 = 0x1F883D // opened, approved
	ghColorPurple uint32 = 0x8250DF // merged, completed
	ghColorRed    uint32 = 0xCF222E // closed, failed, deleted, changes requested
	ghColorGray   uint32 = 0x6E7781 // draft, not planned, neutral
	ghColorBlue   uint32 = 0x0969DA // push, release, branch created
	ghColorYellow uint32 = 0xBF8700 // star
)

const (
	ghMaxPushCommits     = 10  // commits listed in a push message
	ghMaxCommitLineRunes = 100 // first line of a commit message
	ghMaxCommitAuthor    = 64  // commit author name or username
	ghPushMoreReserve    = 32  // room for a push's "…and N more" line
	ghMaxExcerptRunes    = 500 // issue/PR/comment/review/release body excerpt
)

// githubFormatOptions are the per-webhook settings that change formatting.
type githubFormatOptions struct {
	IncludeExcerpts bool
}

// githubFormatted is the outcome of formatting one delivery.
type githubFormatted struct {
	// Post is false when the delivery is acknowledged but produces no
	// message: ping, unsupported events and actions, and noise such as
	// successful CI runs.
	Post bool
	// Message is the generic webhook request to post when Post is true.
	Message webhookExecuteRequest
	// Summary is a one-line description for the delivery log. It names the
	// event and refs, never titles or bodies.
	Summary string
}

// ghPayload is the subset of GitHub's webhook payloads the formatter reads.
// Every event decodes into it; fields an event lacks stay zero.
type ghPayload struct {
	Action     string        `json:"action"`
	Sender     *ghUser       `json:"sender"`
	Repository *ghRepository `json:"repository"`
	// Organization is set on organization webhooks, which may carry no
	// repository (ping).
	Organization *ghUser `json:"organization"`

	// push; create and delete reuse Ref (as a short name) and RefType.
	Ref     string     `json:"ref"`
	RefType string     `json:"ref_type"`
	After   string     `json:"after"`
	Compare string     `json:"compare"`
	Deleted bool       `json:"deleted"`
	Forced  bool       `json:"forced"`
	Commits []ghCommit `json:"commits"`

	PullRequest *ghPullRequest `json:"pull_request"`
	Issue       *ghIssue       `json:"issue"`
	Comment     *ghComment     `json:"comment"`
	Review      *ghReview      `json:"review"`
	Release     *ghRelease     `json:"release"`
	WorkflowRun *ghWorkflowRun `json:"workflow_run"`
	// An object on workflow_run; workflow_dispatch sends a string here, but
	// the handler never decodes events missing from githubFormatters.
	Workflow   *ghWorkflow   `json:"workflow"`
	CheckSuite *ghCheckSuite `json:"check_suite"`
}

type ghUser struct {
	ID      uint64 `json:"id"`
	Login   string `json:"login"`
	HTMLURL string `json:"html_url"`
}

type ghRepository struct {
	Name            string `json:"name"`
	FullName        string `json:"full_name"`
	HTMLURL         string `json:"html_url"`
	StargazersCount int    `json:"stargazers_count"`
}

type ghCommit struct {
	ID      string         `json:"id"`
	Message string         `json:"message"`
	URL     string         `json:"url"`
	Author  ghCommitAuthor `json:"author"`
}

type ghCommitAuthor struct {
	Name     string `json:"name"`
	Username string `json:"username"`
}

type ghRef struct {
	Ref string `json:"ref"`
}

type ghPullRequest struct {
	Number       int     `json:"number"`
	Title        string  `json:"title"`
	HTMLURL      string  `json:"html_url"`
	Body         string  `json:"body"`
	Draft        bool    `json:"draft"`
	Merged       bool    `json:"merged"`
	MergedBy     *ghUser `json:"merged_by"`
	Head         ghRef   `json:"head"`
	Base         ghRef   `json:"base"`
	Additions    int     `json:"additions"`
	Deletions    int     `json:"deletions"`
	ChangedFiles int     `json:"changed_files"`
}

type ghIssue struct {
	Number      int    `json:"number"`
	Title       string `json:"title"`
	HTMLURL     string `json:"html_url"`
	Body        string `json:"body"`
	StateReason string `json:"state_reason"`
	// PullRequest is set when the "issue" is a pull request (issue_comment).
	PullRequest *struct{} `json:"pull_request"`
}

type ghComment struct {
	HTMLURL string `json:"html_url"`
	Body    string `json:"body"`
}

type ghReview struct {
	State   string `json:"state"`
	HTMLURL string `json:"html_url"`
	Body    string `json:"body"`
}

type ghRelease struct {
	TagName    string `json:"tag_name"`
	Name       string `json:"name"`
	HTMLURL    string `json:"html_url"`
	Body       string `json:"body"`
	Prerelease bool   `json:"prerelease"`
}

type ghWorkflowRun struct {
	Name       string    `json:"name"`
	Conclusion string    `json:"conclusion"`
	HTMLURL    string    `json:"html_url"`
	HeadBranch string    `json:"head_branch"`
	HeadSHA    string    `json:"head_sha"`
	Event      string    `json:"event"`
	RunAttempt int       `json:"run_attempt"`
	HeadCommit *ghCommit `json:"head_commit"`
}

type ghWorkflow struct {
	Name string `json:"name"`
}

type ghCheckSuite struct {
	Conclusion string    `json:"conclusion"`
	HeadBranch string    `json:"head_branch"`
	HeadSHA    string    `json:"head_sha"`
	App        *ghApp    `json:"app"`
	HeadCommit *ghCommit `json:"head_commit"`
}

type ghApp struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
}

// formatGitHubEvent turns one GitHub delivery into a message, or explains in
// Summary why it produces none.
func formatGitHubEvent(event string, p *ghPayload, opts githubFormatOptions) githubFormatted {
	if event == "ping" {
		// Name what connected, so settings can say which repository or
		// organization is sending.
		switch {
		case p.Repository != nil && p.Repository.FullName != "":
			return githubFormatted{Summary: "ping · ok · " + cleanText(p.Repository.FullName)}
		case p.Organization != nil && p.Organization.Login != "":
			return githubFormatted{Summary: "ping · ok · " + cleanText(p.Organization.Login)}
		}
		return githubFormatted{Summary: "ping · ok"}
	}
	if p.Repository == nil || p.Repository.FullName == "" {
		return ignored(event, p.Action, "no repository")
	}

	if f, ok := githubFormatters[event]; ok {
		return f(event, p, opts)
	}
	return ignored(event, p.Action, "")
}

// githubFormatters lists the events that can post. The handler ignores any
// other event before decoding it: payloads of events not listed here may give
// shared keys another JSON type (workflow_dispatch sends "workflow" as a
// string), which ghPayload would fail to decode.
var githubFormatters = map[string]func(event string, p *ghPayload, opts githubFormatOptions) githubFormatted{
	"push":                formatPush,
	"pull_request":        formatPullRequest,
	"issues":              formatIssues,
	"issue_comment":       formatIssueComment,
	"pull_request_review": formatPullRequestReview,
	"release":             formatRelease,
	"workflow_run":        formatWorkflowRun,
	"check_suite":         formatCheckSuite,
	"create":              formatRefChange,
	"delete":              formatRefChange,
	"star":                formatStar,
}

func ignored(event, action, why string) githubFormatted {
	s := eventName(event, action) + " · ignored"
	if why != "" {
		s += " (" + why + ")"
	}
	return githubFormatted{Summary: s}
}

func eventName(event, action string) string {
	if action == "" {
		return event
	}
	return event + "." + action
}

func posted(summary string, embed webhookEmbed) githubFormatted {
	clampEmbed(&embed)
	return githubFormatted{
		Post:    true,
		Summary: summary,
		Message: webhookExecuteRequest{Embeds: []webhookEmbed{embed}, source: "github"},
	}
}

func color(c uint32) *uint32 { return &c }

// clampEmbed fits every text field to the limits validateWebhookPayload
// enforces, so a payload with unusually long names or messages is shortened
// rather than rejected. Formatters keep within them for ordinary payloads;
// this is the backstop.
func clampEmbed(e *webhookEmbed) {
	e.Title = ellipsize(e.Title, webhookMaxTitleLen)
	e.Description = ellipsize(e.Description, webhookMaxDescriptionLen)
	e.Footer = ellipsize(e.Footer, webhookMaxFooterLen)
	if e.Author != nil {
		e.Author.Name = ellipsize(e.Author.Name, webhookMaxAuthorNameLen)
	}
	for i := range e.Fields {
		e.Fields[i].Name = ellipsize(e.Fields[i].Name, webhookMaxFieldNameLen)
		e.Fields[i].Value = ellipsize(e.Fields[i].Value, webhookMaxFieldValueLen)
	}
}

// newEmbed builds the embed shared by every event: title linking to url, an
// icon in the event's color, the sender as author, and the repository (and
// branch, when there is one) in the footer.
func newEmbed(repo *ghRepository, branch, title, link string, c uint32, icon string, sender *ghUser) webhookEmbed {
	footer := repo.FullName
	if footer == "" {
		footer = repo.Name
	}
	if branch != "" {
		footer += " · " + branch
	}
	e := webhookEmbed{
		Title:  ellipsize(cleanText(title), webhookMaxTitleLen),
		URL:    safeURL(link),
		Color:  color(c),
		Icon:   icon,
		Footer: ellipsize(singleLine(cleanText(footer)), webhookMaxFooterLen),
	}
	if sender != nil && sender.Login != "" {
		e.Author = &webhookEmbedAuthor{
			Name:         ellipsize(cleanText(sender.Login), webhookMaxAuthorNameLen),
			URL:          safeURL(sender.HTMLURL),
			GitHubUserID: sender.ID,
		}
	}
	return e
}

// --- push ---

func formatPush(_ string, p *ghPayload, _ githubFormatOptions) githubFormatted {
	if strings.HasPrefix(p.Ref, "refs/tags/") {
		return ignored("push", "", "tag; use the create or release event")
	}
	branch := strings.TrimPrefix(p.Ref, "refs/heads/")
	if p.Deleted {
		return ignored("push", "", "branch deleted; use the delete event")
	}
	if len(p.Commits) == 0 && !p.Forced {
		return ignored("push", "", "no new commits")
	}

	n := len(p.Commits)
	var title string
	switch {
	case p.Forced && n == 0:
		title = fmt.Sprintf("Force-pushed to %s", shortSHA(p.After))
	case p.Forced:
		title = fmt.Sprintf("Force-pushed %d %s", n, plural(n, "commit", "commits"))
	default:
		title = fmt.Sprintf("%d new %s", n, plural(n, "commit", "commits"))
	}

	e := newEmbed(p.Repository, branch, title, p.Compare, ghColorBlue, "commit", p.Sender)

	// List up to ghMaxPushCommits commits, stopping early if the next line
	// would leave no room for the "…and N more" line under the limit.
	lines := make([]string, 0, min(n, ghMaxPushCommits+1))
	used := 0
	for i, c := range p.Commits {
		line := commitLine(c)
		used += utf8.RuneCountInString(line) + 1
		if i == ghMaxPushCommits || used+ghPushMoreReserve > webhookMaxDescriptionLen {
			lines = append(lines, fmt.Sprintf("…and %d more", n-i))
			break
		}
		lines = append(lines, line)
	}
	e.Description = strings.Join(lines, "\n")

	summary := fmt.Sprintf("push · %s · %d %s", branch, n, plural(n, "commit", "commits"))
	if p.Forced {
		summary += " · forced"
	}
	return posted(summary, e)
}

// commitLine renders "[`abc1234`](url) First line — author".
func commitLine(c ghCommit) string {
	msg := ellipsize(firstLine(c.Message), ghMaxCommitLineRunes)
	line := mdLink("`"+shortSHA(c.ID)+"`", c.URL) + " " + md(msg)
	if who := commitAuthor(c); who != "" {
		line += " — " + md(who)
	}
	return line
}

func commitAuthor(c ghCommit) string {
	who := c.Author.Username
	if who == "" {
		who = c.Author.Name
	}
	return ellipsize(who, ghMaxCommitAuthor)
}

// --- pull_request ---

func formatPullRequest(_ string, p *ghPayload, opts githubFormatOptions) githubFormatted {
	pr := p.PullRequest
	if pr == nil {
		return ignored("pull_request", p.Action, "no pull request")
	}
	var verb, icon string
	var c uint32
	withBody := false
	switch p.Action {
	case "opened":
		verb, c, icon, withBody = "Pull request opened", ghColorGreen, "pull_request", true
		if pr.Draft {
			verb, c, icon = "Draft pull request opened", ghColorGray, "pull_request_draft"
		}
	case "ready_for_review":
		verb, c, icon, withBody = "Pull request ready for review", ghColorGreen, "pull_request", true
	case "reopened":
		verb, c, icon = "Pull request reopened", ghColorGreen, "pull_request"
	case "closed":
		verb, c, icon = "Pull request closed", ghColorRed, "pull_request_closed"
		if pr.Merged {
			verb, c, icon = "Pull request merged", ghColorPurple, "merged"
		}
	default:
		return ignored("pull_request", p.Action, "")
	}

	e := newEmbed(p.Repository, "", fmt.Sprintf("%s: #%d %s", verb, pr.Number, pr.Title), pr.HTMLURL, c, icon, p.Sender)

	branches := cleanText(pr.Head.Ref + " → " + pr.Base.Ref)
	if pr.Merged && pr.MergedBy != nil && pr.MergedBy.Login != "" {
		e.Description = "Merged by " + md(pr.MergedBy.Login)
	}
	if withBody && opts.IncludeExcerpts {
		e.Description = excerpt(pr.Body)
	}
	if pr.Head.Ref != "" && pr.Base.Ref != "" {
		e.Fields = append(e.Fields, webhookEmbedField{Name: "Branch", Value: ellipsize(branches, webhookMaxFieldValueLen), Inline: true})
	}
	if p.Action == "opened" || p.Action == "ready_for_review" {
		e.Fields = append(e.Fields, webhookEmbedField{
			Name:   "Changes",
			Value:  fmt.Sprintf("+%d −%d in %d %s", pr.Additions, pr.Deletions, pr.ChangedFiles, plural(pr.ChangedFiles, "file", "files")),
			Inline: true,
		})
	}

	action := p.Action
	if action == "closed" && pr.Merged {
		action = "merged"
	}
	return posted(fmt.Sprintf("pull_request.%s · #%d", action, pr.Number), e)
}

// --- issues ---

func formatIssues(_ string, p *ghPayload, opts githubFormatOptions) githubFormatted {
	is := p.Issue
	if is == nil {
		return ignored("issues", p.Action, "no issue")
	}
	var verb, icon string
	var c uint32
	withBody := false
	switch p.Action {
	case "opened":
		verb, c, icon, withBody = "Issue opened", ghColorGreen, "issue", true
	case "reopened":
		verb, c, icon = "Issue reopened", ghColorGreen, "issue"
	case "closed":
		verb, c, icon = "Issue closed", ghColorPurple, "issue_closed"
		if is.StateReason == "not_planned" {
			verb, c, icon = "Issue closed as not planned", ghColorGray, "issue_not_planned"
		}
	default:
		return ignored("issues", p.Action, "")
	}

	e := newEmbed(p.Repository, "", fmt.Sprintf("%s: #%d %s", verb, is.Number, is.Title), is.HTMLURL, c, icon, p.Sender)
	if withBody && opts.IncludeExcerpts {
		e.Description = excerpt(is.Body)
	}
	return posted(fmt.Sprintf("issues.%s · #%d", p.Action, is.Number), e)
}

// --- issue_comment ---

func formatIssueComment(_ string, p *ghPayload, opts githubFormatOptions) githubFormatted {
	if p.Action != "created" {
		return ignored("issue_comment", p.Action, "")
	}
	if p.Issue == nil || p.Comment == nil {
		return ignored("issue_comment", p.Action, "no issue or comment")
	}
	kind := "issue"
	if p.Issue.PullRequest != nil {
		kind = "pull request"
	}
	e := newEmbed(p.Repository, "",
		fmt.Sprintf("New comment on %s #%d: %s", kind, p.Issue.Number, p.Issue.Title),
		p.Comment.HTMLURL, ghColorGray, "comment", p.Sender)
	if opts.IncludeExcerpts {
		e.Description = excerpt(p.Comment.Body)
	}
	return posted(fmt.Sprintf("issue_comment.created · #%d", p.Issue.Number), e)
}

// --- pull_request_review ---

func formatPullRequestReview(_ string, p *ghPayload, opts githubFormatOptions) githubFormatted {
	if p.Action != "submitted" {
		return ignored("pull_request_review", p.Action, "")
	}
	rv, pr := p.Review, p.PullRequest
	if rv == nil || pr == nil {
		return ignored("pull_request_review", p.Action, "no review or pull request")
	}
	var title, icon string
	var c uint32
	switch strings.ToLower(rv.State) {
	case "approved":
		title, c, icon = fmt.Sprintf("Pull request approved: #%d %s", pr.Number, pr.Title), ghColorGreen, "approved"
	case "changes_requested":
		title, c, icon = fmt.Sprintf("Changes requested: #%d %s", pr.Number, pr.Title), ghColorRed, "changes_requested"
	case "commented":
		// GitHub also sends a "commented" review for every batch of inline
		// comments; only a review with a summary is worth a message.
		if strings.TrimSpace(rv.Body) == "" {
			return ignored("pull_request_review", p.Action, "comment-only review")
		}
		title, c, icon = fmt.Sprintf("Review on #%d %s", pr.Number, pr.Title), ghColorGray, "review"
	default:
		return ignored("pull_request_review", p.Action, "state "+rv.State)
	}
	e := newEmbed(p.Repository, "", title, rv.HTMLURL, c, icon, p.Sender)
	if opts.IncludeExcerpts {
		e.Description = excerpt(rv.Body)
	}
	return posted(fmt.Sprintf("pull_request_review.%s · #%d", strings.ToLower(rv.State), pr.Number), e)
}

// --- release ---

func formatRelease(_ string, p *ghPayload, opts githubFormatOptions) githubFormatted {
	// "published" is the one action every public release goes through;
	// created/released/prereleased would duplicate it.
	if p.Action != "published" {
		return ignored("release", p.Action, "")
	}
	r := p.Release
	if r == nil {
		return ignored("release", p.Action, "no release")
	}
	name := r.Name
	if strings.TrimSpace(name) == "" {
		name = r.TagName
	}
	verb := "New release published"
	if r.Prerelease {
		verb = "New pre-release published"
	}
	e := newEmbed(p.Repository, "", verb+": "+name, r.HTMLURL, ghColorBlue, "release", p.Sender)
	if opts.IncludeExcerpts {
		e.Description = excerpt(r.Body)
	}
	return posted("release.published · "+cleanText(r.TagName), e)
}

// --- CI: workflow_run and check_suite ---

// ciFailure maps a failing conclusion to the word used in the title. Success,
// skipped, neutral and cancelled runs produce no message.
func ciFailure(conclusion string) (string, bool) {
	switch conclusion {
	case "failure":
		return "failed", true
	case "timed_out":
		return "timed out", true
	case "startup_failure":
		return "failed to start", true
	case "action_required":
		return "needs approval", true
	}
	return "", false
}

func formatWorkflowRun(_ string, p *ghPayload, _ githubFormatOptions) githubFormatted {
	run := p.WorkflowRun
	if p.Action != "completed" || run == nil {
		return ignored("workflow_run", p.Action, "")
	}
	what, failed := ciFailure(run.Conclusion)
	if !failed {
		return ignored("workflow_run", p.Action, run.Conclusion)
	}
	name := run.Name
	if name == "" && p.Workflow != nil {
		name = p.Workflow.Name
	}
	if name == "" {
		name = "Workflow"
	}

	e := newEmbed(p.Repository, run.HeadBranch,
		fmt.Sprintf("%s %s on %s", quoteName(name), what, run.HeadBranch),
		run.HTMLURL, ghColorRed, "failure", p.Sender)
	e.Description = headCommitLine(p.Repository, run.HeadCommit, run.HeadSHA)
	if run.Event != "" {
		e.Fields = append(e.Fields, webhookEmbedField{Name: "Event", Value: cleanText(run.Event), Inline: true})
	}
	if run.RunAttempt > 1 {
		e.Fields = append(e.Fields, webhookEmbedField{Name: "Attempt", Value: fmt.Sprint(run.RunAttempt), Inline: true})
	}
	return posted(fmt.Sprintf("workflow_run.completed · %s · %s", cleanText(run.HeadBranch), run.Conclusion), e)
}

func formatCheckSuite(_ string, p *ghPayload, _ githubFormatOptions) githubFormatted {
	cs := p.CheckSuite
	if p.Action != "completed" || cs == nil {
		return ignored("check_suite", p.Action, "")
	}
	// GitHub Actions reports through workflow_run as well, with the
	// workflow's name and link; posting both would duplicate every failure.
	if cs.App != nil && cs.App.Slug == "github-actions" {
		return ignored("check_suite", p.Action, "GitHub Actions; use workflow_run")
	}
	what, failed := ciFailure(cs.Conclusion)
	if !failed {
		return ignored("check_suite", p.Action, cs.Conclusion)
	}
	app := "Checks"
	if cs.App != nil && cs.App.Name != "" {
		app = cs.App.Name
	}
	link := ""
	if p.Repository.HTMLURL != "" && cs.HeadSHA != "" {
		link = p.Repository.HTMLURL + "/commit/" + url.PathEscape(cs.HeadSHA) + "/checks"
	}
	e := newEmbed(p.Repository, cs.HeadBranch,
		fmt.Sprintf("%s %s on %s", app, what, cs.HeadBranch),
		link, ghColorRed, "failure", p.Sender)
	e.Description = headCommitLine(p.Repository, cs.HeadCommit, cs.HeadSHA)
	return posted(fmt.Sprintf("check_suite.completed · %s · %s", cleanText(cs.HeadBranch), cs.Conclusion), e)
}

// headCommitLine renders the commit a CI run was for. Workflow and check
// suite payloads carry no commit URL, so it is built from the repository's.
func headCommitLine(repo *ghRepository, c *ghCommit, sha string) string {
	if c == nil {
		if sha == "" {
			return ""
		}
		c = &ghCommit{ID: sha}
	}
	if c.URL == "" && repo.HTMLURL != "" && c.ID != "" {
		c.URL = repo.HTMLURL + "/commit/" + url.PathEscape(c.ID)
	}
	return commitLine(*c)
}

// --- create / delete ---

func formatRefChange(event string, p *ghPayload, _ githubFormatOptions) githubFormatted {
	kind := p.RefType // "branch" or "tag"
	if kind != "branch" && kind != "tag" {
		return ignored(event, "", "ref type "+kind)
	}
	summary := fmt.Sprintf("%s · %s %s", event, kind, cleanText(p.Ref))
	if event == "create" {
		e := newEmbed(p.Repository, "", fmt.Sprintf("New %s created: %s", kind, p.Ref),
			treeURL(p.Repository.HTMLURL, p.Ref), ghColorBlue, kind, p.Sender)
		return posted(summary, e)
	}
	title := strings.ToUpper(kind[:1]) + kind[1:] + " deleted: " + p.Ref
	return posted(summary, newEmbed(p.Repository, "", title, "", ghColorRed, "deleted", p.Sender))
}

func treeURL(repoURL, ref string) string {
	if repoURL == "" || ref == "" {
		return ""
	}
	segs := strings.Split(ref, "/")
	for i, s := range segs {
		segs[i] = url.PathEscape(s)
	}
	return repoURL + "/tree/" + strings.Join(segs, "/")
}

// --- star ---

func formatStar(_ string, p *ghPayload, _ githubFormatOptions) githubFormatted {
	if p.Action != "created" {
		return ignored("star", p.Action, "")
	}
	n := p.Repository.StargazersCount
	e := newEmbed(p.Repository, "",
		fmt.Sprintf("New star (%d %s)", n, plural(n, "star", "stars")),
		p.Repository.HTMLURL, ghColorYellow, "star", p.Sender)
	return posted("star.created", e)
}

// --- text helpers ---

// cleanText drops NUL and other control characters except newline and tab,
// which the generic validator and the client's plain-text rendering expect.
func cleanText(s string) string {
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "�")
	}
	return strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
}

// md makes GitHub text safe to embed in a markdown description: it escapes
// ASCII punctuation so the text renders literally (no links, headings,
// emphasis or HTML), and breaks "@" with a word joiner (U+2060) so the client's
// mention parser, which runs on the parsed text, never sees "<@id>" or
// "@everyone".
func md(s string) string {
	s = cleanText(s)
	var b strings.Builder
	b.Grow(len(s) + len(s)/8)
	for _, r := range s {
		switch {
		case r == '@':
			b.WriteString("@\u2060") // U+2060 WORD JOINER
		case r < utf8.RuneSelf && (unicode.IsPunct(r) || unicode.IsSymbol(r)):
			b.WriteByte('\\')
			b.WriteRune(r)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// mdLink renders a markdown link when u is a safe https URL, and the bare
// text otherwise. text must already be markdown.
func mdLink(text, u string) string {
	if safe := safeURL(u); safe != "" && !strings.ContainsAny(safe, "()<> \t\n") {
		return "[" + text + "](" + safe + ")"
	}
	return text
}

// safeURL returns u when it passes the generic webhook URL rules (https,
// host, no userinfo, at most 2048 bytes), and "" otherwise, so a GitHub
// Enterprise instance on plain http loses its links rather than its message.
func safeURL(u string) string {
	if u == "" || len(u) > 2048 || strings.ContainsRune(u, 0) {
		return ""
	}
	if validateExternalURL(u) != nil {
		return ""
	}
	return u
}

// excerpt renders the first ghMaxExcerptRunes of a body as Markdown that keeps
// its shape (see excerptMarkdown). It truncates before escaping, so a cut
// never splits an escape; escaping at most doubles the length, well under
// webhookMaxDescriptionLen.
func excerpt(body string) string {
	body = strings.TrimSpace(strings.ReplaceAll(body, "\r\n", "\n"))
	if body == "" {
		return ""
	}
	return excerptMarkdown(cleanText(ellipsize(body, ghMaxExcerptRunes)))
}

// excerptMarkdown keeps the block structure of a GitHub body (headings,
// lists, task boxes, quotes, thematic breaks and fenced code) and its
// emphasis and code spans, and neutralises everything that could reach out
// of the message: links, autolinks, images, raw HTML, entities and mentions.
// Code is copied as is: markdown makes no links, HTML or mentions there.
func excerptMarkdown(s string) string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines)+1)
	fence := "" // the open fence's marker, while inside fenced code
	for _, line := range lines {
		if fence != "" {
			out = append(out, line)
			if closesFence(line, fence) {
				fence = ""
			}
			continue
		}
		if marker, info, ok := opensFence(line); ok {
			fence = marker
			out = append(out, marker+info)
			continue
		}
		if isThematicBreak(line) {
			out = append(out, strings.TrimSpace(line))
			continue
		}
		prefix, rest := blockPrefix(line)
		out = append(out, prefix+inlineMarkdown(rest))
	}
	if fence != "" {
		out = append(out, fence) // the cut fell inside a code block
	}
	return strings.Join(out, "\n")
}

// opensFence reports a fence opening of three or more backticks or tildes,
// indented at most three spaces. The info string is kept only as a plain
// language name.
func opensFence(line string) (marker, info string, ok bool) {
	t := strings.TrimLeft(line, " ")
	if len(line)-len(t) > 3 || len(t) < 3 || (t[0] != '`' && t[0] != '~') {
		return "", "", false
	}
	n := 0
	for n < len(t) && t[n] == t[0] {
		n++
	}
	if n < 3 {
		return "", "", false
	}
	rest := strings.TrimSpace(t[n:])
	if t[0] == '`' && strings.Contains(rest, "`") {
		return "", "", false // an inline code span, not a fence
	}
	lang, _, _ := strings.Cut(rest, " ")
	for _, r := range lang {
		if !(r < utf8.RuneSelf && (unicode.IsLetter(r) || unicode.IsDigit(r) || r == '-' || r == '+' || r == '_' || r == '#')) {
			lang = ""
			break
		}
	}
	return t[:n], lang, true
}

func closesFence(line, marker string) bool {
	t := strings.TrimSpace(line)
	if len(line)-len(strings.TrimLeft(line, " ")) > 3 || len(t) < len(marker) {
		return false
	}
	for i := 0; i < len(t); i++ {
		if t[i] != marker[0] {
			return false
		}
	}
	return true
}

// isThematicBreak matches "---", "***", "___" (three or more, spaces allowed).
func isThematicBreak(line string) bool {
	t := strings.TrimSpace(line)
	if t == "" || (t[0] != '-' && t[0] != '*' && t[0] != '_') {
		return false
	}
	n := 0
	for i := 0; i < len(t); i++ {
		switch t[i] {
		case t[0]:
			n++
		case ' ', '\t':
		default:
			return false
		}
	}
	return n >= 3
}

// blockPrefix splits a line into its block markers, kept as markdown
// (indentation, "> " quotes, list bullets and numbers, task boxes, "#"
// headings), and the inline text after them.
func blockPrefix(line string) (prefix, rest string) {
	i := 0
	for i < len(line) && (line[i] == ' ' || line[i] == '\t') {
		i++
	}
	indent := line[:i]
	for {
		if i < len(line) && line[i] == '>' {
			i++
			if i < len(line) && line[i] == ' ' {
				i++
			}
			continue
		}
		if j := listMarkerEnd(line, i); j > 0 {
			i = j
			if k := taskBoxEnd(line, i); k > 0 {
				i = k
			}
			continue
		}
		if j := headingEnd(line, i); j > 0 {
			i = j
		}
		break
	}
	markers := line[len(indent):i]
	// Four columns of indentation before plain text make an indented code
	// block, which would show the escapes; keep it only before markers
	// (nested lists).
	if markers == "" && len(strings.ReplaceAll(indent, "\t", "    ")) >= 4 {
		indent = ""
	}
	return indent + markers, line[i:]
}

// listMarkerEnd returns the index after a list marker ("- ", "* ", "+ ",
// "1. ", "1) ") at i, or 0.
func listMarkerEnd(line string, i int) int {
	if i >= len(line) {
		return 0
	}
	j := i
	switch c := line[i]; {
	case c == '-' || c == '*' || c == '+':
		j++
	case c >= '0' && c <= '9':
		for j < len(line) && j-i < 9 && line[j] >= '0' && line[j] <= '9' {
			j++
		}
		if j >= len(line) || (line[j] != '.' && line[j] != ')') {
			return 0
		}
		j++
	default:
		return 0
	}
	if j < len(line) && (line[j] == ' ' || line[j] == '\t') {
		return j + 1
	}
	return 0
}

// taskBoxEnd returns the index after a task box ("[ ] ", "[x] ") at i, or 0.
func taskBoxEnd(line string, i int) int {
	if i+4 <= len(line) && line[i] == '[' && strings.ContainsRune(" xX", rune(line[i+1])) && line[i+2] == ']' && line[i+3] == ' ' {
		return i + 4
	}
	return 0
}

// headingEnd returns the index after an ATX heading marker ("# " to
// "###### ") at i, or 0.
func headingEnd(line string, i int) int {
	j := i
	for j < len(line) && line[j] == '#' {
		j++
	}
	if n := j - i; n == 0 || n > 6 {
		return 0
	}
	if j == len(line) {
		return j
	}
	if line[j] == ' ' || line[j] == '\t' {
		return j + 1
	}
	return 0
}

// inlineMarkdown escapes inline text so it renders literally, except for
// emphasis (* _ ~) and code spans, which are copied as is. "@" is broken
// with a word joiner (U+2060) so the client's mention parser never sees a
// mention.
func inlineMarkdown(s string) string {
	var b strings.Builder
	b.Grow(len(s) + len(s)/4)
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case c == '`':
			n := runLength(s, i)
			if end := closingTicks(s, i+n, n); end >= 0 {
				b.WriteString(s[i : end+n])
				i = end + n
				continue
			}
			for range n {
				b.WriteString("\\`")
			}
			i += n
		case c == '@':
			b.WriteString("@\u2060") // U+2060 WORD JOINER
			i++
		case c == '*' || c == '_' || c == '~':
			b.WriteByte(c)
			i++
		case c < utf8.RuneSelf && (unicode.IsPunct(rune(c)) || unicode.IsSymbol(rune(c))):
			b.WriteByte('\\')
			b.WriteByte(c)
			i++
		default:
			_, size := utf8.DecodeRuneInString(s[i:])
			b.WriteString(s[i : i+size])
			i += size
		}
	}
	return b.String()
}

func runLength(s string, i int) int {
	n := 0
	for i+n < len(s) && s[i+n] == s[i] {
		n++
	}
	return n
}

// closingTicks finds the next run of exactly n backticks from i, or -1.
func closingTicks(s string, i, n int) int {
	for i < len(s) {
		if s[i] != '`' {
			i++
			continue
		}
		m := runLength(s, i)
		if m == n {
			return i
		}
		i += m
	}
	return -1
}

// singleLine joins lines with spaces, for one-line plain text.
func singleLine(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexAny(s, "\r\n"); i >= 0 {
		return strings.TrimSpace(s[:i])
	}
	return s
}

// ellipsize cuts s to at most n runes, ending in "…" when cut.
func ellipsize(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return strings.TrimRightFunc(truncateRunes(s, n-1), unicode.IsSpace) + "…"
}

func shortSHA(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}

func quoteName(s string) string { return "“" + s + "”" }

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}
