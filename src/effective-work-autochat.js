(function (root, factory) {
  const api = factory(root.ChatGPTTabNotifier || {});
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.ChatGPTTabNotifier = Object.assign(root.ChatGPTTabNotifier || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const ORIGIN = 'http://127.0.0.1:18760';
  const MIN_POLL_MS = 5000;
  const MAX_TEXT_BYTES = 64 * 1024;

  function createEffectiveWorkAutoChat({
    queue,
    request,
    isGenerating = deps.isGenerating,
    findComposerContext = deps.findComposerContext,
    now = () => Date.now(),
    report = () => {}
  } = {}) {
    let pending = false;
    let lastCheck = -Infinity;
    let lastCommandId = '';

    function canExecute() {
      const context = findComposerContext?.();
      const composer = context?.composer;
      if (!composer || composer.isConnected === false ||
          composer.disabled || composer.readOnly) return false;
      if (queue?.isWaitingToSend?.() || queue?.isInsertingOnly?.()) return false;
      if (isGenerating?.()) return false;
      return true;
    }

    function ack(commandId, status, reason = null) {
      try {
        request({
          method: 'POST',
          url: ORIGIN + '/api/autochat/ack',
          headers: {'Content-Type': 'application/json'},
          data: JSON.stringify({
            command_id: commandId,
            status,
            ...(reason ? {reason} : {})
          }),
          timeout: 3000,
          onload() {}, onerror() {}, ontimeout() {}
        });
      } catch (_) {}
    }

    async function execute(data) {
      const command = data?.command;
      if (!command || typeof command.id !== 'string' || !command.id ||
          command.mode !== 'insert' || typeof command.text !== 'string' ||
          !command.text.trim()) return;
      if (lastCommandId === command.id) return;
      lastCommandId = command.id;

      let status = 'refused', reason = 'unknown';
      try {
        if (!canExecute()) {
          reason = 'composer_busy';
          return;
        }
        if (new TextEncoder().encode(command.text).length > MAX_TEXT_BYTES) {
          reason = 'text_too_large';
          return;
        }
        const outcome = await queue?.insertOnly?.(command.text);
        if (outcome?.ok) {
          status = 'inserted';
        } else {
          reason = outcome?.reason || 'insert_failed';
        }
      } catch (_) {
        status = 'refused';
        reason = 'exception';
      } finally {
        ack(command.id, status, status === 'inserted' ? null : reason);
        try { report(status); } catch (_) {}
      }
    }

    function check() {
      if (pending || typeof request !== 'function') return false;
      if (now() - lastCheck < MIN_POLL_MS) return false;
      lastCheck = now();
      pending = true;
      try {
        request({
          method: 'GET',
          url: ORIGIN + '/api/autochat/poll',
          timeout: 3000,
          onload(response) {
            pending = false;
            if (response?.status !== 200) return;
            try {
              const data = JSON.parse(response.responseText);
              if (data?.command) {
                void execute(data);
              }
            } catch (_) {}
          },
          onerror() { pending = false; },
          ontimeout() { pending = false; }
        });
        return true;
      } catch (_) {
        pending = false;
        return false;
      }
    }

    return {check, isPolling: () => pending};
  }

  return {createEffectiveWorkAutoChat};
});
