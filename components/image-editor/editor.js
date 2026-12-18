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
import { pngFilename } from '@/lib/image-editor/model';
import { createEditorViewport } from './viewport.js';
import { setupToolbarTooltips } from '@/lib/ui/toolbar-tooltip.js';
import { imageClosePath, imageDownloadPath } from '@/lib/ui/image-action-icons';
import markup from './editor.html?raw';
import { t } from '@/lib/i18n';
import styles from './editor.css?inline';

export function startEditor(
  root,
  { image, inSidepanel, capture, applyLabel, name, state, onApply, cancel, signal, copyImage, download, saveToLibrary },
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
    if (element.dataset.tooltip) element.dataset.tooltip = t('chat.imageEditor.' + element.dataset.tooltip);
    if (element.dataset.label)
      element.setAttribute('aria-label', t('chat.imageEditor.' + element.dataset.label));
  }
  root.append(style, template.content);
  const $ = (id) => root.getElementById(id);
  const frame = root.querySelector('.frame');
  function readThemeColors() {
    const styles = getComputedStyle(frame);
    return {
      accent: styles.getPropertyValue('--ed-accent').trim() || '#e95a0e',
      backdrop: styles.getPropertyValue('--ed-backdrop').trim() || 'rgba(20, 17, 15, 0.44)',
      guide: styles.getPropertyValue('--mark-guide-color').trim() || '#8a5d04',
    };
  }
  let themeColors = readThemeColors();
  const hideTooltip = setupToolbarTooltips(root, capture ? root.querySelector('.frame') : $('editor'), signal);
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
  const eraserPath = 'm4.6 13.6 8-8a2 2 0 0 1 2.8 0l4 4a2 2 0 0 1 0 2.8L13 19H8l-3.4-2.6a2 2 0 0 1 0-2.8ZM9 9l7 7m-3 3h7';
  const icons = {
    select: '<path d="m5 4 14 8-6 1.5L10 20z"/>',
    pen: '<path d="m5 19 4-1 11-11-3-3L6 15zm9-12 3 3"/>',
    line: '<path d="M5 19 19 5"/>',
    arrow: '<path d="M5 19 19 5m-7 0h7v7"/>',
    rect: '<rect x="4" y="5" width="16" height="14" rx="2.5"/>',
    ellipse: '<ellipse cx="12" cy="12" rx="8" ry="7"/>',
    text: '<path d="M5 7V5h14v2M12 5v14m-3 0h6"/>',
    highlight: '<path d="m6 15 9-11 5 4-9 11H6zm4-5 5 4M4 20h15"/>',
    number: '<circle cx="12" cy="12" r="8"/><path d="m9.5 10 2.5-2v8m-2.5 0h5"/>',
    mosaic: '<rect x="4" y="4" width="16" height="16" rx="1.5"/><path fill="currentColor" stroke="none" d="M5 5h7v7H5zm7 7h7v7h-7z"/>',
    erase: `<path d="${eraserPath}"/><path fill="currentColor" stroke="none" d="M9 9l3.6-3.4a2 2 0 0 1 2.8 0l4 4a2 2 0 0 1 0 2.8L16 16Z"/>`,
    crop: '<path d="M7 4v13h13M4 7h13v13"/>',
    fit: '<path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/><rect x="8" y="8" width="8" height="8" rx="1"/>',
    undo: '<path d="m9 5-5 5 5 5m-5-5h10.5a4.5 4.5 0 0 1 0 9h-2"/>',
    redo: '<path d="m15 5 5 5-5 5m5-5H9.5a4.5 4.5 0 0 0 0 9h2"/>',
    cancel: `<path d="${imageClosePath}"/>`,
    download: `<path d="${imageDownloadPath}"/>`,
    saveToLibrary: '<path d="M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2zM9 10h6m-3-3v6"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    apply: '<path d="m5 12 4 4 10-8"/>',
    dashRect: '<rect x="4" y="5" width="16" height="14" rx="2.5" stroke-dasharray="3 3"/>',
    dashEllipse: '<ellipse cx="12" cy="12" rx="8" ry="7" stroke-dasharray="3 3"/>',
    pixelErase: `<path d="${eraserPath}"/>`,
    dashLine: '<path d="M5 19 19 5" stroke-dasharray="3 3"/>',
    dashArrow: '<path d="M5 19 17 7" stroke-dasharray="3 3"/><path d="M12 5h7v7"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
  };
  function icon(id) {
    return (
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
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
  let positioningMark = -1;
  let selectedMark = -1,
    resizeBurst = null;
  let textEntry = null;
  const board = $('board');
  const viewport = capture ? null : createEditorViewport(board, editCanvas, {
    signal,
    canZoom: () => Boolean(draft) && !gesture,
    canGrab: () => tool === 'select',
    canDrag: (event) => {
      if (!draft || gesture || (event.target !== editCanvas && event.target !== board)) return false;
      if (event.button === 1) return true;
      if (event.button !== 0 || tool !== 'select') return false;
      if (event.target === editCanvas) {
        const p = sourcePoint(event);
        if (canMoveMark(editCanvas, p) || hit(p) >= 0) return false;
      }
      finishText(true);
      if (confirmPosition()) refresh();
      return true;
    },
    onViewChange: positionText,
    onScaleChange: () => {
      if (positioningMark >= 0) schedulePreview();
    },
  });
  board.addEventListener('pointerdown', (event) => {
    if (event.target !== board || event.button !== 0) return;
    finishText(true);
    if (confirmPosition()) refresh();
  }, { signal });
  function point(canvas, event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: clamp(((event.clientX - rect.left) * canvas.width) / rect.width, 0, canvas.width),
      y: clamp(((event.clientY - rect.top) * canvas.height) / rect.height, 0, canvas.height),
    };
  }
  function markGuide(canvas, preview = false) {
    const mark = draft?.state.marks[positioningMark] ??
      (preview && gesture?.mark?.kind === 'mosaic' ? gesture.mark : undefined);
    if (!mark) return;
    const crop = draft.state.crop;
    const units = canvas.width / Math.max(1, canvas.clientWidth);
    const bounds = markBounds(mark, measurement);
    const padding = 4 * units;
    const left = Math.max(crop.x + padding, bounds.x - padding);
    const top = Math.max(crop.y + padding, bounds.y - padding);
    const right = Math.min(crop.x + crop.w - padding, bounds.x + bounds.w + padding);
    const bottom = Math.min(crop.y + crop.h - padding, bounds.y + bounds.h + padding);
    if (right <= left || bottom <= top) return;
    return { x: left, y: top, w: right - left, h: bottom - top, units };
  }
  function onMarkGuide(canvas, p) {
    const guide = markGuide(canvas);
    if (!guide) return false;
    const { x, y, w, h, units } = guide;
    const hitSlop = 4 * units;
    return inside({ x: x - hitSlop, y: y - hitSlop, w: w + 2 * hitSlop, h: h + 2 * hitSlop }, p) &&
      !inside({ x: x + hitSlop, y: y + hitSlop, w: w - 2 * hitSlop, h: h - 2 * hitSlop }, p);
  }
  function drawMarkGuide(ctx, originX = 0, originY = 0) {
    const guide = markGuide(ctx.canvas, true);
    if (!guide) return;
    const { x, y, w, h, units } = guide;
    ctx.save();
    ctx.setLineDash([4 * units, 3 * units]);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3 * units;
    ctx.strokeRect(x - originX, y - originY, w, h);
    ctx.strokeStyle = themeColors.guide;
    ctx.lineWidth = 1.5 * units;
    ctx.strokeRect(x - originX, y - originY, w, h);
    ctx.restore();
  }
  function showSelection() {
    const ctx = overlay.getContext('2d');
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    ctx.fillStyle = themeColors.backdrop;
    ctx.fillRect(0, 0, overlay.width, overlay.height);
    if (selection) {
      const { x, y, w, h } = selection;
      ctx.clearRect(x, y, w, h);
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
      drawMarkGuide(ctx);
      ctx.lineWidth = 2;
      ctx.strokeStyle = themeColors.accent;
      ctx.strokeRect(x, y, w, h);
      for (const a of [x, x + w / 2, x + w])
        for (const b of [y, y + h / 2, y + h]) {
          if (a === x + w / 2 && b === y + h / 2) continue;
          ctx.beginPath();
          ctx.arc(a, b, 4, 0, Math.PI * 2);
          ctx.fillStyle = themeColors.accent;
          ctx.fill();
          ctx.strokeStyle = '#fff';
          ctx.stroke();
        }
      if (gesture?.kind === 'crop' && gesture.end) {
        const rect = box(gesture.start, gesture.end);
        ctx.strokeStyle = themeColors.accent;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
        ctx.setLineDash([]);
      }
    }
    positionBadge();
    if (!$('captureTools').hidden && selection) positionTools();
  }
  function positionBadge() {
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
  if (capture) {
    const observer = new ResizeObserver(() => {
      if (!selection) return;
      positionBadge();
      if (!$('captureTools').hidden) positionTools();
    });
    observer.observe($('captureTools'));
    observer.observe($('captureSize'));
    signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  }
  function moveTools(toCapture) {
    closeToolMenus();
    if (toCapture)
      $('captureTools').append($('tools'), $('settings'), $('editorFoot'));
    else {
      $('board').before($('tools'), $('settings'));
      $('board').after($('editorFoot'));
    }
    updateSettingsRow();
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
    const onGuide = canMoveMark(overlay, p);
    if (draft && old && inside(old, p) && (onGuide || (!h && !v && (tool !== 'select' || hit(p) >= 0)))) {
      startMark(event);
      return;
    }
    const confirmed = confirmPosition();
    if (draft && tool === 'select' && selectedMark >= 0) selectMark(-1);
    if (confirmed) showSelection();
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
    confirmPosition();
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
    if (draft) refresh();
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
    $('sizeSlider').dataset.tooltip = $('editorHint').textContent;
    updateSettingsRow();
  }
  function updateSettingsRow() {
    $('settings').hidden = ['toolVariants', 'textControls', 'sizeControl', 'palette']
      .every((id) => $(id).hidden);
    if (inline() && draft) positionTools();
  }
  function showToolVariants(current) {
    for (const group of allToolGroups) {
      group.menu.hidden = group !== current;
      group.trigger.setAttribute('aria-expanded', String(group === current));
    }
    $('toolVariants').hidden = !current;
    updateSettingsRow();
  }
  function closeToolMenus() {
    showToolVariants(null);
  }
  function toolButton(id) {
    const button = document.createElement('button');
    button.className = 'icon-button cebian-toolbar-button';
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
    button.dataset.tooltip = label;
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
      indicator = document.createElement('span'),
      glyph = document.createElement('span');
    group.trigger = trigger;
    group.menu = menu;
    trigger.className = 'icon-button cebian-toolbar-button group-trigger';
    glyph.className = 'group-glyph';
    glyph.innerHTML = icon(group.last);
    indicator.className = 'group-chevron';
    indicator.innerHTML = icon('chevron');
    trigger.append(glyph, indicator);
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
  if (viewport) {
    const button = document.createElement('button');
    button.id = 'fitWindow';
    button.className = 'icon-button cebian-toolbar-button';
    button.innerHTML = icon('fit');
    labelIcon(button, t('chat.imageEditor.fit'));
    button.onclick = viewport.fit;
    $('tools').append(button);
  }
  for (const [id, label] of [
    ['undo', t('chat.imageEditor.undo')],
    ['redo', t('chat.imageEditor.redo')],
  ]) {
    const button = document.createElement('button');
    button.id = id;
    labelIcon(button, label);
    button.className = 'icon-button cebian-toolbar-button' + (id === 'undo' ? ' history-start' : '');
    button.innerHTML = icon(id);
    $('tools').append(button);
  }
  const actions = [
    ['download', 'download', t('chat.imageEditor.download')],
    ['copy', 'copy', t('chat.imageEditor.copy')],
    ['apply', 'apply', t('chat.imageEditor.applyToComposer')],
  ];
  const saveButton = $('saveToLibrary');
  if (saveToLibrary) {
    saveButton.hidden = false;
    actions.splice(1, 0, ['saveToLibrary', 'saveToLibrary', t('vfs.library.saveAttachment')]);
  }
  const captureCancel = $('cancelEditor');
  if (capture) {
    // The inline capture tools have no dialog header.
    actions.unshift(['cancelEditor', 'cancel', t('common.cancel')]);
    captureCancel.onclick = cancel;
  } else {
    captureCancel.remove();
  }
  for (const [id, glyph, label] of actions) {
    const button = $(id);
    button.classList.add('icon-button', 'cebian-toolbar-button');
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
    const slider = $('sizeSlider');
    slider.value = current;
    const progress = (slider.valueAsNumber - Number(slider.min)) / (Number(slider.max) - Number(slider.min));
    slider.style.setProperty('--size-progress', String(progress));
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
    size.value = next;
    if (mark && mark.width !== next) {
      if (textEntry?.mark === mark) {
        mark.width = next;
        positionText();
      } else if (gesture?.mark === mark || (gesture?.kind === 'move' && gesture.index === selectedMark)) {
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
    } else if (!mark && gesture?.eraser) {
      gesture.eraser.width = next;
      refresh();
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
  function textFrameInset(container) {
    return container.clientLeft + parseFloat(getComputedStyle(container).paddingLeft);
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
    const inset = textFrameInset(container);
    container.style.left = left - inset + 'px';
    container.style.top = top - inset + 'px';
    input.style.font = font;
    input.style.color = mark.color;
    input.style.width = Math.max(40, Math.min(measured + 10, bounds.right - left - inset)) + 'px';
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
    const input = document.createElement('input');
    const container = document.createElement('div');
    input.type = 'text';
    input.className = 'canvas-text-entry';
    input.placeholder = t('chat.imageEditor.placeholder');
    input.setAttribute('aria-label', t('chat.imageEditor.annotationText'));
    input.value = mark.text || '';
    container.className = 'canvas-text-box';
    if (index < 0) {
      container.classList.add('positioning-text');
      input.setAttribute('aria-description', t('chat.imageEditor.dragText'));
    }
    container.append(input);
    textEntry = {
      input,
      container,
      mark,
      index,
      previous: draft.state.marks[index],
    };
    (inline() ? $('sampleStage') : $('board')).append(container);
    let drag = null;
    container.addEventListener('pointerdown', (event) => {
      if (index >= 0 || event.button !== 0 || event.target !== container) return;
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
      container.setPointerCapture(event.pointerId);
    });
    container.addEventListener('pointermove', (event) => {
      if (!drag || !textEntry) return;
      const crop = draft.state.crop;
      const { startX, startY, scale, verticalScale, mark: initial } = drag;
      const inset = textFrameInset(container) / scale;
      const boxWidth = container.getBoundingClientRect().width / scale;
      const minX = Math.min(crop.x + inset, crop.x + crop.w - 1);
      const x = clamp(
        initial.a.x + (event.clientX - startX) / scale,
        minX,
        Math.max(minX, crop.x + crop.w - boxWidth + inset),
      );
      const y = clamp(
        initial.a.y + (event.clientY - startY) / verticalScale,
        Math.min(crop.y + initial.width, crop.y + crop.h - 1),
        crop.y + crop.h - 1,
      );
      translateMark(textEntry.mark, x - textEntry.mark.a.x, y - textEntry.mark.a.y);
      positionText();
    });
    container.addEventListener('lostpointercapture', () => {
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
  for (const element of [$('sizeControl'), overlay])
    element.addEventListener('wheel', wheelSize, { passive: false, signal });
  editCanvas.addEventListener('wheel', (event) => {
    if (tool !== 'select') wheelSize(event);
  }, { passive: false, signal });
  document.addEventListener('scroll', positionText, { capture: true, signal });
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
    viewport.layout();
    drawMarkGuide(ctx, draft.state.crop.x, draft.state.crop.y);
    if (gesture?.kind === 'crop' && gesture.end) {
      const rect = box(gesture.start, gesture.end);
      ctx.strokeStyle = themeColors.accent;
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
    labelIcon($('apply'), applyLabel ?? t('chat.imageEditor.apply'));
    // 原生模态框会阻止侧栏中挂载在 body 的保存弹窗响应操作。
    if (inSidepanel) $('editor').show();
    else $('editor').showModal();
    setTool('select');
  }
  function change(before) {
    resizeBurst = null;
    undoStack.push(before);
    redoStack = [];
    refresh();
  }
  function confirmPosition() {
    if (positioningMark < 0) return false;
    positioningMark = -1;
    overlay.style.cursor = '';
    editCanvas.style.cursor = '';
    return true;
  }
  function canMoveMark(canvas, p) {
    const mark = draft?.state.marks[positioningMark];
    return Boolean(mark && (onMarkGuide(canvas, p) ||
      inside(markBounds(mark, measurement), p) && hasVisibleMarkAt(mark, p)));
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
    const canvas = event.currentTarget;
    if (canMoveMark(canvas, p)) {
      gesture = { kind: 'move', start: p, before, index: positioningMark };
      selectMark(positioningMark);
      canvas.setPointerCapture(event.pointerId);
      canvas.style.cursor = 'move';
      return;
    }
    confirmPosition();
    if (tool === 'text') {
      event.preventDefault();
      const mark = newMark(tool, {
        ...p,
        y: Math.min(draft.state.crop.y + draft.state.crop.h - 1, p.y + sizes.text.value * 0.88),
      });
      startText(mark);
      return;
    }
    if (tool === 'erase' || tool === 'select') {
      const index = hit(p);
      if (tool === 'erase' && index >= 0) {
        draft.state.marks.splice(index, 1);
        selectMark(-1);
        change(before);
      } else {
        selectMark(tool === 'select' ? index : -1);
        refresh();
      }
      return;
    }
    gesture = { kind: tool, start: p, before };
    if (tool === 'pixelErase') {
      gesture.eraser = { width: sizes.pixelErase.value, points: [p] };
    } else if (tool !== 'crop') {
      const mark = newMark(tool, p);
      if (tool === 'number') {
        mark.number = 1 + draft.state.marks.reduce(
          (highest, item) => item.kind === 'number' ? Math.max(highest, item.number) : highest, 0,
        );
      }
      if (['pen', 'highlight'].includes(tool)) mark.points = [p];
      gesture.mark = mark;
    }
    selectMark(-1);
    canvas.setPointerCapture(event.pointerId);
    refresh();
  }
  function moveMark(event) {
    const canvas = event.currentTarget;
    if (!gesture) {
      const p = inline() ? point(canvas, event) : sourcePoint(event);
      canvas.style.cursor = canMoveMark(canvas, p) ? 'move' : '';
      return;
    }
    const p = sourcePoint(event);
    gesture.end = p;
    if (gesture.eraser) gesture.eraser.points.push(p);
    if (gesture.mark) {
      gesture.mark.b = p;
      if (gesture.kind === 'number') gesture.mark.a = p;
      gesture.mark.points?.push(p);
    }
    if (gesture.kind === 'move') {
      const mark = clone(gesture.before.marks[gesture.index]);
      mark.width = draft.state.marks[gesture.index].width;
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
    if (kind === 'move') {
      const previous = before.marks[index],
        current = draft.state.marks[index];
      if (current.a.x !== previous.a.x || current.a.y !== previous.a.y || current.width !== previous.width) change(before);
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
    if (kind === 'number' || (end && (Math.abs(end.x - start.x) >= 1 || Math.abs(end.y - start.y) >= 1))) {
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
        positioningMark = draft.state.marks.length - 1;
        selectMark(positioningMark);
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
    if (!gesture && !regionDrag && undoStack.length) {
      finishText(false);
      confirmPosition();
      redoStack.push(draft.state);
      draft.state = undoStack.pop();
      selectMark(-1);
      refresh();
    }
  };
  $('redo').onclick = () => {
    if (!gesture && !regionDrag && redoStack.length) {
      finishText(false);
      confirmPosition();
      undoStack.push(draft.state);
      draft.state = redoStack.pop();
      selectMark(-1);
      refresh();
    }
  };
  window.addEventListener(
    'resize',
    () => {
      if (draft && inline()) {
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
    if (confirmPosition()) refresh();
    return composite(draft.state);
  }
  function resultPng() {
    return new Promise((resolve, reject) =>
      resultCanvas().toBlob(
        (value) => (value ? resolve(value) : reject(new Error('PNG encoding failed'))),
        'image/png',
      ),
    );
  }
  let saving = false;
  if (saveToLibrary) {
    saveButton.onclick = async () => {
      if (saving || signal.aborted) return;
      saving = true;
      hideTooltip();
      const controls = capture ? $('sampleStage') : root.querySelector('.window');
      controls.inert = true;
      try {
        const png = await resultPng();
        if (signal.aborted) return;
        await saveToLibrary(png);
      } catch {
        if (!signal.aborted) notify(t('vfs.library.actionFailed'));
      } finally {
        // 等待 Radix 的延迟焦点恢复，再聚焦原工具栏按钮。
        setTimeout(() => requestAnimationFrame(() => {
          if (signal.aborted || !saveButton.isConnected) return;
          controls.inert = false;
          saving = false;
          saveButton.focus({ preventScroll: true });
        }), 0);
      }
    };
  }
  $('apply').onclick = async () => {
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
  $('closeEditor').innerHTML = icon('cancel');
  $('closeEditor').onclick = cancel;
  $('editor').addEventListener(
    'cancel',
    (event) => {
      event.preventDefault();
      if (!saving) cancel();
    },
    { signal },
  );
  $('download').onclick = async () => {
    const button = $('download');
    button.disabled = true;
    try {
      const saved = await download(resultCanvas().toDataURL('image/png'), pngFilename(draft.name));
      if (saved && !signal.aborted) notify(t('chat.imageEditor.downloaded'));
    } catch {
      if (!signal.aborted) notify(t('chat.imageEditor.downloadError'));
    } finally {
      button.disabled = false;
    }
  };
  $('copy').onclick = async () => {
    try {
      await copyImage(resultPng());
      if (!signal.aborted) notify(t('chat.imageEditor.copied'));
    } catch {
      if (!signal.aborted) notify(t('chat.imageEditor.copyError'));
    }
  };
  root.addEventListener(
    'keydown',
    (event) => {
      if (saving) return;
      const expanded = allToolGroups.find((group) => !group.menu.hidden);
      if (event.key === 'Enter' && !event.isComposing && !gesture && !regionDrag &&
          !event.target.closest?.('button, input, select, textarea') && confirmPosition()) {
        event.preventDefault();
        refresh();
      }
      if (event.key === 'Escape') {
        hideTooltip();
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
  if (root.host && !signal?.aborted) {
    const themeObserver = new MutationObserver(() => {
      themeColors = readThemeColors();
      if (capture) showSelection();
      else if (draft) refresh();
    });
    themeObserver.observe(root.host, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-theme-preset'],
    });
    signal?.addEventListener('abort', () => themeObserver.disconnect(), { once: true });
  }
}
