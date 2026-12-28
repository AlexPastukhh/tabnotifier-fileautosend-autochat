import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
const require = createRequire(import.meta.url);
const {createEffectiveWorkAutoChat, validConversationId} = require('../src/effective-work-autochat.js');

const CHAT = 'abcdefgh-01234567';
const OTHER = 'zyxwvuts-76543210';
const COMMAND_ID = 'ew-0123456789abcdef';

function validCommand(overrides = {}) {
  return {
    id: COMMAND_ID,
    mode: 'send',
    text: 'продолжи',
    task_id: 'demo/task',
    chat_id: 'c-20261224T224955Z',
    conversation_id: CHAT,
    created_at: 100000,
    expires_at: 100120,
    ...overrides
  };
}

function setup({draft = '', busy = false, inserting = false, queued = false,
  generating = false, can = true, clock = 100000 * 1000, throwOnSend = false} = {}) {
  let currentChat = CHAT;
  let currentDraft = draft;
  let currentClock = clock;
  const calls = [];
  const items = new Map();
  let nextItem = 1;
  const context = {
    composer: {isConnected: true, disabled: false, readOnly: false, value: draft},
    container: {}
  };
  const queue = {
    readNativeDraft: () => currentDraft,
    isWaitingToSend: () => busy,
    isInsertingOnly: () => inserting,
    hasQueued: () => queued || items.size > 0,
    add(text) {
      const id = `q-${nextItem++}`;
      items.set(id, {text});
      return id;
    },
    sendNow(id, options) {
      this.lastSend = {id, options};
      if (throwOnSend) throw new Error('send failed');
      return false;
    },
    remove(id) { items.delete(id); }
  };
  const auto = createEffectiveWorkAutoChat({
    queue,
    request: req => calls.push(req),
    getConversationId: () => currentChat,
    isGenerating: () => generating,
    findComposerContext: () => context,
    canExecute: () => can,
    now: () => currentClock,
    report: () => {}
  });
  function pollResponse(command = null, status = 200) {
    assert.equal(auto.check(), true);
    const poll = calls.filter(x => x.method === 'GET').at(-1);
    poll.onload({status, responseText: JSON.stringify(command ? {command} : {})});
    return poll;
  }
  function send(id = queue.lastSend?.id) {
    auto.onSendAttempt({source: 'effective-work-autochat', itemIds: [id]});
  }
  function queueResult(status, id = queue.lastSend?.id) {
    auto.handleQueueResult({source: 'effective-work-autochat', itemIds: [id], status});
  }
  return {
    auto, queue, calls, items, pollResponse, send, queueResult,
    setChat: value => { currentChat = value; },
    setDraft: value => { currentDraft = value; },
    advance: ms => { currentClock += ms; },
    acks: () => calls.filter(x => x.method === 'POST' && x.url.endsWith('/api/autochat/ack')),
    finished: () => calls.filter(x => x.method === 'POST' && x.url.endsWith('/api/autochat/response-finished')),
    polls: () => calls.filter(x => x.method === 'GET' && x.url.includes('/api/autochat/poll'))
  };
}

test('conversation IDs require an exact ChatGPT /c/ or /dots/ identifier shape', () => {
  assert.equal(validConversationId(CHAT), true);
  assert.equal(validConversationId('dotconversation1234~conv5678abcdef'), true);
  assert.equal(validConversationId('short'), false);
  assert.equal(validConversationId('has/slash'), false);
});

test('confirmed response completion posts conversation and stable-shaped completion id', () => {
  const t = setup();
  assert.equal(t.auto.notifyResponseFinished(), true);
  assert.equal(t.auto.notifyResponseFinished(), true);
  const [first, second] = t.finished();
  assert.ok(first && second);
  assert.equal(first.url, 'http://127.0.0.1:18760/api/autochat/response-finished');
  const a = JSON.parse(first.data);
  const b = JSON.parse(second.data);
  assert.equal(a.conversation_id, CHAT);
  assert.match(a.completion_id, /^[A-Za-z0-9_-]{8,100}$/);
  assert.match(b.completion_id, /^[A-Za-z0-9_-]{8,100}$/);
  assert.notEqual(a.completion_id, b.completion_id);
  t.setChat('');
  assert.equal(t.auto.notifyResponseFinished(), false);
  assert.equal(t.finished().length, 2);
});

test('poll sends conversation_id and waits at least five seconds between requests', () => {
  const t = setup();
  t.pollResponse();
  assert.equal(t.polls().length, 1);
  assert.match(t.polls()[0].url, new RegExp('conversation_id=' + CHAT));
  assert.equal(t.auto.check(), false);
  t.advance(4999);
  assert.equal(t.auto.check(), false);
  t.advance(1);
  assert.equal(t.auto.check(), true);
  t.polls().at(-1).onload({status: 200, responseText: '{}'});
  assert.equal(t.polls().length, 2);
});

test('valid send command waits for actual Send attempt before send_initiated ACK', () => {
  const t = setup();
  t.pollResponse(validCommand());
  assert.equal(t.queue.lastSend.options.source, 'effective-work-autochat');
  assert.equal(t.queue.lastSend.options.allowWhileGenerating, false);
  assert.equal(t.queue.lastSend.options.timeoutMs, 10000);
  assert.equal(t.queue.lastSend.options.minComposerDwellMs, 2000);
  assert.equal(t.acks().length, 0);
  t.send();
  assert.equal(t.acks().length, 1);
  const ack = JSON.parse(t.acks()[0].data);
  assert.equal(ack.status, 'send_initiated');
  assert.equal(ack.command_id, COMMAND_ID);
  assert.equal(ack.conversation_id, CHAT);
  t.queueResult('sent');
  assert.equal(t.acks().length, 1);
});

test('command insert and send delays are configurable and bounded', async () => {
  const t = setup();
  t.pollResponse(validCommand({insert_delay_ms: 40, send_delay_ms: 3000}));
  assert.equal(t.queue.lastSend, undefined);
  assert.equal(t.acks().length, 0);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.ok(t.queue.lastSend);
  assert.equal(t.queue.lastSend.options.minComposerDwellMs, 3000);
  assert.equal(t.queue.lastSend.options.timeoutMs, 11000);
  assert.equal(t.acks().length, 0);

  const u = setup();
  u.pollResponse(validCommand({insert_delay_ms: 9999, send_delay_ms: 9999}));
  assert.equal(u.queue.lastSend, undefined);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(u.queue.lastSend, undefined, 'insert delay is clamped to 5s');
  const v = setup();
  v.pollResponse(validCommand({insert_delay_ms: 0, send_delay_ms: 9999}));
  assert.ok(v.queue.lastSend);
  assert.equal(v.queue.lastSend.options.minComposerDwellMs, 5000);
  for (const item of [t, u, v]) item.auto.dispose?.();
});

test('busy composer, draft, generation and external guards refuse without touching queue', () => {
  for (const make of [
    () => setup({draft: 'чужой черновик'}),
    () => setup({busy: true}),
    () => setup({inserting: true}),
    () => setup({queued: true}),
    () => setup({generating: true}),
    () => setup({can: false})
  ]) {
    const t = make();
    t.pollResponse(validCommand());
    assert.equal(t.queue.lastSend, undefined);
    assert.equal(t.acks().length, 1);
    const ack = JSON.parse(t.acks()[0].data);
    assert.equal(ack.status, 'refused');
    assert.ok(ack.reason);
  }
});

test('expired command is refused and never executed', () => {
  const t = setup();
  t.pollResponse(validCommand({expires_at: 99999}));
  assert.equal(t.queue.lastSend, undefined);
  assert.equal(JSON.parse(t.acks()[0].data).status, 'refused');
  assert.equal(JSON.parse(t.acks()[0].data).reason, 'expired');
});

test('chat switch before poll response refuses the old conversation command', () => {
  const t = setup();
  assert.equal(t.auto.check(), true);
  t.setChat(OTHER);
  const poll = t.calls.find(x => x.method === 'GET');
  poll.onload({status: 200, responseText: JSON.stringify({command: validCommand()})});
  assert.equal(t.queue.lastSend, undefined);
  assert.equal(JSON.parse(t.acks()[0].data).status, 'refused');
  assert.equal(JSON.parse(t.acks()[0].data).reason, 'conversation_changed');
});

test('duplicate network callback and duplicate command id do not execute twice', () => {
  const t = setup();
  assert.equal(t.auto.check(), true);
  const poll = t.calls.find(x => x.method === 'GET');
  const reply = {status: 200, responseText: JSON.stringify({command: validCommand()})};
  poll.onload(reply);
  poll.onload(reply);
  assert.equal(t.items.size, 1);
  t.send();
  t.queueResult('sent');
  t.advance(5000);
  t.pollResponse(validCommand());
  assert.equal(t.items.size, 1);
  assert.equal(t.auto.getLastStatus(), 'send_initiated');
});

test('failed queue result is refused and removes the queue item; unconfirmed click is not refused', () => {
  const failed = setup();
  failed.pollResponse(validCommand());
  failed.queueResult('failed');
  assert.equal(failed.items.size, 0);
  assert.equal(JSON.parse(failed.acks()[0].data).status, 'refused');
  assert.equal(JSON.parse(failed.acks()[0].data).reason, 'send_failed');

  const unconfirmed = setup();
  unconfirmed.pollResponse(validCommand({id: 'ew-aaaaaaaaaaaaaaaa'}));
  unconfirmed.send();
  unconfirmed.queueResult('unconfirmed');
  assert.equal(unconfirmed.items.size, 0);
  assert.equal(JSON.parse(unconfirmed.acks()[0].data).status, 'send_initiated');
  assert.equal(unconfirmed.acks().length, 1);
});

test('send exception refuses and cleans up without retrying', () => {
  const t = setup({throwOnSend: true});
  t.pollResponse(validCommand());
  assert.equal(t.items.size, 0);
  assert.equal(JSON.parse(t.acks()[0].data).status, 'refused');
  assert.equal(JSON.parse(t.acks()[0].data).reason, 'send_exception');
});

test('runtime wires response-finish trigger, conversation id and queue Send attempt hook', () => {
  const runtime = fs.readFileSync(fileURLToPath(new URL('../src/runtime.js', import.meta.url)), 'utf8');
  assert.match(runtime, /effectiveWorkAutoChat\?\.notifyResponseFinished\?\.\(\)/);
  assert.match(runtime, /getConversationId: \(\) => deps\.currentChatId\?\.\(\)/);
  assert.match(runtime, /onSendAttempt: info => effectiveWorkAutoChat\?\.onSendAttempt\?\.\(info\)/);
  assert.match(runtime, /effectiveWorkAutoChat\?\.handleQueueResult\?\.\(info\)/);
  assert.match(runtime, /effectiveWorkAutoChat\?\.canSendNow\?\.\(\) === false/);
});
