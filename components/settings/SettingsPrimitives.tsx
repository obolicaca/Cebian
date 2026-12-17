import type { HTMLAttributes, ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/** 单选项：`lang` 只在选项文字与界面语言不同（如语言自称）时给出。 */
interface RadioOption<T extends string> {
  value: T;
  getLabel: () => string;
  lang?: string;
}

/**
 * 设置页主滚动画布：外层声明 @container，内层滚动区响应容器宽度切换内边距与行宽。
 */
function SettingsPage({
  children,
  className,
  innerClassName,
}: {
  children: ReactNode;
  className?: string;
  innerClassName?: string;
}) {
  return (
    <div className={cn('@container flex min-h-0 flex-1 flex-col', className)}>
      <div className="flex-1 overflow-y-auto p-5 @min-[36rem]:p-6">
        <div className={cn('mx-auto max-w-3xl space-y-5', innerClassName)}>{children}</div>
      </div>
    </div>
  );
}

/**
 * 子编辑页布局骨架：上方可滚动表单区 + 底部固定操作栏，确保保存/取消按钮始终触手可及。
 */
function SettingsEditorShell({
  header,
  children,
  footer,
  className,
}: {
  header: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('@container flex min-h-0 flex-1 flex-col', className)}>
      <div className="flex-1 overflow-y-auto p-5 @min-[36rem]:p-6">
        <div className="mx-auto max-w-3xl space-y-5">
          {header}
          {children}
        </div>
      </div>
      {footer && (
        <div className="shrink-0 border-t border-border px-5 py-3 @min-[36rem]:px-6">
          <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2">
            {footer}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 设置页/子编辑页顶部标题栏：统一字号字重、可选返回按钮、简短副标题与右侧主操作区。
 */
function SettingsHeader({
  title,
  description,
  onBack,
  backLabel,
  backDisabled,
  action,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  backDisabled?: boolean;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-wrap items-center justify-between gap-3', className)}>
      <div className="flex min-w-0 items-center gap-2">
        {onBack && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={backDisabled}
            onClick={onBack}
            aria-label={backLabel ?? t('common.back')}
            className="shrink-0"
          >
            <ArrowLeft className="size-4" />
          </Button>
        )}
        <div className="min-w-0 space-y-0.5">
          <h2 className="min-w-0 text-base font-semibold tracking-tight">{title}</h2>
          {description && (
            <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
          )}
        </div>
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}

/**
 * 分组容器：上方为克制的灰阶分组标题（可选右侧附加动作与说明），下方承载一张或多张 SettingsCard。
 */
function SettingsGroup({
  title,
  description,
  htmlFor,
  labelId,
  action,
  id,
  className,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  labelId?: string;
  action?: ReactNode;
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className={cn('space-y-1.5', className)}>
      {(title || description || action) && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="min-w-0 space-y-0.5">
            {title &&
              (htmlFor || labelId ? (
                <Label htmlFor={htmlFor} id={labelId} className="text-xs font-medium text-muted-foreground">
                  {title}
                </Label>
              ) : (
                <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
              ))}
            {description && (
              <p className="text-xs leading-relaxed text-muted-foreground/85">{description}</p>
            )}
          </div>
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/**
 * macOS 分组卡片：10px 小圆角、1px 细线边框、内置行间分隔线。
 */
function SettingsCard({
  divided = true,
  padded = false,
  className,
  children,
  ...rest
}: {
  divided?: boolean;
  padded?: boolean;
  children: ReactNode;
} & HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'rounded-[10px] border border-border bg-card',
        divided && 'divide-y divide-border/70',
        padded && 'p-3.5',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

/**
 * 卡片内的标准设置行：统一 p-3.5 内边距、标题/说明层级与控件对齐。
 * - `row`：左右排列（适合开关、短选择器）
 * - `responsive`：窄容器上下堆叠，宽容器左右排列（适合药丸单选组、滑杆）
 * - `stack`：始终纵向排布（适合多行编辑区或嵌套子内容）
 */
function SettingsRow({
  title,
  description,
  htmlFor,
  labelId,
  descriptionId,
  control,
  layout = 'row',
  className,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  labelId?: string;
  descriptionId?: string;
  control?: ReactNode;
  layout?: 'row' | 'responsive' | 'stack';
  className?: string;
  children?: ReactNode;
}) {
  const titleNode = title ? (
    htmlFor || labelId ? (
      <Label htmlFor={htmlFor} id={labelId} className="text-sm font-medium leading-snug">
        {title}
      </Label>
    ) : (
      <div className="text-sm font-medium leading-snug text-foreground">{title}</div>
    )
  ) : null;

  const descNode = description ? (
    <p id={descriptionId} className="text-xs leading-relaxed text-muted-foreground">
      {description}
    </p>
  ) : null;

  if (layout === 'stack') {
    return (
      <div className={cn('space-y-2.5 p-3.5', className)}>
        {(titleNode || descNode || control) && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-0.5">
              {titleNode}
              {descNode}
            </div>
            {control && <div className="shrink-0">{control}</div>}
          </div>
        )}
        {children}
      </div>
    );
  }

  return (
    <div className={cn('space-y-2.5 p-3.5', className)}>
      <div
        className={cn(
          layout === 'responsive'
            ? 'flex flex-col gap-2.5 @min-[30rem]:flex-row @min-[30rem]:items-center @min-[30rem]:justify-between @min-[30rem]:gap-5'
            : 'flex items-center justify-between gap-4',
        )}
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          {titleNode}
          {descNode}
        </div>
        {control && <div className="shrink-0">{control}</div>}
      </div>
      {children}
    </div>
  );
}

/**
 * 紧凑药丸单选组：统一圆角 6px，选中态使用主强调色与反色文字，保留完整 ARIA radiogroup 与 lang 属性。
 */
function SettingsChipRadioGroup<T extends string>({
  value,
  options,
  onChange,
  labelId,
  ariaLabel,
  describedBy,
  disabled,
  className,
}: {
  value: T;
  options: RadioOption<T>[];
  onChange: (value: T) => void;
  labelId?: string;
  ariaLabel?: string;
  describedBy?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <RadioGroupPrimitive.Root
      value={value}
      onValueChange={(next) => onChange(next as T)}
      aria-labelledby={labelId}
      aria-label={ariaLabel}
      aria-describedby={describedBy}
      disabled={disabled}
      className={cn('flex flex-wrap gap-1.5', className)}
    >
      {options.map((option) => (
        <RadioGroupPrimitive.Item
          key={option.value}
          value={option.value}
          lang={option.lang}
          className={cn(
            'inline-flex h-7 items-center justify-center rounded-[6px] border border-border bg-muted/60 px-2.5 text-xs font-normal text-foreground/85 transition-colors outline-none',
            'hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
            'data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:font-medium data-[state=checked]:text-primary-foreground',
            'disabled:pointer-events-none disabled:opacity-50',
          )}
        >
          {option.getLabel()}
        </RadioGroupPrimitive.Item>
      ))}
    </RadioGroupPrimitive.Root>
  );
}

/**
 * 滑杆与统计数值徽章：等宽数字（tabular-nums）、精致 5px 边框胶囊。
 */
function SettingsValueBadge({
  children,
  className,
  ariaHidden = true,
}: {
  children: ReactNode;
  className?: string;
  ariaHidden?: boolean;
}) {
  return (
    <span
      className={cn(
        'min-w-[3.1rem] rounded-[5px] border border-border bg-muted px-1.5 py-0.5 text-center text-xs font-medium tabular-nums text-foreground',
        className,
      )}
      aria-hidden={ariaHidden || undefined}
    >
      {children}
    </span>
  );
}

// ─── 公开 API ───

export {
  SettingsCard,
  SettingsChipRadioGroup,
  SettingsEditorShell,
  SettingsGroup,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsValueBadge,
};
export type { RadioOption };
