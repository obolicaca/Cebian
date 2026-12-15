import { SquarePen, Settings, FileText, Languages, ListChecks, LayoutGrid, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { defaultPrompt } from '@/lib/page-actions/ball-labels';

// 一张快捷卡片：标题用于显示，onClick 定义点击行为，disabled 用于执行中防重复点击。
interface Example {
  icon: LucideIcon;
  title: string;
  onClick: () => void;
  disabled?: boolean;
}

interface WelcomeScreenProps {
  /** 是否已配置可用模型。未配置时只展示引导去设置的 CTA。 */
  hasModel: boolean;
  /** 点击示例卡片时回调，参数为要填入输入框的完整 prompt。 */
  onPickExample: (prompt: string) => void;
  /** 点击「整理我的标签页」时回调，复用悬浮球后台标签页分组接口。 */
  onOrganizeTabs: () => void;
  /** 是否正在整理当前窗口标签页（执行中禁用按钮防重复触发）。 */
  organizingTabs?: boolean;
  /** 点击「前往设置」时回调。 */
  onOpenSettings: () => void;
}

/**
 * 新会话空状态：已配置模型时展示问候语 + 4 张快捷卡片（总结/翻译/提取填入输入框，
 * 整理标签页直接复用悬浮球后台分组接口）；未配置模型时展示引导去设置的 CTA。
 *
 * 布局：在外层 ScrollArea 中用 `m-auto` 垂直居中——内容矮时居中、内容高时
 * 可正常滚动且不裁切顶部（避免 flex `justify-center` 的溢出裁切问题）。
 */
export function WelcomeScreen({ hasModel, onPickExample, onOrganizeTabs, organizingTabs = false, onOpenSettings }: WelcomeScreenProps) {
  const examples: Example[] = [
    { icon: FileText, title: t('chat.session.exampleSummarizeTitle'), onClick: () => onPickExample(defaultPrompt('summary')) },
    { icon: Languages, title: t('chat.session.exampleTranslateTitle'), onClick: () => onPickExample(t('chat.session.exampleTranslatePrompt')) },
    { icon: ListChecks, title: t('chat.session.exampleExtractTitle'), onClick: () => onPickExample(defaultPrompt('extract')) },
    { icon: LayoutGrid, title: t('chat.session.exampleTabsTitle'), onClick: onOrganizeTabs, disabled: organizingTabs },
  ];

  return (
    <div className="m-auto flex w-full max-w-105 flex-col items-center gap-3 px-2 pt-24 pb-12 text-center">
      <div className="grid size-10 place-items-center rounded-xl bg-primary/10">
        <SquarePen className="size-5 text-primary" />
      </div>

      {!hasModel ? (
        <div className="flex flex-col items-center gap-3">
          <p className="text-sm text-muted-foreground">{t('chat.composer.needModel')}</p>
          <Button variant="outline" size="sm" onClick={onOpenSettings}>
            <Settings className="size-3.5" />
            {t('chat.composer.goToSettings')}
          </Button>
        </div>
      ) : (
        <>
          <p className="text-base font-medium text-foreground">{t('chat.session.welcomeReady')}</p>

          <div className="mt-2 grid w-full grid-cols-1 gap-2.5 min-[340px]:grid-cols-2">
            {examples.map(({ icon: Icon, title, onClick, disabled }) => (
              <button
                key={title}
                type="button"
                disabled={disabled}
                aria-busy={disabled || undefined}
                onClick={onClick}
                className="group flex items-center gap-2.5 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-left transition-colors hover:border-primary/30 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
              >
                <Icon className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
                <span className="min-w-0 truncate text-[0.8rem] font-medium text-foreground">{title}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
