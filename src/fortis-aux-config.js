(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FortisAuxChatBridge = Object.assign(root.FortisAuxChatBridge || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Auxiliary off-container chat bridge (separate Tampermonkey script/namespace).
  // Talks only to the existing Dashboard loopback listener /api/auxchat/* via
  // GM_xmlhttpRequest (@connect 127.0.0.1). No new ports or listeners.
  const AUX_SCRIPT_VERSION = '1.0.0';
  const AUX_ORIGIN = 'http://127.0.0.1:18760';
  const AUX_POLL_MS = 5000;             // contract: poll >= 5s
  const AUX_INTAKE_TIMEOUT_MS = 30000;  // docker cp can take seconds
  const AUX_ACK_TIMEOUT_MS = 3000;
  // Runtime-tunable send delays: configurable via Tampermonkey menu commands
  // and persisted in GM storage (AUX_STORE_SETTINGS). These are the defaults
  // used when the owner has not stored a custom value.
  const AUX_DEFAULT_INSERT_DELAY_MS = 300;
  const AUX_DEFAULT_SEND_DELAY_MS = 800;
  const AUX_MAX_TEXT_BYTES = 64 * 1024;        // incoming text limit
  const AUX_INTAKE_MAX_TEXT_BYTES = 65536;     // intake v2 text limit (UTF-8)
  const AUX_CLIENT_HEADER = 'auxchat-tampermonkey';
  const AUX_CONVERSATION_RE = /^[A-Za-z0-9~_-]{8,100}$/;
  const AUX_MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;
  const AUX_KINDS = ['note', 'result', 'request', 'question', 'decision'];

  // GM storage keys (per browser profile; the mapping stays on the Windows side).
  const AUX_STORE_MAPPING = 'fortis-aux-bridge-mapping-v1';
  const AUX_STORE_EVENTS = 'fortis-aux-bridge-events-v1';
  const AUX_STORE_HANDLED = 'fortis-aux-bridge-handled-v1';
  const AUX_STORE_ANSWERS = 'fortis-aux-bridge-answers-v1';
  const AUX_STORE_SETTINGS = 'fortis-aux-bridge-settings-v1';

  // Extract a conversation id from a chat URL: last non-empty path or hash
  // segment, accepted only when it matches the Dashboard conversation id shape.
  // Generic on purpose (no chat-brand names); adapters may override this.
  function extractConversationId(url) {
    if (typeof url !== 'string' || !url) return '';
    let parsed;
    try { parsed = new URL(url); } catch (_) { return ''; }
    const candidates = [];
    const pathParts = parsed.pathname.split('/').filter(Boolean);
    if (pathParts.length) candidates.push(pathParts[pathParts.length - 1]);
    const hash = String(parsed.hash || '').replace(/^#\/?/, '');
    const hashParts = hash.split('/').filter(Boolean);
    if (hashParts.length) candidates.push(hashParts[hashParts.length - 1]);
    for (const candidate of candidates) {
      let decoded = candidate;
      try { decoded = decodeURIComponent(candidate); } catch (_) { decoded = candidate; }
      if (AUX_CONVERSATION_RE.test(decoded)) return decoded;
    }
    return '';
  }

  // Default DOM adapter for a generic modern chat UI. Selectors are config so
  // the owner can retarget them to a specific web chat without code changes.
  const AUX_DEFAULT_ADAPTER = Object.freeze({
    id: 'web-chat-generic',
    conversationIdFromUrl: extractConversationId,
    composerSelectors: Object.freeze([
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"]',
      'textarea[placeholder]',
      'textarea'
    ]),
    sendButtonSelectors: Object.freeze([
      'button[data-testid="send-button"]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Отправить" i]',
      'button[type="submit"]'
    ]),
    assistantMessageSelectors: Object.freeze([
      '[data-message-author-role="assistant"]',
      '[data-role="assistant"]',
      '.assistant-message'
    ]),
    generatingSelectors: Object.freeze([
      'button[data-testid="stop-button"]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Остановить" i]',
      '[data-is-streaming="true"]',
      '.result-streaming'
    ])
  });

  return {
    AUX_SCRIPT_VERSION,
    AUX_ORIGIN,
    AUX_POLL_MS,
    AUX_INTAKE_TIMEOUT_MS,
    AUX_ACK_TIMEOUT_MS,
    AUX_DEFAULT_INSERT_DELAY_MS,
    AUX_DEFAULT_SEND_DELAY_MS,
    AUX_MAX_TEXT_BYTES,
    AUX_INTAKE_MAX_TEXT_BYTES,
    AUX_CLIENT_HEADER,
    AUX_CONVERSATION_RE,
    AUX_MESSAGE_ID_RE,
    AUX_KINDS,
    AUX_STORE_MAPPING,
    AUX_STORE_EVENTS,
    AUX_STORE_HANDLED,
    AUX_STORE_ANSWERS,
    AUX_STORE_SETTINGS,
    AUX_DEFAULT_ADAPTER,
    extractConversationId
  };
});