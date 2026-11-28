// The same editor runs in the page capture overlay and the draft image preview.
// Imported markup and styles are scoped to a closed shadow root.
import {
  box,
  clamp,
  createCompositor,
  createHitTest,
  dashedTools,
  inside,
  markBounds,
  markFont,
  touchesMark,
} from './canvas.js';
import markup from './editor.html?raw';
import { t } from '@/lib/i18n';
import styles from './editor.css?inline';

export function startEditor(
  root,
  { image, capture, name, state, onApply, cancel, signal, copyImage, download },
) {
  const style = document.createElement('style');
  style.textContent = styles;
  const template = document.createElement('template');
  template.innerHTML = markup;
  for (const element of template.content.querySelectorAll('[data-message]')) {
    element.textContent = t(
      element.dataset.message.includes('.')
        ? element.dataset.message
        : 'chat.imageEditor.' + element.dataset.message,
    );
  }
  for (const element of template.content.querySelectorAll('[data-tooltip], [data-label]')) {
    if (element.dataset.tooltip) element.title = t('chat.imageEditor.' + element.dataset.tooltip);
    if (element.dataset.label)
      element.setAttribute('aria-label', t('chat.imageEditor.' + element.dataset.label));
  }
  root.append(style, template.content);
  const $ = (id) => root.getElementById(id);
  const sample = $('sample'),
    overlay = $('selection'),
    editCanvas = $('editCanvas');
  const measurement = document.createElement('canvas').getContext('2d');
  const composite = createCompositor(image, measurement);
  const hasVisibleMarkAt = createHitTest();
  const labels = {
    select: t('chat.imageEditor.select'),
    pen: t('chat.imageEditor.pen'),
    line: t('chat.imageEditor.line'),
    arrow: t('chat.imageEditor.arrow'),
    rect: t('chat.imageEditor.rectangle'),
    ellipse: t('chat.imageEditor.ellipse'),
    text: t('chat.imageEditor.text'),
    highlight: t('chat.imageEditor.highlight'),
    number: t('chat.imageEditor.number'),
    mosaic: t('chat.imageEditor.mosaic'),
    erase: t('chat.imageEditor.eraser'),
    crop: t('chat.imageEditor.crop'),
  };
  Object.assign(labels, {
    dashRect: t('chat.imageEditor.dashedRectangle'),
    dashEllipse: t('chat.imageEditor.dashedEllipse'),
    dashLine: t('chat.imageEditor.dashedLine'),
    dashArrow: t('chat.imageEditor.dashedArrow'),
    erase: t('chat.imageEditor.deleteMark'),
    pixelErase: t('chat.imageEditor.erasePixels'),
  });
  const icons = {
    select: '<path d="m5 3 14 9-7 1-3 7z"/>',
    pen: '<path d="m4 20 4-1L20 7l-3-3L5 16zM14 7l3 3"/>',
    line: '<path d="M4 19 20 5"/>',
    arrow: '<path d="M4 19 20 5m-7 0h7v7"/>',
    rect: '<rect x="4" y="5" width="16" height="14" rx="2"/>',
    ellipse: '<ellipse cx="12" cy="12" rx="8" ry="6"/>',
    text: '<path d="M4 6h16m-8 0v13m-3 0h6"/>',
    highlight: '<path d="m6 15 8-10 5 4-8 10H5zm1 6h10m-6-9 5 4"/>',
    number: '<circle cx="12" cy="12" r="9"/><path d="m9 10 3-2v8m-3 0h6"/>',
    mosaic:
      '<rect x="4" y="4" width="16" height="16" rx="1"/><path fill="currentColor" d="M4 4h8v8H4zm8 8h8v8h-8z"/>',
    erase: '<path d="m3 15 9-10a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-7 7H8zm5-5 9 8m-5 2h9"/>',
    crop: '<path d="M7 3v14h14M3 7h14v14"/>',
    undo: '<path d="M9 4 4 9l5 5M4 9h10a5 5 0 0 1 0 10h-2"/>',
    redo: '<path d="m15 4 5 5-5 5m5-5H10a5 5 0 0 0 0 10h2"/>',
    cancel: '<path d="m6 6 12 12M18 6 6 18"/>',
    download: '<path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
    apply: '<path d="m5 12 4 4L19 6"/>',
    dashRect: '<rect x="4" y="5" width="16" height="14" rx="2" stroke-dasharray="3 3"/>',
    dashEllipse: '<ellipse cx="12" cy="12" rx="8" ry="6" stroke-dasharray="3 3"/>',
    pixelErase:
      '<path d="m3 15 9-10a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-7 7H8zm5-5 9 8m-5 2h9" stroke-dasharray="3 2"/>',
    dashLine: '<path d="M4 19 20 5" stroke-dasharray="3 3"/>',
    dashArrow: '<path d="M4 19 20 5" stroke-dasharray="3 3"/><path d="M13 5h7v7"/>',
  };
  function icon(id) {
    return (
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      icons[id] +
      '</svg>'
    );
  }
  const sizes = {
    pen: { max: 32, label: t('chat.imageEditor.strokeWidth') },
    highlight: { max: 48, label: t('chat.imageEditor.brushWidth') },
    line: { max: 32, label: t('chat.imageEditor.strokeWidth') },
    arrow: { max: 32, label: t('chat.imageEditor.strokeWidth') },
    rect: { max: 32, label: t('chat.imageEditor.strokeWidth') },
    ellipse: { max: 32, label: t('chat.imageEditor.strokeWidth') },
    text: { initial: 20, max: 88, step: 2, label: t('chat.imageEditor.textSize') },
    number: {
      initial: 20,
      max: 64,
      step: 2,
      label: t('chat.imageEditor.numberSize'),
    },
    pixelErase: {
      initial: 16,
      max: 80,
      step: 2,
      label: t('chat.imageEditor.eraserSize'),
    },
    mosaic: { max: 64, step: 2, label: t('chat.imageEditor.mosaicSize') },
  };
  const minimumToolSize = 1;
  const defaultToolSize = 4;
  for (const [kind, shape] of Object.entries(dashedTools)) sizes[kind] = { ...sizes[shape] };
  const toolGroups = [
    {
      name: t('chat.imageEditor.shapes'),
      choices: ['rect', 'ellipse', 'dashRect', 'dashEllipse'],
      last: 'rect',
    },
    { name: t('chat.imageEditor.pens'), choices: ['pen', 'highlight'], last: 'pen' },
    {
      name: t('chat.imageEditor.lines'),
      choices: ['line', 'arrow', 'dashLine', 'dashArrow'],
      last: 'line',
    },
  ];
  const eraserGroup = {
    name: t('chat.imageEditor.eraser'),
    choices: ['pixelErase', 'erase'],
    last: 'pixelErase',
  };
  const allToolGroups = [...toolGroups, eraserGroup];
  const textStyle = { bold: false, italic: false, font: 'system-ui' };
  const colors = [
    [t('chat.imageEditor.black'), '#242825'],
    [t('chat.imageEditor.gray'), '#777f79'],
    [t('chat.imageEditor.red'), '#c63938'],
    [t('chat.imageEditor.orange'), '#d46b31'],
    [t('chat.imageEditor.gold'), '#d69925'],
    [t('chat.imageEditor.green'), '#39885a'],
    [t('chat.imageEditor.blue'), '#3978b8'],
    [t('chat.imageEditor.purple'), '#8560ae'],
    [t('chat.imageEditor.white'), '#ffffff'],
    [t('chat.imageEditor.lightGray'), '#dedfd9'],
    [t('chat.imageEditor.pink'), '#ef9cae'],
    [t('chat.imageEditor.apricot'), '#edb585'],
    [t('chat.imageEditor.lightYellow'), '#f5db67'],
    [t('chat.imageEditor.lightGreen'), '#a5ca75'],
    [t('chat.imageEditor.lightBlue'), '#82c7dd'],
    [t('chat.imageEditor.lightPurple'), '#bdb0df'],
  ];
  let annotationColor = '#c63938',
    highlightColor = '#f5db67';
  const full = (image) => ({ x: 0, y: 0, w: image.width, h: image.height });
  const fresh = (crop) => ({ crop: { ...crop }, marks: [] });
  const clone = (state) => structuredClone(state);

  const inline = () => capture;
  let selection = null,
    regionDrag = null,
    draft = null,
    tool = 'select',
    gesture = null;
  let undoStack = [],
    redoStack = [];
  let selectedMark = -1,
    resizeBurst = null;
  let textEntry = null;
  function point(canvas, event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: clamp(((event.clientX - rect.left) * canvas.width) / rect.width, 0, canvas.width),
      y: clamp(((event.clientY - rect.top) * canvas.height) / rect.height, 0, canvas.height),
    };
  }
  function drawMosaicGuide(ctx, originX = 0, originY = 0) {
    const mark =
      gesture?.kind === 'select' && gesture.end ? draft.state.marks[gesture.index] : gesture?.mark;
    if (mark?.kind !== 'mosaic') return;
    const { x, y, w, h } = box(mark.a, mark.b);
    if (!w || !h) return;
    ctx.save();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    ctx.strokeRect(x - originX, y - originY, w, h);
    ctx.strokeStyle = '#294c3c';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(x - originX, y - originY, w, h);
    ctx.restore();
  }
  function showSelection() {
    const ctx = overlay.getContext('2d');
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    ctx.fillStyle = '#1423199c';
    ctx.fillRect(0, 0, overlay.width, overlay.height);
    if (selection) {
      const { x, y, w, h } = selection;
      ctx.clearRect(x, y, w, h);
      ctx.strokeStyle = '#f5f8d8';
      ctx.lineWidth = 2;
      if (draft && w >= 1 && h >= 1)
        ctx.drawImage(
          composite(
            { crop: selection, marks: draft.state.marks },
            gesture?.mark,
            gesture?.eraser,
            textEntry?.previous,
          ),
          x,
          y,
        );
      drawMosaicGuide(ctx);
      ctx.strokeStyle = '#5c9d7d';
      ctx.strokeRect(x, y, w, h);
      for (const a of [x, x + w / 2, x + w])
        for (const b of [y, y + h / 2, y + h]) {
          if (a === x + w / 2 && b === y + h / 2) continue;
          ctx.beginPath();
          ctx.arc(a, b, 4, 0, Math.PI * 2);
          ctx.fillStyle = '#459376';
          ctx.fill();
          ctx.strokeStyle = '#fff';
          ctx.stroke();
        }
      if (gesture?.kind === 'crop' && gesture.end) {
        const rect = box(gesture.start, gesture.end);
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
        ctx.setLineDash([]);
      }
    }
    const badge = $('captureSize');
    badge.hidden = !selection || selection.w < 1 || selection.h < 1;
    if (!badge.hidden) {
      const scale = sample.clientWidth / sample.width;
      const verticalScale = sample.clientHeight / sample.height;
      badge.textContent = selection.w + ' × ' + selection.h + ' px';
      badge.style.left =
        clamp(selection.x * scale, 0, sample.clientWidth - badge.offsetWidth) + 'px';
      badge.style.top =
        (selection.y * verticalScale >= badge.offsetHeight + 5
          ? selection.y * verticalScale - badge.offsetHeight - 4
          : selection.y * verticalScale + 6) + 'px';
    }
    if (!$('captureTools').hidden && selection) positionTools();
  }
  function positionTools() {
    const bar = $('captureTools'),
      stage = $('sampleStage'),
      scale = sample.clientWidth / sample.width;
    const below = ((selection.y + selection.h) * sample.clientHeight) / sample.height + 8;
    const above = (selection.y * sample.clientHeight) / sample.height - bar.offsetHeight - 8;
    const top =
      below + bar.offsetHeight <= stage.clientHeight
        ? below
        : above >= 0
          ? above
          : Math.max(0, stage.clientHeight - bar.offsetHeight);
    bar.style.top = top + 'px';
    bar.style.left =
      clamp(
        (selection.x + selection.w) * scale - bar.offsetWidth,
        0,
        stage.clientWidth - bar.offsetWidth,
      ) + 'px';
  }
  function moveTools(toCapture) {
    closeToolMenus();
    if (toCapture)
      $('captureTools').append($('tools'), $('toolVariants'), $('settings'), $('editorFoot'));
    else {
      $('board').before($('tools'), $('toolVariants'), $('settings'));
      $('board').after($('editorFoot'));
    }
    $('zoomControl').hidden = toCapture;
  }
  $('cancelSelection').onclick = cancel;
  overlay.onpointerdown = (event) => {
    if (event.button !== 0) return;
    finishText(true);
    const p = point(overlay, event),
      old = selection;
    let h = 0,
      v = 0;
    if (old && inside({ x: old.x - 10, y: old.y - 10, w: old.w + 20, h: old.h + 20 }, p)) {
      h = Math.abs(old.x - p.x) <= 10 ? -1 : Math.abs(old.x + old.w - p.x) <= 10 ? 1 : 0;
      v = Math.abs(old.y - p.y) <= 10 ? -1 : Math.abs(old.y + old.h - p.y) <= 10 ? 1 : 0;
    }
    if (draft && old && !h && !v && inside(old, p) && (tool !== 'select' || hit(p) >= 0)) {
      startMark(event);
      return;
    }
    regionDrag = {
      start: p,
      old,
      h,
      v,
      before: draft && clone(draft.state),
      mode: h || v ? 'resize' : old && inside(old, p) ? 'move' : 'new',
    };
    overlay.setPointerCapture(event.pointerId);
  };
  overlay.onpointermove = (event) => {
    if (!regionDrag) {
      moveMark(event);
      return;
    }
    const p = point(overlay, event),
      { old, start, h, v, mode } = regionDrag;
    if (mode === 'new') selection = box(start, p);
    if (mode === 'move')
      selection = {
        ...old,
        x: Math.round(clamp(old.x + p.x - start.x, 0, overlay.width - old.w)),
        y: Math.round(clamp(old.y + p.y - start.y, 0, overlay.height - old.h)),
      };
    if (mode === 'resize') {
      const left = h < 0 ? Math.min(p.x, old.x + old.w - 1) : old.x,
        right = h > 0 ? Math.max(p.x, old.x + 1) : old.x + old.w;
      const top = v < 0 ? Math.min(p.y, old.y + old.h - 1) : old.y,
        bottom = v > 0 ? Math.max(p.y, old.y + 1) : old.y + old.h;
      selection = box({ x: left, y: top }, { x: right, y: bottom });
    }
    showSelection();
  };
  overlay.onpointerup = () => {
    if (!regionDrag) {
      finishMark();
      return;
    }
    const { before, old } = regionDrag;
    regionDrag = null;
    if (!selection || !selection.w || !selection.h) {
      selection = old;
      showSelection();
      return;
    }
    if (!draft) {
      draft = { name, state: fresh(selection) };
      moveTools(true);
      $('captureTools').hidden = false;
      $('selectionActions').hidden = true;
      labelIcon($('apply'), t('chat.imageEditor.applyToComposer'));
      setTool('select');
      refresh();
    } else if (JSON.stringify(before.crop) !== JSON.stringify(selection)) {
      draft.state.crop = { ...selection };
      change(before);
    }
  };
  overlay.onpointercancel = () => {
    if (regionDrag) {
      selection = regionDrag.old;
      regionDrag = null;
      showSelection();
    } else cancelMark();
  };

  function setTool(id, groupToKeep = null) {
    finishText(true);
    showToolVariants(groupToKeep);
    tool = id;
    selectedMark = -1;
    resizeBurst = null;
    for (const button of root.querySelectorAll('#tools [data-tool], #toolVariants [data-tool]')) {
      button.setAttribute('aria-pressed', String(button.dataset.tool === id));
    }
    for (const group of allToolGroups) {
      const active = group.choices.includes(id);
      if (active) group.last = id;
      group.trigger.firstElementChild.innerHTML = icon(group.last);
      group.trigger.classList.toggle('group-active', active);
    }
    $('palette').hidden = !sizes[id] || id === 'pixelErase' || id === 'mosaic';
    $('textControls').hidden = id !== 'text';
    if (sizes[id]) showColor();
    syncSizeControl();
  }
  function syncSizeControl() {
    const mark = sizeMark(),
      size = sizes[mark?.kind || tool];
    $('sizeControl').hidden = !size;
    if (size) {
      for (const control of [$('width'), $('sizeSlider')]) {
        control.min = minimumToolSize;
        control.max = size.max;
      }
      $('width').setAttribute('aria-label', size.label);
      $('sizeSlider').setAttribute('aria-label', t('chat.imageEditor.sliderFor', [size.label]));
      $('sizeLabel').textContent = size.label;
      showSize();
    }
    $('editorHint').textContent =
      mark && size
        ? t('chat.imageEditor.hintResizeMark', [size.label])
        : tool === 'select'
          ? t('chat.imageEditor.hintSelect')
          : tool === 'crop'
            ? t('chat.imageEditor.hintCrop')
            : tool === 'erase'
              ? t('chat.imageEditor.hintDelete')
              : tool === 'pixelErase'
                ? t('chat.imageEditor.hintErase')
                : tool === 'mosaic'
                  ? t('chat.imageEditor.hintMosaic')
                  : size
                    ? t('chat.imageEditor.hintResizeTool', [size.label])
                    : '';
    if (inline() && draft) positionTools();
  }
  function showToolVariants(current) {
    for (const group of allToolGroups) {
      group.menu.hidden = group !== current;
      group.trigger.setAttribute('aria-expanded', String(group === current));
    }
    $('toolVariants').hidden = !current;
    if (inline() && draft) positionTools();
  }
  function closeToolMenus() {
    showToolVariants(null);
  }
  function toolButton(id) {
    const button = document.createElement('button');
    button.className = 'icon-button';
    button.innerHTML = icon(id);
    labelIcon(button, labels[id]);
    button.dataset.tool = id;
    button.onclick = () => setTool(id);
    if (id === 'mosaic')
      button.addEventListener(
        'wheel',
        (event) => {
          if (tool === 'mosaic') wheelSize(event);
        },
        { passive: false },
      );
    return button;
  }
  function labelIcon(button, label) {
    button.title = label;
    button.setAttribute('aria-label', label);
  }
  function resetEditorDefaults() {
    for (const size of Object.values(sizes)) size.value = size.initial ?? defaultToolSize;
    for (const group of allToolGroups) group.last = group.choices[0];
    resetTextStyle();
  }
  function createToolGroup(group) {
    const trigger = document.createElement('button'),
      menu = document.createElement('div'),
      hint = document.createElement('span'),
      glyph = document.createElement('span');
    group.trigger = trigger;
    group.menu = menu;
    trigger.className = 'icon-button group-trigger';
    hint.textContent = '▾';
    hint.setAttribute('aria-hidden', 'true');
    glyph.innerHTML = icon(group.last);
    trigger.append(glyph, hint);
    labelIcon(trigger, group.name);
    trigger.setAttribute('aria-expanded', 'false');
    menu.className = 'tool-menu';
    menu.hidden = true;
    menu.id = 'tools-' + group.choices[0];
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', t('chat.imageEditor.optionsFor', [group.name]));
    trigger.setAttribute('aria-controls', menu.id);
    for (const choice of group.choices) {
      const button = toolButton(choice);
      button.className = '';
      button.append(labels[choice]);
      button.onclick = () => setTool(choice, group);
      menu.append(button);
    }
    trigger.onclick = () => {
      if (menu.hidden && !group.choices.includes(tool)) setTool(group.last, group);
      else showToolVariants(menu.hidden ? group : null);
    };
    $('tools').append(trigger);
    $('toolVariants').append(menu);
  }
  for (const entry of ['select', ...toolGroups, 'mosaic', 'text', 'number', eraserGroup, 'crop']) {
    if (typeof entry === 'string') $('tools').append(toolButton(entry));
    else createToolGroup(entry);
  }
  for (const [id, label] of [
    ['undo', t('chat.imageEditor.undo')],
    ['redo', t('chat.imageEditor.redo')],
  ]) {
    const button = document.createElement('button');
    button.id = id;
    labelIcon(button, label);
    button.className = 'icon-button' + (id === 'undo' ? ' history-start' : '');
    button.innerHTML = icon(id);
    $('tools').append(button);
  }
  for (const [id, glyph, label] of [
    ['cancelEditor', 'cancel', t('common.cancel')],
    ['download', 'download', t('chat.imageEditor.download')],
    ['copy', 'copy', t('chat.imageEditor.copy')],
    ['apply', 'apply', t('chat.imageEditor.applyToComposer')],
  ]) {
    const button = $(id);
    button.classList.add('icon-button');
    button.innerHTML = icon(glyph);
    labelIcon(button, label);
  }
  $('tools').append($('toolActions'));
  function sizeMark() {
    return textEntry?.mark || gesture?.mark || draft?.state.marks[selectedMark];
  }
  function showSize() {
    const mark = sizeMark(),
      current = mark?.width ?? sizes[tool].value;
    $('width').value = current;
    $('sizeSlider').value = current;
  }
  $('sizeSlider').onpointerdown = () => {
    resizeBurst = null;
  };
  $('sizeSlider').oninput = (event) => setSize(Number(event.target.value), 'slider');
  $('sizeSlider').onchange = () => {
    resizeBurst = null;
  };
  $('width').onchange = (event) => {
    if (event.target.value) setSize(Number(event.target.value));
    else showSize();
  };
  function setSize(value, source = null) {
    const mark = sizeMark(),
      size = sizes[mark?.kind || tool];
    if (!size || !Number.isFinite(value)) return;
    const next = clamp(Math.round(value), minimumToolSize, size.max);
    if (mark && mark.width !== next) {
      if (textEntry?.mark === mark) {
        mark.width = next;
        positionText();
      } else if (gesture?.mark === mark) {
        mark.width = next;
        refresh();
      } else {
        const now = performance.now();
        const grouped =
          source &&
          resizeBurst?.source === source &&
          resizeBurst.mark === mark &&
          (source === 'slider' || now - resizeBurst.time < 350);
        if (!grouped) {
          undoStack.push(clone(draft.state));
          redoStack = [];
        }
        resizeBurst = source ? { mark, source, time: now } : null;
        mark.width = next;
        refresh();
      }
    } else if (!mark) {
      size.value = next;
      if (gesture?.eraser) {
        gesture.eraser.width = next;
        refresh();
      }
    }
    showSize();
  }
  function showColor() {
    $('color').value = tool === 'highlight' ? highlightColor : annotationColor;
    for (const button of $('swatches').children)
      button.setAttribute('aria-pressed', String(button.dataset.color === $('color').value));
  }
  function chooseColor(value) {
    if (tool === 'highlight') highlightColor = value;
    else annotationColor = value;
    if (textEntry) {
      textEntry.mark.color = value;
      positionText();
    }
    showColor();
  }
  for (const [name, color] of colors) {
    const button = document.createElement('button');
    button.className = 'swatch';
    button.dataset.color = color;
    button.style.background = color;
    labelIcon(button, name);
    button.onclick = () => chooseColor(color);
    $('swatches').append(button);
  }
  $('color').oninput = (event) => chooseColor(event.target.value);
  for (const key of ['bold', 'italic'])
    $(key).onclick = () => {
      $(key).setAttribute('aria-pressed', String((textStyle[key] = !textStyle[key])));
      if (textEntry) {
        textEntry.mark[key] = textStyle[key];
        positionText();
      }
    };
  $('font').onchange = (event) => {
    textStyle.font = event.target.value;
    if (textEntry) {
      textEntry.mark.font = textStyle.font;
      positionText();
    }
  };
  function resetTextStyle() {
    Object.assign(textStyle, { bold: false, italic: false, font: 'system-ui' });
    $('bold').setAttribute('aria-pressed', 'false');
    $('italic').setAttribute('aria-pressed', 'false');
    $('font').value = 'system-ui';
  }
  function positionText() {
    if (!textEntry) return;
    const { input, container, mark } = textEntry,
      canvas = inline() ? overlay : editCanvas;
    const bounds = canvas.getBoundingClientRect(),
      scale = bounds.width / canvas.width;
    const crop = inline() ? { x: 0, y: 0 } : draft.state.crop;
    const font = markFont({ ...mark, width: mark.width * scale });
    const verticalScale = bounds.height / canvas.height;
    const left = bounds.left + (mark.a.x - crop.x) * scale;
    const top = bounds.top + (mark.a.y - crop.y - mark.width * 0.88) * verticalScale;
    const ctx = measurement;
    ctx.save();
    ctx.font = font;
    const measured = ctx.measureText(input.value || input.placeholder).width;
    ctx.restore();
    container.style.left = left + 'px';
    container.style.top = top + 'px';
    input.style.font = font;
    input.style.color = mark.color;
    input.style.width = Math.max(40, Math.min(measured + 10, bounds.right - left - 23)) + 'px';
  }
  function translateMark(mark, dx, dy) {
    const shift = (value) => ({ x: value.x + dx, y: value.y + dy });
    mark.a = shift(mark.a);
    mark.b = shift(mark.b);
    if (mark.points) mark.points = mark.points.map(shift);
    if (mark.erasures)
      for (const erasure of mark.erasures) erasure.points = erasure.points.map(shift);
    return mark;
  }
  function startText(mark, index = -1) {
    const input = document.createElement('input'),
      container = document.createElement('div'),
      grip = document.createElement('button');
    input.type = 'text';
    input.className = 'canvas-text-entry';
    input.placeholder = t('chat.imageEditor.placeholder');
    input.setAttribute('aria-label', t('chat.imageEditor.annotationText'));
    input.value = mark.text || '';
    container.className = 'canvas-text-box';
    grip.type = 'button';
    grip.className = 'text-grip';
    grip.tabIndex = -1;
    grip.textContent = '⠿';
    labelIcon(grip, t('chat.imageEditor.dragText'));
    container.append(input, grip);
    textEntry = {
      input,
      container,
      mark,
      index,
      previous: draft.state.marks[index],
    };
    (inline() ? $('sampleStage') : $('board')).append(container);
    let drag = null;
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const canvas = inline() ? overlay : editCanvas;
      const bounds = canvas.getBoundingClientRect();
      drag = {
        startX: event.clientX,
        startY: event.clientY,
        scale: bounds.width / canvas.width,
        verticalScale: bounds.height / canvas.height,
        mark: clone(textEntry.mark),
      };
      grip.setPointerCapture(event.pointerId);
    });
    grip.addEventListener('pointermove', (event) => {
      if (!drag || !textEntry) return;
      const crop = draft.state.crop;
      const { startX, startY, scale, verticalScale, mark: initial } = drag;
      const boxWidth = container.getBoundingClientRect().width / scale;
      const x = clamp(
        initial.a.x + (event.clientX - startX) / scale,
        crop.x,
        Math.max(crop.x, crop.x + crop.w - boxWidth),
      );
      const y = clamp(
        initial.a.y + (event.clientY - startY) / verticalScale,
        Math.min(crop.y + initial.width, crop.y + crop.h - 1),
        crop.y + crop.h - 1,
      );
      translateMark(textEntry.mark, x - textEntry.mark.a.x, y - textEntry.mark.a.y);
      positionText();
    });
    grip.addEventListener('lostpointercapture', () => {
      drag = null;
    });
    input.addEventListener('input', positionText);
    input.addEventListener('wheel', wheelSize, { passive: false });

    input.addEventListener('keydown', (event) => {
      if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      finishText(event.key === 'Enter');
    });
    syncSizeControl();
    refresh();
    positionText();
    input.focus({ preventScroll: true });
  }
  function finishText(apply) {
    if (!textEntry) return;
    const { input, container, mark, index, previous } = textEntry,
      text = input.value.trim();
    textEntry = null;
    container.remove();
    if (!apply || !text) {
      syncSizeControl();
      refresh();
      return;
    }
    if (index >= 0 && draft.state.marks[index] !== previous) {
      refresh();
      return;
    }
    mark.text = text;
    const before = clone(draft.state);
    const markIndex = index < 0 ? draft.state.marks.length : index;
    if (index < 0) draft.state.marks.push(mark);
    else draft.state.marks[index] = mark;
    selectMark(markIndex);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(mark)) change(before);
    else refresh();
  }
  function wheelSize(event) {
    const mark = sizeMark(),
      size = sizes[mark?.kind || tool];
    if (!size || !event.deltaY || event.ctrlKey || event.metaKey || regionDrag) return;
    event.preventDefault();
    setSize((mark?.width ?? size.value) + (event.deltaY < 0 ? 1 : -1) * (size.step || 1), 'wheel');
  }
  for (const element of [$('sizeControl'), overlay, editCanvas])
    element.addEventListener('wheel', wheelSize, { passive: false });
  document.addEventListener('scroll', positionText, { capture: true, signal });
  $('board').addEventListener('scroll', positionText, { signal });
  let pendingFrame = 0;
  signal.addEventListener('abort', () => cancelAnimationFrame(pendingFrame), { once: true });
  function schedulePreview() {
    if (!pendingFrame) pendingFrame = requestAnimationFrame(refresh);
  }
  function refresh() {
    cancelAnimationFrame(pendingFrame);
    pendingFrame = 0;
    if (inline()) {
      selection = draft.state.crop;
      showSelection();
      updateStatus();
      return;
    }
    const result = composite(draft.state, gesture?.mark, gesture?.eraser, textEntry?.previous);
    if (editCanvas.width !== result.width || editCanvas.height !== result.height) {
      editCanvas.width = result.width;
      editCanvas.height = result.height;
    }
    const ctx = editCanvas.getContext('2d');
    ctx.clearRect(0, 0, result.width, result.height);
    ctx.drawImage(result, 0, 0);
    drawMosaicGuide(ctx, draft.state.crop.x, draft.state.crop.y);
    const ratio =
      $('zoom').value === 'fit'
        ? Math.min(
            1,
            Math.max(100, $('board').clientWidth - 36) / result.width,
            Math.max(120, innerHeight * 0.61) / result.height,
          )
        : Number($('zoom').value);
    editCanvas.style.width = Math.max(1, Math.round(result.width * ratio)) + 'px';
    if (gesture?.kind === 'crop' && gesture.end) {
      const rect = box(gesture.start, gesture.end);
      ctx.strokeStyle = '#293d29';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(rect.x - draft.state.crop.x, rect.y - draft.state.crop.y, rect.w, rect.h);
      ctx.setLineDash([]);
    }
    updateStatus();
  }
  function updateStatus() {
    const { w, h } = draft.state.crop;
    $('editorStatus').textContent =
      w + ' × ' + h + ' px · ' + t('chat.imageEditor.markCount', [draft.state.marks.length]);
    $('undo').disabled = !undoStack.length;
    $('redo').disabled = !redoStack.length;
  }
  function openEditor(item) {
    draft = { ...item, state: clone(item.state) };
    undoStack = [];
    redoStack = [];
    gesture = null;
    resetEditorDefaults();
    $('editorTitle').textContent = t('chat.imageEditor.editTitle', [item.name]);
    labelIcon($('apply'), t('chat.imageEditor.apply'));
    $('zoom').value = 'fit';
    setTool('select');
    $('editor').showModal();
    refresh();
  }
  function change(before) {
    resizeBurst = null;
    undoStack.push(before);
    redoStack = [];
    refresh();
  }
  function selectMark(index) {
    selectedMark = sizes[draft?.state.marks[index]?.kind] ? index : -1;
    resizeBurst = null;
    syncSizeControl();
  }
  function sourcePoint(event) {
    const { x, y, w, h } = draft.state.crop;
    if (inline()) {
      const p = point(overlay, event);
      return { x: clamp(p.x, x, x + w), y: clamp(p.y, y, y + h) };
    }
    const p = point(editCanvas, event);
    return { x: p.x + x, y: p.y + y };
  }
  function hit(p) {
    return draft.state.marks.findLastIndex(
      (mark) => inside(markBounds(mark, measurement), p) && hasVisibleMarkAt(mark, p),
    );
  }
  function newMark(kind, a, b = a) {
    const mark = {
      kind,
      a,
      b,
      color: kind === 'highlight' ? highlightColor : annotationColor,
      width: sizes[kind]?.value ?? defaultToolSize,
    };
    return kind === 'text' ? { ...mark, ...textStyle } : mark;
  }
  function startMark(event) {
    if (event.button !== 0) return;
    finishText(true);
    const p = sourcePoint(event),
      before = clone(draft.state);
    if (tool === 'text') {
      event.preventDefault();
      const mark = newMark(tool, {
        ...p,
        y: Math.min(draft.state.crop.y + draft.state.crop.h - 1, p.y + sizes.text.value * 0.88),
      });
      startText(mark);
      return;
    }
    if (tool === 'number') {
      const mark = newMark(tool, p);
      mark.number =
        1 +
        Math.max(
          0,
          ...draft.state.marks.filter((mark) => mark.kind === 'number').map((mark) => mark.number),
        );
      draft.state.marks.push(mark);
      selectMark(draft.state.marks.length - 1);
      change(before);
      return;
    }
    const index =
      tool === 'mosaic'
        ? draft.state.marks.findLastIndex(
            (mark) => mark.kind === 'mosaic' && inside(box(mark.a, mark.b), p),
          )
        : hit(p);
    if (tool === 'erase') {
      if (index >= 0) {
        draft.state.marks.splice(index, 1);
        selectMark(-1);
        change(before);
      }
      return;
    }
    if (tool === 'select' && index < 0) return;
    const moving = tool === 'select' || (tool === 'mosaic' && index >= 0);
    gesture = { kind: moving ? 'select' : tool, start: p, before, index };
    if (tool === 'pixelErase') {
      gesture.eraser = { width: sizes.pixelErase.value, points: [p] };
    } else if (!moving && tool !== 'crop') {
      gesture.mark = newMark(tool, p);
      if (['pen', 'highlight'].includes(tool)) gesture.mark.points = [p];
    }
    selectMark(moving ? index : -1);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (gesture.eraser) refresh();
  }
  function moveMark(event) {
    if (!gesture) return;
    const p = sourcePoint(event);
    gesture.end = p;
    if (gesture.eraser) gesture.eraser.points.push(p);
    if (gesture.mark) {
      gesture.mark.b = p;
      gesture.mark.points?.push(p);
    }
    if (gesture.kind === 'select') {
      const mark = clone(gesture.before.marks[gesture.index]);
      let dx = p.x - gesture.start.x,
        dy = p.y - gesture.start.y;
      if (mark.kind === 'mosaic') {
        const crop = draft.state.crop,
          rect = box(mark.a, mark.b);
        dx = clamp(
          dx,
          Math.min(0, crop.x - rect.x),
          Math.max(0, crop.x + crop.w - rect.x - rect.w),
        );
        dy = clamp(
          dy,
          Math.min(0, crop.y - rect.y),
          Math.max(0, crop.y + crop.h - rect.y - rect.h),
        );
      }
      draft.state.marks[gesture.index] = translateMark(mark, dx, dy);
    }
    schedulePreview();
  }
  function finishMark() {
    if (!gesture) return;
    const { before, kind, start, end, mark, eraser, index } = gesture;
    gesture = null;
    if (kind === 'select' && before.marks[index].kind === 'mosaic') {
      const previous = before.marks[index].a,
        current = draft.state.marks[index].a;
      if (current.x !== previous.x || current.y !== previous.y) change(before);
      else refresh();
      return;
    }
    if (eraser) {
      const affected = draft.state.marks.filter((mark) => touchesMark(eraser, mark, measurement));
      for (const mark of affected) (mark.erasures ??= []).push(clone(eraser));
      if (affected.length) change(before);
      else refresh();
      return;
    }
    if (end && (Math.abs(end.x - start.x) >= 1 || Math.abs(end.y - start.y) >= 1)) {
      if (kind === 'crop') {
        const crop = box(start, end);
        if (crop.w < 1 || crop.h < 1) {
          refresh();
          return;
        }
        draft.state.crop = crop;
      }
      if (mark) {
        draft.state.marks.push(mark);
        selectMark(draft.state.marks.length - 1);
      }
      change(before);
    } else refresh();
  }
  function cancelMark() {
    if (gesture) {
      draft.state = gesture.before;
      gesture = null;
      refresh();
    }
  }
  editCanvas.onpointerdown = startMark;
  editCanvas.onpointermove = moveMark;
  editCanvas.onpointerup = finishMark;
  editCanvas.onpointercancel = cancelMark;
  overlay.ondblclick = editCanvas.ondblclick = (event) => {
    if (!draft || tool !== 'select') return;
    const index = hit(sourcePoint(event)),
      mark = draft.state.marks[index];
    if (mark?.kind !== 'text') return;
    startText(clone(mark), index);
  };
  $('undo').onclick = () => {
    if (undoStack.length) {
      finishText(false);
      redoStack.push(draft.state);
      draft.state = undoStack.pop();
      selectMark(-1);
      refresh();
    }
  };
  $('redo').onclick = () => {
    if (redoStack.length) {
      finishText(false);
      undoStack.push(draft.state);
      draft.state = redoStack.pop();
      selectMark(-1);
      refresh();
    }
  };
  $('zoom').onchange = refresh;
  window.addEventListener(
    'resize',
    () => {
      if (draft) {
        refresh();
        positionText();
      } else if (inline()) showSelection();
    },
    { signal },
  );

  function notify(message) {
    $('editorStatus').textContent = message;
    $('editorFoot').classList.add('feedback');
    if (capture) positionTools();
  }
  function resultCanvas() {
    finishText(true);
    return composite(draft.state);
  }
  $('apply').onclick = async () => {
    const frame = root.querySelector('.frame');
    frame.inert = true;
    try {
      const result = resultCanvas().toDataURL('image/png');
      const error = await onApply({ png: result, state: clone(draft.state) });
      if (error && !signal.aborted) notify(error);
    } catch {
      if (!signal.aborted) notify(t('chat.imageEditor.applyError'));
    } finally {
      frame.inert = false;
      if (!signal.aborted) $('apply').focus({ preventScroll: true });
    }
  };
  $('cancelEditor').onclick = $('closeEditor').onclick = cancel;
  $('editor').addEventListener(
    'cancel',
    (event) => {
      event.preventDefault();
      cancel();
    },
    { signal },
  );
  $('download').onclick = async () => {
    const button = $('download');
    button.disabled = true;
    try {
      const filename = draft.name
        .replace(/\.[^.]+$/, '')
        .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_');
      await download(resultCanvas().toDataURL('image/png'), (filename || 'image') + '.png');
      if (!signal.aborted) notify(t('chat.imageEditor.downloaded'));
    } catch {
      if (!signal.aborted) notify(t('chat.imageEditor.downloadError'));
    } finally {
      button.disabled = false;
    }
  };
  $('copy').onclick = async () => {
    try {
      const blob = new Promise((resolve, reject) =>
        resultCanvas().toBlob(
          (value) => (value ? resolve(value) : reject(new Error('PNG encoding failed'))),
          'image/png',
        ),
      );
      await copyImage(blob);
      if (!signal.aborted) notify(t('chat.imageEditor.copied'));
    } catch {
      if (!signal.aborted) notify(t('chat.imageEditor.copyError'));
    }
  };
  root.addEventListener(
    'keydown',
    (event) => {
      const expanded = allToolGroups.find((group) => !group.menu.hidden);
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (expanded) {
          closeToolMenus();
          expanded.trigger.focus({ preventScroll: true });
        } else cancel();
      }
      if (
        !textEntry &&
        draft &&
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === 'z'
      ) {
        event.preventDefault();
        event.stopPropagation();
        $(event.shiftKey ? 'redo' : 'undo').click();
      }
    },
    { signal },
  );
  resetEditorDefaults();
  if (capture) {
    $('sampleStage').hidden = false;
    sample.width = overlay.width = image.naturalWidth;
    sample.height = overlay.height = image.naturalHeight;
    sample.getContext('2d').drawImage(image, 0, 0);
    showSelection();
    $('cancelSelection').focus({ preventScroll: true });
  } else {
    openEditor({
      name,
      state: state ?? fresh(full({ width: image.naturalWidth, height: image.naturalHeight })),
    });
  }
}
