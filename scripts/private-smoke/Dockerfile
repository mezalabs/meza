ARG BASE
FROM ${BASE} AS build
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -mod=readonly -trimpath -o /smoke/ ./cmd/auth ./cmd/migrate ./cmd/control
FROM ${BASE}
COPY --from=build /smoke /smoke
USER 1000:1000
