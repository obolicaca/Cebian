import type { ComponentProps } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import './task-select.css';

/** A native select with the same trailing chevron as the task record filters. */
export function TaskSelect({
  className,
  wrapperClassName,
  ...props
}: ComponentProps<'select'> & { wrapperClassName?: string }) {
  if (props.multiple || (props.size ?? 0) > 1) return <select {...props} className={className} />;
  return (
    <span className={cn('task-select', wrapperClassName)}>
      <select {...props} className={cn('task-select-control', className)} />
      <ChevronDown aria-hidden className="task-select-chevron" />
    </span>
  );
}
