#!/usr/bin/env bash
#
# Idempotently merge vibescroll's hook definitions into ~/.claude/settings.json.
#
# - Backs up the existing settings to settings.json.bak before touching it.
# - Preserves all unrelated user settings and any hooks the user already has.
# - Idempotent: running it twice produces the same file (no duplicate hooks).
#   We identify our own hook entries by the daemon URL they POST to and strip
#   any previous vibescroll entries before re-adding, so re-running is a no-op.
# - Requires jq. If jq is missing, prints install instructions and exits nonzero.
#
# macOS / Linux only. Windows users: see README for manual steps.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SNIPPET="${SCRIPT_DIR}/settings-snippet.json"

# Allow override for testing; defaults to the real Claude Code settings path.
SETTINGS="${VIBESCROLL_SETTINGS:-$HOME/.claude/settings.json}"

# Marker that uniquely identifies a vibescroll hook command.
MARKER="127.0.0.1:8377/hook"

if ! command -v jq > /dev/null 2>&1; then
  echo "Error: 'jq' is required but not installed." >&2
  echo >&2
  echo "Install it with one of:" >&2
  echo "  macOS:         brew install jq" >&2
  echo "  Debian/Ubuntu: sudo apt-get install jq" >&2
  echo "  Fedora:        sudo dnf install jq" >&2
  echo "  Arch:          sudo pacman -S jq" >&2
  echo >&2
  echo "Then re-run: $0" >&2
  exit 1
fi

if [ ! -f "$SNIPPET" ]; then
  echo "Error: snippet not found at $SNIPPET" >&2
  exit 1
fi

mkdir -p "$(dirname "$SETTINGS")"

# Start from existing settings, or an empty object if none exist yet.
if [ -f "$SETTINGS" ]; then
  # Validate existing JSON up front so we never back up / overwrite garbage.
  if ! jq empty "$SETTINGS" > /dev/null 2>&1; then
    echo "Error: $SETTINGS is not valid JSON. Fix or remove it, then re-run." >&2
    exit 1
  fi
  cp "$SETTINGS" "${SETTINGS}.bak"
  echo "Backed up existing settings → ${SETTINGS}.bak"
  CURRENT="$SETTINGS"
else
  echo "No existing settings; creating a new $SETTINGS"
  CURRENT="/dev/stdin"
fi

# Merge:
#  - strip_vibescroll drops any hook group whose commands POST to our daemon,
#    so a prior install is removed before we re-add (idempotency).
#  - For each event in the snippet, keep the user's other groups and append ours.
#  - .hooks (and per-event arrays) default to sane empties so this works on a
#    fresh/partial settings file too.
JQ_PROGRAM='
def strip_vibescroll(groups):
  (groups // [])
  | map(select(
      ((.hooks // []) | any((.command // "") | contains($marker))) | not
    ));

.hooks = (.hooks // {})
| reduce ($snippet.hooks | keys[]) as $ev (.;
    .hooks[$ev] = (strip_vibescroll(.hooks[$ev]) + $snippet.hooks[$ev])
  )
'

MERGED="$(
  if [ "$CURRENT" = "/dev/stdin" ]; then echo '{}'; else cat "$SETTINGS"; fi \
  | jq --arg marker "$MARKER" \
       --argjson snippet "$(cat "$SNIPPET")" "$JQ_PROGRAM"
)"

# Write atomically via a temp file so a crash can't leave settings truncated.
TMP="$(mktemp "${SETTINGS}.XXXXXX")"
printf '%s\n' "$MERGED" > "$TMP"
mv "$TMP" "$SETTINGS"

echo "vibescroll hooks installed into $SETTINGS"
echo "Events registered: UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionEnd"
