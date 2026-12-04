import { useRef, useState, type Ref } from 'react';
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
  return <ChatInput key={generation} model={model} taskDraft={value} readDraft={readDraft}
    onDraftChange={onChange && (content => { lastValue.current = content; onChange(content); })}
    onOpenSettings={section => void chrome.tabs.create({ url: chrome.runtime.getURL('settings.html') + '#/' + section })} />;
}
