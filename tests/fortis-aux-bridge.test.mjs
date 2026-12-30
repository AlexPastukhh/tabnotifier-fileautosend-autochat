import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const config = require('../src/fortis-aux-config.js');
const dom = require('../src/fortis-aux-dom.js');
const chat = require('../src/fortis-aux-chat.js');
const send = require('../src/fortis-aux-send.js');
const response = require('../src/fortis-aux-response.js');
const intake = require('../src/fortis-aux-intake.js');
const runtime = require('../src/fortis-aux-runtime.js');

// ---- test doubles ---------------------------------------------------------

function fakeStorage(initial = {}) {
  const store = { ...initial };
  return {
    getValue: (k) => (k in store ? store[k] : null),
    setValue: (k, v) => { store[k] = v; },
    _store: store
  };
}

// A GM_xmlhttpRequest-style fake: consumes a queued sequence of responses.
function fakeRequestSequence(seq) {
  let i = 0;
  return function (opts) {
    const r = seq[Math.min(i, seq.length - 1)];
    i += 1;
    if (opts.onload) opts.onload({ status: r.status, responseText: r.responseText });
  };
}

function pollResponse(overrides = {}) {
  return JSON.stringify(Object.assign({
    ok: true, matched: true, registered: true, linked: true,
    chat: { chat_id: 'c-aux1', conversation_id: 'conv-abc12345', auxiliary_slot: 'aux/c-aux1', linked: true },
    events: [], inbox: []
  }, overrides));
}

// ---- 1. event_id dedup / registration / link / unlink ---------------------

test('processEvents folds aux events with event_id dedup', () => {
  const events = [
    { event_id: 'aux-event-1', type: 'auxiliary_chat_registered', chat_id: 'c-aux1', conversation_id: '', auxiliary_slot: 'aux/c-aux1' },
    { event_id: 'aux-event-1', type: 'auxiliary_chat_registered', chat_id: 'c-aux1' },
    { event_id: 'aux-event-2', type: 'auxiliary_chat_linked', chat_id: 'c-aux1', conversation_id: 'conv-abc12345' }
  ];
  const r = chat.processEvents(events, {}, {});
  assert.equal(Object.keys(r.seenEvents).length, 2);
  assert.equal(r.mapping['conv-abc12345'].chat_id, 'c-aux1');
  assert.equal(r.mapping['conv-abc12345'].linked, true);
  assert.equal(r.mapping['conv-abc12345'].registered, true);
  assert.equal(r.actions.length, 2);
});

test('processEvents handles unlink and closed/unregistered', () => {
  let map = { 'conv-x': { chat_id: 'c-a', linked: true, registered: true } };
  let r = chat.processEvents(
    [{ event_id: 'e1', type: 'auxiliary_chat_unlinked', chat_id: 'c-a', conversation_id: 'conv-x' }],
    map, {});
  assert.equal(r.mapping['conv-x'].linked, false);
  r = chat.processEvents(
    [{ event_id: 'e2', type: 'auxiliary_chat_closed', chat_id: 'c-a', conversation_id: 'conv-x' }],
    r.mapping, { e1: true });
  assert.equal(r.mapping['conv-x'], undefined);
});

// ---- 2. handled state: dedup / reload / uncertain -------------------------

test('isMessageDeliverable respects handled states', () => {
  assert.equal(chat.isMessageDeliverable({ message_id: 'm1', to: 'c-a' }, 'c-a', {}), true);
  assert.equal(chat.isMessageDeliverable({ message_id: 'm1', to: 'c-b' }, 'c-a', {}), false);
  assert.equal(chat.isMessageDeliverable({ message_id: 'm1' }, '', { m1: { status: 'sent' } }), false);
  assert.equal(chat.isMessageDeliverable({ message_id: 'm1' }, '', { m1: { status: 'delivering' } }), false);
  assert.equal(chat.isMessageDeliverable({ message_id: 'm1' }, '', { m1: { status: 'uncertain' } }), false);
  assert.equal(chat.isMessageDeliverable({ message_id: 'm1' }, '', { m1: { status: 'refused' } }), true);
  assert.equal(chat.isMessageDeliverable({ message_id: '' }, 'c-a', {}), false);
  assert.equal(chat.isMessageDeliverable(null, 'c-a', {}), false);
});

test('markMessageHandled is immutable and stamps status/at', () => {
  const h = chat.markMessageHandled({ m0: { status: 'sent' } }, 'm1', 'delivering', 123, { extra: 1 });
  assert.deepEqual(h.m1, { status: 'delivering', at: 123, extra: 1 });
  assert.deepEqual(h.m0, { status: 'sent' });
});

// ---- 3. safe send refusal reasons -----------------------------------------

test('auxSendRefusalReason: safe send and each refusal reason', () => {
  const base = { conversationMatches: true, composerAvailable: true, sendInProgress: false, hasForeignDraft: false, generating: false, text: 'hi', maxBytes: 65536 };
  assert.equal(send.auxSendRefusalReason(base), '');
  assert.equal(send.auxSendRefusalReason({ ...base, conversationMatches: false }), 'conversation_changed');
  assert.equal(send.auxSendRefusalReason({ ...base, composerAvailable: false }), 'composer_unavailable');
  assert.equal(send.auxSendRefusalReason({ ...base, sendInProgress: true }), 'send_in_progress');
  assert.equal(send.auxSendRefusalReason({ ...base, hasForeignDraft: true }), 'draft_present');
  assert.equal(send.auxSendRefusalReason({ ...base, generating: true }), 'generation_active');
  assert.equal(send.auxSendRefusalReason({ ...base, text: '   ' }), 'empty_text');
  assert.equal(send.auxSendRefusalReason({ ...base, text: 'x'.repeat(70000) }), 'text_too_large');
});

test('sender.send inserts text and clicks send when safe', async () => {
  const composer = { tagName: 'DIV', textContent: '', dispatchEvent() {} };
  const sendBtn = { click() { this.clicked = true; } };
  const doc = {
    querySelector(sel) {
      if (sel === '[data-test="composer"]') return composer;
      if (sel === '[data-test="send"]') return sendBtn;
      return null;
    }
  };
  const adapter = {
    composerSelectors: ['[data-test="composer"]'], sendButtonSelectors: ['[data-test="send"]'],
    assistantMessageSelectors: [], generatingSelectors: []
  };
  let inserted = null;
  const sender = send.createAuxChatSender({
    doc, adapter,
    insertText: (c, t) => { inserted = t; return true; },
    clickSend: (b) => { b.clicked = true; return true; },
    setTimeoutImpl: (fn) => { fn(); return 1; }, clearTimeoutImpl: () => {},
    insertDelayMs: 0, sendDelayMs: 0
  });
  const res = await sender.send('hello', 'conv-1', 'conv-1');
  assert.equal(res.ok, true);
  assert.equal(inserted, 'hello');
  assert.equal(sendBtn.clicked, true);
});

// ---- 4. intake payload / target rule / stable message id ------------------

test('buildIntakePayload: happy path and default kind', () => {
  const p = intake.buildIntakePayload({ auxiliaryChatId: 'c-aux1', targetChatId: 'c-target1', text: 'hello', kind: 'result', messageId: 'auxreply-12345678' });
  assert.equal(p.ok, true);
  assert.equal(p.payload.auxiliary_chat_id, 'c-aux1');
  assert.equal(p.payload.target_chat_id, 'c-target1');
  assert.equal(p.payload.kind, 'result');
  assert.equal(p.payload.message_id, 'auxreply-12345678');
  const p2 = intake.buildIntakePayload({ auxiliaryChatId: 'c-aux1', targetChatId: 'c-target1', text: 'x' });
  assert.equal(p2.ok, true);
  assert.equal(p2.payload.kind, 'result');
});

test('buildIntakePayload: rejects invalid fields', () => {
  assert.ok(intake.buildIntakePayload({ auxiliaryChatId: 'bad id!', targetChatId: 'c-target1', text: 'x' }).errors.includes('invalid_auxiliary_chat_id'));
  assert.ok(intake.buildIntakePayload({ auxiliaryChatId: 'c-aux1', targetChatId: 'c-aux1', text: 'x' }).errors.includes('same_auxiliary_and_target'));
  assert.ok(intake.buildIntakePayload({ auxiliaryChatId: 'c-aux1', targetChatId: 'c-target1', text: '   ' }).errors.includes('empty_text'));
  assert.ok(intake.buildIntakePayload({ auxiliaryChatId: 'c-aux1', targetChatId: 'c-target1', text: 'x', kind: 'bogus' }).errors.includes('invalid_kind'));
});

test('resolveIntakeTarget: incoming.from wins, owner/unregistered falls back to default', () => {
  const t = intake.resolveIntakeTarget({ from: 'c-from1', task: 'task-1', message_id: 'auxreply-12345678' }, 'c-default', 'c-aux', null);
  assert.equal(t.targetChatId, 'c-from1');
  assert.equal(t.source, 'incoming');
  assert.equal(t.replyTo, 'auxreply-12345678');
  assert.equal(t.task, 'task-1');
  const t2 = intake.resolveIntakeTarget({ from: 'owner' }, 'c-default', 'c-aux', null);
  assert.equal(t2.targetChatId, 'c-default');
  assert.equal(t2.source, 'default');
  const t3 = intake.resolveIntakeTarget({ from: 'c-aux' }, 'c-default', 'c-aux', null);
  assert.equal(t3.targetChatId, 'c-default');
  const t4 = intake.resolveIntakeTarget(null, '', 'c-aux', null);
  assert.equal(t4.targetChatId, '');
  assert.equal(t4.source, 'none');
});

test('resolveIntakeTarget: explicit valid set restricts choices', () => {
  assert.equal(intake.resolveIntakeTarget({ from: 'c-x' }, 'c-default', 'c-aux', ['c-default', 'c-y']).targetChatId, 'c-default');
  assert.equal(intake.resolveIntakeTarget({ from: 'c-y' }, 'c-default', 'c-aux', ['c-default', 'c-y']).targetChatId, 'c-y');
});

test('stableReplyMessageId: stable, regex-shaped, deterministic fallback', () => {
  assert.equal(intake.stableReplyMessageId('12345678', 'seed'), 'auxreply-12345678');
  assert.equal(intake.stableReplyMessageId('12345678', 'seed'), intake.stableReplyMessageId('12345678', 'seed'));
  const fb = intake.stableReplyMessageId('', 'conv|text');
  assert.match(fb, /^auxreply-[0-9a-f]+$/);
  assert.equal(fb, intake.stableReplyMessageId('', 'conv|text'));
});

// ---- 5. protocol poll / deliverable / ack ---------------------------------

test('protocol.pollOnce folds events, matches chat, yields deliverable inbox', async () => {
  const storage = fakeStorage();
  const seq = [{ status: 200, responseText: pollResponse({
    events: [{ event_id: 'aux-event-1', type: 'auxiliary_chat_linked', chat_id: 'c-aux1', conversation_id: 'conv-abc12345' }],
    inbox: [{ message_id: 'm1', to: 'c-aux1', text: 'hello' }]
  }) }];
  const protocol = chat.createAuxChatProtocol({
    request: fakeRequestSequence(seq), getValue: storage.getValue, setValue: storage.setValue,
    getConversationId: () => 'conv-abc12345'
  });
  const data = await protocol.pollOnce();
  assert.equal(data.matched, true);
  assert.equal(data.registered, true);
  assert.equal(data.linked, true);
  assert.equal(protocol.getMapping()['conv-abc12345'].chat_id, 'c-aux1');
  const msgs = protocol.deliverableMessages(data);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].message_id, 'm1');
});

test('protocol.ack posts message_id/status/conversation_id/chat_id', async () => {
  const storage = fakeStorage({ [config.AUX_STORE_MAPPING]: { 'conv-abc12345': { chat_id: 'c-aux1' } } });
  const captured = [];
  const request = (opts) => { captured.push(opts); if (opts.onload) opts.onload({ status: 200, responseText: JSON.stringify({ ok: true }) }); };
  const protocol = chat.createAuxChatProtocol({ request, getValue: storage.getValue, setValue: storage.setValue, getConversationId: () => 'conv-abc12345' });
  const ok = await protocol.ack('m1', 'sent');
  assert.equal(ok, true);
  assert.equal(captured[0].method, 'POST');
  assert.match(captured[0].url, /\/api\/auxchat\/ack$/);
  const body = JSON.parse(captured[0].data);
  assert.equal(body.message_id, 'm1');
  assert.equal(body.status, 'sent');
  assert.equal(body.conversation_id, 'conv-abc12345');
  assert.equal(body.chat_id, 'c-aux1');
});

// ---- 6. response monitor lifecycle ----------------------------------------

test('response monitor arms on generation and finishes when settled', () => {
  let generating = false, text = '';
  const finished = [];
  let pending = null;
  const mon = response.createAuxChatResponseMonitor({
    isGenerating: () => generating, getAssistantText: () => text,
    onFinished: (txt) => finished.push(txt), now: () => 0,
    setTimeoutImpl: (fn) => { pending = fn; return 42; }, clearTimeoutImpl: () => { pending = null; },
    finishConfirmDelayMs: 1800, fallbackQuietDelayMs: 5000
  });
  mon.arm('test');
  assert.equal(mon.isArmed(), true);
  generating = true; text = 'work';
  assert.equal(mon.check().generating, true);
  generating = false; text = 'work done';
  const r = mon.check();
  assert.equal(r.scheduled, true);
  assert.equal(finished.length, 0);
  assert.ok(pending);
  pending();
  assert.deepEqual(finished, ['work done']);
  assert.equal(mon.isArmed(), false);
});

// ---- 7. runtime: no action for normal chats; deliver for aux chats --------

function runtimeDoubles(overrides = {}) {
  return Object.assign({
    protocol: {
      pollOnce: async () => ({ ok: true, matched: false, registered: false, linked: false, chat: null, inbox: [] }),
      deliverableMessages: () => [], markHandled: () => {}, ack: async () => true,
      getMappingForConversation: () => null, getDefaultTarget: () => ''
    },
    sender: { send: async () => ({ ok: true, reason: '' }), refusalReason: () => '' },
    intake: {
      resolveIntakeTarget: () => ({ targetChatId: '', source: 'none' }),
      stableReplyMessageId: () => 'auxreply-x', buildIntakePayload: () => ({ ok: true, payload: {} }),
      send: async () => ({ ok: true })
    }
  }, overrides);
}

test('runtime is inactive (not-aux) for an unregistered normal chat', async () => {
  const d = runtimeDoubles();
  let status = null;
  const rt = runtime.createAuxChatRuntime(Object.assign({
    getConversationId: () => 'conv-normal123', doc: null, renderStatus: (s) => { status = s; }, pollMs: 5000, tickMs: 500
  }, d));
  await rt.tick();
  assert.equal(status.state, 'not-aux');
});

test('runtime delivers an inbox message and ACKs for a registered aux chat', async () => {
  const sent = [], acked = [];
  const d = runtimeDoubles({
    protocol: {
      pollOnce: async () => ({ ok: true, matched: true, registered: true, linked: true, chat: { chat_id: 'c-aux1' }, inbox: [{ message_id: 'm1', to: 'c-aux1', text: 'hello' }] }),
      deliverableMessages: (data) => data.inbox, markHandled: () => {},
      ack: async (id, st) => { acked.push([id, st]); return true; },
      getMappingForConversation: () => ({ chat_id: 'c-aux1' }), getDefaultTarget: () => 'c-target1'
    },
    sender: { send: async (text) => { sent.push(text); return { ok: true, reason: '' }; }, refusalReason: () => '' }
  });
  let status = null;
  const rt = runtime.createAuxChatRuntime(Object.assign({
    getConversationId: () => 'conv-aux12345', doc: null, renderStatus: (s) => { status = s; }, pollMs: 5000, tickMs: 500
  }, d));
  await rt.tick();
  assert.deepEqual(sent, ['hello']);
  assert.deepEqual(acked, [['m1', 'sent']]);
  assert.equal(status.state, 'delivered');
});

// ---- config sanity --------------------------------------------------------

test('aux config exposes expected constants and generic adapter', () => {
  assert.equal(config.AUX_ORIGIN, 'http://127.0.0.1:18760');
  assert.ok(config.AUX_POLL_MS >= 5000);
  assert.equal(config.AUX_CLIENT_HEADER, 'auxchat-tampermonkey');
  assert.ok(Array.isArray(config.AUX_DEFAULT_ADAPTER.composerSelectors));
  assert.equal(typeof config.extractConversationId, 'function');
  assert.equal(config.extractConversationId('https://chat.deepseek.com/c/abc12345'), 'abc12345');
});

// ---- 8. delay settings (Tampermonkey menu tunables) ------------------------

test('defaultDelaySettings returns the config defaults', () => {
  const d = runtime.defaultDelaySettings();
  assert.equal(d.insertDelayMs, config.AUX_DEFAULT_INSERT_DELAY_MS);
  assert.equal(d.sendDelayMs, config.AUX_DEFAULT_SEND_DELAY_MS);
  assert.equal(d.insertDelayMs, 300);
  assert.equal(d.sendDelayMs, 800);
});

test('readDelaySettings falls back to defaults and clamps invalid stored values', () => {
  assert.deepEqual(runtime.readDelaySettings(() => null), { insertDelayMs: 300, sendDelayMs: 800 });
  assert.deepEqual(runtime.readDelaySettings(() => ({})), { insertDelayMs: 300, sendDelayMs: 800 });
  // negative -> default; oversized -> clamped to 5000
  assert.deepEqual(runtime.readDelaySettings(() => ({ insertDelayMs: -5, sendDelayMs: 99999 })),
    { insertDelayMs: 300, sendDelayMs: 5000 });
});

test('readDelaySettings reads stored values', () => {
  const s = runtime.readDelaySettings(() => ({ insertDelayMs: 150, sendDelayMs: 1200 }));
  assert.equal(s.insertDelayMs, 150);
  assert.equal(s.sendDelayMs, 1200);
});

test('writeDelaySetting validates the key, clamps the value, and persists', () => {
  let saved = null;
  const setValue = (k, v) => { saved = v; };
  const getValue = () => null;
  const r = runtime.writeDelaySetting(getValue, setValue, 'insertDelayMs', 250);
  assert.deepEqual(r, { insertDelayMs: 250, sendDelayMs: 800 });
  assert.deepEqual(saved, { insertDelayMs: 250, sendDelayMs: 800 });
  // unknown key -> null (no write)
  assert.equal(runtime.writeDelaySetting(getValue, setValue, 'bogus', 100), null);
  // invalid/negative -> default; oversized -> clamped
  assert.equal(runtime.writeDelaySetting(getValue, setValue, 'sendDelayMs', -10).sendDelayMs, 800);
  assert.equal(runtime.writeDelaySetting(getValue, setValue, 'insertDelayMs', 99999).insertDelayMs, 5000);
});

test('startAuxChatBridge passes stored delays to the sender and registers menu commands', () => {
  const store = { 'fortis-aux-bridge-settings-v1': { insertDelayMs: 123, sendDelayMs: 456 } };
  const menus = [];
  const senderOpts = [];
  const rt = runtime.startAuxChatBridge({
    doc: null,
    request: () => {},
    getValue: (k) => (k in store ? store[k] : null),
    setValue: (k, v) => { store[k] = v; },
    getConversationId: () => 'conv-abc12345',
    createSender: (opts) => { senderOpts.push(opts); return { send: async () => ({ ok: true, reason: '' }), refusalReason: () => '' }; },
    registerMenuCommand: (label) => { menus.push(label); }
  });
  assert.ok(rt);
  assert.equal(senderOpts[0].insertDelayMs, 123);
  assert.equal(senderOpts[0].sendDelayMs, 456);
  assert.ok(menus.includes('Aux: insert delay (ms)'));
  assert.ok(menus.includes('Aux: send delay (ms)'));
  rt.stop();
});

// ---- 9. inserted text is the message body only (no technical metadata) -----

test('runtime inserts only the message body (no chat names, ids, or slot metadata)', async () => {
  // A realistic inbox row as produced by the backend (auxiliary_inbox_projection):
  // it carries routing/metadata fields, but only `text` is the message body that
  // must reach the composer. The bridge must not prepend any of the rest.
  const message = {
    message_id: 'm-body-only-1',
    to: 'c-aux1',
    to_name: 'Aux Chat One',
    auxiliary_slot: 'aux/c-aux1',
    utc: '2026-12-30T12:00:00Z',
    from: 'c-sender1',
    from_name: 'Sender Chat',
    kind: 'request',
    priority: 'normal',
    task: 'demo-task',
    reply_to: '',
    text: 'Please summarise the quarterly report.',
    text_chars: 36,
    preview: 'Please summarise the quarterly report.'
  };

  // Use the REAL sender (default insertText/clickSend) so we verify the actual
  // composer write, not a fake. A TEXTAREA composer -> defaultInsertText sets .value.
  const composer = { tagName: 'TEXTAREA', value: '', dispatchEvent() {} };
  const sendBtn = { click() { this.clicked = true; } };
  const doc = {
    querySelector(sel) {
      if (sel === '[data-test="composer"]') return composer;
      if (sel === '[data-test="send"]') return sendBtn;
      return null;
    }
  };
  const adapter = {
    composerSelectors: ['[data-test="composer"]'], sendButtonSelectors: ['[data-test="send"]'],
    assistantMessageSelectors: [], generatingSelectors: []
  };
  const sender = send.createAuxChatSender({
    doc, adapter,
    setTimeoutImpl: (fn) => { fn(); return 1; }, clearTimeoutImpl: () => {},
    insertDelayMs: 0, sendDelayMs: 0
  });

  const d = runtimeDoubles({
    protocol: {
      pollOnce: async () => ({ ok: true, matched: true, registered: true, linked: true, chat: { chat_id: 'c-aux1' }, inbox: [message] }),
      deliverableMessages: (data) => data.inbox, markHandled: () => {},
      ack: async () => true,
      getMappingForConversation: () => ({ chat_id: 'c-aux1' }), getDefaultTarget: () => 'c-target1'
    },
    sender
  });
  const rt = runtime.createAuxChatRuntime(Object.assign({
    getConversationId: () => 'conv-aux12345', doc, renderStatus: () => {}, pollMs: 5000, tickMs: 500
  }, d));
  await rt.tick();

  // The composer must contain exactly the message body — none of the metadata.
  assert.equal(composer.value, 'Please summarise the quarterly report.');
  assert.ok(!composer.value.includes('c-aux1'));        // not the aux chat id
  assert.ok(!composer.value.includes('Aux Chat One'));  // not the chat name
  assert.ok(!composer.value.includes('aux/c-aux1'));    // not the slot path
  assert.ok(!composer.value.includes('m-body-only-1')); // not the message id
  assert.ok(!composer.value.includes('demo-task'));     // not the task slug
  assert.ok(sendBtn.clicked);                           // and it was sent
});