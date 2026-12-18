FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS builder

ARG SERVICE

RUN apk add --no-cache git

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .

RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /app ./cmd/${SERVICE}

FROM alpine:3.21

RUN apk add --no-cache ca-certificates tzdata
RUN addgroup -g 1000 meza && adduser -u 1000 -G meza -D meza

COPY --from=builder /app /usr/local/bin/app

USER meza
EXPOSE 8080

ENTRYPOINT ["app"]
