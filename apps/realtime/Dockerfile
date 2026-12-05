# Build context: repository root (the module imports packages/protocol/go via a replace).
FROM golang:1.26-alpine AS build
WORKDIR /repo
COPY packages/protocol/go packages/protocol/go
COPY apps/realtime/go.mod apps/realtime/go.sum apps/realtime/
WORKDIR /repo/apps/realtime
RUN go mod download
COPY apps/realtime .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/realtime ./cmd/realtime

FROM alpine:3.22
RUN adduser -D -u 10001 app
USER app
COPY --from=build /out/realtime /usr/local/bin/realtime
ENV PORT=8081
EXPOSE 8081
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8081/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/realtime"]
