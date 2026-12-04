import { useLayoutEffect, useRef, useState, type Ref } from 'react';
import { ChatInput } from '@/components/chat/ChatInput';
import type { ModelIdentity } from '@/lib/persistence/storage';
import type { TaskContent } from '@/lib/tasks/types';

interface Props {
  value: TaskContent;
  onChange?: (content: TaskContent) => void;
  readDraft?: Ref<() => Promise<TaskContent>>;
  model: ModelIdentity | null;
}

export function TaskComposer({ value, onChange, readDraft, model }: Props) {
  const lastValue = useRef(value);
  const [generation, setGeneration] = useState(0);
  if (lastValue.current !== value) {
    lastValue.current = value;
    setGeneration(generation + 1);
  }
  const composer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = composer.current;
    const body = box?.closest('.task-editor-body');
    if (!box || !body) return;
    // 聊天选择器优先向上展开，滚动或窄屏空间不足时使用空间较大的一侧。
    const measure = () => {
      const bounds = box.getBoundingClientRect();
      const viewport = body.getBoundingClientRect();
      const above = bounds.top - viewport.top - 8;
      const below = viewport.bottom - bounds.bottom - 8;
      const upwards = above >= 252 || above >= below;
      box.dataset.pickerSide = upwards ? 'above' : 'below';
      box.style.setProperty('--task-picker-space', Math.max(0, upwards ? above : below) + 'px');
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(body);
    body.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => { observer.disconnect(); body.removeEventListener('scroll', measure); };
  }, []);
  return <div className="task-editor-composer" ref={composer}><ChatInput key={generation} model={model} taskDraft={value} readDraft={readDraft}
    onDraftChange={onChange && (content => { lastValue.current = content; onChange(content); })}
    onOpenSettings={section => void chrome.tabs.create({ url: chrome.runtime.getURL('settings.html') + '#/' + section })} /></div>;
}
