/**
 * Meta AI Chat Automation – n8n | Background Service Worker
 * Orchestrates the automation loop, manages state, and relays messages.
 * Uses chrome.alarms exclusively for all timing (immune to tab switching & throttling).
 * 
 * STRICT SEQUENTIAL FLOW:
 * Prompt → Wait for ALL success toasts → Mark Done → Delay → Next Prompt
 * No overlapping executions allowed.
 */

const DEFAULT_SUCCESS_KEYWORD = 'node executed successfully';

let automationState = {
  isRunning: false,
  status: 'idle',
  prompts: [],
  currentIndex: 0,
  totalPrompts: 0,
  delay: 3,
  autoMode: true,
  successKeyword: DEFAULT_SUCCESS_KEYWORD,
  requiredSuccessCount: 2,
  lastResponse: '',
  tabId: null,
  promptInFlight: false, // Lock: true when a prompt is sent and waiting for completion
};

// ── Alarm Names ──
const KEEPALIVE_ALARM = 'keepalive';
const NEXT_PROMPT_ALARM = 'next-prompt';
const HEALTH_CHECK_ALARM = 'health-check';
const INIT_SEND_ALARM = 'init-send';

// ── Keep-alive alarm ──
function startKeepAlive() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
}

function stopKeepAlive() {
  chrome.alarms.clear(KEEPALIVE_ALARM);
}

// ── Health check ──
function startHealthCheck() {
  chrome.alarms.create(HEALTH_CHECK_ALARM, { periodInMinutes: 0.05 });
}

function stopHealthCheck() {
  chrome.alarms.clear(HEALTH_CHECK_ALARM);
}

// ── Alarm Handler ──
chrome.alarms.onAlarm.addListener((alarm) => {
  switch (alarm.name) {
    case KEEPALIVE_ALARM:
      if (automationState.isRunning && automationState.tabId) {
        chrome.tabs.get(automationState.tabId, (tab) => {
          if (chrome.runtime.lastError || !tab) {
            automationState.isRunning = false;
            automationState.status = 'error';
            automationState.promptInFlight = false;
            automationState.lastResponse = 'Target tab was closed.';
            broadcastState();
            persistState();
            stopAllAlarms();
          }
        });
      }
      break;

    case NEXT_PROMPT_ALARM:
      if (automationState.isRunning && !automationState.promptInFlight) {
        sendNextPrompt();
      }
      break;

    case HEALTH_CHECK_ALARM:
      if (automationState.isRunning && automationState.tabId) {
        chrome.tabs.sendMessage(automationState.tabId, { action: 'PING' }).catch(() => {});
      }
      break;

    case INIT_SEND_ALARM:
      if (automationState.isRunning && !automationState.promptInFlight) {
        sendNextPrompt();
      }
      break;
  }
});

function stopAllAlarms() {
  stopKeepAlive();
  stopHealthCheck();
  chrome.alarms.clear(NEXT_PROMPT_ALARM);
  chrome.alarms.clear(INIT_SEND_ALARM);
}

// ── Restore state on service worker startup ──
chrome.storage.local.get('automationStateFull', (data) => {
  if (data.automationStateFull && data.automationStateFull.isRunning) {
    automationState = { ...automationState, ...data.automationStateFull };
    startKeepAlive();
    startHealthCheck();
    broadcastState();
    // Only resume if not currently waiting for a response
    if (
      automationState.tabId &&
      automationState.currentIndex < automationState.totalPrompts &&
      !automationState.promptInFlight
    ) {
      chrome.alarms.create(INIT_SEND_ALARM, { delayInMinutes: 0.05 });
    }
  }
});

// ── Open Side Panel on extension icon click ──
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ── Message Handler ──
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.action) {
    case 'START_AUTOMATION':
      handleStart(msg);
      sendResponse({ ok: true });
      break;

    case 'STOP_AUTOMATION':
      handleStop();
      sendResponse({ ok: true });
      break;

    case 'PROMPT_SENT':
      // Prompt was injected into the chat — now waiting for workflow completion
      automationState.status = 'waiting';
      automationState.promptInFlight = true;
      automationState.lastResponse = `Prompt ${automationState.currentIndex + 1}/${automationState.totalPrompts} sent. Waiting for workflow completion...`;
      broadcastState();
      persistState();
      break;

    case 'TOAST_PROGRESS':
      automationState.lastResponse = `Workflow ${msg.current}/${msg.required} done: ${msg.text}`;
      automationState.status = 'waiting';
      broadcastState();
      break;

    case 'RESPONSE_DETECTED':
      handleResponseDetected(msg);
      break;

    case 'CONTENT_ERROR':
      handleContentError(msg);
      break;

    case 'GET_STATE':
      sendResponse({
        type: 'STATE_UPDATE',
        state: {
          status: automationState.status,
          currentIndex: automationState.currentIndex,
          totalPrompts: automationState.totalPrompts,
          lastResponse: automationState.lastResponse,
          prompts: automationState.prompts,
        },
      });
      break;
  }
  return true;
});

// ── Content Error Handler ──
function handleContentError(msg) {
  automationState.status = 'error';
  automationState.promptInFlight = false;
  automationState.lastResponse = msg.error || 'Injection Failed';

  if (automationState.autoMode && automationState.isRunning) {
    automationState.currentIndex++;
    broadcastState();
    persistState();
    if (automationState.currentIndex < automationState.totalPrompts) {
      scheduleNextPrompt();
    } else {
      automationState.status = 'completed';
      automationState.isRunning = false;
      automationState.lastResponse = 'All Prompts Completed (with errors)';
      broadcastState();
      persistState();
      stopAllAlarms();
    }
  } else {
    automationState.isRunning = false;
    broadcastState();
    persistState();
    stopAllAlarms();
  }
}

// ── Start ──
async function handleStart(msg) {
  if (automationState.isRunning) return;

  automationState = {
    isRunning: true,
    status: 'running',
    prompts: msg.prompts,
    currentIndex: 0,
    totalPrompts: msg.prompts.length,
    delay: msg.delay || 3,
    autoMode: msg.autoMode !== false,
    successKeyword: sanitizeSuccessKeyword(msg.successKeyword),
    requiredSuccessCount: msg.requiredSuccessCount || 2,
    lastResponse: '',
    tabId: null,
    promptInFlight: false,
  };

  startKeepAlive();
  startHealthCheck();
  persistState();
  broadcastState();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) {
      throw new Error('No active tab found.');
    }

    automationState.tabId = tab.id;
    persistState();
    await waitForTabComplete(tab.id);

    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js'],
      });
    } catch (e) {
      // Content script may already be injected
    }

    chrome.alarms.create(INIT_SEND_ALARM, { delayInMinutes: 0.015 });
  } catch (err) {
    automationState.status = 'error';
    automationState.lastResponse = 'Injection Failed: ' + err.message;
    automationState.isRunning = false;
    automationState.promptInFlight = false;
    broadcastState();
    persistState();
    stopAllAlarms();
  }
}

// ── Wait for tab to finish loading ──
function waitForTabComplete(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (tab.status === 'complete') {
        resolve();
        return;
      }
      const listener = (id, changeInfo) => {
        if (id === tabId && changeInfo.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }, 30000);
    });
  });
}

// ── Stop ──
function handleStop() {
  automationState.isRunning = false;
  automationState.status = 'idle';
  automationState.promptInFlight = false;
  broadcastState();
  persistState();
  stopAllAlarms();

  if (automationState.tabId) {
    chrome.tabs.sendMessage(automationState.tabId, { action: 'STOP' }).catch(() => {});
  }
}

// ── Schedule Next Prompt (alarm-based, ONLY after success confirmation) ──
function scheduleNextPrompt() {
  const delayMinutes = automationState.delay / 60;
  chrome.alarms.create(NEXT_PROMPT_ALARM, { delayInMinutes: Math.max(delayMinutes, 0.017) });
  automationState.status = 'delaying';
  automationState.lastResponse = `✅ Prompt done! Waiting ${automationState.delay}s before next prompt...`;
  broadcastState();
  persistState();
}

// ── Response Detected ──
let lastResponseTime = 0;
function handleResponseDetected(msg) {
  if (!automationState.isRunning) return;

  // Release the in-flight lock
  automationState.promptInFlight = false;

  if (msg.success !== true) {
    // Timeout or failure
    if (automationState.autoMode) {
      automationState.currentIndex++;
      if (automationState.currentIndex >= automationState.totalPrompts) {
        automationState.status = 'completed';
        automationState.isRunning = false;
        automationState.lastResponse = 'All Prompts Completed (some timed out)';
        broadcastState();
        persistState();
        stopAllAlarms();
      } else {
        automationState.lastResponse = msg.response || 'Prompt timed out, skipping to next...';
        broadcastState();
        persistState();
        scheduleNextPrompt();
      }
    } else {
      automationState.status = 'error';
      automationState.lastResponse = msg.response || 'Workflow did not complete successfully.';
      automationState.isRunning = false;
      broadcastState();
      persistState();
      stopAllAlarms();
    }
    return;
  }

  // ── SUCCESS: All required workflow toasts confirmed ──
  const now = Date.now();
  if (now - lastResponseTime < 2000) return;
  lastResponseTime = now;

  automationState.lastResponse = msg.response || '✅ Workflow executed successfully!';
  automationState.currentIndex++;
  broadcastState();
  persistState();

  if (automationState.currentIndex >= automationState.totalPrompts) {
    automationState.status = 'completed';
    automationState.isRunning = false;
    automationState.lastResponse = '🎉 All Prompts Completed Successfully!';
    broadcastState();
    persistState();
    stopAllAlarms();
    return;
  }

  if (automationState.autoMode) {
    scheduleNextPrompt();
  } else {
    automationState.status = 'success';
    automationState.lastResponse = msg.response || '✅ Workflow completed. Waiting for manual trigger.';
    broadcastState();
    persistState();
  }
}

// ── Send Prompt ──
async function sendNextPrompt() {
  if (!automationState.isRunning) return;
  // CRITICAL: Block if a prompt is already in-flight
  if (automationState.promptInFlight) return;

  if (automationState.currentIndex >= automationState.totalPrompts) {
    automationState.status = 'completed';
    automationState.isRunning = false;
    automationState.lastResponse = '🎉 All Prompts Completed Successfully!';
    broadcastState();
    persistState();
    stopAllAlarms();
    return;
  }

  // Verify the target tab still exists
  try {
    await new Promise((resolve, reject) => {
      chrome.tabs.get(automationState.tabId, (tab) => {
        if (chrome.runtime.lastError || !tab) {
          reject(new Error('Target tab no longer exists.'));
        } else {
          resolve();
        }
      });
    });
  } catch (e) {
    automationState.status = 'error';
    automationState.lastResponse = 'Target tab was closed. Please restart.';
    automationState.isRunning = false;
    automationState.promptInFlight = false;
    broadcastState();
    persistState();
    stopAllAlarms();
    return;
  }

  const prompt = automationState.prompts[automationState.currentIndex];
  automationState.status = 'running';
  // Do NOT set promptInFlight here - only set it when content script confirms PROMPT_SENT
  broadcastState();
  persistState();

  // Re-inject content script to ensure it's alive
  try {
    await chrome.scripting.executeScript({
      target: { tabId: automationState.tabId },
      files: ['content.js'],
    });
  } catch (e) {
    // Already injected
  }

  // Set a safety timeout: if PROMPT_SENT is not received within 30s, the prompt failed
  const sendTimeoutId = setTimeout(() => {
    if (!automationState.promptInFlight && automationState.isRunning) {
      // Content script never confirmed sending
      automationState.status = 'error';
      automationState.lastResponse = 'Prompt injection timed out - content script did not confirm send.';
      if (automationState.autoMode) {
        automationState.currentIndex++;
        broadcastState();
        persistState();
        if (automationState.currentIndex < automationState.totalPrompts) {
          scheduleNextPrompt();
        } else {
          automationState.status = 'completed';
          automationState.isRunning = false;
          broadcastState();
          persistState();
          stopAllAlarms();
        }
      } else {
        automationState.isRunning = false;
        broadcastState();
        persistState();
        stopAllAlarms();
      }
    }
  }, 30000);

  setTimeout(() => {
    chrome.tabs.sendMessage(automationState.tabId, {
      action: 'SEND_PROMPT',
      prompt,
      successKeyword: automationState.successKeyword,
      requiredSuccessCount: automationState.requiredSuccessCount,
    }).catch((err) => {
      clearTimeout(sendTimeoutId);
      automationState.status = 'error';
      automationState.promptInFlight = false;
      automationState.lastResponse = 'Send Failed: ' + err.message;
      if (automationState.autoMode) {
        automationState.currentIndex++;
        broadcastState();
        persistState();
        if (automationState.currentIndex < automationState.totalPrompts) {
          scheduleNextPrompt();
        } else {
          automationState.status = 'completed';
          automationState.isRunning = false;
          broadcastState();
          persistState();
          stopAllAlarms();
        }
      } else {
        automationState.isRunning = false;
        broadcastState();
        persistState();
        stopAllAlarms();
      }
    });
  }, 500);
}

// ── Helpers ──
function sanitizeSuccessKeyword(keyword) {
  const normalized = (keyword || '').trim().toLowerCase();
  if (!normalized || normalized === 'successfully') {
    return DEFAULT_SUCCESS_KEYWORD;
  }
  return normalized;
}

function broadcastState() {
  const stateMsg = {
    type: 'STATE_UPDATE',
    state: {
      status: automationState.status,
      currentIndex: automationState.currentIndex,
      totalPrompts: automationState.totalPrompts,
      lastResponse: automationState.lastResponse,
      prompts: automationState.prompts,
    },
  };
  chrome.runtime.sendMessage(stateMsg).catch(() => {});
}

function persistState() {
  chrome.storage.local.set({
    automationStateFull: {
      isRunning: automationState.isRunning,
      status: automationState.status,
      currentIndex: automationState.currentIndex,
      totalPrompts: automationState.totalPrompts,
      lastResponse: automationState.lastResponse,
      prompts: automationState.prompts,
      tabId: automationState.tabId,
      delay: automationState.delay,
      autoMode: automationState.autoMode,
      successKeyword: automationState.successKeyword,
      requiredSuccessCount: automationState.requiredSuccessCount,
      promptInFlight: automationState.promptInFlight,
    },
    automationState: {
      status: automationState.status,
      currentIndex: automationState.currentIndex,
      totalPrompts: automationState.totalPrompts,
      lastResponse: automationState.lastResponse,
      prompts: automationState.prompts,
    },
  });
}
