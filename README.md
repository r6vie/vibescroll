<p align="center">
  <img src="vibescroll.png" width="120" alt="vibescroll logo">
</p>

<h1 align="center">vibescroll</h1>

<p align="center"><strong>You vibe-code, you scroll.</strong></p>

<p align="center">
  Desktop Instagram stays locked behind a Claude-orange wall — it only unlocks
  while <a href="https://claude.com/claude-code">Claude Code</a> is actively working.
</p>

---

vibescroll blocks desktop Instagram behind a full-page Claude-orange overlay
unless a Claude Code session on this machine is *actively working*. While Claude
is mid-turn — thinking, calling tools, generating — instagram.com scrolls
freely. The moment no session is working, the overlay takes over and tells you
to get back to work.

It's a friction device, not a prison. Disabling the extension defeats it, and
that's fine. The point is to make idle scrolling take one more deliberate step
than starting a task.

## How it works

Three small, dependency-free pieces:

1. **State daemon** (`daemon/server.js`) — a localhost-only HTTP server on
   `127.0.0.1:8377` that tracks whether any Claude Code session is working.
2. **Claude Code hooks** (`hooks/`) — lifecycle hooks that POST session
   working/idle events to the daemon.
3. **Chrome extension** (`extension/`) — an MV3 content script on instagram.com
   that polls the daemon ~2x/second and shows/hides the overlay.

### Fail closed

The overlay only lifts on a positive, fresh "working" signal. Daemon
unreachable, fetch error, malformed response, stale session — **all of these
mean BLOCKED.** Nothing unlocks Instagram on ambiguity. A daemon restart drops
all state to idle, which is exactly right.

### States

| Daemon state | Extension behavior |
|--------------|--------------------|
| `working`    | No overlay. Small "Claude is working — scroll away" pill, bottom-right. |
| `permission` | Claude is paused waiting for you to approve/deny a tool. Orange spheres rain from the top and **intensify** over ~10s (denser, faster, deepening orange wash); if you still haven't answered, the bubble closes in and locks. Answering reopens it instantly. |
| `grace`      | An orange bubble springs out from the center over ~2s to cover the screen; the feed stays scrollable until the bubble locks. Start a new task to cancel it (the bubble retracts). |
| `idle`       | Full-opacity overlay, scroll locked, videos paused. |

The **grace period** (default 3s) is a cushion: when your last task finishes,
the bubble reveal plays and you can fire off another prompt to pop it back open
before the block fully engages.

The **permission** state treats a pending prompt as a stall: Claude is doing
nothing but wait on your keystroke, so the falling spheres are a warning that
escalates toward the block (default 10s, `PERMISSION_GRACE_MS`). Answer the
prompt — which fires a tool event — and the feed reopens instantly. Fast
approver, uninterrupted scroll.

---

## Quickstart

The only requirement is **[Node.js](https://nodejs.org/)** (v18+) — the same
thing the daemon runs on. No `npm install`, no other dependencies.

```bash
git clone https://github.com/r6vie/vibescroll
cd vibescroll
node setup.js
```

`setup.js` installs the Claude Code hooks and starts the daemon in one shot,
cross-platform (Windows, macOS, Linux). Prefer to double-click? Use **`setup.bat`**
(Windows) or **`setup.command`** (macOS) instead.

Then do the one step Chrome won't let a script do for you:

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top-right)
3. Click **Load unpacked** and select the `extension/` folder

Open [instagram.com](https://instagram.com), restart any running Claude Code
sessions so the hooks load, and you're done. The rest of this README is the
manual, piece-by-piece version if you'd rather set it up by hand.

---

## Install (manual)

### 1. Start the daemon

From the repo folder:

```bash
node daemon/server.js
```

You should see:

```
[12:04:31] vibescroll daemon listening on http://127.0.0.1:8377
[12:04:31] SESSION_TTL_MS=600000 GRACE_MS=3000 PERMISSION_GRACE_MS=10000
```

Leave it running. To verify the daemon on its own:

```bash
cd daemon
./test.sh        # spins up an isolated instance and checks every state transition
```

### 2. Install the Claude Code hooks

The cross-platform way (Windows, macOS, Linux — needs only Node):

```bash
node hooks/install.js
```

This merges the hook definitions from `settings-snippet.json` into
`~/.claude/settings.json`. It:

- backs up your existing settings to `~/.claude/settings.json.bak` first,
- preserves all your other settings and any hooks you already have,
- is idempotent — running it again is a no-op,
- on Windows, adds `"shell": "bash"` so the POSIX hook command runs via Git Bash.

There's also a `hooks/install.sh` for shell purists (macOS/Linux, requires
[`jq`](https://jqlang.github.io/jq/)) — same behavior.

Restart any running Claude Code sessions (or start a new one) so the hooks load.

The hooks register on seven events — `UserPromptSubmit`, `PreToolUse`,
`PostToolUse`, `PermissionRequest`, `PermissionDenied`, `Stop`, `SessionEnd` —
and each one just pipes the event to the
daemon with a 1-second timeout, swallowing all errors:

```
cat | curl -s -m 1 -X POST http://127.0.0.1:8377/hook -H 'Content-Type: application/json' -d @- > /dev/null 2>&1 || true
```

A dead daemon can never slow down or block a Claude Code session.

**Windows** — `install.sh` is not supported (see [Windows](#windows) below for
manual steps).

### 3. Load the Chrome extension

1. Open `chrome://extensions`.
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked** and select the `extension/` folder.
4. Open [instagram.com](https://instagram.com). With no task running you should
   see the orange overlay; start a Claude Code task and it unlocks within ~0.5s.

The extension needs `host_permissions` for `http://127.0.0.1:8377/*` (declared
in the manifest) so the content script can reach the daemon.

---

## Configuration

The daemon reads these environment variables at startup:

| Variable          | Default        | Meaning |
|-------------------|----------------|---------|
| `GRACE_MS`        | `3000` (3s)    | Grace window after the last session goes idle before the overlay fully locks. |
| `PERMISSION_GRACE_MS` | `10000` (10s) | How long a permission prompt may sit unanswered before the warning spheres escalate into the full block. |
| `SESSION_TTL_MS`  | `600000` (10m) | A session with no events for this long is considered dead and dropped. Safety net so a crashed session can't leave Instagram unlocked forever. |
| `PORT`            | `8377`         | Port to listen on. Only change this if you also change the port in `extension/content.js`, `extension/manifest.json`, and the hook command. |

Example:

```bash
GRACE_MS=30000 SESSION_TTL_MS=300000 node daemon/server.js
```

### Blocking sites beyond Instagram

To block another site, add its match pattern to `content_scripts[0].matches` in
`extension/manifest.json` (for example `"*://*.twitter.com/*"`) and reload the
extension. The overlay logic is site-agnostic.

---

## Keeping the daemon running (optional)

The daemon is a plain foreground process. To have it start automatically:

- **macOS (launchd):** create a `~/Library/LaunchAgents/com.vibescroll.daemon.plist`
  user agent whose `ProgramArguments` are `["/usr/local/bin/node",
  "/absolute/path/to/vibescroll/daemon/server.js"]`, with `RunAtLoad` set to
  true, then `launchctl load` it.
- **Linux (systemd user unit):** create
  `~/.config/systemd/user/vibescroll.service` with
  `ExecStart=/usr/bin/node /absolute/path/to/vibescroll/daemon/server.js`, then
  `systemctl --user enable --now vibescroll`.

Both are optional conveniences — vibescroll works fine with the daemon started
by hand. (Templates are intentionally not shipped; adjust paths to your setup.)

---

## Windows

Windows is fully supported — `node setup.js` (or `node hooks/install.js`) does
everything, no manual JSON editing. Requirements:

- **Node.js** — the daemon and installers run on it.
- **Git Bash** (ships with [Git for Windows](https://git-scm.com/download/win)) —
  the installer sets `"shell": "bash"` on each hook so the POSIX hook command
  runs through it. `curl` is built into Windows 10+.

The `hooks/install.sh` bash script and the launchd/systemd autostart notes are
macOS/Linux only, but their Node equivalents work everywhere.

---

## Uninstall

- **Extension:** remove it from `chrome://extensions`.
- **Hooks:** restore `~/.claude/settings.json.bak`, or delete the seven
  vibescroll hook entries (they're the ones POSTing to `127.0.0.1:8377/hook`).
- **Daemon:** stop the process (and remove the launchd/systemd unit if you
  created one).

## Privacy

Everything is local. The daemon binds `127.0.0.1` only, there is no telemetry,
and no component makes any external network call. Hook payloads never leave your
machine.

## Contributing

Issues and PRs welcome. Keep it dependency-free and readable — the whole thing is
meant to be understandable in ten minutes.

## License

[MIT](LICENSE) © r6vie
