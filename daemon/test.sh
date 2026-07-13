#!/usr/bin/env bash
#
# vibescroll daemon end-to-end test.
#
# Spins up an isolated daemon instance with a short grace window and a short
# session TTL (via env vars) so the whole state machine — including TTL
# expiry — can be exercised in seconds instead of minutes. Then walks the
# daemon through every transition and asserts the reported state.
#
# Usage:  ./test.sh
# Node must be on PATH (override with NODE=/path/to/node ./test.sh).

set -u

NODE="${NODE:-node}"
PORT="${TEST_PORT:-18377}"          # isolated port so we don't fight a real daemon
GRACE_MS=2000                        # 2s grace window
SESSION_TTL_MS=3000                  # 3s TTL so stale expiry is testable fast
BASE="http://127.0.0.1:${PORT}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVER="${SCRIPT_DIR}/server.js"

pass=0
fail=0

green() { printf '\033[32m%s\033[0m\n' "$1"; }
red()   { printf '\033[31m%s\033[0m\n' "$1"; }

# --- start an isolated daemon -------------------------------------------------
PORT="$PORT" GRACE_MS="$GRACE_MS" SESSION_TTL_MS="$SESSION_TTL_MS" \
  "$NODE" "$SERVER" > /dev/null 2>&1 &
DAEMON_PID=$!

cleanup() { kill "$DAEMON_PID" 2>/dev/null; }
trap cleanup EXIT

# Wait for the daemon to accept connections (max ~3s).
for _ in $(seq 1 30); do
  if curl -s -m 1 "${BASE}/status" > /dev/null 2>&1; then break; fi
  sleep 0.1
done

# --- helpers ------------------------------------------------------------------
post_hook() { # event session
  curl -s -m 2 -X POST "${BASE}/hook" \
    -H 'Content-Type: application/json' \
    -d "{\"hook_event_name\":\"$1\",\"session_id\":\"$2\"}"
}

status() { curl -s -m 2 "${BASE}/status"; }

# Extract "state" value from a status JSON blob (no jq dependency).
state_of() { echo "$1" | grep -o '"state":"[a-z]*"' | cut -d'"' -f4; }

# Extract graceUntil (number or null).
grace_of() { echo "$1" | grep -o '"graceUntil":[0-9null]*' | cut -d':' -f2; }

check() { # description expected actual
  if [ "$2" = "$3" ]; then
    green "  PASS: $1 (got '$3')"
    pass=$((pass + 1))
  else
    red "  FAIL: $1 (expected '$2', got '$3')"
    fail=$((fail + 1))
  fi
}

# --- 1. fresh start is idle ---------------------------------------------------
echo "1. fresh start"
s="$(status)"
check "state is idle on start" "idle" "$(state_of "$s")"
check "graceUntil is null on start" "null" "$(grace_of "$s")"

# --- 2. UserPromptSubmit → working -------------------------------------------
echo "2. UserPromptSubmit → working"
post_hook UserPromptSubmit s1 > /dev/null
s="$(status)"
check "state is working" "working" "$(state_of "$s")"
check "graceUntil null while working" "null" "$(grace_of "$s")"

# --- 3. Stop → grace with a valid future graceUntil ---------------------------
echo "3. Stop → grace"
post_hook Stop s1 > /dev/null
s="$(status)"
check "state is grace" "grace" "$(state_of "$s")"
gu="$(grace_of "$s")"
now="$(echo "$s" | grep -o '"now":[0-9]*' | cut -d':' -f2)"
if [ -n "$gu" ] && [ "$gu" != "null" ] && [ "$gu" -gt "$now" ]; then
  green "  PASS: graceUntil ($gu) is in the future relative to now ($now)"
  pass=$((pass + 1))
else
  red "  FAIL: graceUntil ($gu) should be > now ($now)"
  fail=$((fail + 1))
fi

# --- 4. after grace expires → idle -------------------------------------------
echo "4. wait out grace → idle"
sleep 2.5
s="$(status)"
check "state is idle after grace" "idle" "$(state_of "$s")"
check "graceUntil null after grace" "null" "$(grace_of "$s")"

# --- 5. UserPromptSubmit mid-grace cancels grace → working --------------------
echo "5. new work mid-grace → working"
post_hook UserPromptSubmit s2 > /dev/null
post_hook Stop s2 > /dev/null            # open a grace window
s="$(status)"
check "grace window opened" "grace" "$(state_of "$s")"
post_hook UserPromptSubmit s3 > /dev/null # new work during grace
s="$(status)"
check "state back to working" "working" "$(state_of "$s")"
check "graceUntil cleared" "null" "$(grace_of "$s")"

# --- 6. stale session past TTL → idle ----------------------------------------
echo "6. stale session past TTL → idle"
# s3 is working; send no further heartbeats and wait past SESSION_TTL_MS.
sleep 3.5
s="$(status)"
check "stale session expired → idle" "idle" "$(state_of "$s")"

# --- 6b. permission prompt → permission state → resolves to working ----------
echo "6b. PermissionRequest → permission; PostToolUse → working"
post_hook UserPromptSubmit s4 > /dev/null
check "working before permission" "working" "$(state_of "$(status)")"
post_hook PermissionRequest s4 > /dev/null
s="$(status)"
check "permission while awaiting approval" "permission" "$(state_of "$s")"
pu="$(echo "$s" | grep -o '"permissionUntil":[0-9]*' | cut -d':' -f2)"
pnow="$(echo "$s" | grep -o '"now":[0-9]*' | cut -d':' -f2)"
if [ -n "$pu" ] && [ "$pu" -gt "$pnow" ]; then
  green "  PASS: permissionUntil ($pu) is in the future relative to now ($pnow)"
  pass=$((pass + 1))
else
  red "  FAIL: permissionUntil ($pu) should be > now ($pnow)"
  fail=$((fail + 1))
fi
post_hook PostToolUse s4 > /dev/null         # tool ran → permission resolved
check "back to working after tool runs" "working" "$(state_of "$(status)")"
post_hook Stop s4 > /dev/null                # cleanup: send s4 idle
sleep 2.5                                     # let its grace expire
check "idle after cleanup" "idle" "$(state_of "$(status)")"

# --- 7. CORS + OPTIONS preflight ---------------------------------------------
echo "7. CORS headers and OPTIONS preflight"
hdrs="$(curl -s -m 2 -D - -o /dev/null "${BASE}/status")"
if echo "$hdrs" | grep -qi 'access-control-allow-origin: \*'; then
  green "  PASS: /status includes Access-Control-Allow-Origin: *"
  pass=$((pass + 1))
else
  red "  FAIL: /status missing CORS header"
  fail=$((fail + 1))
fi
opt_code="$(curl -s -m 2 -o /dev/null -w '%{http_code}' -X OPTIONS "${BASE}/hook")"
check "OPTIONS preflight returns 204" "204" "$opt_code"

# --- 8. malformed body → 400, daemon survives --------------------------------
echo "8. malformed POST body → 400, no crash"
bad_code="$(curl -s -m 2 -o /dev/null -w '%{http_code}' -X POST "${BASE}/hook" \
  -H 'Content-Type: application/json' -d 'not json{{{')"
check "malformed body returns 400" "400" "$bad_code"
# Daemon must still be alive and answering.
s="$(status)"
check "daemon still responds after bad input" "idle" "$(state_of "$s")"

# --- 9. unknown event → 200, ignored -----------------------------------------
echo "9. unknown event ignored"
unk_code="$(curl -s -m 2 -o /dev/null -w '%{http_code}' -X POST "${BASE}/hook" \
  -H 'Content-Type: application/json' \
  -d '{"hook_event_name":"SomethingNew","session_id":"sx"}')"
check "unknown event returns 200" "200" "$unk_code"
s="$(status)"
check "unknown event did not unlock" "idle" "$(state_of "$s")"

# --- summary ------------------------------------------------------------------
echo
echo "-----------------------------------------"
echo "PASS: $pass   FAIL: $fail"
if [ "$fail" -eq 0 ]; then
  green "ALL TESTS PASSED"
  exit 0
else
  red "SOME TESTS FAILED"
  exit 1
fi
