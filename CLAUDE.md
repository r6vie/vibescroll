# CLAUDE.md — vibescroll

## Goal statement

**vibescroll**: you vibe-code, you scroll. Build a local productivity system that blocks desktop Instagram unless Claude Code is actively working. When any Claude Code session on this machine is mid-turn (thinking, calling tools, generating), instagram.com is scrollable. The moment no session is working, a full-page Claude-orange overlay takes over Instagram and tells the user to get back to work. The system is a friction device, not a prison — it must be reliable and pleasant, not unbeatable.

Three components, one repo:

1. **State daemon** — a tiny local HTTP server that knows whether Claude Code is working.
2. **Claude Code hooks** — lifecycle hooks that report working/idle state to the daemon.
3. **Chrome extension (MV3)** — a content script on instagram.com that polls the daemon and shows/hides the blocking overlay.

## Core principle: fail closed

The overlay only lifts on a positive, fresh "working" signal. Daemon unreachable, fetch error, malformed JSON, stale state — all of these mean BLOCKED. Never write logic that unlocks on ambiguity.

## Repo structure

```
vibescroll/
├── CLAUDE.md
├── README.md
├── daemon/
│   ├── server.js          # Node, zero runtime deps (use node:http)
│   └── test.sh            # curl-based manual test script
├── hooks/
│   ├── settings-snippet.json
│   └── install.sh         # idempotent merge into ~/.claude/settings.json
└── extension/
    ├── manifest.json
    ├── content.js
    └── overlay.css
```

## Component 1: State daemon (`daemon/server.js`)

Node.js, standard library only (`node:http`). No Express, no npm install.

- Listens on `127.0.0.1:8377`. Localhost only — never bind 0.0.0.0.
- In-memory state: `{ sessions: Map<session_id, lastEventTimestamp>, ... }`. No persistence needed; restart = everything idle = blocked, which is fine (fail closed).

### State machine

- `UserPromptSubmit` event for a session_id → that session is **working**.
- `PreToolUse` / `PostToolUse` events → refresh that session's timestamp (heartbeat).
- `Stop` or `SessionEnd` event → that session is **idle** (remove from map).
- Global `working = true` iff at least one session is working AND its last event is fresher than `SESSION_TTL_MS` (default 10 minutes). The TTL is a safety net: a session that crashes without firing `Stop` would otherwise report "working" forever and leave Instagram permanently unlocked. Stale sessions expire; the system falls back to blocked. Fail closed.

### Endpoints

- `POST /hook` — accepts Claude Code hook JSON from stdin-shaped payloads. Relevant fields: `hook_event_name`, `session_id`. Unknown events: 200 OK, ignore. Malformed body: 400, ignore. Never crash on bad input.
- `GET /status` — returns `{ "state": "working" | "grace" | "idle", "activeSessions": int, "graceUntil": epochMs|null, "now": epochMs }`. `graceUntil` is non-null only in the grace state; `now` is included so the extension can compute remaining grace time without trusting client clock sync. Must include CORS headers (`Access-Control-Allow-Origin: *` is acceptable; it's localhost-only and the data is not sensitive). Handle OPTIONS preflight.

### Grace period

When the last working session goes idle, set `graceUntil = now + GRACE_MS` (default **15 seconds**) and report `state: "grace"` until it passes, then `state: "idle"`. Grace is its own state, not a masked "working" — the extension renders it differently (translucent overlay ramping to opaque; see Component 3). If any session starts working during grace, clear `graceUntil` and return to `working`. `GRACE_MS` and `SESSION_TTL_MS` configurable via env vars.

## Component 2: Claude Code hooks (`hooks/`)

`settings-snippet.json` registers command hooks for `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, and `SessionEnd` in the format Claude Code expects in `~/.claude/settings.json`.

Each hook command pipes stdin to the daemon and must NEVER interfere with Claude Code:

```
cat | curl -s -m 1 -X POST http://127.0.0.1:8377/hook -H 'Content-Type: application/json' -d @- > /dev/null 2>&1 || true
```

Requirements:

- 1-second curl timeout, swallow all errors, always exit 0. A dead daemon must never slow down or block a Claude Code session.
- `PreToolUse`/`PostToolUse` matcher: match all tools (`*` or omit per current hooks schema — verify against the live hooks reference at https://code.claude.com/docs/en/hooks before writing this file; the schema has changed across versions).
- `install.sh`: merge the snippet into `~/.claude/settings.json` using `jq`. Must be idempotent (running twice doesn't duplicate hooks), must back up the existing file first (`settings.json.bak`), and must not clobber unrelated user settings. If `jq` is missing, print install instructions and exit nonzero.

## Component 3: Chrome extension (`extension/`)

Manifest V3, loaded unpacked. No build step, no framework — vanilla JS and CSS.

- `manifest.json`: content script on `*://*.instagram.com/*`, `host_permissions` for `http://127.0.0.1:8377/*`.
- `content.js`: poll `GET /status` every 3 seconds. Apply state:
  - **working** → no overlay. Show a small fixed corner pill (bottom-right): dark background, orange dot, text "Claude is working — scroll away". Subtle, non-interactive, doesn't fight Instagram's UI.
  - **grace** → overlay mounted, translucent, ramping to opaque (see "Grace ramp" below). Scrolling still works during the ramp.
  - **idle / error / unreachable** → full-viewport overlay at full opacity, locked.

### Grace ramp

The 15-second fade must be smooth, not stepped by the 3s poll. Animate locally:

  - On first observing `state: "grace"`, mount the overlay at ~25% opacity with `pointer-events: none` and NO scroll lock — the feed stays visible and usable through the orange tint.
  - Compute `remaining = graceUntil - now` (both from the daemon response) and apply one CSS transition: `transition: opacity ${remaining}ms linear`, target opacity 1. The browser does the animation; polls just confirm state.
  - When opacity reaches 1 (transitionend or state flips to `idle`): set `pointer-events: auto`, lock scroll, pause videos. Full block engaged.
  - If a poll returns `working` mid-ramp: cancel the transition, fade the overlay out (~300ms), unlock.
  - Guard against re-triggering the ramp on every poll — only start it on the idle→grace or working→grace edge, not on repeated `grace` observations.
- Overlay spec:
  - Fixed position, `z-index` maxed, covers everything. `document.documentElement` gets `overflow: hidden` while active. Pause any playing `<video>` elements when the overlay engages.
  - Background: Claude clay orange `#D97757`. Text: near-black `#191919`. Typography: large, friendly, system font stack or Georgia-style serif for the headline. Generous whitespace. It should feel like an intentional product screen, not an error page.
  - Copy (rotate randomly per engagement, keep this list in one array):
    - "Claude isn't working. Why are you here?"
    - "Nothing is cooking. Go start something."
    - "The agent rests. So does your feed."
    - "Kick off a task. Earn your scroll."
  - Small footer line: "Instagram unlocks while Claude Code is running a task."
  - Transition: from `idle` directly (page load while idle, daemon unreachable) fade in ~300ms; from `grace` the ramp IS the transition. Fade out ~300ms when work starts. No layout jank. The overlay content (headline, footer) should be fully readable even at 25% background opacity — put text on its own layer at full opacity, or accept it fading in with the background; pick one deliberately and comment the choice.
- SPA-safe: Instagram is a single-page app. The overlay must survive client-side navigation (attach to `document.documentElement`, re-assert on interval — the 3s poll loop should re-inject if Instagram's React tree removed it).
- Fail closed: any fetch failure or non-200 → treat as idle → overlay on.

## Build order

Work in phases. Do not start a phase until the previous one is verified.

1. **Daemon.** Write `server.js` and `test.sh`. Verify: start daemon, POST fake `UserPromptSubmit` → `/status` says `working`; POST `Stop` → `grace` with a sane `graceUntil`, then `idle` after 15s; new `UserPromptSubmit` mid-grace → back to `working` with `graceUntil` cleared; stale session past TTL → `idle`.
2. **Hooks.** Fetch and read the current hooks reference (https://code.claude.com/docs/en/hooks) first — do not write hook config from memory. Write snippet + `install.sh`. Verify: run install, start a real Claude Code turn in another terminal, watch daemon logs flip working → idle.
3. **Extension.** Write manifest, content script, overlay. Verify against a hand-toggled daemon state before testing with real sessions.
4. **Polish.** README with full install steps (daemon autostart suggestion via launchd/systemd user unit is a nice-to-have, document it, don't build it), configurable site list beyond Instagram as a stretch.

## Conventions

### Git & attribution — strict

- NEVER add `Co-Authored-By` lines, "🤖 Generated with Claude Code" footers, or any Claude/AI attribution to commit messages, PR descriptions, branch names, or any git metadata in this repository. Commits are authored solely by the repository owner.
- This is enforced at two layers: this instruction, and the `attribution` setting (`"attribution": { "commit": "", "pr": "" }`) in `~/.claude/settings.json`. If that setting is absent when you first commit, tell the user so they can add it — do not modify their global settings without asking.

### Code

- Keep every file small and dependency-free. This whole repo should be readable in ten minutes.
- Log daemon events to stdout in one-line human-readable form: `[12:04:31] UserPromptSubmit session=abc123 → working (1 active)`.
- No telemetry, no external network calls anywhere. Everything is 127.0.0.1.
- Comment the *why* on anything non-obvious (grace period, TTL, fail-closed decisions), not the what.

## Out of scope

- Firefox/Safari ports.
- Defeating determined bypass (disabling the extension is fine; this is friction, not enforcement).
- Windows support for install.sh (macOS/Linux only for now; document the manual steps for Windows in README).
- Blocking at DNS/hosts level.
