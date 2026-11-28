const MAX_ZOOM = 2;
const WHEEL_SENSITIVITY = 0.002;

function createEditorViewport(board, canvas, { signal, canZoom, canDrag, canGrab, onViewChange, onScaleChange }) {
  let zoom = null;
  let drag = null;
  let displayWidth = 0;
  let displayHeight = 0;

  function fitScale() {
    const style = getComputedStyle(board);
    // Use the space available once zoom-related scrollbars disappear.
    const width = board.offsetWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const height = board.offsetHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    if (width <= 0 || height <= 0) return 1;
    return Math.min(1, width / canvas.width, height / canvas.height);
  }

  function layout() {
    const scale = Math.max(fitScale(), zoom ?? 0);
    const width = Math.max(1, canvas.width * scale);
    const height = Math.max(1, canvas.height * scale);
    if (displayWidth !== width || displayHeight !== height) {
      displayWidth = width;
      displayHeight = height;
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';
      onScaleChange();
    }
    board.toggleAttribute('data-grab', canGrab() && canPan());
    onViewChange();
  }

  function fit() {
    zoom = null;
    layout();
    board.scrollTo(0, 0);
  }

  function canPan() {
    return board.scrollWidth > board.clientWidth || board.scrollHeight > board.clientHeight;
  }

  function zoomAt(factor, clientX, clientY) {
    const minimum = fitScale();
    const previous = Math.max(minimum, zoom ?? 0);
    const scale = Math.min(MAX_ZOOM, Math.max(minimum, previous * factor));
    if (scale === previous) return;
    if (scale === minimum) {
      fit();
      return;
    }

    const before = canvas.getBoundingClientRect();
    const x = (clientX - before.left) / before.width;
    const y = (clientY - before.top) / before.height;
    zoom = scale;
    layout();
    const after = canvas.getBoundingClientRect();
    board.scrollLeft += after.left + x * after.width - clientX;
    board.scrollTop += after.top + y * after.height - clientY;
    onViewChange();
  }

  board.addEventListener('wheel', (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
    if (!canZoom() || drag) {
      event.preventDefault();
      return;
    }
    if (!event.deltaY) return;
    event.preventDefault();
    let delta = event.deltaY;
    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
    if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= board.clientHeight;
    zoomAt(Math.exp(-delta * WHEEL_SENSITIVITY), event.clientX, event.clientY);
  }, { passive: false, signal });

  board.addEventListener('keydown', (event) => {
    if (event.target !== board || event.ctrlKey || event.metaKey || event.altKey || !canZoom() || drag) return;
    const { key } = event;
    if (!['+', '=', '-', '0'].includes(key)) return;
    event.preventDefault();
    if (key === '0') {
      fit();
      return;
    }
    const bounds = board.getBoundingClientRect();
    zoomAt(key === '-' ? 1 / 1.2 : 1.2, bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
  }, { signal });

  board.addEventListener('pointerdown', (event) => {
    if (drag || !canPan() || !canDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    board.setPointerCapture(event.pointerId);
    board.setAttribute('data-dragging', '');
  }, { capture: true, signal });

  function move(event) {
    if (drag?.id !== event.pointerId) return;
    board.scrollLeft -= event.clientX - drag.x;
    board.scrollTop -= event.clientY - drag.y;
    drag.x = event.clientX;
    drag.y = event.clientY;
  }

  function stop(event) {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    board.removeAttribute('data-dragging');
  }

  board.addEventListener('pointermove', move, { signal });
  board.addEventListener('pointerup', (event) => {
    move(event);
    stop(event);
  }, { signal });
  board.addEventListener('pointercancel', stop, { signal });
  board.addEventListener('lostpointercapture', stop, { signal });
  board.addEventListener('scroll', onViewChange, { signal });
  const observer = new ResizeObserver(layout);
  observer.observe(board);
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });

  return { layout, fit };
}

export { createEditorViewport };
