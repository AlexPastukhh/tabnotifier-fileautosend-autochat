import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { currentChatId } = require('../src/observatory-completion.js');

const DOT_ID = 'dotconversation1234~conv5678abcdef';

test('ChatGPT Dot conversation URL path is recognized as conversation id', () => {
  assert.equal(currentChatId('https://chatgpt.com/dots/' + DOT_ID), DOT_ID);
  assert.equal(currentChatId('https://chatgpt.com/c/abcdefgh-01234567'), 'abcdefgh-01234567');
  assert.equal(currentChatId('https://chatgpt.com/dots/home'), '');
  assert.equal(currentChatId('https://example.com/dots/' + DOT_ID), '');
});

test('Dot composer and send-button selectors are covered', () => {
  const dom = fs.readFileSync(new URL('../src/chatgpt-dom.js', import.meta.url), 'utf8');
  assert.match(dom, /button\[aria-label\*="Отправить" i\]/);
  const config = fs.readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  assert.match(config, /\[contenteditable="true"\]\[role="textbox"\]/);
  const autochat = fs.readFileSync(new URL('../src/effective-work-autochat.js', import.meta.url), 'utf8');
  assert.match(autochat, /\[A-Za-z0-9~_-\]\{8,100\}/);
});
