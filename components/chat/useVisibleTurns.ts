import { useLayoutEffect, useState } from 'react';

/** A turn owns the space from its user message up to the next user message. */
export function useVisibleTurns(viewport: HTMLElement | null) {
  const [visible, setVisible] = useState<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    if (!viewport) {
      setVisible(new Set());
      return;
    }
    let anchors: HTMLElement[] = [];
    let dirty = true;
    let frame = 0;
    function measure() {
      frame = 0;
      if (!viewport) return;
      if (dirty) {
        anchors = Array.from(viewport.querySelectorAll<HTMLElement>('[data-turn-start]'));
        dirty = false;
      }
      const top = viewport.getBoundingClientRect().top + viewport.clientTop;
      const bottom = top + viewport.clientHeight;
      // Long conversations need only a binary search and the few visible starts per scroll.
      let lo = 0;
      let hi = anchors.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (anchors[mid].getBoundingClientRect().top <= top) lo = mid + 1;
        else hi = mid;
      }
      const next = new Set<string>();
      for (let i = Math.max(0, lo - 1); i < anchors.length; i++) {
        if (anchors[i].getBoundingClientRect().top >= bottom) break;
        next.add(anchors[i].dataset.turnStart!);
      }
      setVisible(prev => prev.size === next.size && [...next].every(id => prev.has(id)) ? prev : next);
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure);
    }
    const resize = new ResizeObserver(schedule);
    resize.observe(viewport);
    function observeContent() {
      if (viewport?.firstElementChild) resize.observe(viewport.firstElementChild);
    }
    observeContent();
    const mutations = new MutationObserver(records => {
      dirty = true;
      if (records.some(record => record.target === viewport)) {
        resize.disconnect();
        resize.observe(viewport);
        observeContent();
      }
      schedule();
    });
    mutations.observe(viewport, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-turn-start'] });
    viewport.addEventListener('scroll', schedule, { passive: true });
    measure();
    return () => {
      viewport.removeEventListener('scroll', schedule);
      resize.disconnect();
      mutations.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [viewport]);
  return visible;
}
