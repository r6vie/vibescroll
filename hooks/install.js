#!/usr/bin/env node
// Cross-platform vibescroll hooks installer. Node standard library only.
//
// Merges hooks/settings-snippet.json into ~/.claude/settings.json:
//   - backs up any existing settings to settings.json.bak first,
//   - preserves all your other settings and any hooks you already have,
//   - is idempotent (re-running produces the same file),
//   - on Windows, adds "shell": "bash" to each hook so the POSIX command runs
//     through Git Bash (cmd.exe can't run the `cat | curl … || true` pipeline).
//
// Works the same on macOS, Linux, and Windows — the only thing you need is Node,
// which the daemon already requires. (The bash `install.sh` remains for folks
// who prefer it.)

const fs = require('fs');
const os = require('os');
const path = require('path');

// Uniquely identifies a vibescroll hook command, so we can strip a prior
// install before re-adding — that's what makes re-running a no-op.
const MARKER = '127.0.0.1:8377/hook';
const SNIPPET_PATH = path.join(__dirname, 'settings-snippet.json');
const SETTINGS_PATH =
  process.env.VIBESCROLL_SETTINGS ||
  path.join(os.homedir(), '.claude', 'settings.json');

function isVibescrollGroup(group) {
  return (group.hooks || []).some((h) => (h.command || '').includes(MARKER));
}

function install() {
  const snippet = JSON.parse(fs.readFileSync(SNIPPET_PATH, 'utf8'));

  // On Windows, run each hook through Git Bash.
  if (process.platform === 'win32') {
    for (const event of Object.keys(snippet.hooks)) {
      for (const group of snippet.hooks[event]) {
        for (const h of group.hooks || []) {
          if ((h.command || '').includes(MARKER)) h.shell = 'bash';
        }
      }
    }
  }

  let settings = {};
  if (fs.existsSync(SETTINGS_PATH)) {
    const raw = fs.readFileSync(SETTINGS_PATH, 'utf8');
    try {
      settings = JSON.parse(raw);
    } catch {
      console.error(
        `Error: ${SETTINGS_PATH} is not valid JSON. Fix or remove it, then re-run.`
      );
      process.exit(1);
    }
    fs.writeFileSync(SETTINGS_PATH + '.bak', raw);
    console.log(`Backed up existing settings -> ${SETTINGS_PATH}.bak`);
  } else {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    console.log(`No existing settings; creating ${SETTINGS_PATH}`);
  }

  // For each event: keep the user's other hook groups, drop any prior vibescroll
  // group, then append ours. Preserves unrelated settings and is idempotent.
  settings.hooks = settings.hooks || {};
  for (const event of Object.keys(snippet.hooks)) {
    const kept = (settings.hooks[event] || []).filter((g) => !isVibescrollGroup(g));
    settings.hooks[event] = kept.concat(snippet.hooks[event]);
  }

  // Write atomically so a crash can't leave settings truncated.
  const tmp = SETTINGS_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, SETTINGS_PATH);

  console.log(`vibescroll hooks installed into ${SETTINGS_PATH}`);
  console.log(
    'Events: UserPromptSubmit, PreToolUse, PostToolUse, PermissionRequest, PermissionDenied, Stop, SessionEnd'
  );
}

if (require.main === module) install();
module.exports = { install, SETTINGS_PATH };
