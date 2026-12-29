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