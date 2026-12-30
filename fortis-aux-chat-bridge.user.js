// ==UserScript==
// @name         Fortis — auxiliary web chat bridge
// @namespace    local.fortis.aux-chat-bridge
// @version      1.0.0
// @description  Мост auxiliary-веб-чата: входящие из Dashboard loopback API, безопасная отправка и возврат ответа в Docker
// @match        https://chat.deepseek.com/*
// @match        https://chatgpt.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      127.0.0.1
// ==/UserScript==

// GENERATED FILE — DO NOT EDIT MANUALLY.
// Source: src/fortis-aux-*.js
// Build: npm run build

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

(function (root, factory) {
  const deps = typeof require === 'function'
    ? Object.assign({}, require('./fortis-aux-config.js'), root.FortisAuxChatBridge || {})
    : (root.FortisAuxChatBridge || {});
  const api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FortisAuxChatBridge = Object.assign(root.FortisAuxChatBridge || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  // Thin DOM access for the auxiliary web chat. Unstable, chat-specific DOM
  // knowledge stays here so behavior modules do not spread selectors. Every
  // function accepts an explicit `doc` so tests can inject a fake document.
  function firstMatch(doc, selectors) {
    if (!doc || !Array.isArray(selectors)) return null;
    for (const selector of selectors) {
      let node = null;
      try { node = doc.querySelector(selector); } catch (_) { node = null; }
      if (node) return node;
    }
    return null;
  }

  function allMatches(doc, selectors) {
    const out = [];
    if (!doc || !Array.isArray(selectors)) return out;
    for (const selector of selectors) {
      let nodes = null;
      try { nodes = doc.querySelectorAll(selector); } catch (_) { nodes = null; }
      if (nodes) { for (const node of nodes) out.push(node); }
    }
    return out;
  }

  function findComposer(doc, adapter) {
    return firstMatch(doc, adapter.composerSelectors);
  }

  function findSendButton(doc, adapter) {
    return firstMatch(doc, adapter.sendButtonSelectors);
  }

  function isGenerating(doc, adapter) {
    return Boolean(firstMatch(doc, adapter.generatingSelectors));
  }

  function getAssistantMessages(doc, adapter) {
    return allMatches(doc, adapter.assistantMessageSelectors);
  }

  function elementText(node) {
    if (!node) return '';
    if (typeof node.innerText === 'string' && node.innerText) return node.innerText;
    if (typeof node.textContent === 'string') return node.textContent;
    return '';
  }

  function getLastAssistantText(doc, adapter) {
    const messages = getAssistantMessages(doc, adapter);
    if (!messages.length) return '';
    return elementText(messages[messages.length - 1]).replace(/\s+$/,'');
  }

  // Composer text value (contenteditable or textarea/input).
  function getComposerValue(composer) {
    if (!composer) return '';
    if (typeof composer.value === 'string') return composer.value;
    if (typeof composer.innerText === 'string') return composer.innerText;
    if (typeof composer.textContent === 'string') return composer.textContent;
    return '';
  }

  return {
    firstMatch,
    allMatches,
    findComposer,
    findSendButton,
    isGenerating,
    getAssistantMessages,
    elementText,
    getLastAssistantText,
    getComposerValue
  };
});

(function (root, factory) {
  const deps = typeof require === 'function'
    ? Object.assign({}, require('./fortis-aux-config.js'), root.FortisAuxChatBridge || {})
    : (root.FortisAuxChatBridge || {});
  const api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FortisAuxChatBridge = Object.assign(root.FortisAuxChatBridge || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const CONVERSATION_RE = deps.AUX_CONVERSATION_RE || /^[A-Za-z0-9~_-]{8,100}$/;
  const ORIGIN = deps.AUX_ORIGIN || 'http://127.0.0.1:18760';
  const ACK_TIMEOUT = deps.AUX_ACK_TIMEOUT_MS || 3000;
  const POLL_TIMEOUT = deps.AUX_ACK_TIMEOUT_MS || 3000;

  // --- Pure helpers (storage is a plain object; no I/O) ---------------------

  // Fold auxiliary_events into a mapping + seen-event set. Dedup by event_id.
  // mapping: { [conversation_id]: { chat_id, slot, conversation_id, linked, registered } }
  function processEvents(events, mapping, seenEvents) {
    const map = Object.assign({}, mapping || {});
    const seen = Object.assign({}, seenEvents || {});
    const actions = [];
    for (const event of Array.isArray(events) ? events : []) {
      if (!event || typeof event.event_id !== 'string' || !event.event_id) continue;
      if (seen[event.event_id]) continue;
      seen[event.event_id] = true;
      const conv = typeof event.conversation_id === 'string' ? event.conversation_id : '';
      const chatId = typeof event.chat_id === 'string' ? event.chat_id : '';
      const slot = typeof event.auxiliary_slot === 'string' ? event.auxiliary_slot : '';
      const type = String(event.type || '');
      if (type === 'auxiliary_chat_registered' || type === 'auxiliary_chat_linked') {
        if (chatId) {
          const key = conv || chatId;
          map[key] = Object.assign(map[key] || {}, {
            chat_id: chatId, slot, conversation_id: conv,
            linked: type === 'auxiliary_chat_linked' ? Boolean(conv) : Boolean(map[key] && map[key].linked),
            registered: true
          });
          actions.push({ type, chatId, conv, slot });
        }
      } else if (type === 'auxiliary_chat_unlinked') {
        if (conv && map[conv]) { map[conv] = Object.assign({}, map[conv], { linked: false }); actions.push({ type, chatId, conv, slot }); }
      } else if (type === 'auxiliary_chat_unregistered' || type === 'auxiliary_chat_closed') {
        if (chatId) {
          // Remove the mapping for this chat (old slot kept for Windows cleanup).
          for (const key of Object.keys(map)) {
            if (map[key] && map[key].chat_id === chatId) delete map[key];
          }
          actions.push({ type, chatId, conv, slot });
        }
      }
    }
    return { mapping: map, seenEvents: seen, actions };
  }

  // Inbox message addressed to this conversation's aux chat and not yet handled.
  function isMessageDeliverable(message, chatId, handled) {
    if (!message || typeof message !== 'object') return false;
    if (chatId && message.to && message.to !== chatId) return false;
    const mid = typeof message.message_id === 'string' ? message.message_id : '';
    if (!mid) return false;
    const state = handled && handled[mid];
    if (state && (state.status === 'sent' || state.status === 'delivering' || state.status === 'uncertain')) return false;
    return true;
  }

  function markMessageHandled(handled, messageId, status, now, extra) {
    const next = Object.assign({}, handled || {});
    next[messageId] = Object.assign({ status, at: now }, extra || {});
    return next;
  }

  // --- Client ---------------------------------------------------------------

  function createAuxChatProtocol(options) {
    const {
      request,
      getValue = () => null,
      setValue = () => {},
      getConversationId = () => '',
      now = () => Date.now(),
      report = () => {},
      storeMapping = deps.AUX_STORE_MAPPING,
      storeEvents = deps.AUX_STORE_EVENTS,
      storeHandled = deps.AUX_STORE_HANDLED,
      storeSettings = deps.AUX_STORE_SETTINGS
    } = options || {};

    function requestJson(opts) {
      return new Promise((resolve) => {
        let done = false;
        const finish = (val) => { if (!done) { done = true; resolve(val); } };
        try {
          request(Object.assign({}, opts, {
            onload(response) {
              if (!response || response.status !== 200) return finish(null);
              try { finish(JSON.parse(response.responseText)); } catch (_) { finish(null); }
            },
            onerror() { finish(null); },
            ontimeout() { finish(null); }
          }));
        } catch (_) { finish(null); }
      });
    }

    function loadMapping() {
      const raw = getValue(storeMapping);
      return raw && typeof raw === 'object' ? raw : {};
    }
    function loadSeen() {
      const raw = getValue(storeEvents);
      return raw && typeof raw === 'object' ? raw : {};
    }
    function loadHandled() {
      const raw = getValue(storeHandled);
      return raw && typeof raw === 'object' ? raw : {};
    }
    function saveMapping(map) { setValue(storeMapping, map); }
    function saveSeen(seen) { setValue(storeEvents, seen); }
    function saveHandled(handled) { setValue(storeHandled, handled); }

    function currentConv() {
      const conv = getConversationId ? getConversationId() : '';
      return typeof conv === 'string' && CONVERSATION_RE.test(conv) ? conv : '';
    }

    async function applyPoll(data) {
      if (!data || data.ok !== true) return null;
      const mapping = loadMapping();
      const seen = loadSeen();
      const result = processEvents(data.events, mapping, seen);
      // Also fold the matched chat itself (poll returns chat even without new events).
      if (data.matched && data.chat) {
        const chat = data.chat;
        const chatId = String(chat.chat_id || '');
        const conv = String(chat.conversation_id || '') || currentConv();
        if (chatId && conv) {
          result.mapping[conv] = Object.assign(result.mapping[conv] || {}, {
            chat_id: chatId,
            slot: String(chat.auxiliary_slot || ('aux/' + chatId)),
            conversation_id: conv,
            linked: Boolean(chat.linked) && Boolean(conv),
            registered: true
          });
        }
      }
      saveMapping(result.mapping);
      saveSeen(result.seenEvents);
      for (const action of result.actions) report('aux-event:' + action.type);
      return data;
    }

    return {
      // GET /api/auxchat/poll?conversation_id=<current>; updates mapping; returns data|null.
      async pollOnce() {
        const conv = currentConv();
        if (!conv || typeof request !== 'function') return null;
        const data = await requestJson({
          method: 'GET',
          url: ORIGIN + '/api/auxchat/poll?conversation_id=' + encodeURIComponent(conv),
          timeout: POLL_TIMEOUT
        });
        return applyPoll(data);
      },

      // GET /api/auxchat/state; discovery snapshot for registration/events.
      async pollState() {
        if (typeof request !== 'function') return null;
        const data = await requestJson({ method: 'GET', url: ORIGIN + '/api/auxchat/state', timeout: POLL_TIMEOUT });
        if (!data || data.ok !== true) return null;
        const mapping = loadMapping();
        const seen = loadSeen();
        const result = processEvents(data.events, mapping, seen);
        saveMapping(result.mapping);
        saveSeen(result.seenEvents);
        return data;
      },

      // Inbox messages of this conversation's aux chat that are not handled yet.
      deliverableMessages(data) {
        if (!data || !Array.isArray(data.inbox)) return [];
        const conv = currentConv();
        const mapping = loadMapping();
        const entry = mapping[conv];
        const chatId = entry ? entry.chat_id : '';
        const handled = loadHandled();
        return data.inbox.filter((message) => isMessageDeliverable(message, chatId, handled));
      },

      isHandled(messageId) {
        const handled = loadHandled();
        const state = handled && handled[messageId];
        return Boolean(state && (state.status === 'sent' || state.status === 'delivering'));
      },

      markHandled(messageId, status, extra) {
        const handled = loadHandled();
        saveHandled(markMessageHandled(handled, messageId, status, now(), extra));
      },

      // POST /api/auxchat/ack (local in-memory mark; does NOT replace EW2 ack).
      async ack(messageId, status, reason) {
        if (typeof request !== 'function' || !messageId) return false;
        const conv = currentConv();
        const mapping = loadMapping();
        const entry = mapping[conv];
        const body = { message_id: messageId, status, conversation_id: conv };
        if (entry && entry.chat_id) body.chat_id = entry.chat_id;
        if (reason) body.reason = String(reason).slice(0, 200);
        const res = await requestJson({
          method: 'POST',
          url: ORIGIN + '/api/auxchat/ack',
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify(body),
          timeout: ACK_TIMEOUT
        });
        return Boolean(res && res.ok === true);
      },

      getMapping() { return loadMapping(); },
      getMappingForConversation(conv) { const m = loadMapping(); return m[conv] || null; },
      getDefaultTarget() { const s = getValue(storeSettings); return s && typeof s === 'object' ? String(s.defaultTarget || '') : ''; },
      setDefaultTarget(chatId) { const s = getValue(storeSettings) || {}; setValue(storeSettings, Object.assign({}, s, { defaultTarget: chatId })); }
    };
  }

  return { createAuxChatProtocol, processEvents, isMessageDeliverable, markMessageHandled };
});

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

(function (root, factory) {
  const deps = typeof require === 'function'
    ? Object.assign({}, require('./fortis-aux-config.js'), root.FortisAuxChatBridge || {})
    : (root.FortisAuxChatBridge || {});
  const api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FortisAuxChatBridge = Object.assign(root.FortisAuxChatBridge || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const ORIGIN = deps.AUX_ORIGIN || 'http://127.0.0.1:18760';
  const CLIENT_HEADER = deps.AUX_CLIENT_HEADER || 'auxchat-tampermonkey';
  const INTAKE_TIMEOUT = deps.AUX_INTAKE_TIMEOUT_MS || 30000;
  const MAX_TEXT_BYTES = deps.AUX_INTAKE_MAX_TEXT_BYTES || 65536;
  const KINDS = deps.AUX_KINDS || ['note', 'result', 'request', 'question', 'decision'];
  const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;
  const CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,79}$/;

  function utf8Length(value) {
    try { return new TextEncoder().encode(value).length; } catch (_) { return String(value || '').length; }
  }

  // Stable djb2 hash -> hex, used for the deterministic reply message id.
  function stableHash(str) {
    let h = 5381;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(16);
  }

  // Idempotent reply message id: prefer auxreply-<incoming message_id> when it
  // fits the intake regex/length, otherwise a deterministic id from the answer
  // seed (stable across reload so container ingest dedups by message_id).
  function stableReplyMessageId(incomingMessageId, answerSeed) {
    if (incomingMessageId) {
      const candidate = 'auxreply-' + String(incomingMessageId);
      if (ID_RE.test(candidate)) return candidate;
    }
    const candidate = 'auxreply-' + stableHash(answerSeed || '');
    if (ID_RE.test(candidate)) return candidate;
    return 'auxreply-' + stableHash(answerSeed || '') + stableHash(String((answerSeed || '').length));
  }

  // Pure target selection for the intake (owner rule). validTargetIds is the
  // set of registered + initialized chat ids to accept. Pass null when the
  // client has no full dashboard snapshot (the aux endpoints only expose aux
  // chats): the intake backend then does the full registered/initialized
  // validation, and the client only applies the basic sanity checks here
  // (non-empty, not owner, not the aux chat itself). Returns target + source.
  function resolveIntakeTarget(incoming, defaultTarget, auxChatId, validTargetIds) {
    const valid = (validTargetIds == null) ? null : new Set(validTargetIds);
    const isOk = (id) => {
      if (typeof id !== 'string' || id === '' || id === 'owner' || id === auxChatId) return false;
      return valid === null || valid.has(id);
    };
    if (incoming && typeof incoming === 'object') {
      const from = String(incoming.from || '');
      if (isOk(from)) return { targetChatId: from, source: 'incoming', task: String(incoming.task || ''), replyTo: String(incoming.message_id || '') };
    }
    if (isOk(defaultTarget)) return { targetChatId: defaultTarget, source: 'default', task: '', replyTo: '' };
    return { targetChatId: '', source: 'none', task: '', replyTo: '' };
  }

  // Pure: build the intake v2 JSON body (only the allowed fields). Returns
  // {ok:true,payload} or {ok:false,errors}. created_utc is set by the server.
  function buildIntakePayload(opts) {
    const o = opts || {};
    const auxiliaryChatId = String(o.auxiliaryChatId || '').trim();
    const targetChatId = String(o.targetChatId || '').trim();
    const text = o.text == null ? '' : String(o.text);
    const task = String(o.task || '').trim();
    const replyTo = String(o.replyTo || '').trim();
    let kind = String(o.kind || '').trim() || 'result';
    const subject = String(o.subject || '').trim();
    const messageId = String(o.messageId || '').trim();
    const errors = [];
    if (!CHAT_ID_RE.test(auxiliaryChatId)) errors.push('invalid_auxiliary_chat_id');
    if (!CHAT_ID_RE.test(targetChatId)) errors.push('invalid_target_chat_id');
    if (auxiliaryChatId && targetChatId && auxiliaryChatId === targetChatId) errors.push('same_auxiliary_and_target');
    if (!text.trim()) errors.push('empty_text');
    if (utf8Length(text) > MAX_TEXT_BYTES) errors.push('text_too_large');
    if (!KINDS.includes(kind)) errors.push('invalid_kind');
    if (task && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(task)) errors.push('invalid_task');
    if (replyTo && !ID_RE.test(replyTo)) errors.push('invalid_reply_to');
    if (subject.length > 200) errors.push('subject_too_long');
    if (messageId && !ID_RE.test(messageId)) errors.push('invalid_message_id');
    if (errors.length) return { ok: false, errors };
    const payload = { auxiliary_chat_id: auxiliaryChatId, target_chat_id: targetChatId, text, kind };
    if (task) payload.task = task;
    if (replyTo) payload.reply_to = replyTo;
    if (subject) payload.subject = subject;
    if (messageId) payload.message_id = messageId;
    return { ok: true, payload };
  }

  function createAuxChatIntake(options) {
    const {
      request,
      report = () => {}
    } = options || {};

    function requestJson(opts) {
      return new Promise((resolve) => {
        let done = false;
        const finish = (val) => { if (!done) { done = true; resolve(val); } };
        try {
          request(Object.assign({}, opts, {
            onload(response) {
              if (!response) return finish(null);
              try { finish(JSON.parse(response.responseText)); } catch (_) { finish({ ok: false, error: 'invalid_response' }); }
            },
            onerror() { finish({ ok: false, error: 'intake_request_error' }); },
            ontimeout() { finish({ ok: false, error: 'intake_timeout' }); }
          }));
        } catch (_) { finish({ ok: false, error: 'intake_request_exception' }); }
      });
    }

    // POST /api/auxchat/intake. The client does NOT mark the answer delivered on
    // a non-ok result and does not blind-retry (runtime decides retries with the
    // same stable message_id).
    async function send(payload) {
      if (typeof request !== 'function') return { ok: false, error: 'request_unavailable' };
      const res = await requestJson({
        method: 'POST',
        url: ORIGIN + '/api/auxchat/intake',
        headers: { 'Content-Type': 'application/json', 'X-Fortis-Client': CLIENT_HEADER },
        data: JSON.stringify(payload),
        timeout: INTAKE_TIMEOUT
      });
      if (!res) return { ok: false, error: 'intake_no_response' };
      report('intake:' + (res.ok ? 'sent' : (res.error || 'failed')));
      return res;
    }

    return { send, buildIntakePayload, resolveIntakeTarget, stableReplyMessageId };
  }

  return { createAuxChatIntake, buildIntakePayload, resolveIntakeTarget, stableReplyMessageId, stableHash };
});

(function (root, factory) {
  const deps = typeof require === 'function'
    ? Object.assign({}, require('./fortis-aux-config.js'), require('./fortis-aux-dom.js'), require('./fortis-aux-chat.js'), require('./fortis-aux-send.js'), require('./fortis-aux-response.js'), require('./fortis-aux-intake.js'), root.FortisAuxChatBridge || {})
    : (root.FortisAuxChatBridge || {});
  const api = factory(deps);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.FortisAuxChatBridge = Object.assign(root.FortisAuxChatBridge || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (deps) {
  'use strict';

  const CONVERSATION_RE = deps.AUX_CONVERSATION_RE || /^[A-Za-z0-9~_-]{8,100}$/;
  const ANSWERS_STORE = deps.AUX_STORE_ANSWERS || 'fortis-aux-bridge-answers-v1';
  const SETTINGS_STORE = deps.AUX_STORE_SETTINGS || 'fortis-aux-bridge-settings-v1';
  const MAX_DELAY_MS = 5000;

  // Delay settings are runtime-tunable (Tampermonkey menu commands) and persisted
  // in GM storage, so the owner can adjust the insert/send pauses without editing
  // source. Pure helpers (getValue/setValue injected); startAuxChatBridge wires
  // them into the sender and the Tampermonkey menu.
  function defaultDelaySettings() {
    return {
      insertDelayMs: deps.AUX_DEFAULT_INSERT_DELAY_MS || 300,
      sendDelayMs: deps.AUX_DEFAULT_SEND_DELAY_MS || 800
    };
  }
  function clampDelayMs(value, fallback) {
    const n = Number(value);
    if (!isFinite(n) || n < 0) return fallback;
    return Math.min(Math.round(n), MAX_DELAY_MS);
  }
  function readDelaySettings(getValue) {
    const stored = getValue ? getValue(SETTINGS_STORE) : null;
    const base = defaultDelaySettings();
    const s = (stored && typeof stored === 'object') ? stored : {};
    return {
      insertDelayMs: clampDelayMs(s.insertDelayMs, base.insertDelayMs),
      sendDelayMs: clampDelayMs(s.sendDelayMs, base.sendDelayMs)
    };
  }
  function writeDelaySetting(getValue, setValue, key, value) {
    if (key !== 'insertDelayMs' && key !== 'sendDelayMs') return null;
    const base = defaultDelaySettings();
    const v = clampDelayMs(value, base[key]);
    const next = Object.assign({}, readDelaySettings(getValue));
    next[key] = v;
    if (setValue) setValue(SETTINGS_STORE, next);
    return next;
  }

  // Integration layer: poll the Dashboard aux-chat API, deliver inbox messages
  // through the safe sender, watch the answer lifecycle, and return the answer
  // to Docker via the intake API. Only acts for conversations the poll reports
  // as registered+linked auxiliary chats (ordinary chats are left untouched).
  function createAuxChatRuntime(options) {
    const {
      protocol,
      sender,
      intake,
      getConversationId = () => '',
      doc = (typeof document !== 'undefined' ? document : null),
      adapter = deps.AUX_DEFAULT_ADAPTER,
      dom = deps,
      isGenerating,
      getAssistantText,
      getValue = () => null,
      setValue = () => {},
      now = () => Date.now(),
      setIntervalImpl = (fn, ms) => setInterval(fn, ms),
      clearIntervalImpl = (id) => clearInterval(id),
      tickMs = 500,
      pollMs = deps.AUX_POLL_MS || 5000,
      report = () => {},
      renderStatus = () => {}
    } = options || {};

    const genFn = isGenerating || ((d) => (dom.isGenerating ? dom.isGenerating(d, adapter) : false));
    const textFn = getAssistantText || ((d) => (dom.getLastAssistantText ? dom.getLastAssistantText(d, adapter) : ''));
    const responseMonitor = deps.createAuxChatResponseMonitor
      ? deps.createAuxChatResponseMonitor({
          isGenerating: () => Boolean(genFn(doc, adapter)),
          getAssistantText: () => String(textFn(doc, adapter) || ''),
          onFinished: (text) => { handleAnswerFinished(text); },
          now
        })
      : null;

    let lastPollAt = 0;
    let lastData = null;
    let lastIncoming = null;
    let intervalId = null;
    let running = false;
    let lastStatus = { state: 'init' };

    function loadAnswers() { const r = getValue(ANSWERS_STORE); return r && typeof r === 'object' ? r : {}; }
    function saveAnswers(a) { setValue(ANSWERS_STORE, a); }
    function setStatus(s) { lastStatus = s; try { renderStatus(s); } catch (_) {} }

    // /api/auxchat/* exposes only auxiliary chats, so registered+initialized
    // target validation is delegated to the intake backend (which checks the
    // full dashboard snapshot). The client still rejects obvious invalid targets.
    function computeValidTargetIds() { return null; }

    async function handleAnswerFinished(text) {
      const conv = getConversationId ? getConversationId() : '';
      if (!conv || !CONVERSATION_RE.test(conv)) return;
      if (!text || !String(text).trim()) { report('answer-empty'); return; }
      const mapping = protocol.getMappingForConversation(conv);
      const chatId = mapping ? mapping.chat_id : (lastData && lastData.chat ? String(lastData.chat.chat_id || '') : '');
      if (!chatId) { setStatus({ state: 'intake-blocked', reason: 'no-aux-chat-id' }); report('intake-blocked:no-aux-chat-id'); return; }
      const defaultTarget = protocol.getDefaultTarget ? protocol.getDefaultTarget() : '';
      const resolved = intake.resolveIntakeTarget(lastIncoming, defaultTarget, chatId, computeValidTargetIds(lastData));
      if (!resolved.targetChatId) {
        setStatus({ state: 'intake-blocked', reason: 'no-valid-target' });
        report('intake-blocked:no-valid-target');
        return;
      }
      const seed = conv + '|' + String(text);
      const messageId = intake.stableReplyMessageId(lastIncoming ? lastIncoming.message_id : '', seed);
      const answers = loadAnswers();
      if (answers[messageId] && answers[messageId].status === 'sent') {
        setStatus({ state: 'intake-dedup', message: messageId });
        report('answer-already-sent:' + messageId);
        return;
      }
      const built = intake.buildIntakePayload({
        auxiliaryChatId: chatId, targetChatId: resolved.targetChatId, text: String(text),
        task: resolved.task, replyTo: resolved.replyTo, kind: 'result', messageId
      });
      if (!built.ok) {
        setStatus({ state: 'intake-blocked', reason: built.errors.join(',') });
        report('intake-blocked:payload-' + built.errors.join(','));
        return;
      }
      const res = await intake.send(built.payload);
      if (res && res.ok) {
        const next = Object.assign({}, answers);
        next[messageId] = { status: 'sent', at: now(), sha256: res.sha256 || '', file_name: res.file_name || '' };
        saveAnswers(next);
        setStatus({ state: 'intake-sent', message: messageId, target: resolved.targetChatId, sha256: res.sha256 || '' });
        report('intake-sent:' + messageId);
        lastIncoming = null;
      } else {
        const reason = res && res.error ? res.error : 'intake-no-response';
        setStatus({ state: 'intake-failed', reason });
        report('intake-failed:' + reason);
        // Not marked delivered; no blind retry (owner rule). Retry reuses the
        // same stable message_id so container ingest dedups.
      }
    }

    async function tick() {
      const conv = getConversationId ? getConversationId() : '';
      if (!conv || !CONVERSATION_RE.test(conv)) { setStatus({ state: 'inactive' }); return; }
      if (responseMonitor) responseMonitor.check();
      if (now() - lastPollAt < pollMs) return;
      lastPollAt = now();
      const data = await protocol.pollOnce();
      if (!data) { setStatus({ state: 'poll-failed' }); return; }
      lastData = data;
      if (!(data.matched && data.registered)) { setStatus({ state: 'not-aux' }); return; }
      if (!data.linked) { setStatus({ state: 'registered-not-linked', chat: data.chat }); return; }
      const inboxCount = Array.isArray(data.inbox) ? data.inbox.length : 0;
      setStatus({ state: 'active', chat: data.chat, inbox: inboxCount });
      const messages = protocol.deliverableMessages(data);
      if (!messages.length) return;
      const msg = messages[0];
      lastIncoming = msg;
      protocol.markHandled(msg.message_id, 'delivering');
      const res = await sender.send(msg.text, conv, conv);
      if (res && res.ok) {
        if (protocol.ack) await protocol.ack(msg.message_id, 'sent');
        protocol.markHandled(msg.message_id, 'sent');
        if (responseMonitor) responseMonitor.arm('inbox-send');
        setStatus({ state: 'delivered', message: msg.message_id });
      } else {
        const reason = res && res.reason ? res.reason : 'send-failed';
        if (protocol.ack) await protocol.ack(msg.message_id, 'refused', reason);
        protocol.markHandled(msg.message_id, 'refused');
        setStatus({ state: 'refused', message: msg.message_id, reason });
      }
    }

    function start() {
      if (running) return;
      running = true;
      lastPollAt = 0;
      intervalId = setIntervalImpl(() => { tick().catch(() => report('tick-error')); }, tickMs);
      report('runtime-started');
    }

    function stop() {
      if (intervalId != null) { clearIntervalImpl(intervalId); intervalId = null; }
      running = false;
      if (responseMonitor) responseMonitor.reset();
    }

    return {
      tick,
      handleAnswerFinished,
      start,
      stop,
      getStatus: () => lastStatus,
      getLastIncoming: () => lastIncoming,
      setLastIncoming: (m) => { lastIncoming = m; },
      responseMonitor: () => responseMonitor
    };
  }

  // Browser entry point (Tampermonkey): wire GM storage + GM_xmlhttpRequest +
  // the DOM, build the runtime and start it. Guards for non-browser contexts;
  // unit tests use createAuxChatRuntime with injected fakes instead.
  function startAuxChatBridge(userOptions) {
    const opts = userOptions || {};
    const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    const adapter = opts.adapter || deps.AUX_DEFAULT_ADAPTER;
    const request = opts.request || (typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null);
    const getValue = opts.getValue || ((key) => {
      try { return (typeof GM_getValue === 'function') ? GM_getValue(key, null) : null; } catch (_) { return null; }
    });
    const setValue = opts.setValue || ((key, val) => {
      try { if (typeof GM_setValue === 'function') GM_setValue(key, val); } catch (_) {}
    });
    const getConversationId = opts.getConversationId || (() => {
      const url = (typeof location !== 'undefined' && location) ? location.href : '';
      const fn = (adapter && adapter.conversationIdFromUrl) || deps.extractConversationId;
      return fn(url);
    });
    const report = opts.report || (() => {});

    const protocol = deps.createAuxChatProtocol({ request, getValue, setValue, getConversationId, report });
    const delaySettings = readDelaySettings(getValue);
    const createSender = opts.createSender || deps.createAuxChatSender;
    const sender = createSender({
      doc, adapter, report,
      insertDelayMs: delaySettings.insertDelayMs,
      sendDelayMs: delaySettings.sendDelayMs
    });
    const intake = deps.createAuxChatIntake({ request, report });

    let statusNode = null;
    const renderStatus = opts.renderStatus || ((status) => {
      if (!doc) return;
      try {
        if (!statusNode) {
          statusNode = doc.createElement('div');
          statusNode.id = 'fortis-aux-bridge-status';
          statusNode.setAttribute('style', 'position:fixed;bottom:8px;right:8px;z-index:2147483647;background:rgba(20,20,20,0.82);color:#eee;font:12px/1.4 sans-serif;padding:6px 10px;border-radius:6px;pointer-events:none;max-width:300px');
          (doc.body || doc.documentElement).appendChild(statusNode);
        }
        const chat = status.chat && status.chat.chat_id ? status.chat.chat_id : '';
        statusNode.textContent = 'Fortis aux: ' + status.state +
          (chat ? (' · ' + chat) : '') +
          (status.reason ? (' · ' + status.reason) : '') +
          (status.message ? (' · ' + status.message) : '');
      } catch (_) {}
    });

    const runtime = createAuxChatRuntime({
      protocol, sender, intake, getConversationId, doc, adapter,
      getValue, setValue, report, renderStatus, pollMs: opts.pollMs
    });

    // Tampermonkey menu commands: tune the insert/send delays at runtime. Values
    // are persisted in GM storage (readDelaySettings/writeDelaySetting) and used
    // by the sender; a page reload picks up new values for the live sender.
    const registerMenu = opts.registerMenuCommand === false ? null
      : (opts.registerMenuCommand || (typeof GM_registerMenuCommand === 'function' ? GM_registerMenuCommand : null));
    const promptFn = opts.prompt || (typeof prompt === 'function' ? prompt : null);
    const delayMenu = [
      ['insertDelayMs', 'Aux: insert delay (ms)', 'Insert delay (ms, 0-5000):'],
      ['sendDelayMs', 'Aux: send delay (ms)', 'Send delay (ms, 0-5000):']
    ];
    if (registerMenu) {
      for (const [key, label, promptLabel] of delayMenu) {
        try {
          registerMenu(label, () => {
            const raw = promptFn ? promptFn(promptLabel, String(readDelaySettings(getValue)[key])) : null;
            if (raw !== null && raw !== undefined) writeDelaySetting(getValue, setValue, key, raw);
          });
        } catch (_) {}
      }
    }

    runtime.start();
    return runtime;
  }

  return { createAuxChatRuntime, startAuxChatBridge, defaultDelaySettings, readDelaySettings, writeDelaySetting };
});

(function () {
  'use strict';
  const api = globalThis.FortisAuxChatBridge;
  if (!api || typeof api.startAuxChatBridge !== 'function') throw new Error('Fortis aux chat bridge build is incomplete.');
  api.startAuxChatBridge();
})();
