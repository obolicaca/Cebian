import { useEffect, useMemo, useState } from 'react';
import { Info, Lock } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { PasswordInput } from '@/components/ui/password-input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup } from '@/components/ui/radio-group';
import { BackupRadioOption } from '@/components/settings/backup/BackupRadioOption';
import { getUiLanguage, t } from '@/lib/i18n';
import type { BackupCategory, BackupManifest, RestoreStrategy } from '@/lib/backup/types';

interface RestorePreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 已读取并校验的 manifest（恢复前预览，不需要口令）。 */
  manifest: BackupManifest | null;
  /** 用户确认后回调：要恢复的分类、策略、口令（加密包才有）。 */
  onConfirm: (args: { categories: BackupCategory[]; strategy: RestoreStrategy; password?: string }) => void;
  /** 恢复进行中：禁用确认按钮，防止重复提交（含破坏性 replace）。 */
  submitting?: boolean;
}

/** manifest 里实际包含的分类（included=true）。预览只让用户在这些里挑。 */
function includedCategories(manifest: BackupManifest): BackupCategory[] {
  const c = manifest.categories;
  const out: BackupCategory[] = [];
  if (c.sessions.included) out.push('sessions');
  if (c.settings.included) out.push('settings');
  if (c.skillsPrompts.included) out.push('skillsPrompts');
  if (c.memories.included) out.push('memories');
  if (c.library?.included) out.push('library');
  if (c.tasks?.included) out.push('tasks');
  if (c.credentials.included) out.push('credentials');
  return out;
}

const CATEGORY_LABEL: Record<BackupCategory, () => string> = {
  sessions: () => t('settings.backup.restore.catSessions'),
  settings: () => t('settings.backup.restore.catSettings'),
  skillsPrompts: () => t('settings.backup.restore.catSkillsPrompts'),
  memories: () => t('settings.backup.restore.catMemories'),
  library: () => t('settings.backup.catLibrary'),
  tasks: () => t('settings.backup.catTasks'),
  credentials: () => t('settings.backup.restore.catCredentials'),
};

/** 生成每个备份分类的简洁可读统计摘要（向后兼容旧版缺省计数的 manifest）。 */
function categorySummary(manifest: BackupManifest, cat: BackupCategory): string | undefined {
  const c = manifest.categories;
  switch (cat) {
    case 'sessions': {
      const parts: string[] = [];
      if (c.sessions.count !== undefined) {
        parts.push(t('settings.backup.restore.summarySessions', c.sessions.count));
      }
      if (c.sessions.workspaces) {
        const wsCount = manifest.vfs?.workspaces?.fileCount ?? c.library?.workspaceFileCount;
        if (wsCount !== undefined) {
          parts.push(t('settings.backup.restore.summaryWorkspaces', wsCount));
        }
      }
      return parts.length ? parts.join(' · ') : undefined;
    }
    case 'settings':
      return c.settings.hasBrowserMcp
        ? t('settings.backup.restore.summarySettingsWithBrowserMcp')
        : t('settings.backup.restore.summarySettingsBasic');
    case 'skillsPrompts': {
      const parts: string[] = [];
      if (c.skillsPrompts.fileCount !== undefined) {
        parts.push(t('settings.backup.restore.summaryFiles', c.skillsPrompts.fileCount));
      }
      if (c.skillsPrompts.omittedDefaultSkills?.length) {
        parts.push(t('settings.backup.restore.summaryDefaultSkillsKept'));
      }
      return parts.length ? parts.join(' · ') : undefined;
    }
    case 'memories':
      return c.memories.fileCount !== undefined
        ? t('settings.backup.restore.summaryFiles', c.memories.fileCount)
        : undefined;
    case 'library': {
      const lib = c.library;
      if (!lib) return undefined;
      const parts: string[] = [];
      if (lib.count !== undefined) parts.push(t('settings.backup.restore.summaryFavorites', lib.count));
      if (lib.fileCount !== undefined) parts.push(t('settings.backup.restore.summaryUploads', lib.fileCount));
      if (lib.workspaceFileCount !== undefined && !c.sessions.workspaces) {
        parts.push(t('settings.backup.restore.summaryWorkspaces', lib.workspaceFileCount));
      }
      return parts.length ? parts.join(' · ') : undefined;
    }
    case 'tasks': {
      const tasks = c.tasks;
      if (!tasks || tasks.taskCount === undefined) return undefined;
      const taskLabel = t('settings.backup.restore.summaryTasks', tasks.taskCount);
      if (tasks.includesRuns === false) {
        return `${taskLabel} · ${t('settings.backup.restore.summaryTasksRulesOnly')}`;
      }
      return `${taskLabel} · ${t('settings.backup.restore.summaryRuns', tasks.runCount ?? 0)}`;
    }
    case 'credentials': {
      const cred = c.credentials;
      const hasDetailed =
        cred.apiKeyCount !== undefined ||
        cred.oauthCount !== undefined ||
        cred.customHeaderCount !== undefined ||
        cred.mcpSecretCount !== undefined ||
        cred.hasWebdav !== undefined;
      if (!hasDetailed) return t('settings.backup.restore.summaryCredLegacy');
      const parts: string[] = [];
      if (cred.apiKeyCount) parts.push(t('settings.backup.restore.summaryCredApiKeys', cred.apiKeyCount));
      if (cred.oauthCount) parts.push(t('settings.backup.restore.summaryCredOAuth', [cred.oauthCount]));
      if (cred.customHeaderCount) parts.push(t('settings.backup.restore.summaryCredHeaders', cred.customHeaderCount));
      if (cred.mcpSecretCount) parts.push(t('settings.backup.restore.summaryCredMcp', [cred.mcpSecretCount]));
      if (cred.hasWebdav) parts.push(t('settings.backup.restore.summaryCredWebdav'));
      if (cred.includesOAuth === false) parts.push(t('settings.backup.restore.summaryCredOAuthExcluded'));
      return parts.length ? parts.join(' · ') : t('settings.backup.restore.summaryCredEmpty');
    }
  }
}

/**
 * 恢复预览弹窗。展示备份来源与各分类统计，让用户挑要恢复的分类 + 合并/替换策略，
 * 加密包额外要口令。强确认（替换 / 含密钥）在调用方的 onConfirm 里处理。
 */
export function RestorePreviewDialog({ open, onOpenChange, manifest, onConfirm, submitting }: RestorePreviewDialogProps) {
  const available = useMemo(() => (manifest ? includedCategories(manifest) : []), [manifest]);
  const [selected, setSelected] = useState<Set<BackupCategory>>(new Set());
  const [strategy, setStrategy] = useState<RestoreStrategy>('merge');
  const [password, setPassword] = useState('');

  // 每次打开（或换包）时重置：默认勾选全部可恢复分类、合并策略、清空口令。
  // 关闭时清空口令，避免明文口令滞留在 React state。
  useEffect(() => {
    if (!open || !manifest) {
      setPassword('');
      return;
    }
    setSelected(new Set(available));
    setStrategy('merge');
    setPassword('');
  }, [open, manifest, available]);

  if (!manifest) return null;

  const toggle = (cat: BackupCategory, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(cat);
      else next.delete(cat);
      return next;
    });
  };

  const anySelected = selected.size > 0;
  const needsPassword = manifest.encrypted;
  const showCredentialsNotice = selected.has('credentials') || selected.has('settings');
  const createdTime = Number.isFinite(new Date(manifest.createdAt).getTime())
    ? new Date(manifest.createdAt).toLocaleString(getUiLanguage())
    : undefined;

  const confirm = () => {
    onConfirm({
      categories: [...selected],
      strategy,
      password: needsPassword && password ? password : undefined,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('settings.backup.restore.title')}</DialogTitle>
        </DialogHeader>

        <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-1">
          {/* source meta */}
          <div className="space-y-1 rounded-[8px] border border-border/80 bg-muted/35 px-3 py-2.5">
            {manifest.name && (
              <p className="truncate text-sm font-medium text-foreground">{manifest.name}</p>
            )}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span>{t('settings.backup.restore.source', [manifest.appVersion])}</span>
              {createdTime && <span>· {createdTime}</span>}
              {manifest.encrypted && (
                <span className="inline-flex items-center gap-1 rounded border border-border/70 bg-accent/40 px-1.5 py-0.5">
                  <Lock className="size-3" />
                  {t('settings.backup.restore.encrypted')}
                </span>
              )}
            </div>
            {manifest.description && (
              <p className="text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
                {manifest.description}
              </p>
            )}
          </div>

          {/* password (encrypted only) */}
          {needsPassword && (
            <div className="space-y-1.5">
              <Label htmlFor="restore-password" className="text-sm">{t('settings.backup.restore.passwordLabel')}</Label>
              <PasswordInput
                id="restore-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t('settings.backup.restore.passwordPlaceholder')}
                className="h-8 text-sm"
              />
            </div>
          )}

          {/* categories */}
          <div className="space-y-2">
            <Label className="text-sm">{t('settings.backup.restore.include')}</Label>
            <div className="space-y-2 rounded-[8px] border border-border/80 bg-muted/35 p-3">
              {available.map((cat) => {
                const detail = categorySummary(manifest, cat);
                return (
                  <label key={cat} className="flex items-start gap-2 text-sm">
                    <Checkbox
                      checked={selected.has(cat)}
                      onCheckedChange={(v) => toggle(cat, v === true)}
                      className="mt-0.5"
                    />
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block">{CATEGORY_LABEL[cat]()}</span>
                      {detail && (
                        <span className="block text-xs leading-relaxed text-muted-foreground">{detail}</span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>

          {/* strategy */}
          <div className="space-y-2">
            <Label className="text-sm">{t('settings.backup.restore.strategy')}</Label>
            <RadioGroup
              value={strategy}
              onValueChange={(v) => setStrategy(v as RestoreStrategy)}
              aria-label={t('settings.backup.restore.strategy')}
              className="gap-2"
            >
              <BackupRadioOption
                value="merge"
                active={strategy === 'merge'}
                title={t('settings.backup.restore.merge')}
                hint={t('settings.backup.restore.mergeHint')}
              />
              <BackupRadioOption
                value="replace"
                active={strategy === 'replace'}
                title={t('settings.backup.restore.replace')}
                hint={t('settings.backup.restore.replaceHint')}
              />
            </RadioGroup>
          </div>

          {showCredentialsNotice && (
            <div className="flex gap-2 rounded-[8px] border border-border/70 bg-accent/35 dark:bg-accent/55 p-2.5 text-xs text-muted-foreground">
              <Info className="size-4 shrink-0 mt-px" />
              <span>{t('settings.backup.restore.credentialsNotice')}</span>
            </div>
          )}

          {!anySelected && (
            <p className="text-xs text-destructive">{t('settings.backup.restore.nothingSelected')}</p>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button
            variant={strategy === 'replace' ? 'destructive' : 'default'}
            onClick={confirm}
            disabled={!anySelected || (needsPassword && !password) || submitting}
          >
            {t('settings.backup.restore.apply')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
