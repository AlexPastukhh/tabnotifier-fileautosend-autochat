(function (root, factory) {
  const api = factory(root.ChatGPTTabNotifier || {});
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.ChatGPTTabNotifier = Object.assign(root.ChatGPTTabNotifier || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const ORIGIN = 'http://127.0.0.1:18760';
  const MIN_POLL_MS = 5000;
  const MAX_TEXT_BYTES = 64 * 1024;
  const CONVERSATION_RE = /^[A-Za-z0-9~_-]{8,100}$/;
  const COMPLETION_RE = /^[A-Za-z0-9_-]{8,100}$/;
  const COMMAND_ID_RE = /^[A-Za-z0-9_-]{8,100}$/;
  const SEND_SOURCE = 'effective-work-autochat';
  const SEND_DWELL_MS = 2000;
  const SEND_TIMEOUT_MS = 10000;
  const SAFETY_TIMEOUT_MS = 15000;
  const MAX_HANDLED = 100;

  function utf8Length(value) {
    try { return new TextEncoder().encode(value).length; } catch (_) { return value.length; }
  }

  function validConversationId(value) {
    return typeof value === 'string' && CONVERSATION_RE.test(value);
  }

  function makeCompletionId(now, serial) {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        return 'ewc-' + crypto.randomUUID();
    } catch (_) {}
    const clock = Number.isFinite(Number(now)) ? Number(now).toString(36) : '0';
    const random = Math.random().toString(36).slice(2, 12);
    return `ewc-${clock}-${serial.toString(36)}-${random}`;
  }

  function createEffectiveWorkAutoChat({
    queue,
    request,
    getConversationId = deps.currentChatId,
    isGenerating = deps.isGenerating,
    findComposerContext = deps.findComposerContext,
    canExecute = () => true,
    now = () => Date.now(),
    report = () => {}
  } = {}) {
    let pollPending = false;
    let lastCheck = -Infinity;
    let active = null;
    let completionSerial = 0;
    let lastStatus = '';
    const handled = new Set();

    function reportStatus(status) {
      lastStatus = String(status || '');
      try { report(lastStatus); } catch (_) {}
    }

    function ack(command, status, reason = null) {
      if (!command || typeof command.id !== 'string' || !COMMAND_ID_RE.test(command.id)) return;
      try {
        if (typeof request !== 'function') return;
        request({
          method: 'POST',
          url: ORIGIN + '/api/autochat/ack',
          headers: {'Content-Type': 'application/json'},
          data: JSON.stringify({
            command_id: command.id,
            conversation_id: String(command.conversation_id || ''),
            status,
            ...(reason ? {reason} : {})
          }),
          timeout: 3000,
          onload() {}, onerror() {}, ontimeout() {}
        });
      } catch (_) {}
    }

    function ackOnce(item, status, reason = null) {
      if (!item || item.acked) return;
      item.acked = true;
      ack(item.command, status, reason);
      reportStatus(status);
    }

    function refuse(command, reason) {
      ack(command, 'refused', reason);
      reportStatus('refused');
    }

    function rememberCommand(commandId) {
      handled.add(commandId);
      while (handled.size > MAX_HANDLED) {
        const oldest = handled.values().next().value;
        handled.delete(oldest);
      }
    }

    function removeQueueItem(item) {
      if (!item?.itemId) return;
      try { queue?.remove?.(item.itemId); } catch (_) {}
    }

    function clearActiveTimer(item) {
      if (item?.startTimer) {
        try { clearTimeout(item.startTimer); } catch (_) {}
        item.startTimer = null;
      }
      if (item?.timer) {
        try { clearTimeout(item.timer); } catch (_) {}
        item.timer = null;
      }
    }

    function normalizeDelayMs(value, fallback, maxMs) {
      if (value === undefined || value === null || value === '') return fallback;
      const number = Number(value);
      if (!Number.isFinite(number)) return fallback;
      return Math.max(0, Math.min(maxMs, Math.round(number)));
    }

    function hasForeignDraft(context) {
      if (typeof queue?.readNativeDraft === 'function') {
        const draft = queue.readNativeDraft();
        if (typeof draft === 'string' && draft.trim()) return true;
      }
      const composer = context?.composer;
      if (!composer) return false;
      const text = typeof composer.value === 'string'
        ? composer.value
        : (typeof composer.innerText === 'string' ? composer.innerText : composer.textContent);
      return typeof text === 'string' && Boolean(text.trim());
    }

    function refusalReason(command, snapshot) {
      if (getConversationId?.() !== snapshot) return 'conversation_changed';
      const context = findComposerContext?.();
      const composer = context?.composer;
      if (!composer || composer.isConnected === false || composer.disabled || composer.readOnly)
        return 'composer_unavailable';
      if (queue?.isWaitingToSend?.() || queue?.isInsertingOnly?.() || queue?.hasQueued?.())
        return 'queue_busy';
      if (hasForeignDraft(context)) return 'draft_present';
      if (isGenerating?.()) return 'generation_active';
      if (canExecute?.(context) === false) return 'busy';
      if (!queue || typeof queue.add !== 'function' || typeof queue.sendNow !== 'function')
        return 'queue_unavailable';
      if (utf8Length(command.text) > MAX_TEXT_BYTES) return 'text_too_large';
      return '';
    }

    function executeCommand(command, snapshot) {
      if (!command || typeof command !== 'object') return;
      if (typeof command.id !== 'string' || !COMMAND_ID_RE.test(command.id)) return;
      if (command.conversation_id !== snapshot) return;
      if (handled.has(command.id)) return;
      rememberCommand(command.id);
      if (command.mode !== 'send' || typeof command.text !== 'string' || !command.text.trim()) {
        refuse(command, 'invalid_command');
        return;
      }
      if (active) {
        refuse(command, 'busy');
        return;
      }
      if (getConversationId?.() !== snapshot) {
        refuse(command, 'conversation_changed');
        return;
      }
      const expiresAt = Number(command.expires_at);
      if (!Number.isFinite(expiresAt) || now() / 1000 > expiresAt) {
        refuse(command, 'expired');
        return;
      }
      if (utf8Length(command.text) > MAX_TEXT_BYTES) {
        refuse(command, 'text_too_large');
        return;
      }
      const reason = refusalReason(command, snapshot);
      if (reason) {
        refuse(command, reason);
        return;
      }
      const insertDelayMs = normalizeDelayMs(command.insert_delay_ms, 0, 5000);
      const sendDelayMs = normalizeDelayMs(command.send_delay_ms, SEND_DWELL_MS, 5000);
      const item = {
        command,
        itemId: null,
        acked: false,
        clicked: false,
        timer: null,
        startTimer: null
      };
      active = item;
      item.timer = setTimeout(() => {
        if (active !== item) return;
        if (!item.acked) {
          if (item.clicked) ackOnce(item, 'send_initiated');
          else ackOnce(item, 'refused', 'send_timeout');
        }
        removeQueueItem(item);
        clearActiveTimer(item);
        active = null;
      }, SAFETY_TIMEOUT_MS + insertDelayMs + sendDelayMs);
      const startQueueSend = () => {
        if (active !== item) return;
        item.startTimer = null;
        if (getConversationId?.() !== snapshot) {
          if (!item.acked) ackOnce(item, 'refused', 'conversation_changed');
          clearActiveTimer(item);
          active = null;
          return;
        }
        const delayedReason = refusalReason(command, snapshot);
        if (delayedReason) {
          if (!item.acked) ackOnce(item, 'refused', delayedReason);
          clearActiveTimer(item);
          active = null;
          return;
        }
        let itemId = null;
        try {
          itemId = queue.add(command.text);
        } catch (_) {
          itemId = null;
        }
        if (!itemId) {
          if (!item.acked) ackOnce(item, 'refused', 'queue_add_failed');
          clearActiveTimer(item);
          active = null;
          return;
        }
        item.itemId = itemId;
        try {
          queue.sendNow(itemId, {
            source: SEND_SOURCE,
            allowWhileGenerating: false,
            timeoutMs: Math.max(SEND_TIMEOUT_MS, 8000 + sendDelayMs),
            minComposerDwellMs: sendDelayMs
          });
        } catch (_) {
          clearActiveTimer(item);
          removeQueueItem(item);
          active = null;
          ackOnce(item, 'refused', 'send_exception');
        }
      };
      if (insertDelayMs > 0) {
        item.startTimer = setTimeout(startQueueSend, insertDelayMs);
      } else {
        startQueueSend();
      }
    }

    function canSendNow() {
      return Boolean(active && getConversationId?.() === active.command.conversation_id);
    }

    function onSendAttempt(info) {
      if (!active || info?.source !== SEND_SOURCE) return;
      if (!Array.isArray(info.itemIds) || !info.itemIds.includes(active.itemId)) return;
      active.clicked = true;
      ackOnce(active, 'send_initiated');
    }

    function handleQueueResult(info) {
      if (!active || info?.source !== SEND_SOURCE) return;
      if (!Array.isArray(info.itemIds) || !info.itemIds.includes(active.itemId)) return;
      const item = active;
      if (info.status === 'failed') {
        if (!item.acked) ackOnce(item, 'refused', 'send_failed');
      } else if (!item.acked) {
        item.clicked = true;
        ackOnce(item, 'send_initiated');
      }
      if (info.status !== 'sent') removeQueueItem(item);
      clearActiveTimer(item);
      active = null;
    }

    function notifyResponseFinished(options = {}) {
      const conversationId = options.conversationId ?? getConversationId?.();
      if (!validConversationId(conversationId) || typeof request !== 'function') return false;
      completionSerial += 1;
      const supplied = options.completionId;
      const completionId = typeof supplied === 'string' && COMPLETION_RE.test(supplied)
        ? supplied
        : makeCompletionId(now(), completionSerial);
      if (!COMPLETION_RE.test(completionId)) return false;
      try {
        request({
          method: 'POST',
          url: ORIGIN + '/api/autochat/response-finished',
          headers: {'Content-Type': 'application/json'},
          data: JSON.stringify({
            conversation_id: conversationId,
            completion_id: completionId
          }),
          timeout: 3000,
          onload() {}, onerror() {}, ontimeout() {}
        });
        return true;
      } catch (_) {
        return false;
      }
    }

    function check() {
      if (pollPending || active || typeof request !== 'function') return false;
      const conversationId = getConversationId?.();
      if (!validConversationId(conversationId)) return false;
      if (now() - lastCheck < MIN_POLL_MS) return false;
      lastCheck = now();
      pollPending = true;
      const snapshot = conversationId;
      try {
        request({
          method: 'GET',
          url: ORIGIN + '/api/autochat/poll?conversation_id=' + encodeURIComponent(snapshot),
          timeout: 3000,
          onload(response) {
            if (!pollPending) return;
            pollPending = false;
            if (response?.status !== 200) return;
            let data;
            try { data = JSON.parse(response.responseText); } catch (_) { return; }
            const command = data?.command;
            if (!command) return;
            if (getConversationId?.() !== snapshot) {
              if (typeof command.id === 'string' && COMMAND_ID_RE.test(command.id) &&
                  command.conversation_id === snapshot)
                refuse(command, 'conversation_changed');
              return;
            }
            executeCommand(command, snapshot);
          },
          onerror() { pollPending = false; },
          ontimeout() { pollPending = false; }
        });
        return true;
      } catch (_) {
        pollPending = false;
        return false;
      }
    }

    function dispose() {
      if (!active) return;
      const item = active;
      clearActiveTimer(item);
      removeQueueItem(item);
      active = null;
    }

    return {
      check,
      notifyResponseFinished,
      canSendNow,
      onSendAttempt,
      handleQueueResult,
      dispose,
      isPolling: () => pollPending,
      getLastStatus: () => lastStatus
    };
  }

  return {createEffectiveWorkAutoChat, validConversationId};
});
