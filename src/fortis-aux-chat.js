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