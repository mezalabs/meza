#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
# Do not inherit test filters, integration build tags, or a toolchain download.
export GOENV=off GOFLAGS='' GOWORK=off GOTOOLCHAIN=local GOPROXY=off GOTELEMETRY=off
python3 -EsB security/test_completion.py -v
go test -mod=readonly -race -count=1 ./security ./internal/ratelimit
go vet ./security ./internal/ratelimit
go vet -tags integration ./security
go test -mod=readonly -tags integration -c -o /dev/null ./security
