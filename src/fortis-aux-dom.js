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