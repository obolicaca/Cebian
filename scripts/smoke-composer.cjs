/**
 * From the repository root after pnpm build:
 *   npm install --prefix .scratch/browser-smoke playwright-core
 *   node .scratch/browser-smoke/node_modules/playwright-core/cli.js install chromium
 *   node scripts/smoke-composer.cjs
 * Set CHROME_EXECUTABLE_PATH to use an existing browser that supports loading extensions by CLI flag.
 */
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { createServer } = require('node:http');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const extension = path.join(root, '.output', 'chrome-mv3');
const playwright = path.join(root, '.scratch', 'browser-smoke', 'node_modules', 'playwright-core');
const reply = 'Composer smoke test reply';
const fixture = 'Composer smoke test page';
const referencedText = 'Read the referenced fixture';
const testDisconnect = 'smoke_test_disconnect';
const heldPrompt = 'Hold this task for keyboard checks';
const rawDictation = '今天嗯天气不错';
const polishedDictation = '今天天气不错。';
const imageReply = 'Three images received';
const searchReply = 'Grounded search response [1] and [99]';
const draftCompletionPrompt = 'Draft a task for the completion-time fixture';

function serveFixture(request, response, onUserMessage) {
  if (request.url?.startsWith('/toolbar-search?')) {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<a id="result" href="/fixture">Toolbar source</a>');
    return;
  }
  if (request.url?.startsWith('/drag-image-')) {
    response.writeHead(200, { 'content-type': 'image/png' });
    response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoUBAAAAHUALHaPvjCAAAAAElFTkSuQmCC', 'base64'));
    return;
  }
  if (request.url === '/fixture') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<title>${fixture}</title><main><p>Local browser test content.</p></main>`);
    return;
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk) => { body += chunk; });
  request.once('end', () => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const request = JSON.parse(body);
    const latestUser = request.messages.findLast((message) => message.role === 'user');
    onUserMessage?.(latestUser);
    const latestRequest = JSON.stringify(latestUser?.content ?? '').split('<user-request>').at(-1);
    if (latestRequest.includes(heldPrompt)) {
      response.flushHeaders();
      return;
    }
    const isDictation = request.messages.some((message) =>
      message.role === 'system' && JSON.stringify(message.content).includes('You are a dictation editor'));
    const userContent = request.messages.find((message) => message.role === 'user')?.content;
    const userText = typeof userContent === 'string' ? userContent : userContent?.map((part) => part.text).join('');
    const imageCount = Array.isArray(userContent) ? userContent.filter((part) => part.type === 'image_url').length : 0;
    const isToolbarSearch = request.messages.some((message) =>
      message.role === 'system' && JSON.stringify(message.content).includes('following search results as evidence'));
    const isSelectionChat = request.messages.some((message) =>
      message.role === 'system' && JSON.stringify(message.content).includes('Answer the user\'s instructions about the selected passage'));
    const answer = isToolbarSearch ? searchReply
      : isDictation && userText === rawDictation ? polishedDictation : imageCount === 3 ? imageReply
        : isSelectionChat ? `## ${reply}\n\n- **Formatted item**` : reply;
    const draft = latestRequest.includes(draftCompletionPrompt) && request.tools?.some(tool => tool.function.name === 'draft_task');
    const output = draft
      ? [[{ tool_calls: [{
          index: 0, id: 'call_completion_draft', type: 'function',
          function: { name: 'draft_task', arguments: JSON.stringify({ name: 'Completion fixture', instruction: 'Summarize the news', frequency: 'daily', rule: '0 9 * * *', zone: 'local', page: 'none' }) },
        }] }, null], [{}, 'tool_calls']]
      : [[{ role: 'assistant', content: answer }, null], [{}, 'stop']];
    for (const [delta, finish_reason] of output) {
      response.write(`data: ${JSON.stringify({
        id: 'smoke', object: 'chat.completion.chunk', created: 1, model: 'smoke-model',
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
    }
    response.end('data: [DONE]\n\n');
  });
}

async function configureWorker(worker, origin, { language = 'en', toolCalling = false } = {}) {
  await worker.evaluate(async ({ origin, testDisconnect, language, toolCalling }) => {
    let composerPort;
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name === 'cebian-client') composerPort = port;
    });
    chrome.runtime.onMessage.addListener((message) => {
      if (message.type === testDisconnect) composerPort?.disconnect();
    });
    await chrome.storage.local.set({
      language,
      customProviders: [{
        id: 'smoke', name: 'Smoke test', baseUrl: origin + '/v1',
        models: [{ modelId: 'smoke-model', name: 'Smoke model', reasoning: false, image: true, toolCalling }],
      }],
      activeModel: { provider: 'custom:smoke', modelId: 'smoke-model' },
      providerCredentials: { 'custom:smoke': { authType: 'apiKey', apiKey: 'local-test-key' } },
    });
  }, { origin, testDisconnect, language, toolCalling });
}

async function verifyCaret(page, composer, theme) {
  const cursor = page.locator('footer .cm-cursor-primary');
  await cursor.waitFor({ timeout: 4000 });
  const styles = await cursor.evaluate((element) => ({
    caretColor: getComputedStyle(element).borderLeftColor,
    textColor: getComputedStyle(element.closest('.cm-scroller').querySelector('.cm-content')).color,
  }));
  assert.equal(styles.caretColor, styles.textColor, `Caret should match the text color in ${theme} mode`);
  assert.ok((await cursor.boundingBox()).height > 0, 'The empty composer should have a visible caret');
  const opacity = await page.locator('footer .cm-cursorLayer').evaluate((layer) => {
    const animation = layer.getAnimations()[0];
    if (!animation || animation.playState !== 'running') throw new Error('Caret blink is not running');
    const duration = Number(animation.effect.getComputedTiming().duration);
    try {
      animation.pause();
      animation.currentTime = duration * 0.25;
      const on = getComputedStyle(layer).opacity;
      animation.currentTime = duration * 0.75;
      return [on, getComputedStyle(layer).opacity];
    } finally {
      animation.play();
    }
  });
  assert.deepEqual(opacity, ['1', '0']);

  await page.keyboard.insertText('abcdef');
  const line = composer.locator('.cm-line').first();
  const point = await line.evaluate((element) => {
    const range = document.createRange();
    range.setStart(element.firstChild, 2);
    range.collapse(true);
    const target = range.getBoundingClientRect();
    const origin = element.getBoundingClientRect();
    return { x: target.left - origin.left, y: target.top - origin.top + target.height / 2 };
  });
  const waitForCaretAt = (offset) => page.waitForFunction((expected) => {
    const line = document.querySelector('footer .cm-line');
    const cursor = document.querySelector('footer .cm-cursor-primary');
    if (!line?.firstChild || !cursor) return false;
    const expectedPosition = document.createRange();
    expectedPosition.setStart(line.firstChild, expected);
    expectedPosition.collapse(true);
    return Math.abs(cursor.getBoundingClientRect().left - expectedPosition.getBoundingClientRect().left) < 2;
  }, offset, { timeout: 4000 });
  await line.click({ position: point });
  await waitForCaretAt(2);
  await page.keyboard.press('ArrowRight');
  await waitForCaretAt(3);
  await page.keyboard.press('ArrowLeft');
  await waitForCaretAt(2);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  console.log(`PASS (${process.platform}): ${theme} caret follows mouse and arrows, contrasts and blinks`);
}

async function verifyComposer(context, origin, hasExistingTurn, theme) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 15_000 });
  await configureWorker(worker, origin);
  const sourcePage = await context.newPage();
  await sourcePage.goto(origin + '/fixture');
  const page = await context.newPage();
  if (process.platform === 'darwin' && hasExistingTurn) {
    // Vivaldi's mobile web panel leaves the Mac platform intact but reports Android.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'userAgent', {
        value: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
      });
    });
  }
  await page.addInitScript(() => {
    if (!chrome.runtime?.connect) return;
    window.composerSmokeMessages = [];
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    let dropped = false;
    chrome.runtime.connect = (...args) => {
      const port = connect(...args);
      if (port.name === 'cebian-client') {
        const postMessage = port.postMessage.bind(port);
        port.postMessage = (message) => {
          window.composerSmokeMessages.push(message);
          return postMessage(message);
        };
        const addListener = port.onMessage.addListener.bind(port.onMessage);
        port.onMessage.addListener = (listener) => addListener((message, ...rest) => {
          if (!dropped && message.type === 'prompt_ack') {
            dropped = true;
            return;
          }
          listener(message, ...rest);
        });
      }
      return port;
    };
  });
  await page.goto('chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html');
  await page.locator(`html[data-theme="${theme}"]`).waitFor({ state: 'attached' });
  const composer = page.locator('footer .cm-content');
  const replies = page.locator('[data-quote-source]').getByText(reply, { exact: true });
  const stop = page.locator('footer button:has(svg.lucide-square)');
  const checkReply = async (index) => {
    await replies.nth(index).waitFor({ timeout: 15_000 });
    await stop.waitFor({ state: 'hidden', timeout: 8_000 });
  };
  const focusComposer = async () => {
    await composer.click();
    assert.ok(await composer.evaluate((input) => input === document.activeElement), 'A mouse click should focus the chat composer');
  };

  await focusComposer();
  await verifyCaret(page, composer, theme);
  if (theme === 'light') {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
    assert.ok(await composer.evaluate((input) => input === document.activeElement), 'Switching themes should keep the caret focused');
    await verifyCaret(page, composer, 'dark after switching');
  }
  if (hasExistingTurn) {
    await page.keyboard.insertText('Start the conversation');
    await page.keyboard.press('Enter');
    await checkReply(0);
    await focusComposer();
  }
  await page.keyboard.insertText('@');
  await page.locator('footer button').filter({ hasText: fixture }).click({ timeout: 10_000 });
  await composer.locator('[data-tab-reference]').waitFor();
  await page.keyboard.insertText(referencedText);
  await page.keyboard.press('Enter');

  const interruptedReply = hasExistingTurn ? 1 : 0;
  await checkReply(interruptedReply);
  assert.equal(await composer.getAttribute('contenteditable'), 'false', 'Test did not intercept the send confirmation');
  await page.evaluate((type) => chrome.runtime.sendMessage({ type }), testDisconnect);
  await page.waitForFunction(() => document.querySelector('footer .cm-content')?.isContentEditable, null, { timeout: 5_000 });
  assert.match(await composer.innerText(), /Read the referenced fixture/);
  await focusComposer();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('Send again after reconnect');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('Second line');
  assert.deepEqual(await composer.locator('.cm-line').allTextContents(), ['Send again after reconnect', 'Second line']);
  const send = page.locator('footer button[data-composer-send]');
  const newlineShortcuts = process.platform === 'darwin' ? ['Shift+Enter', 'Meta+Enter'] : ['Shift+Enter'];
  const draftLines = ['Send again after reconnect', 'Second line'];
  for (const shortcut of newlineShortcuts) {
    await send.focus();
    await page.keyboard.press(shortcut);
    draftLines.push('');
    assert.deepEqual(await composer.locator('.cm-line').allTextContents(), draftLines);
    assert.ok(await composer.evaluate((input) => input === document.activeElement));
  }
  await page.keyboard.press('Enter');
  await checkReply(interruptedReply + 1);

  await page.getByRole('button', { name: 'Upload files and folders', exact: true }).click();
  await page.getByRole('button', { name: 'Upload folder', exact: true }).waitFor();
  const [picker] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5_000 }),
    page.getByRole('button', { name: 'Upload file', exact: true }).click(),
  ]);
  assert.ok(picker.isMultiple(), 'The picker should support multiple attachments');
  await picker.setFiles([
    { name: 'mac-upload.txt', mimeType: 'text/plain', buffer: Buffer.from('First attachment') },
    { name: 'mac-upload.md', mimeType: 'text/markdown', buffer: Buffer.from('Second attachment') },
  ]);
  await composer.getByText('mac-upload.txt', { exact: true }).waitFor();
  await composer.getByText('mac-upload.md', { exact: true }).waitFor();

  await focusComposer();
  await page.keyboard.insertText(heldPrompt);
  await page.keyboard.press('Enter');
  await stop.waitFor();
  await focusComposer();
  await page.keyboard.insertText('First follow-up line');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('Second follow-up line');
  await stop.waitFor();
  assert.deepEqual(await composer.locator('.cm-line').allTextContents(), ['First follow-up line', 'Second follow-up line']);
  await composer.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true });
  assert.equal(await composer.getAttribute('contenteditable'), 'true', 'Confirming IME input must not start a send');
  assert.deepEqual(await composer.locator('.cm-line').allTextContents(), ['First follow-up line', 'Second follow-up line']);
  if (process.platform === 'darwin') {
    await page.keyboard.press('Meta+Enter');
    await page.keyboard.insertText('Third follow-up line');
    assert.deepEqual(await composer.locator('.cm-line').allTextContents(), [
      'First follow-up line', 'Second follow-up line', 'Third follow-up line',
    ]);
  }
  assert.equal(await page.evaluate(() => window.composerSmokeMessages.filter((message) => message.delivery).length), 0);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.composerSmokeMessages.some((message) => message.delivery === 'queue'));
  await page.waitForFunction(() => document.querySelector('footer .cm-content')?.isContentEditable);
  await focusComposer();
  await page.keyboard.insertText('Steer this task');
  await send.waitFor();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+Enter' : 'Control+Shift+Enter');
  const expectDelivery = (text, delivery) => page.waitForFunction(
    ([text, delivery]) => window.composerSmokeMessages.some((message) =>
      message.text === text && message.delivery === delivery),
    [text, delivery],
  );
  await expectDelivery('Steer this task', 'steer');
  await page.waitForFunction(() => document.querySelector('footer .cm-content')?.isContentEditable);
  if (process.platform === 'darwin') {
    await worker.evaluate(() => chrome.storage.local.set({ followUpDelivery: 'steer' }));
    await focusComposer();
    await page.keyboard.insertText('Enter uses the configured delivery');
    await page.getByRole('button', { name: 'Steer: insert into the current task' }).waitFor();
    await page.keyboard.press('Enter');
    await expectDelivery('Enter uses the configured delivery', 'queue');
    await page.waitForFunction(() => document.querySelector('footer .cm-content')?.isContentEditable);
    await focusComposer();
    await page.keyboard.insertText('Mac shortcut always steers');
    await send.waitFor();
    await page.keyboard.press('Meta+Shift+Enter');
    await expectDelivery('Mac shortcut always steers', 'steer');
    await page.waitForFunction(() => document.querySelector('footer .cm-content')?.isContentEditable);
  }
  const repliesBeforeStop = await replies.count();
  const queuedAfterStop = process.platform === 'darwin' ? 4 : 2;
  await focusComposer();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.composerSmokeMessages.some((message) => message.type === 'cancel'));
  await checkReply(repliesBeforeStop + queuedAfterStop - 1);

  await focusComposer();
  await page.keyboard.insertText('/');
  const slashSearch = page.locator('footer input[type="search"]');
  await slashSearch.focus();
  for (const key of ['Enter', 'Escape']) {
    const result = await slashSearch.evaluate((input, key) => ({
      defaultAllowed: input.dispatchEvent(new KeyboardEvent('keydown', {
        key, keyCode: 229, bubbles: true, cancelable: true,
      })),
      focused: input === document.activeElement,
    }), key);
    assert.deepEqual(result, { defaultAllowed: true, focused: true });
  }
}

async function verifyDashScopeThinkingPicker(context) {
  const existing = context.pages().find(page => page.url().endsWith('/sidepanel.html'));
  const page = await context.newPage();
  const standard = ['Off', 'Minimal', 'Low', 'Medium', 'High', 'Extra High'];
  const variants = [
    ['glm-5.3', ['Low', 'High', 'Max']],
    ['glm-5.3-prime', ['Low', 'High', 'Max']],
    ['glm-5.2', [...standard, 'Max']],
    ['glm-5.2-fast-preview', [...standard, 'Max']],
    ['glm-5.1', standard],
    ['glm-5', standard],
  ];
  await page.goto(existing.url());
  await page.evaluate(async (ids) => {
    await chrome.storage.local.set({
      customProviders: [{
        id: 'dashscope-ui', name: 'DashScope UI fixture', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        models: ids.map(modelId => ({ modelId, name: modelId, reasoning: false })),
      }],
      providerCredentials: { 'custom:dashscope-ui': { authType: 'apiKey', apiKey: 'test-only-placeholder' } },
    });
  }, variants.map(([id]) => id));
  for (const [modelId, expected] of variants) {
    await page.evaluate(async (modelId) => {
      await chrome.storage.local.set({ activeModel: { provider: 'custom:dashscope-ui', modelId } });
    }, modelId);
    await page.reload();
    await page.getByText(modelId, { exact: true }).first().waitFor({ timeout: 8000 });
    const picker = page.getByRole('button', { name: /^Thinking:/ });
    await picker.click();
    const options = page.getByRole('dialog').getByRole('button');
    assert.deepEqual(await options.allTextContents(), expected);
    await options.last().click();
    assert.equal(await picker.innerText(), 'Thinking: ' + expected.at(-1));
  }
  console.log('PASS: Chrome shows and selects the measured DashScope GLM thinking levels for all six models');
  await page.close();
}

function mockSelectionSpeech(raw) {
  const query = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = (descriptor) => descriptor.name === 'microphone'
    ? Promise.resolve({ state: 'granted' }) : query(descriptor);
  window.SpeechRecognition = class extends EventTarget {
    start() {
      queueMicrotask(() => {
        this.onstart?.();
        this.onaudiostart?.();
      });
    }
    stop() {
      const result = Object.assign([{ transcript: raw }], { isFinal: true });
      this.onresult?.({ resultIndex: 0, results: [result] });
      this.onend?.();
    }
    abort() {}
  };
}

function captureClipboard() {
  navigator.clipboard.writeText = async (text) => { globalThis.selectionClipboard = text; };
}

async function verifyPageToolbar(context, origin) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionPage = context.pages().find((candidate) => candidate.url().endsWith('/sidepanel.html'));
  await worker.evaluate(async (origin) => {
    globalThis.toolbarQuoteSeen = false;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'session' && Object.keys(changes).some(key =>
        key.startsWith('cebian.pageQuote.') && changes[key].newValue === 'Local browser test content.')) {
        globalThis.toolbarQuoteSeen = true;
      }
    });
    await chrome.storage.local.set({
      searchEnginesConfig: {
        builtin: Object.fromEntries(['bing', 'brave', 'google', 'duckduckgo', 'baidu']
          .map(id => [id, { enabled: false }])),
        custom: [{
          id: 'custom-toolbarfixture', name: 'Local search',
          urlTemplate: origin + '/toolbar-search?q={query}',
          extract: 'function extract({document}) { const a = document.querySelector("#result"); return { status: "ok", results: [{title: a.textContent, url: a.href}] }; }',
        }],
      },
    });
  }, origin);
  const source = await context.newPage();
  await source.goto(origin + '/fixture');
  await source.locator('cebian-page-actions').waitFor({ state: 'attached' });
  const devtools = await context.newCDPSession(source);
  const isolatedWorlds = [];
  devtools.on('Runtime.executionContextCreated', ({ context: execution }) => {
    if (execution.auxData?.type === 'isolated') isolatedWorlds.push(execution.id);
  });
  await devtools.send('Runtime.enable');
  let extensionWorld;
  for (const contextId of isolatedWorlds) {
    const { result } = await devtools.send('Runtime.evaluate', {
      contextId, expression: 'globalThis.chrome?.runtime?.id',
    });
    if (result.value !== new URL(worker.url()).hostname) continue;
    await devtools.send('Runtime.evaluate', {
      contextId, expression: `(${mockSelectionSpeech})(${JSON.stringify(rawDictation)}); (${captureClipboard})()`,
    });
    extensionWorld = contextId;
    break;
  }
  assert.ok(extensionWorld, 'Speech and clipboard fixtures installed in the extension content-script world');
  const readWebClipboard = async () => (await devtools.send('Runtime.evaluate', {
    contextId: extensionWorld, expression: 'globalThis.selectionClipboard',
  })).result.value;
  const select = () => source.locator('main p').evaluate((element) => {
    const selection = document.getSelection();
    selection.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await select();
  const searchButton = source.getByRole('button', { name: 'Search', exact: true });
  await searchButton.evaluate((button) => button.click());
  assert.ok(await searchButton.isVisible(), 'Page scripts must not trigger AI search');
  await searchButton.click();
  await source.getByText(searchReply, { exact: true }).waitFor({ timeout: 15000 });
  assert.equal(await source.getByRole('link', { name: '[1] Toolbar source', exact: true }).getAttribute('href', { timeout: 5000 }), origin + '/fixture');
  const inlineSource = source.getByRole('link', { name: '[1]', exact: true });
  assert.equal(await inlineSource.getAttribute('href'), origin + '/fixture');
  assert.equal(await inlineSource.getAttribute('target'), '_blank');
  assert.equal(await source.getByRole('link', { name: '[99]', exact: true }).count(), 0);
  const [sourceTab] = await Promise.all([context.waitForEvent('page'), inlineSource.click()]);
  await sourceTab.waitForURL(origin + '/fixture');
  assert.ok(await source.getByText(searchReply, { exact: true }).isVisible());
  await sourceTab.close();
  await source.bringToFront();
  await source.getByRole('button', { name: 'Copy', exact: true }).click();
  await source.getByRole('button', { name: 'Copied', exact: true }).waitFor();
  assert.ok((await readWebClipboard()).includes(`### Sources\n\n1. [Toolbar source](<${origin}/fixture>)`));
  await source.getByRole('button', { name: 'Close', exact: true }).click();
  await select();
  await source.getByRole('button', { name: 'Quote', exact: true }).click();
  await expectWorkerQuote(worker);

  const standaloneComposer = extensionPage.locator('footer .cm-content');
  await extensionPage.bringToFront();
  await standaloneComposer.click();
  await extensionPage.keyboard.insertText('Keep my standalone draft');
  await worker.evaluate(() => {
    globalThis.restoreQuoteOpen = chrome.sidePanel.open;
    globalThis.restoreQuoteSendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.sidePanel.open = async () => {};
    chrome.runtime.sendMessage = (message, ...args) => message?.kind === 'cebian_check_sidepanel'
      ? Promise.resolve(undefined)
      : globalThis.restoreQuoteSendMessage(message, ...args);
  });
  await source.bringToFront();
  await select();
  await source.getByRole('button', { name: 'Quote', exact: true }).click();
  await standaloneComposer.locator('[data-quote-pill]').waitFor({ timeout: 8000 });
  assert.match(await standaloneComposer.innerText(), /Keep my standalone draft/);
  await worker.evaluate(() => {
    chrome.sidePanel.open = globalThis.restoreQuoteOpen;
    chrome.runtime.sendMessage = globalThis.restoreQuoteSendMessage;
  });

  // Vivaldi exposes its native panel as a current tab that is absent from the tab strip.
  const panel = await context.newPage();
  await panel.addInitScript(() => {
    const getCurrent = chrome.tabs.getCurrent.bind(chrome.tabs);
    chrome.tabs.getCurrent = async () => {
      const tab = await getCurrent();
      return tab && { ...tab, id: Number.MAX_SAFE_INTEGER };
    };
  });
  await panel.addInitScript(mockSelectionSpeech, rawDictation);
  await panel.addInitScript(captureClipboard);
  await panel.goto(extensionPage.url());
  const composer = panel.locator('footer .cm-content');
  await composer.click();
  await panel.keyboard.insertText('Existing draft');
  await worker.evaluate(async () => {
    const { id } = await chrome.windows.getCurrent();
    await chrome.storage.session.set({ ['cebian.pageQuote.' + id + '.test']: 'Second selected quotation' });
  });
  await composer.locator('[data-quote-pill]').getByText('Second selected quotation', { exact: true }).waitFor({ timeout: 8000 });
  assert.match(await composer.innerText(), /Existing draft/);
  await worker.evaluate(() => chrome.storage.local.set({
    pageActionsConfig: { builtin: { quote: { enabled: false } }, custom: [] },
  }));
  await select();
  await searchButton.waitFor({ timeout: 5000 });
  await source.getByRole('button', { name: 'Quote', exact: true }).waitFor({ state: 'hidden', timeout: 5000 });
  await panel.getByRole('button', { name: 'Send', exact: true }).click();
  const replyText = panel.locator('[data-quote-source]').getByText(reply, { exact: true });
  await replyText.waitFor({ timeout: 10000 });
  const selectReply = () => replyText.evaluate((element) => {
    const selection = document.getSelection();
    selection.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.addRange(range);
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });
  await selectReply();
  const sidebarSearch = panel.getByRole('button', { name: 'Search', exact: true });
  await sidebarSearch.click();
  await panel.getByText(searchReply, { exact: true }).waitFor({ timeout: 15000 });
  assert.equal(await panel.getByRole('link', { name: '[1]', exact: true }).getAttribute('href'), origin + '/fixture');
  assert.equal(await panel.getByRole('link', { name: '[1] Toolbar source', exact: true }).getAttribute('href', { timeout: 5000 }), origin + '/fixture');
  await panel.getByRole('button', { name: 'Close', exact: true }).click();

  const sendSelectionChat = async (view, instruction) => {
    const dialog = view.getByRole('dialog', { name: 'Chat', exact: true });
    const grip = dialog.locator('header');
    const initial = await dialog.boundingBox();
    const handle = await grip.boundingBox();
    assert.equal(await grip.evaluate((element) => getComputedStyle(element).cursor), 'move');
    await view.mouse.move(handle.x + 70, handle.y + 12);
    await view.mouse.down();
    await view.mouse.move(handle.x + 70, handle.y - 36, { steps: 4 });
    await view.mouse.up();
    assert.ok((await dialog.boundingBox()).y < initial.y, 'The selection dialog follows the drag');
    await dialog.getByRole('button', { name: 'Voice input', exact: true }).click();
    await dialog.locator('button[aria-pressed="true"]:has(svg.lucide-mic)').click();
    const editor = dialog.getByRole('textbox');
    await editor.evaluate((field, expected) => new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (field.value === expected) { clearInterval(timer); resolve(); }
        else if (Date.now() - started > 8000) { clearInterval(timer); reject(new Error('Dictation was not polished')); }
      }, 30);
    }), polishedDictation);
    await dialog.getByRole('textbox').fill(instruction);
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await dialog.getByRole('heading', { name: reply }).waitFor();
    await dialog.locator('li strong').getByText('Formatted item').waitFor();
    await dialog.getByRole('button', { name: 'Voice input', exact: true }).waitFor();
    for (const name of ['Copy plain text', 'Copy Markdown']) {
      const button = dialog.getByRole('button', { name, exact: true });
      await button.hover();
      await dialog.locator('.selection-chat-tooltip').getByText(name, { exact: true }).first().waitFor();
      await button.click();
      await button.locator('svg.lucide-check').waitFor();
      const copied = view === source ? await readWebClipboard() : await view.evaluate(() => globalThis.selectionClipboard);
      if (name === 'Copy Markdown') assert.equal(copied, `## ${reply}\n\n- **Formatted item**`);
      else {
        assert.match(copied, /Formatted item/);
        assert.doesNotMatch(copied, /##|\*\*/);
      }
    }
    await dialog.getByRole('textbox').fill('Follow up on that answer');
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await dialog.getByRole('button', { name: 'Copy Markdown', exact: true }).nth(1).waitFor();
    await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
    await dialog.getByRole('button', { name: 'Copy Markdown', exact: true }).nth(1).waitFor();
    assert.equal(await dialog.getByText('Follow up on that answer', { exact: true }).count(), 1);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  };
  await source.bringToFront();
  await select();
  await source.getByRole('button', { name: 'Chat', exact: true }).click();
  await sendSelectionChat(source, 'Discuss the webpage passage');
  await panel.bringToFront();
  await panel.emulateMedia({ colorScheme: 'dark' });
  await panel.locator('html[data-theme="dark"]').waitFor({ state: 'attached' });
  await selectReply();
  await panel.getByRole('button', { name: 'Chat', exact: true }).click();
  const quote = panel.getByRole('dialog', { name: 'Chat', exact: true }).locator('blockquote');
  assert.equal(await quote.innerText(), reply);
  assert.equal(await quote.evaluate((element) => getComputedStyle(element).backgroundColor), 'rgb(16, 18, 24)');
  await sendSelectionChat(panel, 'Discuss the assistant reply');
  console.log('PASS: web and sidebar selection chat render Markdown, copy answers, and polish dictation drafts');

  await worker.evaluate(() => chrome.storage.local.set({ pageInteractionSettings: { searchMode: 'engine' } }));
  await selectReply();
  const [engineTab] = await Promise.all([context.waitForEvent('page'), sidebarSearch.click()]);
  await engineTab.waitForURL(url => url.pathname === '/toolbar-search' && url.searchParams.get('q') === reply);
  await engineTab.close();
  await select();
  const [webEngineTab] = await Promise.all([context.waitForEvent('page'), searchButton.click()]);
  await webEngineTab.waitForURL(url => url.pathname === '/toolbar-search' && url.searchParams.get('q') === 'Local browser test content.');
  await webEngineTab.close();
  console.log('PASS: web and sidebar support both selection search modes, with inline citations and draft-preserving quotes');
  await worker.evaluate(() => chrome.storage.local.set({
    pageActionsConfig: { builtin: { chat: { enabled: false } }, custom: [] },
  }));
  await select();
  await searchButton.waitFor();
  await source.getByRole('button', { name: 'Chat', exact: true }).waitFor({ state: 'hidden' });
  await selectReply();
  await sidebarSearch.waitFor();
  await panel.getByRole('button', { name: 'Chat', exact: true }).waitFor({ state: 'hidden' });
  const history = panel.locator('header button').filter({ has: panel.locator('svg.lucide-history') });
  await history.click();
  await panel.getByText('Discuss the assistant reply', { exact: true }).waitFor();
  await panel.getByText('Discuss the webpage passage', { exact: true }).click();
  await panel.getByText('Follow up on that answer', { exact: true }).waitFor();
  assert.equal(await panel.getByText('Follow up on that answer', { exact: true }).count(), 1);
  for (const [name, pattern] of [['Copy plain text', /^Composer smoke test reply\s+Formatted item$/],
    ['Copy Markdown', /^## Composer smoke test reply\n\n- \*\*Formatted item\*\*$/]]) {
    const copy = panel.getByRole('button', { name, exact: true }).first();
    await copy.click();
    await panel.getByRole('button', { name: 'Copied', exact: true }).waitFor();
    assert.match(await panel.evaluate(() => globalThis.selectionClipboard), pattern);
    await panel.getByRole('button', { name: 'Copied', exact: true }).waitFor({ state: 'hidden' });
  }
  await panel.locator('[data-quote-source] strong').getByText('Formatted item', { exact: true }).first().evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  });
  await panel.getByRole('button', { name: 'Quote', exact: true }).click();
  await composer.locator('[data-quote-pill]').hover();
  await panel.getByRole('group').getByText(/\*\*Formatted item\*\*/).waitFor();
  await composer.click();
  await panel.keyboard.insertText('Continue from saved history');
  await panel.getByRole('button', { name: 'Send', exact: true }).click();
  await panel.locator('[data-quote-source]').getByText(reply, { exact: true }).nth(2).waitFor();
  console.log('PASS: one switch controls both toolbars and selection chat can continue from history');
  await worker.evaluate(() => chrome.storage.local.set({ pageInteractionSettings: { searchMode: 'ai' } }));
  await source.bringToFront();
  await select();
  await searchButton.click();
  await source.getByRole('button', { name: 'Continue in sidebar', exact: true }).click();
  await panel.bringToFront();
  const savedSearch = panel.locator('[data-quote-source]').filter({ hasText: 'Grounded search response' });
  assert.equal(await savedSearch.getByRole('link', { name: '[1]', exact: true }).getAttribute('href'), origin + '/fixture');
  assert.equal(await savedSearch.getByRole('link', { name: 'Toolbar source', exact: true }).getAttribute('href'), origin + '/fixture');
  console.log('PASS: search clipboard and sidebar handoff both preserve source URLs');
  await source.bringToFront();
  const sourceTabInfo = await worker.evaluate(async () =>
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0]);
  await panel.evaluate((sourceTab) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (info) => info.active && info.currentWindow ? Promise.resolve([sourceTab]) : query(info);
  }, sourceTabInfo);
  await panel.getByRole('button', { name: 'Pick element', exact: true }).click();
  await source.locator('#cebian-picker-host').waitFor({ state: 'attached' });
  await source.bringToFront();
  const target = await source.locator('main p').boundingBox();
  await source.mouse.move(target.x + 45, target.y + target.height / 2);
  await source.mouse.click(target.x + 45, target.y + target.height / 2);
  const elementPill = composer.locator('[data-attachment-pill="element"]');
  await elementPill.hover();
  await panel.getByRole('group').getByText('Local browser test content.', { exact: false }).waitFor();
  await source.bringToFront();
  await panel.getByRole('button', { name: 'Record', exact: true }).click();
  await panel.getByRole('button', { name: 'Page actions', exact: true }).click();
  const stopRecording = panel.getByRole('button', { name: /^Stop recording/ });
  await stopRecording.waitFor();
  await panel.getByRole('button', { name: 'Page actions', exact: true }).waitFor({ state: 'hidden' });
  await source.locator('main p').click();
  await stopRecording.click();
  await panel.getByRole('button', { name: 'Record', exact: true }).waitFor();
  const recordingPill = composer.locator('[data-attachment-pill="recording"]');
  await recordingPill.hover();
  await panel.getByRole('group').getByText(/Download recording JSON/).waitFor();
  const [download] = await Promise.all([
    panel.waitForEvent('download'),
    recordingPill.getByRole('button', { name: 'Download recording JSON' }).click(),
  ]);
  assert.match(download.suggestedFilename(), /^recording-.*\.json$/);
  await composer.click();
  await panel.keyboard.press('End');
  await panel.keyboard.insertText('Review the attached element and recording');
  await panel.getByRole('button', { name: 'Send', exact: true }).click();
  const sent = panel.getByText('Review the attached element and recording', { exact: false })
    .filter({ has: panel.locator('[data-attachment-pill="recording"]') }).first();
  await sent.locator('[data-attachment-pill="element"]').waitFor();
  await sent.locator('[data-attachment-pill="recording"]').waitFor();
  assert.deepEqual(await sent.locator('[data-attachment-pill]').evaluateAll((pills) => pills.map((pill) => pill.dataset.attachmentPill)),
    ['element', 'recording']);
  console.log('PASS: element and recording pills remain inline after sending');
  await panel.evaluate(() => {
    navigator.clipboard.write = async () => { throw new Error('Custom format unavailable'); };
    navigator.clipboard.read = async () => { throw new Error('Custom format unavailable'); };
  });
  await sent.hover();
  await panel.getByRole('button', { name: 'Copy', exact: true }).last().click();
  await panel.waitForFunction(() => globalThis.selectionClipboard?.includes('Review the attached element and recording'));
  await composer.evaluate((editor) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', globalThis.selectionClipboard);
    editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  });
  await composer.locator('[data-attachment-pill="recording"]').waitFor();
  const pastedElement = composer.locator('[data-attachment-pill="element"]');
  await pastedElement.waitFor({ timeout: 2500 });
  await pastedElement.hover();
  await panel.getByRole('group').getByText('Local browser test content.', { exact: false }).waitFor();
  console.log('PASS: pasting a copied sent message restores element and recording pills without custom clipboard formats');
  await composer.click();
  await panel.keyboard.press('ControlOrMeta+a');
  await panel.keyboard.press('Backspace');
  await composer.click();
  await panel.keyboard.insertText('/');
  await panel.getByRole('searchbox', { name: 'Search Prompts and Skills' }).waitFor();
  await panel.getByRole('button', { name: 'Go to settings', exact: true }).click();
  await panel.getByRole('heading', { name: 'Skills', exact: true }).waitFor();
  await devtools.detach();
  await panel.close();
  await source.close();
}

async function expectWorkerQuote(worker) {
  await worker.evaluate(() => new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      if (!globalThis.toolbarQuoteSeen && Date.now() < deadline) return;
      clearInterval(timer);
      if (globalThis.toolbarQuoteSeen) resolve();
      else reject(new Error('The toolbar quote did not reach the side panel queue'));
    }, 50);
  }));
}

async function verifyWebImageDrop(context, origin) {
  const extensionPage = context.pages().find((candidate) => candidate.url().endsWith('/sidepanel.html'));
  const page = await context.newPage();
  await page.goto(extensionPage.url());
  const composer = page.locator('footer .cm-content');
  await composer.evaluate((target, origin) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('text/html', `<a href="${origin}/video"><img src="${origin}/drag-image-one.png"></a><img src="${origin}/drag-image-two.png">`);
    dataTransfer.setData('text/uri-list', `${origin}/video`);
    for (const type of ['dragenter', 'dragover', 'drop']) {
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }
  }, origin);
  const pills = composer.locator('[data-attachment-pill="image"]');
  await pills.nth(1).waitFor({ timeout: 8000 });
  assert.deepEqual(await pills.locator('button').filter({ hasText: /drag-image/ }).allTextContents(),
    ['drag-image-one.png', 'drag-image-two.png']);
  await pills.first().getByRole('button', { name: 'drag-image-one.png', exact: true }).click();
  const preview = page.locator('[role="dialog"] img[alt="drag-image-one.png"]');
  await preview.waitFor({ timeout: 5000 });
  assert.equal(await preview.evaluate((image) => image.decode().then(() => image.naturalWidth)), 1);
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  const to = await composer.boundingBox();
  const cdp = await context.newCDPSession(page);
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', {
      type, x: to.x + to.width / 2, y: to.y + to.height / 2,
      data: { dragOperationsMask: 1, items: [{ mimeType: 'text/uri-list', data: `${origin}/drag-image-three.png` }] },
    });
  }
  await cdp.detach();
  await pills.nth(2).waitFor({ timeout: 8000 });
  await composer.click();
  await page.keyboard.insertText('Describe these images');
  await page.keyboard.press('Enter');
  await page.locator('[data-quote-source]').getByText(imageReply, { exact: true }).waitFor({ timeout: 10000 });
  console.log('PASS: linked and sequential web drops render individual previews and send all three images');
  await page.close();
}

async function verifySentMessageEdit(context, origin, userMessages, mobilePanelOnMac) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await configureWorker(worker, origin);
  const source = await context.newPage();
  await source.goto(origin + '/fixture');
  const tab = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0], source.url());
  const page = await context.newPage();
  await page.addInitScript(({ tab, mobilePanelOnMac }) => {
    if (mobilePanelOnMac) {
      Object.defineProperty(navigator, 'userAgent', {
        value: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
      });
    }
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = (...args) => {
      const port = connect(...args);
      if (port.name !== 'cebian-client') return port;
      const post = port.postMessage.bind(port);
      port.postMessage = message => {
        if (message.type !== 'prompt' || message.text !== 'Edit fixture') return post(message);
        const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoUBAAAAHUALHaPvjCAAAAAElFTkSuQmCC';
        const attachments = [
          { type: 'image', name: 'before.png', mimeType: 'image/png', data: image, source: 'upload' },
          { type: 'file', name: 'notes.txt', mimeType: 'text/plain', content: 'Original file content', size: 21 },
          { type: 'image', name: 'after.png', mimeType: 'image/png', data: image, source: 'upload' },
        ];
        const materials = attachments.map(({ name, type }) => ({ name, type, id: crypto.randomUUID() }));
        const [before, file, after] = materials.map(({ id }) => `⟦cebian-attachment:${id}⟧`);
        const webpage = '⟦cebian-tab:' + encodeURIComponent(JSON.stringify({
          id: crypto.randomUUID(), tabId: tab.id, url: tab.url, title: tab.title,
        })) + '⟧';
        const quote = '⟦cebian-history:' + encodeURIComponent(JSON.stringify(['Prior chat', 'Original history content'])) + '⟧';
        const display = `${before} Old text /find-skills ${webpage} ${file} /template ${quote} ${after}`;
        const references = [['skill', 'find-skills'], ['prompt', 'template']].map(([kind, name]) => {
          const from = display.indexOf('/' + name);
          return { kind, name, from, to: from + name.length + 1 };
        });
        return post({
          ...message, attachments, text: `Old text ${webpage} ${quote}`,
          selectedSkills: [{ name: 'find-skills', filePath: '~/.cebian/skills/find-skills/SKILL.md' }],
          slashPrompts: [{ name: 'template', body: 'Original template content' }],
          composerDisplay: { text: display, references, attachments: materials },
        });
      };
      return port;
    };
  }, { tab, mobilePanelOnMac });
  await page.goto('chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html');
  const composer = page.locator('footer .cm-content');
  await composer.click();
  await page.keyboard.insertText('Edit fixture');
  await page.locator('footer').getByRole('button', { name: 'Send', exact: true }).click();

  const bubble = page.locator('[data-turn-start]').filter({ has: page.getByText('before.png', { exact: true }) });
  const editor = page.getByRole('textbox', { name: 'Edit', exact: true });
  const pills = '.chat-inline-pill';
  const pillLabels = field => field.locator(pills).evaluateAll(elements =>
    elements.map(element => element.querySelector('.truncate')?.textContent ?? element.textContent.trim()));
  const verifyHistoryIcon = async field => {
    const metrics = await field.evaluate(element => {
      const history = element.querySelector('[data-history-reference]');
      const reference = element.querySelector('[data-tab-reference] svg');
      const icon = history.querySelector('svg.lucide-clock');
      if (!icon || !reference) return null;
      const { width, height, y } = icon.getBoundingClientRect();
      const { width: referenceWidth, height: referenceHeight } = reference.getBoundingClientRect();
      const label = history.querySelector('.truncate').getBoundingClientRect();
      return { width, height, referenceWidth, referenceHeight, centerOffset: y + height / 2 - (label.y + label.height / 2) };
    });
    assert.ok(metrics, 'The history pill should use the Lucide clock icon');
    assert.equal(metrics.width, metrics.referenceWidth);
    assert.equal(metrics.height, metrics.referenceHeight);
    assert.ok(Math.abs(metrics.centerOffset) <= 0.5, 'The history icon must share the text’s vertical center');
  };
  const openEdit = async () => {
    const edit = bubble.getByRole('button', { name: 'Edit', exact: true });
    await edit.waitFor({ timeout: 15000 });
    await bubble.hover();
    await edit.click();
    await editor.locator(pills).nth(6).waitFor({ timeout: 2500 });
  };
  await bubble.locator(pills).nth(6).waitFor({ timeout: 10000 }).catch(async error => {
    throw new Error(await page.locator('body').innerText(), { cause: error });
  });
  const originalLabels = await pillLabels(bubble);
  assert.deepEqual(originalLabels, ['before.png', 'find-skills', fixture, 'notes.txt', 'template', 'Prior chat', 'after.png']);
  await verifyHistoryIcon(bubble);

  await openEdit();
  assert.deepEqual(await pillLabels(editor), originalLabels);
  await verifyHistoryIcon(editor);
  await editor.getByRole('button', { name: 'before.png', exact: true }).click();
  const preview = page.getByRole('dialog').locator('img[alt="before.png"]');
  await preview.waitFor();
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('Change then cancel');
  await editor.getByText('Change then cancel', { exact: false }).waitFor();
  assert.deepEqual(await pillLabels(editor), originalLabels);
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('Second line');
  await editor.locator('.cm-line').nth(1).getByText('Second line', { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  await bubble.getByText('Old text', { exact: false }).waitFor();

  await openEdit();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  for (const _ of 'Old text') await page.keyboard.press('Shift+ArrowRight');
  await page.waitForFunction(() => document.getSelection()?.toString() === 'Old text');
  await page.keyboard.insertText('Edited message');
  await editor.getByText('Edited message', { exact: false }).waitFor();
  await page.keyboard.press('Enter');
  await bubble.getByText('Edited message', { exact: false }).waitFor();
  assert.deepEqual(await pillLabels(bubble), originalLabels);
  await verifyHistoryIcon(bubble);
  await bubble.getByRole('button', { name: 'Edit', exact: true }).waitFor();

  const requestText = parts => parts.find(({ type }) => type === 'text').text;
  const turns = userMessages.filter(message => Array.isArray(message?.content)
    && message.content.some(part => part.type === 'image_url'));
  assert.equal(turns.length, 2);
  const [original, edited] = turns.map(({ content }) => content);
  for (const block of ['attachments', 'selected-skills', 'slash-prompt', 'tab-reference-data', 'history-references']) {
    assert.match(requestText(edited), new RegExp(`<${block}[ >]`));
  }
  assert.equal(requestText(edited), requestText(original).replace('Old text', 'Edited message'));
  assert.equal(requestText(edited).includes('<composer-display>'), false);
  assert.deepEqual(edited.filter(({ type }) => type === 'image_url'), original.filter(({ type }) => type === 'image_url'));
  console.log(`PASS (${mobilePanelOnMac ? 'Vivaldi mobile-panel user agent' : 'Chromium'}): sent-message edit preserves seven pills, their previews, and original media and context`);
  await page.close();
  await source.close();
}

// Drive the subscription and acknowledgement independently of the model and storage.
async function verifyFollowUpSuggestion(context, origin) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await configureWorker(worker, origin);
  const page = await context.newPage();
  await page.addInitScript(() => {
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = (...args) => {
      const port = connect(...args);
      if (port.name !== 'cebian-client') return port;
      const listeners = new Set();
      const requests = [];
      let sessionId;
      let sourceEntryId;
      const emit = message => listeners.forEach(listener => listener(message));
      const add = port.onMessage.addListener.bind(port.onMessage);
      port.onMessage.addListener = listener => {
        listeners.add(listener);
        add(message => {
          if (message.type === 'agent_end') sessionId = message.sessionId;
          if (message.type === 'message_entries' || message.type === 'agent_end') {
            const entries = message.entries ?? message.messages;
            sourceEntryId = entries.findLast(item => item.role === 'assistant')?.entryId ?? sourceEntryId;
          }
          if (message.type !== 'follow_up_suggestion') listener(message);
        });
      };
      const post = port.postMessage.bind(port);
      port.postMessage = message => {
        if (message.type === 'consume_follow_up_suggestion') requests.push(message);
        else post(message);
      };
      window.followUp = {
        requests,
        get ready() { return !!sessionId && !!sourceEntryId; },
        show(text, source = sourceEntryId, owner = sessionId) {
          emit({ type: 'follow_up_suggestion', sessionId: owner, suggestion: { sourceEntryId: source, text } });
        },
        acknowledge(applied) {
          const request = requests.at(-1);
          if (applied) emit({ type: 'follow_up_suggestion', sessionId, suggestion: null });
          emit({ ...request, type: 'follow_up_consumed', applied });
        },
      };
      return port;
    };
  });
  await page.goto('chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html');
  const editor = page.locator('footer [role=textbox]');
  const send = page.locator('footer [data-composer-send]');
  await editor.fill('Start a conversation');
  await editor.press('Enter');
  await page.waitForFunction(() => window.followUp.ready);
  const question = 'What should I try next?';
  const hint = editor.getByText(question, { exact: true });
  await page.evaluate(text => window.followUp.show(text, 'obsolete-reply'), question);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await hint.count(), 0);
  await page.setViewportSize({ width: 360, height: 800 });
  const longQuestion = 'Could you walk me through a detailed example of how to apply these ideas to my next project?';
  await page.evaluate(text => window.followUp.show(text), longQuestion);
  const wrapped = editor.getByText(longQuestion, { exact: true });
  await wrapped.waitFor();
  assert.ok(await wrapped.evaluate(el => el.clientHeight > parseFloat(getComputedStyle(el).lineHeight)));
  await page.evaluate(text => window.followUp.show(text), question);
  await hint.waitFor({ timeout: 3500 });
  assert.equal(await send.isDisabled(), true);
  await editor.focus();
  for (const key of ['Tab', 'Escape']) {
    await editor.dispatchEvent('keydown', { key, isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
  }
  await editor.press('Shift+Tab');
  assert.equal(await editor.evaluate(el => el === document.activeElement), false);
  await page.getByRole('button', { name: 'Reference tabs and chat history' }).click();
  await hint.waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await hint.waitFor();
  assert.equal(await page.evaluate(() => window.followUp.requests.length), 0);

  await page.getByRole('button', { name: 'Upload files and folders', exact: true }).click();
  const [picker] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Upload file', exact: true }).click(),
  ]);
  await picker.setFiles({ name: 'context.txt', mimeType: 'text/plain', buffer: Buffer.from('Context') });
  await editor.getByText('context.txt', { exact: true }).waitFor();
  await hint.waitFor({ state: 'hidden' });
  await editor.press('ControlOrMeta+a');
  await editor.press('Backspace');
  await hint.waitFor();

  await page.locator('button[data-composer-mode-option]').filter({ hasText: 'Upload file' }).waitFor({ state: 'detached' });
  await editor.click();
  await editor.press('Escape');
  assert.equal(await page.evaluate(() => window.followUp.requests.at(-1)?.action), 'dismiss');
  await page.evaluate(() => window.followUp.acknowledge(true));
  await hint.waitFor({ state: 'hidden' });
  assert.equal(await send.isDisabled(), true);

  await page.evaluate(text => window.followUp.show(text), question);
  await hint.waitFor();
  await editor.press('Tab');
  await page.keyboard.insertText('My draft');
  await page.evaluate(() => window.followUp.acknowledge(true));
  assert.equal(await editor.innerText(), question + 'My draft');
  await page.evaluate(text => window.followUp.show(text), question);
  assert.equal(await hint.count(), 0);
  await editor.press('ControlOrMeta+a');
  await editor.press('Backspace');
  await hint.waitFor();
  await editor.press('Tab');
  assert.equal(await page.evaluate(() => window.followUp.requests.at(-1)?.action), 'accept');
  await page.evaluate(() => window.followUp.acknowledge(true));
  await page.waitForFunction(() => document.activeElement.matches('footer [role=textbox]') &&
    !document.querySelector('footer [data-composer-send]').disabled);
  await page.keyboard.insertText(' Please elaborate.');
  assert.equal(await editor.innerText(), question + ' Please elaborate.');
  await editor.press('Enter');
  await page.locator('[data-quote-source]').getByText(reply, { exact: true }).nth(1).waitFor();
  console.log('PASS: follow-up wrapping, source, materials, focus, menus, IME, Esc, and Tab-to-draft before explicit send');
}

async function verifyReplyCompletionTime(context, origin) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await configureWorker(worker, origin, { language: 'zh_CN', toolCalling: true });
  const url = 'chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html';
  const page = await context.newPage();
  await page.addInitScript(() => {
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = (...args) => {
      const port = connect(...args);
      if (port.name === 'cebian-client') port.onMessage.addListener(message => {
        if (message.type === 'agent_end') {
          globalThis.replyCompletedAt = message.messages.findLast(item => item.role === 'assistant')?.completedAt;
          globalThis.draftCompletedAt = message.messages.findLast(item => item.role === 'toolResult' && item.toolName === 'draft_task')?.timestamp;
        }
      });
      return port;
    };
  });
  await page.goto(url);
  const composer = page.locator('footer .cm-content');
  const stop = page.locator('footer button:has(svg.lucide-square)');
  const timestamp = page.locator('time[datetime]');
  const send = async text => {
    await composer.click();
    await page.keyboard.insertText(text);
    await page.locator('footer').getByRole('button', { name: '发送', exact: true }).click();
  };

  await send(heldPrompt);
  await stop.waitFor();
  assert.equal(await timestamp.count(), 0, 'An in-progress turn should not show a completion time');
  await stop.click();
  await stop.waitFor({ state: 'hidden' });

  const beforeSend = Date.now();
  await send('Completion time fixture');
  await timestamp.waitFor({ timeout: 12000 });
  const completedAt = Date.parse(await timestamp.getAttribute('datetime'));
  assert.ok(completedAt >= beforeSend && completedAt <= Date.now());
  assert.equal(await page.evaluate(() => globalThis.replyCompletedAt), completedAt);
  const details = page.getByRole('button', { name: '模型与用量', exact: true }).last();
  const timePrecededByUsage = await timestamp.evaluate(time =>
    Boolean(time.previousElementSibling?.querySelector('svg.lucide-activity')));
  assert.ok(timePrecededByUsage, 'The completion time should follow the usage icon');
  await page.setViewportSize({ width: 320, height: 680 });
  const sharesLineWithUsage = await timestamp.evaluate(time => {
    const icon = time.previousElementSibling.getBoundingClientRect();
    const label = time.getBoundingClientRect();
    return label.left >= icon.right && Math.abs(label.top + label.height / 2 - icon.top - icon.height / 2) < 1;
  });
  assert.ok(sharesLineWithUsage, 'The time and usage icon should stay together in a narrow panel');
  await details.click();
  await page.getByText('耗时', { exact: true }).waitFor();
  const expected = await timestamp.evaluate(time => {
    const date = new Date(time.dateTime);
    const clock = date.toLocaleTimeString('zh-CN', { timeStyle: 'short', hourCycle: 'h23' });
    const full = date.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' });
    const next = new Date(date);
    next.setDate(date.getDate() + 1);
    const later = new Date(date);
    later.setDate(date.getDate() + 3);
    return { clock, full, next: +next, later: +later, midnight: new Date(date).setHours(24, 0, 0, 0) };
  });
  assert.equal(await timestamp.innerText(), '今天 ' + expected.clock);
  await page.keyboard.press('Escape');

  const sessionId = await page.evaluate(() => new Promise((resolve, reject) => {
    const database = indexedDB.open('cebian');
    database.onerror = () => reject(database.error);
    database.onsuccess = () => {
      const db = database.result;
      const keys = db.transaction('sessions').objectStore('sessions').getAllKeys();
      keys.onerror = () => reject(keys.error);
      keys.onsuccess = () => {
        db.close();
        resolve(keys.result[0]);
      };
    };
  }));
  assert.ok(sessionId);
  const historyUrl = url + '?session=' + encodeURIComponent(sessionId);
  await page.clock.install({ time: expected.midnight - 3000 });
  await page.clock.pauseAt(expected.midnight - 2500);
  await page.goto(historyUrl);
  await timestamp.waitFor();
  assert.equal(await timestamp.innerText(), '今天 ' + expected.clock);
  await page.clock.runFor(3000);
  await page.waitForFunction(() => document.querySelector('time[datetime]')?.textContent.startsWith('昨天 '));

  for (const [now, label] of [[expected.next, '昨天 ' + expected.clock], [expected.later, expected.full]]) {
    await page.clock.setFixedTime(now);
    await page.goto(historyUrl);
    await timestamp.waitFor();
    assert.equal(await timestamp.getAttribute('datetime'), new Date(completedAt).toISOString());
    assert.equal(await timestamp.innerText(), label);
  }
  await page.clock.setFixedTime(Date.now());
  await send(draftCompletionPrompt);
  await page.getByRole('heading', { name: '自动任务草稿', exact: true }).waitFor();
  await timestamp.nth(1).waitFor();
  assert.equal(await timestamp.count(), 2, 'A successful draft card should close its turn with one completion time');
  assert.equal(Date.parse(await timestamp.nth(1).getAttribute('datetime')), await page.evaluate(() => globalThis.draftCompletedAt));
  console.log('PASS: completed replies retain their local completion time after reopening, with Today, Yesterday, and full dates; duration stays in usage details');
}

async function verifyDictation(context) {
  const page = await context.newPage();
  const extensionPage = context.pages().find((candidate) => candidate.url().endsWith('/sidepanel.html'));
  await page.addInitScript((raw) => {
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = (...args) => {
      const port = connect(...args);
      if (port.name === 'cebian-client') {
        const postMessage = port.postMessage.bind(port);
        port.postMessage = (message) => {
          if (message.type === 'prompt') window.sentDictation = message.text;
          return postMessage(message);
        };
      }
      return port;
    };
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (descriptor) => descriptor.name === 'microphone'
      ? Promise.resolve({ state: 'granted' })
      : query(descriptor);
    window.SpeechRecognition = class extends EventTarget {
      static available = async () => 'downloading';
      static install = () => new Promise(() => {});

      start() {
        window.dictationStarted = { local: this.processLocally, continuous: this.continuous };
        window.dictationStarts = (window.dictationStarts ?? 0) + 1;
        window.endDictationAudio = () => this.onaudioend?.();
        window.endDictationSegment = (text, isFinal = false) => {
          if (text) {
            const result = Object.assign([{ transcript: text }], { isFinal });
            this.onresult?.({ resultIndex: 0, results: [result] });
          } else {
            this.onerror?.({ error: 'no-speech' });
          }
          this.onend?.();
        };
        setTimeout(() => {
          this.onstart?.();
          window.dictationServiceStarted = true;
          if (!window.dictationAudioUnavailable) this.onaudiostart?.();
        }, 0);
      }

      stop() {
        setTimeout(() => {
          const result = Object.assign([{ transcript: window.dictationRemainder ?? raw }], { isFinal: true });
          this.onresult?.({ resultIndex: 0, results: [result] });
          this.onend?.();
        }, 0);
      }

      abort() {
        window.dictationAborted = true;
      }
    };
  }, rawDictation);
  await page.goto(extensionPage.url());
  const composer = page.locator('footer .cm-content');
  await composer.click();
  await page.keyboard.insertText('草稿：');
  const mic = page.locator('footer button:has(svg.lucide-mic)');
  await mic.click();
  await page.waitForFunction(() => document.querySelector('footer button:has(svg.lucide-mic)')?.getAttribute('aria-pressed') === 'true');
  assert.deepEqual(await page.evaluate(() => window.dictationStarted), { local: false, continuous: true });
  await page.evaluate(() => window.endDictationSegment('今天嗯'));
  await page.waitForFunction(() => window.dictationStarts === 2);
  await page.evaluate(() => window.endDictationSegment(''));
  await page.waitForFunction(() => window.dictationStarts === 3);
  await composer.getByText('草稿：今天嗯', { exact: true }).waitFor({ timeout: 5000 });
  await page.evaluate(() => { window.dictationRemainder = '天气不错'; });
  await mic.click();
  await composer.getByText('草稿：' + polishedDictation, { exact: true }).waitFor({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Restore original' }).click();
  await composer.getByText('草稿：' + rawDictation, { exact: true }).waitFor({ timeout: 5_000 });
  await composer.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('发送：');
  await page.evaluate(() => { delete window.dictationRemainder; });
  await mic.click();
  await page.waitForFunction(() => document.querySelector('footer button:has(svg.lucide-mic)')?.getAttribute('aria-pressed') === 'true');
  await composer.click();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => typeof window.sentDictation === 'string', null, { timeout: 10_000 });
  assert.equal(await page.evaluate(() => window.sentDictation), '发送：' + rawDictation);
  console.log('PASS: dictation survives recognizer pauses, flushes on stop, and polishes only the transcript');
  await page.addInitScript(() => {
    chrome.tabs.getCurrent = async () => ({ id: -2 });
  });
  await page.reload();
  await composer.waitFor();
  await page.evaluate(() => {
    SpeechRecognition.available = async () => 'downloadable';
    SpeechRecognition.install = () => new Promise((resolve) => { window.finishLanguageInstall = resolve; });
  });
  await mic.click();
  await page.waitForFunction(() => typeof window.finishLanguageInstall === 'function');
  assert.equal(await page.evaluate(() => window.dictationStarts), undefined);
  await page.evaluate(() => window.finishLanguageInstall(true));
  await page.waitForFunction(() => window.dictationStarted?.local === true);
  await page.evaluate(() => window.endDictationSegment('Local speech text'));
  await composer.getByText('Local speech text', { exact: true }).waitFor();
  console.log('PASS: embedded panel waits for the local language pack and inserts its transcript');

  await page.reload();
  await composer.click();
  await page.keyboard.insertText('Draft before dictation');
  await page.clock.install();
  await page.evaluate(() => {
    SpeechRecognition.available = async () => 'available';
    window.dictationAudioUnavailable = true;
  });
  await mic.click();
  await page.waitForFunction(() => window.dictationServiceStarted);
  assert.equal(await page.evaluate(() => window.dictationStarted.local), true);
  const preparing = page.getByRole('button', { name: 'Stop voice input', pressed: true }).getByRole('status');
  await preparing.waitFor({ timeout: 1000 });
  await page.clock.fastForward(8100);
  await page.getByText(/Check your system sound input and microphone permissions/).waitFor({ timeout: 10_000 });
  assert.equal(await page.evaluate(() => window.dictationAborted), true);
  assert.equal(await mic.getAttribute('aria-pressed'), 'false');
  await composer.getByText('Draft before dictation', { exact: true }).waitFor();
  console.log('PASS: recognizer startup without microphone capture times out and preserves the draft');

  await page.evaluate(() => { window.dictationAudioUnavailable = false; });
  await mic.click();
  await page.waitForFunction(() => document.querySelector('footer button[aria-pressed="true"] svg.lucide-mic'));
  await page.clock.fastForward(19_000);
  await page.evaluate(() => {
    window.dictationAudioUnavailable = true;
    window.endDictationSegment();
  });
  await page.waitForFunction(() => window.dictationStarts === 3);
  await page.clock.fastForward(2000);
  await preparing.waitFor({ timeout: 1000 });
  await page.clock.fastForward(6200);
  await page.getByText(/Check your system sound input and microphone permissions/).waitFor();
  assert.equal(await mic.getAttribute('aria-pressed'), 'false');
  console.log('PASS: after a recognizer restart the capture timeout takes precedence over silence');

  await page.evaluate(() => { window.dictationAudioUnavailable = false; });
  await mic.click();
  await page.waitForFunction(() => document.querySelector('footer button[aria-pressed="true"] svg.lucide-mic'));
  await page.clock.fastForward(19_800);
  await page.evaluate(() => window.endDictationAudio());
  await page.clock.fastForward(400);
  await page.evaluate(() => window.endDictationSegment('final speech after audio ends', true));
  await composer.getByText('Draft before dictation final speech after audio ends', { exact: true }).waitFor();
  console.log('PASS: audio ending near the silence deadline still flushes the final transcript');
  await page.close();
}

async function verifyDisclosureDismissal(context, origin) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await configureWorker(worker, origin);
  await context.route(origin + '/disclosure-*', route => route.fulfill({
    contentType: 'text/html', body: `<title>${new URL(route.request().url()).pathname.slice(1)}</title>`,
  }));
  for (const name of ['first', 'second']) {
    const tab = await context.newPage();
    await tab.goto(origin + '/disclosure-' + name);
  }
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto('chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html');
  const footer = page.locator('footer');
  const draft = footer.locator('.cm-content');
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const referenceMenu = footer.getByRole('region', { name: 'Reference tabs and chat history' });
  async function reference(name) {
    if (!(await referenceMenu.isVisible())) await button(footer, 'Reference tabs and chat history').click();
    await referenceMenu.getByRole('button', { name: new RegExp('disclosure-' + name) }).click();
    await page.keyboard.press('Escape');
  }
  async function hide(title, count, cancelWithEscape = false) {
    const close = button(footer, title);
    const bar = footer.getByRole('button', { name: count });
    await close.waitFor();
    assert.ok((await close.boundingBox()).x >= (await bar.boundingBox()).x + (await bar.boundingBox()).width - 1);
    await close.click();
    const dialog = page.getByRole('alertdialog', { name: title });
    await dialog.waitFor();
    if (cancelWithEscape) await page.keyboard.press('Escape');
    else await button(dialog, 'Cancel').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await bar.isVisible(), true);
    await close.click();
    await button(dialog, 'Hide').click();
    await close.waitFor({ state: 'hidden' });
  }
  await reference('first');
  await hide('Hide conversation pages?', /1 conversation page/);
  await reference('second');
  const pages = footer.getByRole('button', { name: /2 conversation pages/ });
  await pages.click();
  for (const name of ['first', 'second']) await footer.getByRole('button', { name: 'disclosure-' + name, exact: true }).waitFor();
  async function assertRightColumn(title, action, rowHeight) {
    const header = button(footer, title);
    const disclosure = footer.locator('[data-composer-disclosure]').filter({ has: button(page, title) });
    const trigger = disclosure.locator('[data-slot="accordion-trigger"]');
    assert.equal((await trigger.boundingBox()).height, 24);
    assert.equal((await header.boundingBox()).height, 24);
    assert.equal(await trigger.evaluate(element => getComputedStyle(element).fontSize), '12px');
    const rowHeights = await disclosure.getByRole('listitem').evaluateAll(items => items.map(item => item.offsetHeight));
    assert.ok(rowHeights.length && rowHeights.every(height => height === rowHeight));
    const center = async control => {
      const { x, width } = await control.locator('svg').boundingBox();
      return x + width / 2;
    };
    const headerCenter = await center(header);
    const rows = await disclosure.getByRole('button', { name: action, exact: true }).all();
    assert.ok(rows.length > 0);
    for (const row of rows) assert.ok(Math.abs(await center(row) - headerCenter) < 1, `Misaligned action column: ${action}`);
    return headerCenter;
  }
  const pagesCenter = await assertRightColumn('Hide conversation pages?', 'Continue with this page', 34);
  await pages.click();
  await draft.press('End');
  await page.keyboard.insertText(' ' + heldPrompt);
  await draft.press('Enter');
  await footer.locator('button:has(svg.lucide-square)').waitFor();
  async function queue(text) {
    await draft.fill(text);
    await draft.press('Enter');
  }
  await queue('First disclosure task');
  await hide('Hide queued tasks?', /1 queued task/, true);
  await queue('Second disclosure task');
  await footer.getByRole('button', { name: /2 queued tasks/ }).click();
  for (const text of ['First disclosure task', 'Second disclosure task']) await footer.getByText(text, { exact: true }).waitFor();
  const queueCenter = await assertRightColumn('Hide queued tasks?', 'Delete', 38);
  assert.ok(Math.abs(queueCenter - pagesCenter) < 1);
  console.log('PASS: both right-side close buttons align with row actions, confirm, cancel, hide, and show retained items when new entries arrive.');
}

async function main() {
  assert.ok(existsSync(path.join(extension, 'manifest.json')), 'Build the Chrome extension with pnpm build first.');
  const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || playwright);
  const userMessages = [];
  const sentMessageEditOnly = process.argv.includes('--sent-message-edit');
  const replyCompletionOnly = process.argv.includes('--reply-completion-time');
  const server = createServer((request, response) => serveFixture(request, response,
    sentMessageEditOnly ? message => userMessages.push(message) : undefined));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const executablePath = process.env.CHROME_EXECUTABLE_PATH;
    for (const hasExistingTurn of [false, true]) {
      const theme = hasExistingTurn ? 'dark' : 'light';
      const context = await chromium.launchPersistentContext('', {
        ...(executablePath ? { executablePath } : { channel: 'chromium' }),
        headless: !process.argv.includes('--headed'),
        colorScheme: theme,
        ...(replyCompletionOnly ? { timezoneId: 'America/Los_Angeles' } : {}),
        args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
      });
      try {
        if (process.argv.includes('--disclosure-dismissal')) {
          await verifyDisclosureDismissal(context, origin);
          break;
        }
        if (process.argv.includes('--follow-up')) {
          await verifyFollowUpSuggestion(context, origin);
          break;
        }
        if (replyCompletionOnly) {
          await verifyReplyCompletionTime(context, origin);
          break;
        }
        if (sentMessageEditOnly) {
          const mobilePanelOnMac = process.platform === 'darwin' && hasExistingTurn;
          if (hasExistingTurn && !mobilePanelOnMac) break;
          userMessages.length = 0;
          await verifySentMessageEdit(context, origin, userMessages, mobilePanelOnMac);
          continue;
        }
        await verifyComposer(context, origin, hasExistingTurn, theme);
        console.log(`PASS (${process.platform}): ${hasExistingTurn ? 'existing' : 'new'} chat verifies reconnect, upload, and shortcuts`);
        if (!hasExistingTurn) {
          await verifyWebImageDrop(context, origin);
          await verifyDictation(context);
          await verifyPageToolbar(context, origin);
          await verifyDashScopeThinkingPicker(context);
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
