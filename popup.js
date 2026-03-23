/**
 * Meta AI Chat Automation – n8n | Popup Script
 * Manages UI state, prompt parsing, and communication with background/content scripts.
 */

const DOM = {
  promptInput: () => document.getElementById('promptInput'),
  fileInput: () => document.getElementById('fileInput'),
  fileName: () => document.getElementById('fileName'),
  totalPrompts: () => document.getElementById('totalPrompts'),
  currentPrompt: () => document.getElementById('currentPrompt'),
  btnRun: () => document.getElementById('btnRun'),
  btnStop: () => document.getElementById('btnStop'),
  autoMode: () => document.getElementById('autoMode'),
  delayInput: () => document.getElementById('delayInput'),
  statusDot: () => document.getElementById('statusDot'),
  statusText: () => document.getElementById('statusText'),
  progressBar: () => document.getElementById('progressBar'),
  progressLabel: () => document.getElementById('progressLabel'),
  progressCount: () => document.getElementById('progressCount'),
  promptList: () => document.getElementById('promptList'),
  promptListContainer: () => document.getElementById('promptListContainer'),
  responsePreview: () => document.getElementById('responsePreview'),
  openSettings: () => document.getElementById('openSettings'),
  elapsedTime: () => document.getElementById('elapsedTime'),
};

let prompts = [];
let elapsedInterval = null;
let startTime = null;

// ── Init ──
document.addEventListener('DOMContentLoaded', () => {
  loadSettings();
  loadState();
  bindEvents();
});

function bindEvents() {
  DOM.promptInput().addEventListener('input', parsePrompts);
  DOM.fileInput().addEventListener('change', handleFileUpload);
  DOM.btnRun().addEventListener('click', startAutomation);
  DOM.btnStop().addEventListener('click', stopAutomation);
  DOM.openSettings().addEventListener('click', () => {
    chrome.runtime.openOptionsPage
      ? chrome.runtime.openOptionsPage()
      : window.open(chrome.runtime.getURL('settings.html'));
  });
}

// ── Settings ──
function loadSettings() {
  chrome.storage.sync.get(['delay', 'autoMode'], (data) => {
    if (data.delay) DOM.delayInput().value = data.delay;
    if (data.autoMode !== undefined) DOM.autoMode().checked = data.autoMode;
  });
}

// ── State ──
function loadState() {
  chrome.storage.local.get(['automationState', 'automationStartTime'], (data) => {
    const state = data.automationState;
    if (!state) return;
    if (state.prompts && state.prompts.length > 0) {
      prompts = state.prompts;
      DOM.promptInput().value = prompts.join('\n');
      DOM.totalPrompts().textContent = prompts.length;
    }
    updateUI(state);

    // Resume elapsed timer if still running
    const isRunning = state.status === 'running' || state.status === 'waiting';
    if (isRunning && data.automationStartTime) {
      startTime = data.automationStartTime;
      startElapsedTimer();
    }
  });
}

function updateUI(state) {
  if (!state) return;

  const status = state.status || 'idle';
  const current = state.currentIndex || 0;
  const total = state.totalPrompts || prompts.length;
  const lastResponse = state.lastResponse || '';
  const statePrompts = state.prompts || prompts;

  // Status dot & text
  const dot = DOM.statusDot();
  dot.className = 'status-dot ' + status.toLowerCase();
  DOM.statusText().textContent = capitalize(status);

  // Progress bar + labels
  const pct = total > 0 ? Math.round((current / total) * 100) : 0;
  DOM.progressBar().style.width = pct + '%';
  DOM.progressLabel().textContent = pct + '%';
  DOM.progressCount().textContent = `${current} / ${total}`;
  DOM.currentPrompt().textContent = `${current}/${total}`;
  DOM.totalPrompts().textContent = total;

  // Prompt list
  renderPromptList(statePrompts, current, status);

  // Response
  if (lastResponse) {
    DOM.responsePreview().textContent = lastResponse.substring(0, 150) + (lastResponse.length > 150 ? '…' : '');
  }


  // Buttons
  const isRunning = status === 'running' || status === 'waiting';
  DOM.btnRun().disabled = isRunning;
  DOM.btnStop().disabled = !isRunning;

  // Stop timer if done
  if (!isRunning && elapsedInterval) {
    clearInterval(elapsedInterval);
    elapsedInterval = null;
  }
}

function renderPromptList(promptsList, currentIndex, status) {
  const container = DOM.promptList();
  if (!container) return;
  if (!promptsList || promptsList.length === 0) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = promptsList.map((p, i) => {
    let iconClass = 'pending';
    let iconContent = '';
    let itemClass = '';

    if (i < currentIndex) {
      iconClass = 'success';
      iconContent = '✓';
      itemClass = 'done';
    } else if (i === currentIndex && (status === 'running' || status === 'waiting')) {
      iconClass = 'running';
      itemClass = 'active';
    } else if (i === currentIndex && status === 'error') {
      iconClass = 'error';
      iconContent = '✕';
      itemClass = 'active';
    }

    const truncated = p.length > 45 ? p.substring(0, 45) + '…' : p;

    return `<div class="prompt-item ${itemClass}">
      <span class="prompt-item-icon ${iconClass}">${iconContent}</span>
      <span class="prompt-item-index">${i + 1}.</span>
      <span class="prompt-item-text" title="${escapeHtml(p)}">${escapeHtml(truncated)}</span>
    </div>`;
  }).join('');

  // Auto-scroll to active item
  const activeItem = container.querySelector('.prompt-item.active');
  if (activeItem) {
    activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Elapsed Timer ──
function startElapsedTimer() {
  if (elapsedInterval) clearInterval(elapsedInterval);
  updateElapsed();
  elapsedInterval = setInterval(updateElapsed, 1000);
}

function updateElapsed() {
  if (!startTime) return;
  const diff = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  DOM.elapsedTime().textContent = `${m}:${s.toString().padStart(2, '0')}`;
}

function stopElapsedTimer() {
  if (elapsedInterval) { clearInterval(elapsedInterval); elapsedInterval = null; }
}

// ── Prompts ──
function parsePrompts() {
  const raw = DOM.promptInput().value.trim();
  prompts = raw.split('\n').map(l => l.trim()).filter(Boolean);
  DOM.totalPrompts().textContent = prompts.length;
  DOM.currentPrompt().textContent = `0/${prompts.length}`;
  DOM.progressCount().textContent = `0 / ${prompts.length}`;
  DOM.progressLabel().textContent = '0%';
  renderPromptList(prompts, -1, 'idle');
}

function handleFileUpload(e) {
  const file = e.target.files[0];
  if (!file) return;
  DOM.fileName().textContent = file.name;
  const reader = new FileReader();
  reader.onload = (ev) => {
    const text = ev.target.result;
    let lines;
    if (file.name.endsWith('.csv')) {
      lines = text.split('\n').map(l => l.replace(/^"|"$/g, '').trim()).filter(Boolean);
    } else {
      lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    }
    DOM.promptInput().value = lines.join('\n');
    parsePrompts();
  };
  reader.readAsText(file);
}

// ── Automation ──
async function startAutomation() {
  if (prompts.length === 0) {
    setStatus('error', 'No prompts to send.');
    return;
  }

  const delay = parseInt(DOM.delayInput().value, 10) || 3;
  const autoMode = DOM.autoMode().checked;

  chrome.storage.sync.set({ delay, autoMode });

  // Start elapsed timer
  startTime = Date.now();
  chrome.storage.local.set({ automationStartTime: startTime });
  startElapsedTimer();

  chrome.storage.sync.get(['successKeyword', 'requiredSuccessCount'], (settings) => {
    const successKeyword = settings.successKeyword || 'node executed successfully';
    const requiredSuccessCount = parseInt(settings.requiredSuccessCount, 10) || 2;

    const payload = {
      action: 'START_AUTOMATION',
      prompts,
      delay,
      autoMode,
      successKeyword,
      requiredSuccessCount,
    };

    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        setStatus('error', 'Failed to start: ' + chrome.runtime.lastError.message);
        stopElapsedTimer();
        return;
      }
      setStatus('running', 'Starting…');
    });
  });
}

function stopAutomation() {
  chrome.runtime.sendMessage({ action: 'STOP_AUTOMATION' }, () => {
    setStatus('idle', 'Stopped by user.');
    stopElapsedTimer();
  });
}

function setStatus(status, text) {
  const dot = DOM.statusDot();
  dot.className = 'status-dot ' + status;
  DOM.statusText().textContent = text || capitalize(status);
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ── Listen for state updates ──
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'STATE_UPDATE') {
    updateUI(msg.state);
  }
});
