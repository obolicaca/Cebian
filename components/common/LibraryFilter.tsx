import type { ComponentProps } from 'react';
import { TaskSelect } from '@/components/tasks/TaskSelect';

export function LibraryFilter(props: ComponentProps<'select'>) {
  return <TaskSelect {...props} className="library-filter-trigger" />;
}
