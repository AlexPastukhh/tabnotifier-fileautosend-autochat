import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const outputPath = path.join(root, 'chatgpt-tab-notifier.user.js');
const check = process.argv.includes('--check');
const sourceFiles = [
  'src/config.js',
  'src/task-favicon.js',
  'src/title-utils.js',
  'src/chatgpt-dom.js',
  'src/tab-state.js',
  'src/notifications.js',
  'src/upload-auto-send.js',
  'src/queued-prompt.js',
  'src/delayed-send.js',
  'src/observatory-endpoints.js',
  'src/persisted-messages.js',
  'src/task-activity.js',
  'src/task-intents.js',
  'src/user-message-archive.js',
  'src/observatory-dispatch.js',
  'src/effective-work-autochat.js',
  'src/textbox-behaviors.js',
  'src/textbox-module-profiles.js',
  'src/textbox-settings-ui.js',
  'src/upload-button-ui.js',
  'src/response-monitor.js',
  'src/observatory-completion.js',
  'src/runtime.js'
];

// Second, independent artifact: the auxiliary web chat bridge. Separate
// @name/@namespace so it can be installed alongside the Tab Notifier without
// touching it. Order matters: config -> dom -> chat -> send -> response ->
// intake -> runtime (each module reads the previous ones off the shared
// globalThis.FortisAuxChatBridge namespace in the browser).
const auxSourceFiles = [
  'src/fortis-aux-config.js',
  'src/fortis-aux-dom.js',
  'src/fortis-aux-chat.js',
  'src/fortis-aux-send.js',
  'src/fortis-aux-response.js',
  'src/fortis-aux-intake.js',
  'src/fortis-aux-runtime.js'
];
const auxOutputPath = path.join(root, 'fortis-aux-chat-bridge.user.js');

// A stale UI version can make a correctly loaded release look outdated.
// Fail the build instead of publishing a header/runtime mismatch.
const runtimeVersions = [...fs.readFileSync(path.join(root, 'src/config.js'), 'utf8')
  .matchAll(/const SCRIPT_VERSION = '([^']+)';/g)];
if (runtimeVersions.length !== 1 || runtimeVersions[0][1] !== pkg.version)
  throw new Error('Notifier runtime version must match package.json before build.');

// The aux bridge keeps its own version (independent of the notifier's
// package.json version); require it declared exactly once.
const auxVersions = [...fs.readFileSync(path.join(root, 'src/fortis-aux-config.js'), 'utf8')
  .matchAll(/const AUX_SCRIPT_VERSION = '([^']+)';/g)];
if (auxVersions.length !== 1)
  throw new Error('Aux bridge runtime version must be declared exactly once.');
const auxVersion = auxVersions[0][1];

const header = `// ==UserScript==\n// @name         ChatGPT — значки вкладок, загрузка файлов и уведомления\n// @namespace    local.chatgpt.tab-notifier\n// @version      ${pkg.version}\n// @description  Статусы вкладки + автоотправка файлов + очередь сообщений + отложенная отправка + перетаскиваемые кнопки\n// @match        https://chatgpt.com/*\n// @match        https://chat.openai.com/*\n// @run-at       document-idle\n// @grant        GM_notification\n// @grant        GM_registerMenuCommand\n// @grant        GM_getValue\n// @grant        GM_setValue\n// @grant        GM_listValues\n// @grant        GM_deleteValue\n// @grant        GM_xmlhttpRequest\n// @connect      127.0.0.1\n// ==/UserScript==\n\n// GENERATED FILE — DO NOT EDIT MANUALLY.\n// Source: src/**\n// Build: npm run build\n\n`;

const modules = sourceFiles
  .map(relative => fs.readFileSync(path.join(root, relative), 'utf8').trimEnd())
  .join('\n\n');

const bootstrap = `\n\n(function () {\n  'use strict';\n  const api = globalThis.ChatGPTTabNotifier;\n  if (!api || typeof api.startTabNotifier !== 'function') throw new Error('ChatGPT Tab Notifier build is incomplete.');\n  api.startTabNotifier();\n})();\n`;

const expected = header + modules + bootstrap;

// Aux bridge artifact: same generated-file shape, independent header and
// bootstrap entry point (startAuxChatBridge). The notifier artifact above is
// left byte-identical; this is a second, separately installable script.
const auxHeader = `// ==UserScript==
// @name         Fortis — auxiliary web chat bridge
// @namespace    local.fortis.aux-chat-bridge
// @version      ${auxVersion}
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

`;

const auxModules = auxSourceFiles
  .map(relative => fs.readFileSync(path.join(root, relative), 'utf8').trimEnd())
  .join('\n\n');

const auxBootstrap = `\n\n(function () {
  'use strict';
  const api = globalThis.FortisAuxChatBridge;
  if (!api || typeof api.startAuxChatBridge !== 'function') throw new Error('Fortis aux chat bridge build is incomplete.');
  api.startAuxChatBridge();
})();
`;

const auxExpected = auxHeader + auxModules + auxBootstrap;

function syncArtifact(target, content, moduleCount) {
  if (check) {
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    if (current !== content) throw new Error(`Generated ${path.basename(target)} is stale. Run npm run build.`);
    console.log(`Generated ${path.basename(target)} matches modular sources.`);
  } else {
    fs.writeFileSync(target, content, 'utf8');
    console.log(`Built ${path.basename(target)} from ${moduleCount} modules.`);
  }
}

syncArtifact(outputPath, expected, sourceFiles.length);
syncArtifact(auxOutputPath, auxExpected, auxSourceFiles.length);
