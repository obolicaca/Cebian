import { useLayoutEffect, useRef, useState } from 'react';

// 按字素分割，避免切断组合字符和 emoji。奇数个字素时给后缀多留一位。
export function shortenFileName(name: string, fits: (candidate: string) => boolean): string {
  if (fits(name)) return name;
  const parts = Array.from(new Intl.Segmenter().segment(name), part => part.segment);
  const extLength = /\.[a-z0-9]{1,12}$/i.exec(name)?.[0].length ?? 0;
  let low = 0;
  let high = parts.length;
  let result = '…';
  while (low + 1 < high) {
    const count = Math.floor((low + high) / 2);
    const tail = Math.max(Math.ceil(count / 2), Math.min(extLength, count - 1));
    const candidate = parts.slice(0, count - tail).join('') + '…' + parts.slice(-tail).join('');
    if (fits(candidate)) {
      result = candidate;
      low = count;
    } else {
      high = count;
    }
  }
  return result;
}

export function FileLinkLabel({ name, className }: { name: string; className: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const full = useRef<HTMLSpanElement>(null);
  const [label, setLabel] = useState(name);
  useLayoutEffect(() => {
    const element = ref.current!;
    const natural = full.current!;
    const update = () => {
      const width = element.getBoundingClientRect().width;
      if (!width) return;
      if (natural.getBoundingClientRect().width <= width) {
        setLabel(name);
        return;
      }
      const measure = document.createElement('span');
      measure.style.cssText = 'position:absolute;visibility:hidden;width:max-content';
      element.append(measure);
      const next = shortenFileName(name, candidate => {
        measure.textContent = candidate;
        return measure.getBoundingClientRect().width <= width;
      });
      measure.remove();
      setLabel(next);
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    observer.observe(natural);
    return () => observer.disconnect();
  }, [name]);

  // 让原文决定自然宽度，实际显示的文字单独裁切。两者都随字体和侧栏宽度变化。
  return (
    <span className="grid min-w-0 grid-cols-[minmax(0,1fr)] overflow-x-clip whitespace-nowrap text-[0.92em]">
      <span ref={full} aria-hidden="true" data-copy-ignore data-name={name}
        className="invisible col-start-1 row-start-1 h-0 w-max before:content-[attr(data-name)]" />
      <span ref={ref} className={`col-start-1 row-start-1 ${className}`}>{label}</span>
    </span>
  );
}
