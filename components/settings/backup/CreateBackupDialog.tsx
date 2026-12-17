import { useEffect, useMemo, useState } from 'react';
import { Info, TriangleAlert } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { RadioGroup } from '@/components/ui/radio-group';
import { BackupRadioOption } from '@/components/settings/backup/BackupRadioOption';
import { db } from '@/lib/persistence/db';
import { taskDb } from '@/lib/persistence/task-db';
import { countLibraryFavorites } from '@/lib/library/favorites';
import { cn } from '@/lib/utils';
import { t } from '@/lib/i18n';
import type { BackupCategory, BackupOptions } from '@/lib/backup/types';

type Mode = 'full' | 'partial';

interface LocalBackupOverview {
  sessions?: number;
  favorites?: number;
  tasks?: number;
  taskRuns?: number;
}

/** 备份名 / 文件名里禁止的字符：文件系统 / URL 危险字符与控制符。中文 / 空格 /
 *  `-` / `_` / `.` 等均放行。输入层与文件名生成层（backupFileName）共用同一黑名单。 */
export const FORBIDDEN_NAME_CHARS = /[/\\:*?"<>|\x00-\x1f]/;
/** 备份名长度上限（字符数）。 */
export const MAX_BACKUP_NAME_LENGTH = 60;

/** 默认备份名：`<本地化前缀> YYYY-MM-DD HH-mm`。时分用 `-` 而非 `:`，避开文件名
 *  非法字符，让显示名与最终文件名一致。净化为空时 backupFileName 也回退到此。 */
export function defaultBackupName(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
  return t('settings.backup.create.defaultName', [ts]);
}

interface CreateBackupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 用户确认后回调，收到组装好的备份选项。 */
  onConfirm: (options: BackupOptions) => void;
}

/**
 * 创建备份弹窗。收集名称 / 描述 / 模式 / 分类勾选 / 工作区、任务日志与 OAuth 子选项 / 加密口令，
 * 产出 BackupOptions 交给调用方（本地下载或 WebDAV 上传共用）。
 */
export function CreateBackupDialog({ open, onOpenChange, onConfirm }: CreateBackupDialogProps) {
  const [name, setName] = useState(defaultBackupName);
  const [description, setDescription] = useState('');
  const [mode, setMode] = useState<Mode>('full');
  const [sessions, setSessions] = useState(true);
  const [includeWorkspaces, setIncludeWorkspaces] = useState(true);
  const [settings, setSettings] = useState(true);
  const [skillsPrompts, setSkillsPrompts] = useState(true);
  const [memories, setMemories] = useState(true);
  const [library, setLibrary] = useState(true);
  const [tasks, setTasks] = useState(true);
  const [includeTaskRuns, setIncludeTaskRuns] = useState(false);
  const [credentials, setCredentials] = useState(false);
  const [includeOAuthTokens, setIncludeOAuthTokens] = useState(true);
  const [encrypt, setEncrypt] = useState(false);
  const [password, setPassword] = useState('');
  const [overview, setOverview] = useState<LocalBackupOverview>({});

  // 每次打开时重置表单：刷新默认名、清空口令。
  useEffect(() => {
    if (!open) return;
    setName(defaultBackupName());
    setDescription('');
    setMode('full');
    setSessions(true);
    setIncludeWorkspaces(true);
    setSettings(true);
    setSkillsPrompts(true);
    setMemories(true);
    setLibrary(true);
    setTasks(true);
    setIncludeTaskRuns(false);
    setCredentials(false);
    setIncludeOAuthTokens(true);
    setEncrypt(false);
    setPassword('');
    setOverview({});
  }, [open]);

  // 仅在切换到自定义（部分）备份视图时按需轻查 IndexedDB 行数，不反序列化消息快照。
  useEffect(() => {
    if (!open || mode !== 'partial') return;
    let cancelled = false;
    void Promise.allSettled([
      db.sessions.count(),
      countLibraryFavorites(),
      taskDb.tasks.count(),
      taskDb.runs.count(),
    ]).then(([s, f, tk, tr]) => {
      if (cancelled) return;
      setOverview({
        sessions: s.status === 'fulfilled' ? s.value : undefined,
        favorites: f.status === 'fulfilled' ? f.value : undefined,
        tasks: tk.status === 'fulfilled' ? tk.value : undefined,
        taskRuns: tr.status === 'fulfilled' ? tr.value : undefined,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [open, mode]);

  // 完整备份 = 核心资产 + 习惯设置 + 工作区产出（去孤儿/去归档）+ 任务规则（不含冗余历史执行记录）+ 密钥；
  // 部分备份 = 用户自定义勾选。
  const effective = useMemo(() => {
    if (mode === 'full') {
      return {
        sessions: true,
        includeWorkspaces: true,
        settings: true,
        skillsPrompts: true,
        memories: true,
        library: true,
        tasks: true,
        includeTaskRuns: false,
        credentials: true,
        includeOAuthTokens: true,
      };
    }
    return {
      sessions,
      includeWorkspaces,
      settings,
      skillsPrompts,
      memories,
      library,
      tasks,
      includeTaskRuns,
      credentials,
      includeOAuthTokens,
    };
  }, [
    mode,
    sessions,
    includeWorkspaces,
    settings,
    skillsPrompts,
    memories,
    library,
    tasks,
    includeTaskRuns,
    credentials,
    includeOAuthTokens,
  ]);

  const hasCredentials = effective.credentials;
  const anySelected =
    effective.sessions || effective.settings || effective.skillsPrompts || effective.memories || effective.library || effective.tasks || effective.credentials;

  // 名称非法：含禁用字符或超长。空名不算非法（confirm 会回退默认名）。“允许输入但
  // 标红”：不静默剔除字符，只提示并禁用确认，让用户自行修改。
  const nameInvalid = FORBIDDEN_NAME_CHARS.test(name) || name.length > MAX_BACKUP_NAME_LENGTH;

  const confirm = () => {
    const categories: BackupCategory[] = [];
    if (effective.sessions) categories.push('sessions');
    if (effective.settings) categories.push('settings');
    if (effective.skillsPrompts) categories.push('skillsPrompts');
    if (effective.memories) categories.push('memories');
    if (effective.library) categories.push('library');
    if (effective.tasks) categories.push('tasks');
    if (effective.credentials) categories.push('credentials');

    onConfirm({
      name: name.trim() || defaultBackupName(),
      description: description.trim(),
      categories,
      includeWorkspaces: (effective.sessions || effective.library) && effective.includeWorkspaces,
      includeTaskRuns: effective.tasks && effective.includeTaskRuns,
      includeOAuthTokens: effective.credentials && effective.includeOAuthTokens,
      password: encrypt && password ? password : undefined,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('settings.backup.create.title')}</DialogTitle>
        </DialogHeader>

        <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-1">
          {/* name + description */}
          <div className="space-y-1.5">
            <Label htmlFor="backup-name" className="text-sm">{t('settings.backup.create.nameLabel')}</Label>
            <Input
              id="backup-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={nameInvalid}
              className="h-8 text-sm"
            />
            {nameInvalid && (
              <p className="text-xs text-destructive">
                {t('settings.backup.create.nameInvalid', [String(MAX_BACKUP_NAME_LENGTH)])}
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="backup-desc" className="text-sm">{t('settings.backup.create.descriptionLabel')}</Label>
            <Textarea
              id="backup-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('settings.backup.create.descriptionPlaceholder')}
              rows={2}
              className="text-sm resize-none"
            />
          </div>

          {/* mode */}
          <div className="space-y-2">
            <Label className="text-sm">{t('settings.backup.create.mode')}</Label>
            <RadioGroup
              value={mode}
              onValueChange={(v) => setMode(v as Mode)}
              aria-label={t('settings.backup.create.mode')}
              className="gap-2"
            >
              <BackupRadioOption
                value="full"
                active={mode === 'full'}
                title={t('settings.backup.create.modeFull')}
                hint={t('settings.backup.create.modeFullHint')}
              />
              <BackupRadioOption
                value="partial"
                active={mode === 'partial'}
                title={t('settings.backup.create.modePartial')}
                hint={t('settings.backup.create.modePartialHint')}
              />
            </RadioGroup>

            {mode === 'full' ? (
              <p className="px-1 text-xs leading-relaxed text-muted-foreground">
                {t('settings.backup.create.modeFullAutoClean')}
              </p>
            ) : (
              <div className="space-y-2.5 rounded-[8px] border border-border/80 bg-muted/35 p-3">
                <CategoryRow
                  checked={sessions}
                  onChange={setSessions}
                  label={t('settings.backup.create.catSessions')}
                  meta={overview.sessions !== undefined ? t('settings.backup.restore.summarySessions', overview.sessions) : undefined}
                  hint={t('settings.backup.create.catSessionsHint')}
                />
                <CategoryRow
                  checked={library}
                  onChange={setLibrary}
                  label={t('settings.backup.catLibrary')}
                  meta={overview.favorites !== undefined ? t('settings.backup.restore.summaryFavorites', overview.favorites) : undefined}
                  hint={t('settings.backup.create.catLibraryHint')}
                />
                <CategoryRow
                  checked={(sessions || library) && includeWorkspaces}
                  onChange={setIncludeWorkspaces}
                  disabled={!sessions && !library}
                  indented
                  label={t('settings.backup.create.catWorkspaces')}
                  hint={t('settings.backup.create.catWorkspacesHint')}
                />
                <CategoryRow
                  checked={settings}
                  onChange={setSettings}
                  label={t('settings.backup.create.catSettings')}
                  hint={t('settings.backup.create.catSettingsHint')}
                />
                <CategoryRow
                  checked={skillsPrompts}
                  onChange={setSkillsPrompts}
                  label={t('settings.backup.create.catSkillsPrompts')}
                  hint={t('settings.backup.create.catSkillsPromptsHint')}
                />
                <CategoryRow
                  checked={memories}
                  onChange={setMemories}
                  label={t('settings.backup.create.catMemories')}
                  hint={t('settings.backup.create.catMemoriesHint')}
                />
                <CategoryRow
                  checked={tasks}
                  onChange={setTasks}
                  label={t('settings.backup.catTasks')}
                  meta={
                    overview.tasks !== undefined && overview.taskRuns !== undefined
                      ? `${t('settings.backup.restore.summaryTasks', overview.tasks)} · ${t('settings.backup.restore.summaryRuns', overview.taskRuns)}`
                      : undefined
                  }
                  hint={t('settings.backup.create.catTasksHint')}
                />
                <CategoryRow
                  checked={tasks && includeTaskRuns}
                  onChange={setIncludeTaskRuns}
                  disabled={!tasks}
                  indented
                  label={t('settings.backup.create.catTaskRuns')}
                  hint={t('settings.backup.create.catTaskRunsHint')}
                />
                <CategoryRow
                  checked={credentials}
                  onChange={setCredentials}
                  label={t('settings.backup.create.catCredentials')}
                  hint={t('settings.backup.create.catCredentialsHint')}
                />
                <CategoryRow
                  checked={credentials && includeOAuthTokens}
                  onChange={setIncludeOAuthTokens}
                  disabled={!credentials}
                  indented
                  label={t('settings.backup.create.catOAuthTokens')}
                  hint={t('settings.backup.create.catOAuthTokensHint')}
                />
                {!anySelected && (
                  <p className="text-xs text-destructive">{t('settings.backup.create.atLeastOne')}</p>
                )}
              </div>
            )}
          </div>

          {/* encryption */}
          <div className="space-y-2 rounded-[8px] border border-border p-3">
            <div className="flex items-center justify-between">
              <Label htmlFor="backup-encrypt" className="text-sm">{t('settings.backup.create.encrypt')}</Label>
              <Switch id="backup-encrypt" checked={encrypt} onCheckedChange={setEncrypt} />
            </div>
            {encrypt && (
              <div className="space-y-1">
                <PasswordInput
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t('settings.backup.create.passwordPlaceholder')}
                  className="h-8 text-sm"
                />
                <p className="text-xs text-muted-foreground">{t('settings.backup.create.passwordHint')}</p>
              </div>
            )}
          </div>

          {/* banner */}
          <div className="flex gap-2 rounded-[8px] border border-border/70 bg-accent/35 dark:bg-accent/55 p-2.5 text-xs text-muted-foreground">
            <Info className="size-4 shrink-0 mt-px" />
            <span>{t('settings.backup.create.bannerInfo')}</span>
          </div>
          {hasCredentials && (
            <div className="flex gap-2 rounded-[8px] border border-warning/30 bg-warning/10 p-2.5 text-xs text-warning">
              <TriangleAlert className="size-4 shrink-0 mt-px" />
              <span>{t('settings.backup.create.bannerWarning')}</span>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button onClick={confirm} disabled={!anySelected || nameInvalid || (encrypt && !password)}>
            {t('common.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface CategoryRowProps {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  meta?: string;
  hint?: string;
  disabled?: boolean;
  indented?: boolean;
}

function CategoryRow({ checked, onChange, label, meta, hint, disabled, indented }: CategoryRowProps) {
  return (
    <label className={cn('flex items-start gap-2 text-sm', indented && 'pl-5', disabled && 'opacity-50')}>
      <Checkbox
        checked={checked}
        onCheckedChange={(v) => onChange(v === true)}
        disabled={disabled}
        className="mt-0.5"
      />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="flex flex-wrap items-baseline gap-x-1.5">
          <span>{label}</span>
          {meta && <span className="text-xs text-muted-foreground">{meta}</span>}
        </span>
        {hint && <span className="block text-xs leading-relaxed text-muted-foreground">{hint}</span>}
      </span>
    </label>
  );
}
