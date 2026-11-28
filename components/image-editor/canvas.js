const dashedTools = {
  dashRect: 'rect',
  dashEllipse: 'ellipse',
  dashLine: 'line',
  dashArrow: 'arrow',
};
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
function box(a, b) {
  const x = Math.round(Math.min(a.x, b.x));
  const y = Math.round(Math.min(a.y, b.y));
  return { x, y, w: Math.round(Math.max(a.x, b.x)) - x, h: Math.round(Math.max(a.y, b.y)) - y };
}
function inside(rect, p) {
  return p.x >= rect.x && p.y >= rect.y && p.x <= rect.x + rect.w && p.y <= rect.y + rect.h;
}
function makeCanvas(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}
function fillText(ctx, value, x, y, size, color, weight) {
  ctx.font = weight + ' ' + size + 'px system-ui';
  ctx.fillStyle = color;
  ctx.fillText(value, x, y);
}
function markFont(mark) {
  return (
    (mark.italic ? 'italic ' : '') +
    (mark.bold ? '700 ' : '400 ') +
    mark.width +
    'px ' +
    (mark.font || 'system-ui')
  );
}
function arrowHead({ a, b, width }) {
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  const size = Math.max(14, width * 3);
  return [-0.5, 0.5].map((offset) => ({
    x: b.x - size * Math.cos(angle + offset),
    y: b.y - size * Math.sin(angle + offset),
  }));
}
function markBounds(mark, measurement) {
  if (mark.kind === 'text') {
    const ctx = measurement;
    ctx.save();
    ctx.font = markFont(mark);
    const width = ctx.measureText(mark.text).width;
    ctx.restore();
    return {
      x: mark.a.x - 6,
      y: mark.a.y - mark.width,
      w: width + 12,
      h: mark.width + 8,
    };
  }
  if (mark.kind === 'number')
    return {
      x: mark.a.x - mark.width / 2,
      y: mark.a.y - mark.width / 2,
      w: mark.width,
      h: mark.width,
    };
  const kind = dashedTools[mark.kind] ?? mark.kind;
  const points = kind === 'arrow' ? [mark.b, ...arrowHead(mark)] : mark.points ?? [mark.b];
  const bounds = points.reduce(
    (bounds, p) => ({
      left: Math.min(bounds.left, p.x),
      right: Math.max(bounds.right, p.x),
      top: Math.min(bounds.top, p.y),
      bottom: Math.max(bounds.bottom, p.y),
    }),
    { left: mark.a.x, right: mark.a.x, top: mark.a.y, bottom: mark.a.y },
  );
  const pad = Math.max(5, mark.width / 2);
  return {
    x: bounds.left - pad,
    y: bounds.top - pad,
    w: bounds.right - bounds.left + 2 * pad,
    h: bounds.bottom - bounds.top + 2 * pad,
  };
}
function drawMark(ctx, mark, pixels, mosaicSource = ctx.canvas) {
  const { a, b, color, width } = mark,
    dashed = dashedTools[mark.kind],
    kind = dashed || mark.kind;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (dashed) ctx.setLineDash([Math.max(7, width * 2.5), Math.max(5, width * 1.7)]);
  if (kind === 'mosaic') {
    const rect = box(a, b);
    if (rect.w && rect.h) {
      const w = Math.max(1, Math.ceil(rect.w / width));
      const h = Math.max(1, Math.ceil(rect.h / width));
      if (pixels.width !== w || pixels.height !== h) {
        pixels.width = w;
        pixels.height = h;
      }
      pixels.getContext('2d').clearRect(0, 0, w, h);
      pixels
        .getContext('2d')
        .drawImage(mosaicSource, rect.x, rect.y, rect.w, rect.h, 0, 0, pixels.width, pixels.height);
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(rect.x, rect.y, rect.w, rect.h);
      ctx.drawImage(pixels, rect.x, rect.y, rect.w, rect.h);
    }
  } else if (kind === 'text') {
    ctx.font = markFont(mark);
    ctx.fillText(mark.text, a.x, a.y);
  } else if (kind === 'number') {
    ctx.beginPath();
    ctx.arc(a.x, a.y, width / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.textAlign = 'center';
    fillText(ctx, String(mark.number), a.x, a.y + width / 6, width / 2, '#fff', 750);
  } else if (kind === 'rect') {
    const rect = box(a, b);
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
  } else if (kind === 'ellipse') {
    const rect = box(a, b);
    ctx.beginPath();
    ctx.ellipse(
      rect.x + rect.w / 2,
      rect.y + rect.h / 2,
      rect.w / 2,
      rect.h / 2,
      0,
      0,
      Math.PI * 2,
    );
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    if (kind === 'highlight') ctx.globalAlpha = 0.32;
    for (const p of mark.points || [b]) ctx.lineTo(p.x, p.y);
    if (kind === 'arrow') {
      ctx.stroke();
      ctx.beginPath();
      ctx.setLineDash([]);
      for (const tip of arrowHead(mark)) {
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(tip.x, tip.y);
      }
    }
    ctx.stroke();
  }
  ctx.restore();
}
function erasePath(ctx, eraser) {
  const [first, ...rest] = eraser.points;
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = eraser.width;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  for (const p of rest) ctx.lineTo(p.x, p.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(first.x, first.y, eraser.width / 2, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
function createHitTest() {
  const radius = 2;
  const side = radius * 2 + 1;
  const ctx = makeCanvas(side, side).getContext('2d', { willReadFrequently: true });
  return (mark, p) => {
    ctx.resetTransform();
    ctx.clearRect(0, 0, side, side);
    ctx.translate(radius - p.x, radius - p.y);
    if (mark.kind === 'mosaic') {
      const { x, y, w, h } = box(mark.a, mark.b);
      ctx.fillRect(x, y, w, h);
    } else {
      drawMark(ctx, mark, null);
    }
    for (const erasure of mark.erasures ?? []) erasePath(ctx, erasure);
    return ctx
      .getImageData(0, 0, side, side)
      .data.some((value, index) => index % 4 === 3 && value > 8);
  };
}
function touchesMark(eraser, mark, measurement) {
  const { x, y, w, h } = markBounds(mark, measurement),
    radius = eraser.width / 2 + mark.width / 2;
  return eraser.points.some((point, index) => {
    const segment = box(eraser.points[Math.max(0, index - 1)], point);
    return (
      segment.x <= x + w + radius &&
      segment.x + segment.w >= x - radius &&
      segment.y <= y + h + radius &&
      segment.y + segment.h >= y - radius
    );
  });
}
function createCompositor(image, measurement) {
  const original = makeCanvas(image.naturalWidth, image.naturalHeight);
  const result = makeCanvas(1, 1);
  const pixels = makeCanvas(1, 1);
  const ctx = original.getContext('2d');
  let scratch;
  return function composite(state, extra, eraser, hiddenMark) {
    ctx.clearRect(0, 0, original.width, original.height);
    ctx.drawImage(image, 0, 0);

    for (const mark of state.marks) {
      if (hiddenMark === mark) continue;
      const previewErase = eraser && touchesMark(eraser, mark, measurement);
      if (mark.erasures?.length || previewErase) {
        scratch ??= makeCanvas(image.naturalWidth, image.naturalHeight).getContext('2d');
        scratch.clearRect(0, 0, image.naturalWidth, image.naturalHeight);
        drawMark(scratch, mark, pixels, original);
        for (const path of mark.erasures || []) erasePath(scratch, path);
        if (previewErase) erasePath(scratch, eraser);
        ctx.drawImage(scratch.canvas, 0, 0);
      } else drawMark(ctx, mark, pixels);
    }
    if (extra) drawMark(ctx, extra, pixels);
    const { x, y, w, h } = state.crop;
    if (result.width !== w || result.height !== h) {
      result.width = w;
      result.height = h;
    }
    const output = result.getContext('2d');
    output.clearRect(0, 0, w, h);
    output.drawImage(original, x, y, w, h, 0, 0, w, h);
    return result;
  };
}

export {
  box,
  clamp,
  createCompositor,
  createHitTest,
  dashedTools,
  inside,
  markBounds,
  markFont,
  touchesMark,
};
