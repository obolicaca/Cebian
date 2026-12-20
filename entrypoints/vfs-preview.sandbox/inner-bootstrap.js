// 注入内层预览文档的引导脚本（classic、自包含、无外部依赖，经 ?raw 原样注入）。
// 职责：划词中继 / 编辑态 designMode + 序列化回传 / Ctrl+点击链接 / 指针选取。
// 只认 event.source === parent（代理页）的指令；序列化时剥掉自身节点，文件不被污染。
// 本文件是裸函数表达式（不带外层括号/分号），main.ts injectBootstrap 以
// '(' + 源码 + ')(true|false);' 包成 IIFE 注入；勿在此自带外层括号，否则会双重包裹报语法错。
function (editable) {
  // 编辑态第一件事：注入 script-src 'none' 的 meta CSP，拦掉其后所有用户脚本。
  // （sandbox 摘 allow-scripts 会连引导脚本一起拦，故用 CSP 在解析期禁后续脚本。）
  if (editable) {
    var cspMeta = document.createElement('meta');
    cspMeta.httpEquiv = 'Content-Security-Policy';
    cspMeta.content = "script-src 'none'";
    (document.head || document.documentElement).appendChild(cspMeta);
  }
  var SELECTION = 'vfs-preview-selection';
  var PICKER_START = 'vfs-preview-picker-start';
  var PICKER_STOP = 'vfs-preview-picker-stop';
  var PICKER_RESULT = 'vfs-preview-picker-result';
  var PICKER_CANCEL = 'vfs-preview-picker-cancel';
  var EDIT = 'vfs-preview-edit';
  var OPEN_LINK = 'vfs-preview-open-link';
  var BOOT_ID = 'cebian-vfs-bootstrap';
  var PICKER_HOST_ID = 'cebian-picker-host';
  var PICKER_CURSOR_ID = 'cebian-picker-cursor';

  function send(message) { parent.postMessage(message, '*'); }
  function rectOf(rect) { return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }; }

  // ── 划词中继 ──
  var dismissed = null;
  function sendSelection() {
    var selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      send({ type: SELECTION, text: '' });
      return;
    }
    var text = selection.toString();
    if (!text.trim() || text === dismissed) {
      send({ type: SELECTION, text: '' });
      return;
    }
    dismissed = null;
    var range = selection.getRangeAt(0);
    var rects = Array.from(range.getClientRects()).filter(function (rect) { return rect.width > 0 && rect.height > 0; });
    var fallback = range.getBoundingClientRect();
    send({ type: SELECTION, text: text, first: rectOf(rects[0] || fallback), last: rectOf(rects[rects.length - 1] || fallback) });
  }
  document.addEventListener('pointerup', sendSelection);
  document.addEventListener('keyup', sendSelection);
  document.addEventListener('selectionchange', function () {
    var selection = document.getSelection();
    if (!selection || selection.isCollapsed) send({ type: SELECTION, text: '' });
  });
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    var selection = document.getSelection();
    dismissed = selection ? selection.toString() : null;
    send({ type: SELECTION, text: '' });
  });
  document.addEventListener('scroll', sendSelection, true);

  // ── 编辑态 ──
  if (editable) {
    document.designMode = 'on';
    // 普通点击放光标不跳转；Ctrl/Cmd+点击把链接交给宿主打开。
    document.addEventListener('click', function (event) {
      var target = event.target;
      var anchor = target && target.closest ? target.closest('a[href]') : null;
      if (!anchor) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        send({ type: OPEN_LINK, href: anchor.getAttribute('href') });
      } else {
        event.preventDefault();
      }
    }, true);
    var debounce = null;
    function isPickerNode(node) {
      if (!node || node.nodeType !== 1) return false;
      return node.id === PICKER_HOST_ID || node.id === PICKER_CURSOR_ID
        || (node.closest && Boolean(node.closest('#' + PICKER_HOST_ID)));
    }
    function isPickerOnlyMutation(records) {
      for (var i = 0; i < records.length; i++) {
        var record = records[i];
        if (isPickerNode(record.target)) continue;
        if (record.type === 'childList') {
          var nodes = Array.from(record.addedNodes).concat(Array.from(record.removedNodes));
          if (nodes.length > 0 && nodes.every(isPickerNode)) continue;
        }
        return false;
      }
      return true;
    }
    function serialize() {
      // 剥掉引导脚本自身与元素选取器临时节点：保存的是原始 HTML + 用户改动，不含注入物。
      var clone = document.documentElement.cloneNode(true);
      var injectedIds = [BOOT_ID, PICKER_HOST_ID, PICKER_CURSOR_ID];
      for (var j = 0; j < injectedIds.length; j++) {
        var el = clone.querySelector('#' + injectedIds[j]);
        if (el) el.remove();
      }
      // 剥掉编辑态注入的禁脚本 meta CSP（不属于用户文件）。
      var metas = clone.querySelectorAll('meta[http-equiv="Content-Security-Policy"]');
      for (var i = 0; i < metas.length; i++) {
        if (metas[i].getAttribute('content') === "script-src 'none'") metas[i].remove();
      }
      send({ type: EDIT, html: '<!DOCTYPE html>\n' + clone.outerHTML });
    }
    function schedule() {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(function () { debounce = null; serialize(); }, 300);
    }
    function flush() {
      if (!debounce) return;
      clearTimeout(debounce);
      debounce = null;
      serialize();
    }
    var observer = new MutationObserver(function (records) {
      if (isPickerOnlyMutation(records)) return;
      schedule();
    });
    function start() {
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      document.addEventListener('input', schedule);
      window.addEventListener('blur', flush);
      window.addEventListener('pagehide', flush);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  }

  // ── 指针选取（覆盖层吸收指针事件，elementFromPoint 时临时穿透）──
  var teardownPicker = null;
  function computeSelector(el) {
    if (el.id) {
      var esc = CSS.escape(el.id);
      try { if (document.querySelectorAll('#' + esc).length === 1) return '#' + esc; } catch (e) { /* id 非法选择器 */ }
    }
    var parts = [];
    var cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur !== el && cur.id) {
        var esc2 = CSS.escape(cur.id);
        try {
          if (document.querySelectorAll('#' + esc2).length === 1) { parts.unshift('#' + esc2); break; }
        } catch (e) { /* 跳过非法 id */ }
      }
      var tag = cur.tagName.toLowerCase();
      var parentEl = cur.parentElement;
      if (!parentEl) { parts.unshift(tag); break; }
      var sameTag = Array.from(parentEl.children).filter(function (child) { return child.tagName === cur.tagName; });
      parts.unshift(sameTag.length === 1 ? tag : tag + ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')');
      cur = parentEl;
    }
    var sel = parts.join(' > ');
    try { if (document.querySelectorAll(sel).length === 1) return sel; } catch (e) { /* fall through */ }
    var fallback = [];
    cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      var parentEl2 = cur.parentElement;
      if (!parentEl2) break;
      fallback.unshift(cur.tagName.toLowerCase() + ':nth-child(' + (Array.from(parentEl2.children).indexOf(cur) + 1) + ')');
      cur = parentEl2;
    }
    return 'body > ' + fallback.join(' > ');
  }
  function computePath(el) {
    var parts = [];
    var cur = el;
    while (cur) {
      var label = cur.tagName.toLowerCase();
      if (cur.id) label += '#' + cur.id;
      else if (cur.classList.length > 0) label += '.' + Array.from(cur.classList).slice(0, 2).join('.');
      else if (cur.parentElement) {
        var sameTag = Array.from(cur.parentElement.children).filter(function (child) { return child.tagName === cur.tagName; });
        if (sameTag.length > 1) label += ':nth-child(' + (Array.from(cur.parentElement.children).indexOf(cur) + 1) + ')';
      }
      parts.unshift(label);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }
  function collectAttributes(el) {
    var attrs = {};
    for (var i = 0; i < el.attributes.length; i++) {
      var attr = el.attributes[i];
      if (attr.name.indexOf('data-v-') === 0 || attr.name.indexOf('_ngcontent') === 0 || attr.name.indexOf('__react') === 0) continue;
      attrs[attr.name] = attr.value.length > 200 ? attr.value.slice(0, 200) + '…' : attr.value;
    }
    return attrs;
  }
  function runPicker(hint) {
    if (teardownPicker) teardownPicker();
    var host = document.createElement('div');
    host.id = PICKER_HOST_ID;
    host.style.cssText = 'all:initial !important;position:fixed !important;inset:0 !important;pointer-events:auto !important;z-index:2147483647 !important;';
    var shadow = host.attachShadow({ mode: 'closed' });
    var style = document.createElement('style');
    style.textContent =
      '.overlay { position: fixed; inset: 0; pointer-events: auto; z-index: 1; background: transparent; }' +
      '.highlight { position: fixed; pointer-events: none; z-index: 2; border: 2px solid #e8a43a; background: rgba(232, 164, 58, 0.08); border-radius: 2px; }' +
      '.tooltip { position: fixed; pointer-events: none; z-index: 3; display: flex; align-items: baseline; gap: 6px; background: #1c1d25; color: #e8e4df; border: 1px solid rgba(232, 164, 58, 0.3); padding: 3px 8px; border-radius: 4px; font: 11px/1.4 Consolas, monospace; max-width: 320px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }' +
      '.tooltip-dim { color: #8a8d9b; font-size: 10px; }';
    shadow.appendChild(style);
    var overlay = document.createElement('div');
    overlay.className = 'overlay';
    var highlight = document.createElement('div');
    highlight.className = 'highlight';
    highlight.style.display = 'none';
    var tooltip = document.createElement('div');
    tooltip.className = 'tooltip';
    tooltip.style.display = 'none';
    var tooltipLabel = document.createElement('span');
    var tooltipDims = document.createElement('span');
    tooltipDims.className = 'tooltip-dim';
    tooltip.append(tooltipLabel, tooltipDims);
    shadow.append(overlay, highlight, tooltip);
    var cursorStyle = document.createElement('style');
    cursorStyle.id = PICKER_CURSOR_ID;
    cursorStyle.textContent = '*, *::before, *::after { cursor: crosshair !important; }';
    (document.head || document.documentElement).appendChild(cursorStyle);
    document.documentElement.appendChild(host);

    var currentEl = null;
    function underlying(x, y) {
      host.style.setProperty('pointer-events', 'none', 'important');
      overlay.style.setProperty('pointer-events', 'none', 'important');
      var el = document.elementFromPoint(x, y);
      host.style.setProperty('pointer-events', 'auto', 'important');
      overlay.style.setProperty('pointer-events', 'auto', 'important');
      if (!el || el === host || el === document.documentElement) return null;
      return el;
    }
    function onMove(event) {
      var target = underlying(event.clientX, event.clientY);
      if (!target) {
        highlight.style.display = 'none';
        tooltip.style.display = 'none';
        currentEl = null;
        return;
      }
      currentEl = target;
      var rect = target.getBoundingClientRect();
      highlight.style.display = 'block';
      highlight.style.left = rect.left + 'px';
      highlight.style.top = rect.top + 'px';
      highlight.style.width = rect.width + 'px';
      highlight.style.height = rect.height + 'px';
      var id = target.id ? '#' + target.id : '';
      var cls = target.classList.length > 0 ? '.' + Array.from(target.classList).slice(0, 2).join('.') : '';
      tooltipLabel.textContent = target.tagName.toLowerCase() + id + cls + (hint ? '  ' + hint : '');
      tooltipDims.textContent = Math.round(rect.width) + '×' + Math.round(rect.height);
      tooltip.style.display = 'flex';
      var tx = event.clientX + 12;
      var ty = event.clientY - 30;
      if (tx + 320 > window.innerWidth) tx = event.clientX - 320;
      if (ty < 4) ty = event.clientY + 16;
      tooltip.style.left = tx + 'px';
      tooltip.style.top = ty + 'px';
    }
    function cleanup() {
      document.removeEventListener('keydown', onKeyDown, true);
      try { cursorStyle.remove(); } catch (e) { /* 节点已脱离文档 */ }
      try { host.remove(); } catch (e) { /* 节点已脱离文档 */ }
      if (teardownPicker === cleanup) teardownPicker = null;
    }
    function onClick(event) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!currentEl) return;
      var rect = currentEl.getBoundingClientRect();
      send({
        type: PICKER_RESULT,
        selector: computeSelector(currentEl),
        tagName: currentEl.tagName.toLowerCase(),
        path: computePath(currentEl),
        attributes: collectAttributes(currentEl),
        textContent: (currentEl.innerText || '').slice(0, 200) || undefined,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      });
      cleanup();
    }
    function onBlock(event) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    function onKeyDown(event) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      send({ type: PICKER_CANCEL });
      cleanup();
    }
    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('click', onClick);
    overlay.addEventListener('contextmenu', onBlock);
    overlay.addEventListener('wheel', onBlock, { passive: false });
    overlay.addEventListener('touchmove', onBlock, { passive: false });
    document.addEventListener('keydown', onKeyDown, true);
    teardownPicker = cleanup;
  }

  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var data = event.data;
    if (!data) return;
    if (data.type === PICKER_START) {
      // 选取期间收起划词工具条，避免两套 UI 叠加。
      send({ type: SELECTION, text: '' });
      runPicker(typeof data.hint === 'string' ? data.hint : '');
    } else if (data.type === PICKER_STOP) {
      if (teardownPicker) teardownPicker();
    }
  });
}
