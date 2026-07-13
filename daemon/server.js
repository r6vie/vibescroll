// vibescroll state daemon
//
// A tiny localhost HTTP server that knows whether any Claude Code session is
// currently "working". Claude Code lifecycle hooks POST here; the Chrome
// extension polls GET /status to decide whether to block Instagram.
//
// Core principle: FAIL CLOSED. The only thing that unlocks Instagram is a
// positive, fresh "working" signal. Anything ambiguous — no sessions, stale
// sessions, unknown events — resolves to blocked. Never unlock on doubt.
//
// Zero runtime dependencies. Node standard library only.

const http = require('node:http');

const HOST = '127.0.0.1'; // localhost only — never bind 0.0.0.0
// Default port is 8377 (the extension hardcodes it). PORT override exists only
// so test.sh can spin up an isolated instance without clashing with a real one.
const PORT = parseInt(process.env.PORT, 10) || 8377;

// SESSION_TTL_MS is a safety net, not the primary idle signal. A session that
// crashes without firing Stop/SessionEnd would otherwise look "working"
// forever and leave Instagram permanently unlocked. So we expire any session
// whose last event is older than this — falling back to blocked. Fail closed.
const SESSION_TTL_MS = parseInt(process.env.SESSION_TTL_MS, 10) || 10 * 60 * 1000;

// GRACE_MS: when the last working session goes idle, we don't slam the overlay
// shut instantly. We give a short grace window during which the extension plays
// the bubble reveal, so a quick follow-up prompt keeps the feed usable. Kept
// short so the feed reflects "not working" promptly — it's a cushion for the
// gap between tool calls, not a license to scroll between turns. Fail closed.
const GRACE_MS = parseInt(process.env.GRACE_MS, 10) || 3 * 1000;

// PERMISSION_GRACE_MS: how long a session may sit on a permission prompt before
// it counts as a stall. A pending permission means Claude is doing *nothing*,
// waiting on the user — the strongest reason to get back to the terminal. So the
// daemon publishes a deadline (permissionUntil) and the extension escalates:
// warning spheres that intensify, then the block closes in. Answering the prompt
// (which fires a tool event) clears it and reopens the feed.
const PERMISSION_GRACE_MS = parseInt(process.env.PERMISSION_GRACE_MS, 10) || 10 * 1000;

// In-memory only. No persistence: a daemon restart means "all idle" means
// "blocked", which is the correct fail-closed default.
// Value is { ts, perm, permSince }: ts = last event time (epoch ms), perm =
// paused on a permission prompt, permSince = when that wait began (epoch ms, or
// null when not waiting). perm drives the "permission" state (falling spheres);
// permSince drives the permissionUntil escalation deadline.
const sessions = new Map(); // session_id -> { ts, perm, permSince }

// graceUntil is set to an epoch-ms deadline when the last working session goes
// idle, and null otherwise. Non-null + in the future === grace state.
let graceUntil = null;

function log(msg) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`[${t}] ${msg}`);
}

// Drop any session whose last event is older than the TTL. Called before every
// state computation so stale/crashed sessions can't hold the lock open.
function pruneStaleSessions(now) {
  for (const [id, s] of sessions) {
    if (now - s.ts > SESSION_TTL_MS) {
      sessions.delete(id);
      log(`session ${id} expired (stale > TTL) → removed (${sessions.size} active)`);
    }
  }
}

// Compute the current public state. Pure function of the (pruned) session map
// and graceUntil, so /status and the hook handler agree.
function computeState(now) {
  pruneStaleSessions(now);

  if (sessions.size > 0) {
    // At least one fresh active session. Any pending grace is moot.
    graceUntil = null;
    // If any session is paused on a permission prompt, surface that distinctly
    // so the extension can rain spheres and escalate. permissionUntil is based
    // on the earliest still-waiting session, so a long stall trends to blocked.
    const waiting = [...sessions.values()].filter((s) => s.perm);
    if (waiting.length > 0) {
      const earliest = Math.min(...waiting.map((s) => s.permSince));
      return {
        state: 'permission',
        activeSessions: sessions.size,
        permissionUntil: earliest + PERMISSION_GRACE_MS,
        graceUntil: null,
        now,
      };
    }
    return {
      state: 'working',
      activeSessions: sessions.size,
      permissionUntil: null,
      graceUntil: null,
      now,
    };
  }

  // No active sessions. Are we still inside a grace window?
  if (graceUntil !== null && now < graceUntil) {
    return { state: 'grace', activeSessions: 0, permissionUntil: null, graceUntil, now };
  }

  // Grace has passed (or never started). Fully idle → blocked. Clear the
  // deadline so a future idle transition starts a fresh window.
  graceUntil = null;
  return { state: 'idle', activeSessions: 0, permissionUntil: null, graceUntil: null, now };
}

// Upsert a session's timestamp. `perm` is set when provided, otherwise the
// session's existing perm flag is preserved (a plain heartbeat). Any activity
// cancels a pending grace window — work resumed. Returns whether it was new.
function touch(sessionId, now, perm) {
  const prev = sessions.get(sessionId);
  const nextPerm = perm !== undefined ? perm : prev ? prev.perm : false;
  // Preserve the original wait-start across heartbeats so the escalation
  // deadline counts from when the prompt first appeared, not the latest event.
  const permSince = nextPerm ? (prev && prev.perm ? prev.permSince : now) : null;
  sessions.set(sessionId, { ts: now, perm: nextPerm, permSince });
  if (graceUntil !== null) graceUntil = null;
  return !prev;
}

// Mark a session idle. If it was the last active session, open a grace window.
function markIdle(sessionId, now) {
  const existed = sessions.delete(sessionId);
  if (existed && sessions.size === 0) {
    graceUntil = now + GRACE_MS;
    log(`session ${sessionId} → idle, grace until +${GRACE_MS}ms (0 active)`);
  } else if (existed) {
    log(`session ${sessionId} → idle (${sessions.size} active)`);
  }
  return existed;
}

function handleHookEvent(payload, now) {
  const event = payload && payload.hook_event_name;
  const sessionId = payload && payload.session_id;

  // No session id → nothing we can track. Ignore, but don't error.
  if (!sessionId) {
    log(`hook event ${event || '?'} with no session_id → ignored`);
    return;
  }

  switch (event) {
    case 'UserPromptSubmit':
      if (touch(sessionId, now, false)) {
        log(`session ${sessionId} → working (${sessions.size} active)`);
      }
      break;
    case 'PermissionRequest':
      // Claude is paused waiting for the user to approve/deny a tool.
      touch(sessionId, now, true);
      log(`session ${sessionId} → awaiting permission (${sessions.size} active)`);
      break;
    case 'PermissionDenied':
      // User answered (denied); the turn continues, no longer waiting.
      touch(sessionId, now, false);
      break;
    case 'PreToolUse':
    case 'PostToolUse':
      // A tool is about to run / has run → any permission prompt has been
      // answered, so clear perm. This keeps the "permission" state (spheres)
      // tied to the actual wait for the user, not tool execution time.
      if (touch(sessionId, now, false)) {
        log(`session ${sessionId} → working via ${event} heartbeat (${sessions.size} active)`);
      }
      break;
    case 'Stop':
    case 'SessionEnd':
      markIdle(sessionId, now);
      break;
    default:
      // Unknown/irrelevant event. 200 OK, ignore. Never crash on new events.
      log(`hook event ${event || '?'} session=${sessionId} → ignored (unhandled)`);
  }
}

const CORS_HEADERS = {
  // Localhost-only, non-sensitive state. A wildcard origin is acceptable and
  // lets the extension's content script fetch from any Instagram origin.
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...CORS_HEADERS,
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const now = Date.now();

  // CORS preflight — extension may send one before the POST.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url === '/status') {
    sendJson(res, 200, computeState(now));
    return;
  }

  if (req.method === 'POST' && req.url === '/hook') {
    let body = '';
    let tooBig = false;
    req.on('data', (chunk) => {
      body += chunk;
      // Cap body size — hook payloads are tiny; anything large is bogus.
      if (body.length > 1e6) {
        tooBig = true;
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooBig) return; // connection already destroyed
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        // Malformed body: 400, ignore. Never crash on bad input.
        sendJson(res, 400, { error: 'invalid json' });
        return;
      }
      try {
        handleHookEvent(payload, now);
      } catch (err) {
        // Defensive: even if handling throws, don't 500-loop; log and move on.
        log(`error handling hook: ${err && err.message}`);
      }
      sendJson(res, 200, { ok: true });
    });
    req.on('error', () => {
      // Client aborted; nothing to do.
    });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, HOST, () => {
  log(`vibescroll daemon listening on http://${HOST}:${PORT}`);
  log(`SESSION_TTL_MS=${SESSION_TTL_MS} GRACE_MS=${GRACE_MS} PERMISSION_GRACE_MS=${PERMISSION_GRACE_MS}`);
});
