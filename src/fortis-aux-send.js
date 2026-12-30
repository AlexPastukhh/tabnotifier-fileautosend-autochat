(function (root, factory) {
  const deps = typeof require === 'function'
    ? Object.assign({}, require('./fortis-aux-config.js'), require('./fortis-aux-dom.js'), root.FortisAuxChatBridge || {})
    : (root.FortisAuxChatBridge || {});
  const api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
 root.FortisAuxChatBridge = Object.assign(root.FortisAuxChatBridge || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const dom = deps;  // fortis-aux-dom exports are on the same namespace
  const MAX_TEXT_BYTES = deps.AUX_MAX_TEXT_BYTES || 64 * 1024;

  function utf8Length(value) {
    try { return new TextEncoder().encode(value).length; } catch (_) { return String(value || '').length; }
  }

  // Pure safe-send decision (mirrors the Notifier refusal reasons). Returns ''
  // when the send is safe, otherwise a refusal reason.
  function auxSendRefusalReason(state) {
    const s = state || {};
    if (!s.conversationMatches) return 'conversation_changed';
    if (!s.composerAvailable) return 'composer_unavailable';
    if (s.sendInProgress) return 'send_in_progress';
    if (s.hasForeignDraft) return 'draft_present';
    if (s.generating) return 'generation_active';
    if (!s.text || !String(s.text).trim()) return 'empty_text';
    if (utf8Length(s.text) > (s.maxBytes || MAX_TEXT_BYTES)) return 'text_too_large';
    return '';
  }

  function defaultInsertText(composer, text) {
    if (!composer) return false;
    const tag = String(composer.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'input') {
      composer.value = text;
    } else {
      composer.textContent = text;
    }
    try { composer.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
    return true;
  }

  function defaultClickSend(button) {
    if (!button) return false;
    try { button.click(); } catch (_) { return false; }
    return true;
  }

  function createAuxChatSender(options) {
    const {
      doc = (typeof document !== 'undefined' ? document : null),
      adapter = deps.AUX_DEFAULT_ADAPTER,
      insertText = defaultInsertText,
      clickSend = defaultClickSend,
      now = () => Date.now(),
      setTimeoutImpl = (fn, ms) => setTimeout(fn, ms),
      clearTimeoutImpl = (id) => clearTimeout(id),
      insertDelayMs = 300,
      sendDelayMs = 800,
      maxBytes = MAX_TEXT_BYTES,
      report = () => {}
    } = options || {};

    function buildState(text, expectedConversationId, currentConversationId) {
      const composer = dom.findComposer ? dom.findComposer(doc, adapter) : null;
      const available = Boolean(composer && composer.isConnected !== false && !composer.disabled && !composer.readOnly);
      const existing = composer ? dom.getComposerValue(composer) : '';
      const existingTrimmed = String(existing || '').trim();
      const textTrimmed = String(text || '').trim();
      return {
        conversationMatches: Boolean(expectedConversationId) && expectedConversationId === currentConversationId,
        composerAvailable: available,
        sendInProgress: false,
        // A "foreign" draft is pre-existing composer text that differs from the
        // message the bridge is about to insert. Once the bridge inserts its own
        // text the composer value equals `text`, so it is no longer a foreign
        // draft — the post-insert safety re-check must not false-positive on
        // 'draft_present' just because the bridge already wrote its message.
        hasForeignDraft: available && Boolean(existingTrimmed) && existingTrimmed !== textTrimmed,
        generating: Boolean(dom.isGenerating && dom.isGenerating(doc, adapter)),
        text,
        maxBytes
      };
    }

    function refusalReason(text, expectedConversationId, currentConversationId) {
      return auxSendRefusalReason(buildState(text, expectedConversationId, currentConversationId));
    }

    function delay(ms) {
      return new Promise((resolve) => { setTimeoutImpl(() => resolve(), Math.max(0, ms || 0)); });
    }

    // Insert text into the composer, re-check safety, then click Send.
    async function send(text, expectedConversationId, currentConversationId) {
      const firstReason = refusalReason(text, expectedConversationId, currentConversationId);
      if (firstReason) { report('send-refused:' + firstReason); return { ok: false, reason: firstReason }; }
      const composer = dom.findComposer ? dom.findComposer(doc, adapter) : null;
      insertText(composer, text);
      if (insertDelayMs > 0) await delay(insertDelayMs);
      const secondReason = refusalReason(text, expectedConversationId, currentConversationId);
      if (secondReason) { report('send-refused:' + secondReason); return { ok: false, reason: secondReason }; }
      const sendButton = dom.findSendButton ? dom.findSendButton(doc, adapter) : null;
      const clicked = clickSend(sendButton);
      if (!clicked) { report('send-refused:send_button_unavailable'); return { ok: false, reason: 'send_button_unavailable' }; }
      if (sendDelayMs > 0) await delay(sendDelayMs);
      report('send-initiated');
      return { ok: true, reason: '' };
    }

    return { refusalReason, send, buildState };
  }

  return { auxSendRefusalReason, utf8Length, createAuxChatSender, defaultInsertText, defaultClickSend };
});