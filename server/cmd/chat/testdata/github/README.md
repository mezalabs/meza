# GitHub webhook fixtures

The `*.json` payloads here are GitHub's sample webhook deliveries from
[octokit/webhooks](https://github.com/octokit/webhooks) (MIT), copied unchanged
from `payload-examples/api.github.com/` at commit
`aa80c24a3f55354465b8b1438d33dd5602956d0d`. The file name is
`<event>.<sample>.json`, so `pull_request.opened.json` is
`pull_request/opened.payload.json`.

The samples don't cover every state the formatter handles (a merged pull
request, a failed workflow run, a multi-commit push). `github_webhook_format_test.go`
derives those from a real sample with the smallest edit, in each case's
`mutate`, rather than keeping hand-written payloads here.

`golden/` holds the message each case produces. After changing the formatter,
review the diff and accept it with:

    go test ./cmd/chat -run TestFormatGitHubEvent -update
