#!/usr/bin/env bash
# conformance.sh — start server-node twice and run the conformance suite against both starts.
#
#   server-node/ci/conformance.sh [extra suite arguments]
#
# The first start is in test mode (ci/test-mode.json, control token test-control-token-0000000000001). The second
# start is without test mode, on its own store, with one probe person (ci/production.json, token
# probe-token-000000000001). Both listen on port 0; the script reads each URL from the server's first line.
# CONFORMANCE_DIR names the checkout whose `npm run conformance` runs (default: this repo).
# The suite runs with --without-capability shared-tasks: server-node does not serve shared tasks yet. It replays only
# the fixtures in ci/fixtures.txt and runs only the rule tests of the rule IDs in ci/rules.txt, the ones of the parts
# that have landed; each part adds its own. The start-up checks, the fence checks and the probes run as well.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SUITE="${CONFORMANCE_DIR:-$ROOT}"
WORK="$(mktemp -d)"
PIDS=()
cleanup() {
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT

launch() { # launch <name> <config>: start one server in the background; its PID goes on PIDS in this shell
  node "$ROOT/server-node/server.mjs" --config "$2" --store "$WORK/$1.db" > "$WORK/$1.out" 2> "$WORK/$1.err" &
  PIDS+=("$!")
}

url_of() { # url_of <name>: wait for the server's first line and print its URL
  for _ in $(seq 1 100); do
    if grep -q 'listening on' "$WORK/$1.out"; then
      sed -n 's/.*listening on \([^ ]*\).*/\1/p' "$WORK/$1.out" | head -n 1
      return 0
    fi
    sleep 0.1
  done
  echo "server-node ($1) did not start:" >&2
  cat "$WORK/$1.err" >&2
  return 1
}

launch test "$HERE/test-mode.json"
launch production "$HERE/production.json"
TEST_URL="$(url_of test)"
PRODUCTION_URL="$(url_of production)"
echo "test-mode start: $TEST_URL"
echo "production start: $PRODUCTION_URL"
FIXTURES=()
while read -r f; do
  case "$f" in "" | "#"*) ;; *) FIXTURES+=(--fixture "$f") ;; esac
done < "$HERE/fixtures.txt"
cd "$SUITE"
npm run conformance -- --base-url "$TEST_URL" --production-url "$PRODUCTION_URL" --without-capability shared-tasks \
  "${FIXTURES[@]}" --rules-file "$HERE/rules.txt" "$@"
