(function (root, factory) {
  const deps = root.FortisAuxChatBridge || {};
  const api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FortisAuxChatBridge = Object.assign(root.FortisAuxChatBridge || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  // Answer lifecycle for the auxiliary web chat, adapted from the Notifier
  // response-monitor: arm when a send starts, watch generation, finish when the
  // answer settles, and hand the final assistant text to onFinished. Pure state
  // machine (isGenerating / getAssistantText / timers injected) so it is testable.
  function createAuxChatResponseMonitor(options) {
    const {
      isGenerating = () => false,
      getAssistantText = () => '',
      onFinished = () => {},
      now = () => Date.now(),
      setTimeoutImpl = (fn, ms) => setTimeout(fn, ms),
      clearTimeoutImpl = (id) => clearTimeout(id),
      finishConfirmDelayMs = 1800,
      fallbackQuietDelayMs = 5000
    } = options || {};

    let armed = false;
    let sawGenerating = false;
    let runId = 0;
    let finishTimer = null;
    let lastText = '';
    let lastChangeAt = 0;

    function clearTimers() {
      if (finishTimer != null) { clearTimeoutImpl(finishTimer); finishTimer = null; }
    }

    function arm(source) {
      armed = true;
      sawGenerating = false;
      runId += 1;
      clearTimers();
      lastText = String(getAssistantText() || '');
      lastChangeAt = now();
      return { armed: true, source: source || 'unknown', runId };
    }

    function finish() {
      if (!armed) return false;
      armed = false;
      sawGenerating = false;
      clearTimers();
      const text = String(getAssistantText() || '').replace(/\s+$/, '');
      onFinished(text, runId);
      return true;
    }

    function scheduleFinish() {
      if (finishTimer != null) return;
      const scheduledRun = runId;
      finishTimer = setTimeoutImpl(() => {
        finishTimer = null;
        if (armed && runId === scheduledRun && !isGenerating()) finish();
      }, finishConfirmDelayMs);
    }

    function check() {
      const generating = Boolean(isGenerating());
      if (generating) {
        if (!armed) arm('generation-detected');
        sawGenerating = true;
        if (finishTimer != null) { clearTimeoutImpl(finishTimer); finishTimer = null; }
        return { armed, generating: true };
      }
      if (!armed) return { armed, generating: false };
      const text = String(getAssistantText() || '');
      if (text !== lastText) { lastText = text; lastChangeAt = now(); }
      if (sawGenerating) { scheduleFinish(); return { armed, generating: false, scheduled: true }; }
      if (text && (now() - lastChangeAt) >= fallbackQuietDelayMs) {
        finish();
        return { armed: false, generating: false, finished: true };
      }
      return { armed, generating: false };
    }

    function reset() {
      armed = false;
      sawGenerating = false;
      clearTimers();
    }

    return { arm, check, reset, finish, isArmed: () => armed };
  }

  return { createAuxChatResponseMonitor };
});