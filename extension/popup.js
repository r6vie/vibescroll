// vibescroll popup: an on/off switch (persisted in chrome.storage) plus a live
// readout of what the daemon currently reports. No dependencies.

const STATUS_URL = 'http://127.0.0.1:8377/status';

const toggle = document.getElementById('toggle');
const sub = document.getElementById('sub');
const statusText = document.getElementById('status');
const dot = document.getElementById('dot');

// Friendly copy for each daemon state.
const STATE_LABEL = {
  working: 'Claude is working — feed unlocked',
  permission: 'Claude is waiting on a permission prompt',
  grace: 'Wrapping up — locking shortly',
  idle: 'Claude is idle — feed locked',
};

function reflectEnabled(enabled) {
  toggle.checked = enabled;
  sub.textContent = enabled
    ? 'Instagram locks whenever Claude Code is idle.'
    : 'Paused — Instagram is unlocked everywhere.';
  refreshStatus(enabled);
}

async function refreshStatus(enabled) {
  if (!enabled) {
    dot.className = 'dot off';
    statusText.textContent = 'Blocking is off';
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(STATUS_URL, { cache: 'no-store', signal: controller.signal });
    clearTimeout(timer);
    const data = await res.json();
    dot.className = 'dot on';
    statusText.textContent = STATE_LABEL[data.state] || `State: ${data.state}`;
  } catch (_) {
    clearTimeout(timer);
    dot.className = 'dot off';
    statusText.textContent = 'Daemon offline — start it with node setup.js';
  }
}

// Load the stored flag (default on) and reflect it.
chrome.storage.local.get({ enabled: true }, (res) => {
  reflectEnabled(res.enabled !== false);
});

// Persist changes; the content script reacts live via chrome.storage.onChanged.
toggle.addEventListener('change', () => {
  const enabled = toggle.checked;
  chrome.storage.local.set({ enabled });
  reflectEnabled(enabled);
});
