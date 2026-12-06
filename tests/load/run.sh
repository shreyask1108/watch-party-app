#!/usr/bin/env bash
# Load test (plan 010): seed through the party API, then run k6 on the
# compose network against realtime directly. Needs the local stack up:
#   docker compose -f infra/docker-compose.yml up --build --wait
# Seeding leaves ~10K accounts behind: use a throwaway stack.
#
#   tests/load/run.sh                      # 1000 parties × 10 = 10K sockets
#   PARTIES=50 SIZE=10 HOLD_S=60 tests/load/run.sh   # a quick smoke run
set -euo pipefail
cd "$(dirname "$0")"
PARTIES="${PARTIES:-1000}"
SIZE="${SIZE:-10}"
NETWORK="${NETWORK:-watch-party_default}"

# A party nobody enters ends ABANDONED 10 minutes after create (003 §3 step 9),
# so k6 starts straight after seeding.
node seed.mjs --parties "$PARTIES" --size "$SIZE"
docker run --rm -i --network "$NETWORK" \
  --ulimit nofile=65536:65536 \
  -v "$PWD:/load" -w /load \
  -e RAMP_S -e HOLD_S -e CMD_EVERY_MS -e CHAT_EVERY_MS -e SOCKETS_PER_VU \
  grafana/k6:latest run --quiet ws-fanout.js
