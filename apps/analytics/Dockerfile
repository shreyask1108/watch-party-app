FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/analytics ./cmd/analytics

FROM alpine:3.22
RUN adduser -D -u 10001 app
USER app
COPY --from=build /out/analytics /usr/local/bin/analytics
ENV PORT=8082
EXPOSE 8082
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8082/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/analytics"]
