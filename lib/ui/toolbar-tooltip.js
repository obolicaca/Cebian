// Keep the bubble outside the scrolling toolbar, inside the editor's top layer.
export function setupToolbarTooltips(root, container, signal) {
  const bubble = document.createElement('div');
  bubble.className = 'editor-tooltip';
  bubble.setAttribute('role', 'tooltip');
  if ('popover' in bubble) bubble.popover = 'manual';
  bubble.hidden = true;
  container.append(bubble);

  let anchor;
  let pending;
  function hide() {
    clearTimeout(pending);
    anchor = undefined;
    if (typeof bubble.hidePopover === 'function' && bubble.matches?.(':popover-open')) {
      try { bubble.hidePopover(); } catch { /* ignore detached popover */ }
    }
    bubble.hidden = true;
  }
  function show(target) {
    if (anchor !== target || !target.getClientRects().length) return;
    bubble.textContent = target.dataset.tooltip;
    bubble.hidden = false;
    if (typeof bubble.showPopover === 'function') {
      try { bubble.showPopover(); } catch { /* ignore unsupported popover */ }
    }
    const rect = target.getBoundingClientRect();
    const center = (rect.left + rect.right) / 2;
    const left = Math.max(6, Math.min(center - bubble.offsetWidth / 2, innerWidth - bubble.offsetWidth - 6));
    const fitsAbove = rect.top >= bubble.offsetHeight + 13;
    bubble.dataset.side = fitsAbove ? 'top' : 'bottom';
    bubble.style.left = left + 'px';
    bubble.style.top = (fitsAbove ? rect.top - bubble.offsetHeight - 7 : rect.bottom + 7) + 'px';
    bubble.style.setProperty('--tooltip-arrow-x', center - left + 'px');
  }
  function getTarget(event) {
    return event.target instanceof Element ? event.target.closest('[data-tooltip]') : null;
  }
  root.addEventListener('pointerover', (event) => {
    const target = getTarget(event);
    if (event.pointerType === 'touch' || !target?.dataset.tooltip || target === anchor) return;
    hide();
    anchor = target;
    pending = setTimeout(() => show(target), 300);
  }, { signal });
  root.addEventListener('pointerout', (event) => {
    if (getTarget(event) === anchor && !anchor.contains(event.relatedTarget)) hide();
  }, { signal });
  root.addEventListener('focusin', (event) => {
    const target = getTarget(event);
    if (!target?.dataset.tooltip || !target.matches(':focus-visible')) return;
    hide();
    anchor = target;
    show(target);
  }, { signal });
  for (const type of ['focusout', 'pointerdown', 'scroll']) {
    root.addEventListener(type, hide, { signal, capture: true });
  }
  window.addEventListener('resize', hide, { signal });
  signal.addEventListener('abort', () => {
    hide();
    bubble.remove();
  }, { once: true });
  return hide;
}
