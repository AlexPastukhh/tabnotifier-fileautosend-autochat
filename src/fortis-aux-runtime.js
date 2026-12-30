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