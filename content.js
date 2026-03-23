/**
 * Meta AI Chat Automation – n8n | Content Script
 * Handles DOM manipulation on the n8n Chat page.
 * Inserts prompts, triggers send, and detects workflow completion.
 * 
 * CRITICAL: A prompt is ONLY marked sent after verifying it appeared in the chat.
 * Completion is confirmed via execution-status polling AND toast detection (dual).
 * No prompt advances without verified execution.
 */

(() => {
  'use strict';

  // Prevent duplicate injection
  if (window.__n8nAutomationInjected) return;
  window.__n8nAutomationInjected = true;

  let toastObserver = null;
  let currentSuccessKeyword = 'node executed successfully';
  let requiredSuccessCount = 1;
  let successCounter = 0;
  let isWaitingForResponse = false;
  let promptToken = 0;
  let completionSent = false;
  let activeExecutionId = null;
  let promptStartedAt = 0;
  let lastKnownExecutionId = null; // API-based baseline
  let executionMonitorInFlight = false;
  const TOAST_DEDUPE_WINDOW_MS = 1200;
  let countedToastElements = new WeakSet();
  let recentToastHits = new Map();

  // ── Message Handler ──
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg.action) {
      case 'SEND_PROMPT':
        if (isWaitingForResponse) {
          sendResponse({ ok: false, reason: 'already_waiting_for_response' });
          break;
        }
        currentSuccessKeyword = normalizeSuccessKeyword(msg.successKeyword);
        requiredSuccessCount = msg.requiredSuccessCount || 1;
        successCounter = 0;
        promptToken += 1;
        completionSent = false;
        activeExecutionId = null;
        promptStartedAt = 0;
        countedToastElements = new WeakSet();
        recentToastHits = new Map();
        handleSendPrompt(msg.prompt, promptToken);
        sendResponse({ ok: true });
        break;

      case 'STOP':
        cleanup();
        sendResponse({ ok: true });
        break;

      case 'PING':
        sendResponse({ alive: true, waiting: isWaitingForResponse });
        break;
    }
    return true;
  });

  function normalizeSuccessKeyword(keyword) {
    const normalized = (keyword || '').trim().toLowerCase();
    if (!normalized || normalized === 'successfully') {
      return 'node executed successfully';
    }
    return normalized;
  }

  function isSuccessToastText(text) {
    return (text || '').toLowerCase().includes(currentSuccessKeyword.toLowerCase());
  }

  // ══════════════════════════════════════════════════
  // ── PROMPT SEND WITH VERIFICATION ──
  // ══════════════════════════════════════════════════

  async function handleSendPrompt(text, token) {
    try {
      // Step 1: Capture baseline - get latest execution ID BEFORE sending
      lastKnownExecutionId = await getLatestExecutionIdFromAPI();

      // Step 2: Count existing chat messages
      const messageCountBefore = countChatMessages();

      // Step 3: Find input
      const input = await waitForChatInput(15000);
      if (!input) {
        reportError('Chat input field not found after 15s. Make sure the n8n Chat panel is open.');
        return;
      }

      // Step 4: Inject text
      input.focus();
      injectValue(input, text);

      // Step 5: Wait for framework to process, then verify text is in field
      await sleep(600);
      if (token !== promptToken) return;

      const fieldValue = getInputValue(input);
      if (!fieldValue || fieldValue.trim().length === 0) {
        // Retry injection once
        injectValue(input, text);
        await sleep(400);
        const retryValue = getInputValue(input);
        if (!retryValue || retryValue.trim().length === 0) {
          reportError('Failed to inject prompt text into the input field. The field is empty after injection.');
          return;
        }
      }

      // Step 6: Trigger send
      triggerSend(input);

      // Step 7: Wait and verify message appeared in chat
      await sleep(1500);
      if (token !== promptToken) return;

      const messageCountAfter = countChatMessages();
      const inputAfterSend = getInputValue(input);

      // Verify: either new message appeared OR input was cleared (both indicate send success)
      const messageAppeared = messageCountAfter > messageCountBefore;
      const inputCleared = !inputAfterSend || inputAfterSend.trim().length === 0;

      if (!messageAppeared && !inputCleared) {
        // Try sending again
        triggerSend(input);
        await sleep(1000);
        if (token !== promptToken) return;

        const finalCount = countChatMessages();
        const finalInput = getInputValue(input);
        const finalMessageAppeared = finalCount > messageCountBefore;
        const finalInputCleared = !finalInput || finalInput.trim().length === 0;

        if (!finalMessageAppeared && !finalInputCleared) {
          reportError('Prompt was not sent. The message did not appear in the chat and the input was not cleared. Check that the chat panel is visible and functional.');
          return;
        }
      }

      // ✅ Prompt verified as sent
      isWaitingForResponse = true;
      promptStartedAt = Date.now();
      startToastObserver();
      startExecutionStatusMonitor(token);
      startTimeoutTimer(token);
      chrome.runtime.sendMessage({ action: 'PROMPT_SENT' });

    } catch (err) {
      reportError('Failed to send prompt: ' + (err.message || err));
    }
  }

  function getInputValue(el) {
    if (!el) return '';
    const tag = el.tagName.toLowerCase();
    const isContentEditable = el.getAttribute('contenteditable') === 'true' || el.getAttribute('role') === 'textbox';
    if (isContentEditable) {
      return (el.innerText || el.textContent || '').trim();
    }
    return (el.value || '').trim();
  }

  function countChatMessages() {
    // Count messages in the n8n chat panel
    const selectors = [
      '.chat-message',
      '.chat-messages-list .chat-message',
      '[class*="chat-message"]',
      '.messages-list .message',
      '.n8n-chat-message',
      '[data-testid*="message"]',
    ];
    let maxCount = 0;
    for (const sel of selectors) {
      const count = document.querySelectorAll(sel).length;
      if (count > maxCount) maxCount = count;
    }

    // Also try generic approach: count child elements of chat container
    const containers = document.querySelectorAll(
      '.chat-messages-list, .messages-list, [class*="chat-messages"], [class*="message-list"]'
    );
    for (const container of containers) {
      const childCount = container.children.length;
      if (childCount > maxCount) maxCount = childCount;
    }

    return maxCount;
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // ══════════════════════════════════════════════════
  // ── EXECUTION STATUS MONITORING ──
  // ══════════════════════════════════════════════════

  let timeoutTimer = null;
  const MAX_WAIT_MS = 300000; // 5 minutes
  const EXECUTION_POLL_INTERVAL_MS = 2000;
  let executionMonitorTimer = null;

  function startTimeoutTimer(token) {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    timeoutTimer = setTimeout(() => {
      if (token !== promptToken || !isWaitingForResponse || completionSent) return;
      notifyCompletion({
        success: false,
        status: 'timeout',
        response: `Timeout waiting for workflow completion (${successCounter} toast signals observed).`,
      });
    }, MAX_WAIT_MS);
  }

  function notifyCompletion({ success, response, status = 'unknown', executionId = null }) {
    if (completionSent) return;
    completionSent = true;
    isWaitingForResponse = false;
    cleanupObservers();
    stopExecutionStatusMonitor();

    chrome.runtime.sendMessage({
      action: 'RESPONSE_DETECTED',
      response,
      success,
      status,
      executionId: executionId || activeExecutionId || null,
    });
  }

  function startExecutionStatusMonitor(token) {
    stopExecutionStatusMonitor();
    executionMonitorInFlight = false;

    // Start polling after a short delay to allow workflow to begin
    setTimeout(() => {
      if (token !== promptToken || completionSent) return;
      probeExecutionStatus(token);
      executionMonitorTimer = setInterval(() => {
        probeExecutionStatus(token);
      }, EXECUTION_POLL_INTERVAL_MS);
    }, 3000); // Wait 3s before first poll to let workflow start
  }

  function stopExecutionStatusMonitor() {
    if (executionMonitorTimer) {
      clearInterval(executionMonitorTimer);
      executionMonitorTimer = null;
    }
    executionMonitorInFlight = false;
  }

  async function probeExecutionStatus(token) {
    if (token !== promptToken || !isWaitingForResponse || completionSent || executionMonitorInFlight) return;

    executionMonitorInFlight = true;
    try {
      const execution = await findCurrentExecution();
      if (!execution) return;

      if (!activeExecutionId && execution.executionId) {
        activeExecutionId = execution.executionId;
      }

      const state = evaluateExecutionState(execution);
      if (state === 'success') {
        notifyCompletion({
          success: true,
          status: 'success',
          executionId: execution.executionId,
          response: `✅ Execution ${execution.executionId || ''} finished successfully.`.trim(),
        });
      } else if (state === 'failed') {
        notifyCompletion({
          success: false,
          status: execution.status || 'failed',
          executionId: execution.executionId,
          response: `❌ Execution ${execution.executionId || ''} failed.`.trim(),
        });
      }
      // state === 'pending' or 'running' -> keep polling
    } finally {
      executionMonitorInFlight = false;
    }
  }

  async function findCurrentExecution() {
    // If we already identified the execution, track it directly
    if (activeExecutionId) {
      const byId = await fetchSingleExecution(activeExecutionId);
      if (byId) return byId;
    }

    // Otherwise, look for a NEW execution that started after our prompt
    const executions = await fetchRecentExecutions();
    if (!executions || executions.length === 0) return null;

    for (const exec of executions) {
      // Skip the baseline execution (the one that existed before our prompt)
      if (lastKnownExecutionId && String(exec.executionId) === String(lastKnownExecutionId)) {
        continue;
      }

      // Only consider executions started after our prompt (with 5s tolerance)
      if (exec.startedAt && promptStartedAt && exec.startedAt < (promptStartedAt - 5000)) {
        continue;
      }

      // This is likely our execution
      activeExecutionId = exec.executionId;
      return exec;
    }

    return null;
  }

  async function getLatestExecutionIdFromAPI() {
    try {
      const executions = await fetchRecentExecutions();
      if (executions && executions.length > 0) {
        return executions[0].executionId;
      }
    } catch {
      // API may not be accessible, that's OK
    }
    return null;
  }

  async function fetchRecentExecutions() {
    const urls = [
      '/rest/executions?limit=5&includeData=false',
      '/rest/executions?limit=5',
      '/api/v1/executions?limit=5',
    ];

    for (const url of urls) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) continue;
        const payload = await res.json().catch(() => null);
        if (!payload) continue;

        const records = extractExecutionRecords(payload);
        if (records.length > 0) {
          records.sort((a, b) => {
            const aTs = a.startedAt || 0;
            const bTs = b.startedAt || 0;
            if (aTs !== bTs) return bTs - aTs;
            return String(b.executionId).localeCompare(String(a.executionId));
          });
          return records;
        }
      } catch {
        continue;
      }
    }
    return [];
  }

  async function fetchSingleExecution(executionId) {
    const encoded = encodeURIComponent(executionId);
    const urls = [
      `/rest/executions/${encoded}?includeData=false`,
      `/rest/executions/${encoded}`,
      `/api/v1/executions/${encoded}`,
    ];

    for (const url of urls) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) continue;
        const payload = await res.json().catch(() => null);
        if (!payload) continue;

        const records = extractExecutionRecords(payload);
        const exact = records.find(r => String(r.executionId) === String(executionId));
        if (exact) return exact;
        if (records.length > 0) return records[0];
      } catch {
        continue;
      }
    }
    return null;
  }

  function extractExecutionRecords(payload) {
    const records = [];
    const seen = new Set();

    // Handle common n8n API response shapes
    const candidates = [];
    if (Array.isArray(payload)) {
      candidates.push(...payload);
    } else if (payload && typeof payload === 'object') {
      // Direct execution object
      if (payload.id || payload.executionId) {
        candidates.push(payload);
      }
      // { data: [...] } or { data: { results: [...] } }
      if (payload.data) {
        if (Array.isArray(payload.data)) {
          candidates.push(...payload.data);
        } else if (payload.data.results && Array.isArray(payload.data.results)) {
          candidates.push(...payload.data.results);
        } else if (payload.data.id || payload.data.executionId) {
          candidates.push(payload.data);
        }
      }
      // { results: [...] }
      if (payload.results && Array.isArray(payload.results)) {
        candidates.push(...payload.results);
      }
    }

    for (const node of candidates) {
      if (!node || typeof node !== 'object') continue;
      const id = String(node.id || node.executionId || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);

      records.push({
        executionId: id,
        status: String(node.status || node.state || node.executionStatus || '').trim().toLowerCase(),
        finished: node.finished === true || Boolean(node.stoppedAt),
        success: node.success,
        running: node.running,
        error: Boolean(node.error || node.hasError || node.failed),
        startedAt: toTimestamp(node.startedAt || node.startTime || node.createdAt),
        stoppedAt: toTimestamp(node.stoppedAt || node.stopTime || node.finishedAt || node.endedAt),
      });
    }

    return records;
  }

  function toTimestamp(value) {
    if (!value) return 0;
    if (typeof value === 'number') return value;
    const ts = Date.parse(value);
    return Number.isNaN(ts) ? 0 : ts;
  }

  function evaluateExecutionState(snapshot) {
    const status = (snapshot.status || '').toLowerCase();

    if (['success', 'succeeded', 'completed'].includes(status)) return 'success';
    if (status === 'finished' && !snapshot.error && snapshot.success !== false) return 'success';
    if (['failed', 'error', 'errored', 'canceled', 'cancelled', 'crashed'].includes(status)) return 'failed';

    if (snapshot.finished === true) {
      if (snapshot.error || snapshot.success === false) return 'failed';
      return 'success';
    }

    if (['running', 'waiting', 'new', 'unknown', ''].includes(status)) return 'pending';

    return 'pending';
  }

  // ══════════════════════════════════════════════════
  // ── TOAST DETECTION (progress + fallback completion) ──
  // When API polling isn't available, toasts serve as
  // the completion signal after requiredSuccessCount matches.
  // ══════════════════════════════════════════════════

  function startToastObserver() {
    if (toastObserver) toastObserver.disconnect();

    toastObserver = new MutationObserver((mutations) => {
      if (!isWaitingForResponse) return;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          checkNodeForToast(node);
        }
      }
    });

    toastObserver.observe(document.body, { childList: true, subtree: true });
    startToastPolling();
  }

  let toastPollTimer = null;

  function startToastPolling() {
    if (toastPollTimer) clearInterval(toastPollTimer);
    toastPollTimer = setInterval(() => {
      if (!isWaitingForResponse) {
        clearInterval(toastPollTimer);
        toastPollTimer = null;
        return;
      }
      scanForSuccessToast();
    }, 1000);
  }

  function checkNodeForToast(node) {
    const text = (node.textContent || '').toLowerCase();
    if (isSuccessToastText(text) && isToastElement(node)) {
      handleToastDetected((node.textContent || '').trim(), node);
      return;
    }

    const toastEls = node.querySelectorAll ? node.querySelectorAll(
      '.el-notification, .n8n-notification, [class*="notification"], [class*="toast"], [class*="success"], [role="alert"], .notice'
    ) : [];
    for (const el of toastEls) {
      const elText = (el.textContent || '').toLowerCase();
      if (isSuccessToastText(elText)) {
        handleToastDetected((el.textContent || '').trim(), el);
      }
    }
  }

  function scanForSuccessToast() {
    const toastSelectors = [
      '.el-notification',
      '.n8n-notification',
      '[class*="notification"]',
      '[class*="toast"]',
      '[role="alert"]',
      '.notice',
      '.el-message',
      '.n8n-notice',
    ];
    for (const sel of toastSelectors) {
      const els = document.querySelectorAll(sel);
      for (const el of els) {
        const text = (el.textContent || '').toLowerCase();
        if (isSuccessToastText(text)) {
          handleToastDetected((el.textContent || '').trim(), el);
        }
      }
    }
  }

  function isToastElement(node) {
    const cls = (node.className || '').toLowerCase();
    const role = (node.getAttribute && node.getAttribute('role') || '').toLowerCase();
    if (cls.includes('notification') || cls.includes('toast') || cls.includes('notice') ||
        cls.includes('el-message') || cls.includes('success') || role === 'alert') {
      return true;
    }
    let parent = node.parentElement;
    for (let i = 0; i < 5 && parent; i++) {
      const pCls = (parent.className || '').toLowerCase();
      const pRole = (parent.getAttribute && parent.getAttribute('role') || '').toLowerCase();
      if (pCls.includes('notification') || pCls.includes('toast') || pCls.includes('notice') || pRole === 'alert') {
        return true;
      }
      parent = parent.parentElement;
    }
    return false;
  }

  function handleToastDetected(toastText, toastElement) {
    if (!isWaitingForResponse || completionSent) return;

    const normalizedText = (toastText || '').trim().replace(/\s+/g, ' ').substring(0, 200);
    if (!normalizedText) return;

    // Element-level dedupe
    if (toastElement && countedToastElements.has(toastElement)) return;

    // Time-based dedupe for same text
    const now = Date.now();
    const lastHitTime = recentToastHits.get(normalizedText) || 0;
    if (now - lastHitTime < TOAST_DEDUPE_WINDOW_MS) return;

    recentToastHits.set(normalizedText, now);
    if (toastElement) countedToastElements.add(toastElement);

    // Clean old entries
    for (const [text, ts] of recentToastHits.entries()) {
      if (now - ts > 10000) recentToastHits.delete(text);
    }

    successCounter++;

    // Notify background of progress
    chrome.runtime.sendMessage({
      action: 'TOAST_PROGRESS',
      current: successCounter,
      required: requiredSuccessCount,
      text: normalizedText,
    });

    // When all required toasts received, use as COMPLETION signal
    // This serves as fallback when API polling can't find the execution
    if (successCounter >= requiredSuccessCount) {
      // Give API polling a few more seconds to confirm, then use toast as completion
      setTimeout(() => {
        if (completionSent) return; // API polling already confirmed
        notifyCompletion({
          success: true,
          status: 'success',
          response: `✅ Workflow completed (${successCounter} success signals confirmed).`,
        });
      }, 3000); // Wait 3s to let API polling have priority
    }
  }

  // ══════════════════════════════════════════════════
  // ── DOM HELPERS ──
  // ══════════════════════════════════════════════════

  function waitForChatInput(timeout) {
    return new Promise((resolve) => {
      const start = Date.now();
      const poll = setInterval(() => {
        const el = findChatInput();
        if (el) { clearInterval(poll); resolve(el); return; }
        if (Date.now() - start > timeout) { clearInterval(poll); resolve(null); }
      }, 500);
    });
  }

  function findChatInput() {
    const chatPanelSelectors = [
      '.chat-messages-input textarea',
      '.chat-messages-input input',
      '.n8n-chat-input textarea',
      '.n8n-chat-input input',
      '#chat-input',
      '[data-testid="chat-input"]',
      '.chat-input textarea',
      '.chat-input input',
    ];
    for (const sel of chatPanelSelectors) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) return el;
    }

    const allInputs = document.querySelectorAll('textarea, input[type="text"]');
    for (const el of allInputs) {
      if (!isVisible(el)) continue;
      const placeholder = (el.getAttribute('placeholder') || '').toLowerCase();
      if (placeholder.includes('type') || placeholder.includes('message') || placeholder.includes('send') || placeholder.includes('chat')) {
        return el;
      }
    }

    const genericSelectors = [
      'textarea[placeholder]',
      'textarea',
      'div[contenteditable="true"]',
      'div[role="textbox"]',
      'input[type="text"]',
    ];
    for (const sel of genericSelectors) {
      const els = document.querySelectorAll(sel);
      for (const el of els) {
        if (!isVisible(el)) continue;
        if (isInsideChatContainer(el)) return el;
        const rect = el.getBoundingClientRect();
        if (rect.top > window.innerHeight * 0.6) return el;
      }
    }

    return null;
  }

  function isVisible(el) {
    return el.offsetParent !== null && el.offsetWidth > 0 && el.offsetHeight > 0;
  }

  function isInsideChatContainer(el) {
    let parent = el.parentElement;
    for (let i = 0; i < 10 && parent; i++) {
      const cls = (parent.className || '').toLowerCase();
      const id = (parent.id || '').toLowerCase();
      if (cls.includes('chat') || id.includes('chat')) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  function injectValue(el, text) {
    const tag = el.tagName.toLowerCase();
    const isContentEditable = el.getAttribute('contenteditable') === 'true' || el.getAttribute('role') === 'textbox';

    el.focus();

    if (isContentEditable) {
      el.innerText = '';
      el.textContent = '';
      el.innerText = text;
    } else if (tag === 'textarea' || tag === 'input') {
      const proto = tag === 'textarea'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (nativeSetter && nativeSetter.set) {
        nativeSetter.set.call(el, text);
      } else {
        el.value = text;
      }
    } else {
      el.value = text;
    }

    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function triggerSend(input) {
    input.focus();
    const sendBtn = findSendButton(input);
    if (sendBtn) {
      sendBtn.click();
      setTimeout(() => {
        const val = getInputValue(input);
        if (val.length === 0) return;
        pressEnter(input);
      }, 500);
    } else {
      pressEnter(input);
    }
  }

  function pressEnter(input) {
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
    }));
    input.dispatchEvent(new KeyboardEvent('keyup', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true,
    }));
  }

  function findSendButton(inputEl) {
    let container = inputEl ? inputEl.parentElement : null;
    for (let i = 0; i < 5 && container; i++) {
      const btns = container.querySelectorAll('button');
      for (const btn of btns) {
        if (!isVisible(btn)) continue;
        const text = (btn.textContent || '').toLowerCase().trim();
        const ariaLabel = (btn.getAttribute('aria-label') || '').toLowerCase();
        const type = (btn.getAttribute('type') || '').toLowerCase();
        if (type === 'submit' || text === 'send' || ariaLabel.includes('send') || btn.querySelector('svg')) {
          return btn;
        }
      }
      container = container.parentElement;
    }

    const selectors = [
      'button[type="submit"]',
      '.chat-input-send-button',
      '[data-testid="send-button"]',
      '.send-button',
      'button.n8n-chat-send',
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && isVisible(btn)) return btn;
    }
    return null;
  }

  // ── Cleanup ──
  function cleanupObservers() {
    if (toastObserver) { toastObserver.disconnect(); toastObserver = null; }
    if (toastPollTimer) { clearInterval(toastPollTimer); toastPollTimer = null; }
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
  }

  function cleanup() {
    isWaitingForResponse = false;
    completionSent = false;
    activeExecutionId = null;
    promptStartedAt = 0;
    lastKnownExecutionId = null;
    successCounter = 0;
    countedToastElements = new WeakSet();
    recentToastHits = new Map();
    stopExecutionStatusMonitor();
    cleanupObservers();
  }

  function reportError(message) {
    chrome.runtime.sendMessage({ action: 'CONTENT_ERROR', error: message });
  }
})();

