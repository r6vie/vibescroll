// vibescroll content script.
//
// Polls the local state daemon and blocks Instagram unless Claude Code is
// actively working. Daemon states map to local UI phases:
//
//   daemon "working"    -> phase "clear"      : no overlay, small corner pill
//   daemon "permission" -> phase "permission" : orange spheres rain from the
//                                                top; feed stays usable (Claude
//                                                is mid-turn, just waiting on you)
//   daemon "grace"      -> phase "ramp"        : orange bubble springs out from
//                                                center over ~2s to cover the
//                                                screen; feed usable until it locks
//   daemon "idle"       -> phase "locked"      : full block, scroll locked, videos
//                                                paused
//
// FAIL CLOSED: any fetch failure, timeout, non-200, or malformed JSON is
// treated exactly like "idle" -> locked. The overlay only lifts on a positive,
// fresh working/permission/grace signal from the daemon.

(function () {
  'use strict';

  const STATUS_URL = 'http://127.0.0.1:8377/status';
  // Poll fast (twice a second) so starting/stopping work reflects almost
  // immediately. It's a tiny localhost JSON request, so the cost is negligible.
  const POLL_MS = 500;
  const FETCH_TIMEOUT_MS = 1200; // a hung daemon must not leave us unlocked
  const GROW_MS = 2000;          // bubble expand duration (the "funky" reveal)
  const POP_MS = 400;            // bubble retract duration on unlock
  const FADE_MS = 300;           // direct idle-load fade-in
  const SPHERE_COUNT = 18;       // initial spheres; more are added as it escalates
  const PERM_FALLBACK_MS = 10000; // warning window if the daemon omits a deadline
  const PERM_TICK_MS = 100;      // escalation animation cadence

  const OVERLAY_ID = 'vibescroll-overlay';
  const PILL_ID = 'vibescroll-pill';
  const SPHERES_ID = 'vibescroll-spheres';

  // Springy ease with overshoot for the bubble grow, and an ease-in-back for the
  // retract, so the block feels playful rather than abrupt.
  const GROW_EASE = 'cubic-bezier(0.34, 1.56, 0.64, 1)';
  const POP_EASE = 'cubic-bezier(0.36, 0, 0.66, -0.56)';
  const BUBBLE_HIDDEN = 'translate(-50%, -50%) scale(0)';
  const BUBBLE_FULL = 'translate(-50%, -50%) scale(1)';

  // Extension URL of the logo. Guarded so the file is also runnable outside a
  // real extension context (e.g. tests); there it just renders without an image.
  const LOGO_URL =
    typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL
      ? chrome.runtime.getURL('vibescroll.png')
      : '';

  const COPY = [
    "Claude isn't working. Why are you here?",
    'The agent rests. So does your feed.',
    'Kick off a task. Earn your scroll.',
    'No task running. No feed for you.',
    'Idle agent, idle feed. Go build something.',
    "Claude's waiting. The feed can too.",
    "You vibe-code, you scroll. Right now you're doing neither.",
    'Nothing is compiling. Neither should your brain.',
    'Give Claude a job and the feed opens.',
    'The reels will still be here after your commit.',
    'No prompt, no playground.',
    'Start a task. Then we can talk.',
    'Your terminal misses you.',
    'Zero tokens moving. Zero scrolling allowed.',
    'Back to the editor, champ.',
    'The feed unlocks for builders, not lurkers.',
    'Ship first. Scroll later.',
    'Claude is idle. Consider this an intervention.',
    'An unattended agent is a locked feed.',
    'Prompt something. Anything. Please.',
    'The muse is in your terminal, not this grid.',
  ];
  const FOOTER = 'Instagram unlocks while Claude Code is running a task.';

  // Whether vibescroll is active. Toggled from the popup via chrome.storage.
  let enabled = true;
  // Local UI phase: 'clear' | 'permission' | 'ramp' | 'locked'.
  let phase = 'clear';
  // Headline for the current engagement; null while clear so the next block
  // picks a fresh line, reused if we must re-inject mid-engagement.
  let currentCopy = null;
  // Saved documentElement overflow so we can restore it exactly on unlock.
  let savedOverflow = null;
  // Permission-escalation bookkeeping (see toPermission / permTick).
  let permUntil = null;   // daemon deadline: when the stall becomes a block
  let permStart = null;   // when we first observed this permission wait
  let permStage = 0;      // how many extra sphere batches we've spawned
  let permTicker = null;  // setInterval handle for the escalation animation

  // --- element builders (all idempotent, all attached to documentElement so
  //     they survive Instagram swapping out <body> on client-side navigation) --

  function pickCopy() {
    return COPY[Math.floor(Math.random() * COPY.length)];
  }

  function ensureOverlay() {
    if (currentCopy === null) currentCopy = pickCopy();
    let o = document.getElementById(OVERLAY_ID);
    if (!o) {
      o = document.createElement('div');
      o.id = OVERLAY_ID;
      const bubble = document.createElement('div');
      bubble.className = 'vs-bubble';
      const content = document.createElement('div');
      content.className = 'vs-content';
      const logo = document.createElement('img');
      logo.className = 'vs-logo';
      logo.alt = 'vibescroll';
      if (LOGO_URL) logo.src = LOGO_URL;
      const wordmark = document.createElement('div');
      wordmark.className = 'vs-wordmark';
      wordmark.textContent = 'Vibescroll';
      const h = document.createElement('h1');
      h.className = 'vs-headline';
      const f = document.createElement('p');
      f.className = 'vs-footer';
      f.textContent = FOOTER;
      content.appendChild(logo);
      content.appendChild(wordmark);
      content.appendChild(h);
      content.appendChild(f);
      o.appendChild(bubble);
      o.appendChild(content);
      document.documentElement.appendChild(o);
    } else if (o.parentNode !== document.documentElement) {
      document.documentElement.appendChild(o);
    }
    const headline = o.querySelector('.vs-headline');
    if (headline && headline.textContent !== currentCopy) {
      headline.textContent = currentCopy;
    }
    return o;
  }

  function removeOverlay() {
    const o = document.getElementById(OVERLAY_ID);
    if (o && o.parentNode) o.parentNode.removeChild(o);
  }

  function ensurePill() {
    let p = document.getElementById(PILL_ID);
    if (!p) {
      p = document.createElement('div');
      p.id = PILL_ID;
      const dot = document.createElement('span');
      dot.className = 'vs-dot';
      const label = document.createElement('span');
      label.textContent = 'Claude is working — scroll away';
      p.appendChild(dot);
      p.appendChild(label);
      document.documentElement.appendChild(p);
    } else if (p.parentNode !== document.documentElement) {
      document.documentElement.appendChild(p);
    }
  }

  function removePill() {
    const p = document.getElementById(PILL_ID);
    if (p && p.parentNode) p.parentNode.removeChild(p);
  }

  // One falling sphere. `speed` (0..1) shortens the fall as the stall escalates.
  function makeSphere(speed) {
    const dot = document.createElement('div');
    dot.className = 'vs-sphere';
    const size = 10 + Math.random() * 28; // 10–38px
    dot.style.left = Math.random() * 100 + 'vw';
    dot.style.width = size + 'px';
    dot.style.height = size + 'px';
    dot.style.animationDuration = 2.5 + Math.random() * 3.5 - 2 * speed + 's'; // faster as speed↑
    dot.style.animationDelay = -Math.random() * 6 + 's'; // desync the loop
    return dot;
  }

  function ensureSpheres() {
    let s = document.getElementById(SPHERES_ID);
    if (s) {
      if (s.parentNode !== document.documentElement) {
        document.documentElement.appendChild(s);
      }
      s.style.opacity = '1'; // cancel any in-flight fade-out if we re-enter
      return; // already running — don't rebuild (keeps animations continuous)
    }
    s = document.createElement('div');
    s.id = SPHERES_ID;
    for (let i = 0; i < SPHERE_COUNT; i++) s.appendChild(makeSphere(0));
    const label = document.createElement('div');
    label.className = 'vs-perm-label';
    const dot = document.createElement('span');
    dot.className = 'vs-dot';
    const txt = document.createElement('span');
    txt.textContent = 'Claude needs your permission — check the terminal';
    label.appendChild(dot);
    label.appendChild(txt);
    s.appendChild(label);
    // Fade the whole field in so the spheres don't pop into existence. Each
    // sphere also fades in/out at the top/bottom of its fall (see overlay.css).
    s.style.opacity = '0';
    document.documentElement.appendChild(s);
    void s.offsetWidth; // reflow so the opacity change transitions
    s.style.opacity = '1';
  }

  // Add a batch of faster spheres to the existing container (escalation).
  function addSpheres(n, speed) {
    const s = document.getElementById(SPHERES_ID);
    if (!s) return;
    const label = s.querySelector('.vs-perm-label');
    for (let i = 0; i < n; i++) {
      const sphere = makeSphere(speed);
      if (label) s.insertBefore(sphere, label);
      else s.appendChild(sphere);
    }
  }

  function removeSpheres() {
    const s = document.getElementById(SPHERES_ID);
    if (s && s.parentNode) s.parentNode.removeChild(s);
  }

  // Fade the sphere field out, then remove — used on approve so it doesn't
  // vanish abruptly. removeSpheres (instant) is kept for when the overlay is
  // about to cover the screen anyway.
  function fadeOutSpheres() {
    const s = document.getElementById(SPHERES_ID);
    if (!s) return;
    s.style.opacity = '0';
    setTimeout(() => {
      // Only remove if a new permission wait didn't re-claim it in the meantime.
      if (phase !== 'permission' && s.parentNode) s.parentNode.removeChild(s);
    }, FADE_MS + 60);
  }

  function stopPermTicker() {
    if (permTicker !== null) {
      clearInterval(permTicker);
      permTicker = null;
    }
  }

  // --- scroll / video helpers -------------------------------------------------

  function lockScroll() {
    const root = document.documentElement;
    if (savedOverflow === null) savedOverflow = root.style.overflow;
    root.style.overflow = 'hidden';
  }

  function unlockScroll() {
    const root = document.documentElement;
    if (savedOverflow !== null) {
      root.style.overflow = savedOverflow;
      savedOverflow = null;
    } else {
      root.style.overflow = '';
    }
  }

  function pauseVideos() {
    // Only ever called at full block. Pause anything playing.
    document.querySelectorAll('video').forEach((v) => {
      try {
        v.pause();
      } catch (_) {
        /* ignore */
      }
    });
  }

  function showContent(o) {
    const c = o.querySelector('.vs-content');
    if (c) c.classList.add('vs-show');
  }
  function hideContent(o) {
    const c = o.querySelector('.vs-content');
    if (c) c.classList.remove('vs-show');
  }

  // --- block engagement -------------------------------------------------------

  // Full block: bubble fully covering, message shown, overlay interactive,
  // scroll locked, videos paused.
  function engageLock(o) {
    const bubble = o.querySelector('.vs-bubble');
    if (bubble) {
      bubble.style.transition = '';
      bubble.style.transform = BUBBLE_FULL;
    }
    o.style.transition = '';
    o.style.opacity = '1';
    o.style.pointerEvents = 'auto';
    showContent(o);
    lockScroll();
    pauseVideos();
  }

  // Start the springy 2s bubble grow. On completion (or a safety timeout) the
  // block locks. Guarded by phase so a mid-grow "working" poll cancels it.
  function growBubble(o) {
    const bubble = o.querySelector('.vs-bubble');
    o.style.opacity = '1';
    if (!bubble) {
      engageLock(o);
      phase = 'locked';
      return;
    }
    bubble.style.transition = 'none';
    bubble.style.transform = BUBBLE_HIDDEN;
    void bubble.offsetWidth; // force reflow so the next change animates
    bubble.style.transition = `transform ${GROW_MS}ms ${GROW_EASE}`;
    bubble.style.transform = BUBBLE_FULL;

    const finish = () => {
      if (phase === 'ramp') {
        engageLock(o);
        phase = 'locked';
      }
    };
    bubble.addEventListener('transitionend', finish, { once: true });
    // Fallback in case transitionend doesn't fire (tab backgrounded, etc.).
    setTimeout(finish, GROW_MS + 150);
  }

  // --- phase transitions ------------------------------------------------------

  // working -> no block, show the pill.
  function toClear() {
    stopPermTicker();
    fadeOutSpheres();
    if (phase === 'clear') {
      removeOverlay();
      ensurePill();
      return;
    }
    if (phase === 'permission') {
      phase = 'clear';
      ensurePill();
      return;
    }
    // From ramp or locked: retract the bubble, then remove; unlock.
    const o = document.getElementById(OVERLAY_ID);
    phase = 'clear';
    currentCopy = null;
    unlockScroll();
    ensurePill();
    if (o) {
      hideContent(o);
      o.style.pointerEvents = 'none';
      const bubble = o.querySelector('.vs-bubble');
      if (bubble) {
        bubble.style.transition = `transform ${POP_MS}ms ${POP_EASE}`;
        bubble.style.transform = BUBBLE_HIDDEN;
      }
      const done = () => {
        if (phase === 'clear') removeOverlay();
      };
      o.addEventListener('transitionend', done, { once: true });
      setTimeout(done, POP_MS + 100);
    }
  }

  // permission -> falling spheres as a warning that INTENSIFIES over the window,
  // then the block closes in if the prompt is still unanswered at the deadline.
  // A stalled permission means Claude is doing nothing but wait on you, so this
  // pulls you back to the terminal. Answering fires a tool event -> working ->
  // the feed reopens instantly.
  function toPermission(data) {
    const now = data && data.now ? data.now : Date.now();
    const until =
      data && data.permissionUntil ? data.permissionUntil : now + PERM_FALLBACK_MS;

    if (now >= until) {
      // Deadline already passed → escalate straight to the block.
      escalateToBlock();
      return;
    }
    if (phase === 'ramp' || phase === 'locked') {
      // Already escalated for this pending prompt; keep the block engaged.
      ensureOverlay();
      return;
    }
    if (phase !== 'permission') {
      // Entering the warning from working/clear.
      removePill();
      currentCopy = null;
      phase = 'permission';
      permStart = now;
      permStage = 0;
    }
    permUntil = until;
    ensureSpheres(); // idempotent; re-injects if the SPA removed it
    if (permTicker === null) permTicker = setInterval(permTick, PERM_TICK_MS);
  }

  // Drives the escalation between polls: deepens an orange wash behind the
  // spheres and spawns denser, faster batches as the deadline nears; locks when
  // it arrives. Runs locally so the ramp is smooth, not stepped by the poll.
  function permTick() {
    if (phase !== 'permission') {
      stopPermTicker();
      return;
    }
    const now = Date.now();
    const span = Math.max(1, permUntil - permStart);
    const p = Math.min(1, Math.max(0, (now - permStart) / span));
    const s = document.getElementById(SPHERES_ID);
    if (!s) {
      ensureSpheres();
    } else {
      s.style.background = `rgba(217, 119, 87, ${(0.5 * p).toFixed(3)})`;
    }
    if (p >= 0.5 && permStage < 1) {
      addSpheres(8, 0.5);
      permStage = 1;
    }
    if (p >= 0.8 && permStage < 2) {
      addSpheres(10, 1);
      permStage = 2;
    }
    if (now >= permUntil) escalateToBlock();
  }

  // The stall timed out (or arrived already expired): close the bubble and lock.
  function escalateToBlock() {
    stopPermTicker();
    removeSpheres();
    if (phase === 'ramp' || phase === 'locked') {
      ensureOverlay();
      return;
    }
    removePill();
    currentCopy = null;
    phase = 'ramp';
    const o = ensureOverlay();
    unlockScroll();
    o.style.pointerEvents = 'none';
    hideContent(o);
    growBubble(o);
  }

  // grace -> springy bubble reveal. Edge-triggered: only start the grow on
  // entering the ramp, never restart it on repeated grace polls.
  function toGrace() {
    stopPermTicker();
    removeSpheres();
    if (phase === 'ramp' || phase === 'locked') {
      // Already ramping, or the grow already completed and locked us. Just make
      // sure the overlay is still mounted (SPA safety).
      ensureOverlay();
      return;
    }
    removePill();
    currentCopy = null; // new engagement -> new copy
    phase = 'ramp';
    const o = ensureOverlay();
    unlockScroll();               // feed stays usable while the bubble grows
    o.style.pointerEvents = 'none';
    hideContent(o);
    growBubble(o);
  }

  // idle / error / unreachable -> full block. Fail closed.
  function toLocked() {
    stopPermTicker();
    removeSpheres();
    if (phase === 'locked') {
      removePill();
      engageLock(ensureOverlay()); // re-assert (SPA may have torn nodes down)
      return;
    }
    removePill();
    if (phase === 'ramp') {
      // Grace cut short: snap the bubble to full and lock now.
      engageLock(ensureOverlay());
      phase = 'locked';
      return;
    }
    // From clear/permission (page load while idle, or daemon unreachable): mount
    // the overlay already covering and fade it in briefly, then lock.
    currentCopy = null;
    const o = ensureOverlay();
    const bubble = o.querySelector('.vs-bubble');
    if (bubble) {
      bubble.style.transition = 'none';
      bubble.style.transform = BUBBLE_FULL;
    }
    o.style.transition = 'none';
    o.style.opacity = '0';
    void o.offsetWidth;
    o.style.transition = `opacity ${FADE_MS}ms linear`;
    o.style.opacity = '1';
    engageLock(o);
    phase = 'locked';
  }

  // --- polling ----------------------------------------------------------------

  function applyState(data) {
    const s = data && data.state;
    if (s === 'working') toClear();
    else if (s === 'permission') toPermission(data);
    else if (s === 'grace') toGrace();
    else toLocked(); // 'idle' or anything unexpected -> fail closed
  }

  // Tear down all vibescroll UI and unlock — used when the user flips the
  // extension off from the popup. It goes fully dormant; the feed is untouched.
  function tearDown() {
    stopPermTicker();
    removeSpheres();
    removeOverlay();
    removePill();
    unlockScroll();
    phase = 'clear';
    currentCopy = null;
  }

  async function poll() {
    if (!enabled) return; // user paused vibescroll from the popup
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(STATUS_URL, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        toLocked(); // non-200 -> fail closed
        return;
      }
      applyState(await res.json());
    } catch (_) {
      clearTimeout(timer);
      toLocked(); // network error, timeout, abort, or bad JSON -> fail closed
    }
  }

  // Kick off immediately (don't wait a full interval on load), then poll on a
  // fixed cadence. The loop doubles as the SPA-safety re-injector: every tick
  // re-asserts the correct DOM even if Instagram's React tree removed it.
  function startPolling() {
    poll();
    setInterval(poll, POLL_MS);
  }

  // The popup stores an on/off flag in chrome.storage. Read it before starting
  // (default on), and react live when the user toggles it. Outside an extension
  // context (e.g. tests) there's no chrome.storage, so we just run enabled.
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get({ enabled: true }, (res) => {
      enabled = !res || res.enabled !== false;
      startPolling();
    });
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.enabled) return;
        enabled = changes.enabled.newValue !== false;
        if (enabled) poll(); // resume: re-apply the current state now
        else tearDown(); // pause: remove everything, unlock the feed
      });
    }
  } else {
    startPolling();
  }
})();
