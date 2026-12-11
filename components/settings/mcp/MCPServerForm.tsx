import { useId } from 'react';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import type { MCPAuthConfig, MCPServerConfig, MCPTransportConfig } from '@/lib/persistence/storage';
import { HeadersEditor, headerRowsToRecord, recordToHeaderRows, type HeaderRow } from '@/components/settings/HeadersEditor';
import { t } from '@/lib/i18n';

// ─── Form state ───

type TransportType = MCPTransportConfig['type'];
type AuthType = MCPAuthConfig['type'];

export interface MCPFormValues {
  name: string;
  transportType: TransportType;
  url: string;
  authType: AuthType;
  bearerToken: string;
  /** 请求头行（可能有临时空 key/value）；提交时由 headerRowsToRecord 聚合成存储用的
   *  Record（大小写不敏感、后写覆盖、丢弃空 key 行） */
  headers: HeaderRow[];
}

const makeEmpty = (): MCPFormValues => ({
  name: '',
  transportType: 'streamable-http',
  url: '',
  authType: 'none',
  bearerToken: '',
  headers: [],
});

/** 将表单字段整理为配置输入，最终校验由后台完成。 */
export function formToInput(values: MCPFormValues): {
  name: string;
  transport: MCPTransportConfig;
  auth: MCPAuthConfig;
} {
  const auth: MCPAuthConfig = values.authType === 'bearer'
    ? { type: 'bearer', token: values.bearerToken.trim() }
    : { type: 'none' };

  const transport: MCPTransportConfig = {
    type: values.transportType,
    url: values.url.trim(),
    // 始终显式带上 headers（空时为 undefined）：编辑已存在 server 时清空全部 header 才能
    // 经 updateMCPServer 的浅合并真正清除，否则省略该字段会保留旧值
    headers: headerRowsToRecord(values.headers),
  };
  return { name: values.name.trim(), transport, auth };
}

// ─── Shared form body ───

interface FormBodyProps {
  values: MCPFormValues;
  onChange: (patch: Partial<MCPFormValues>) => void;
  onSubmit: () => void;
  onCancel: () => void;
  submitLabel: string;
  hint?: string;
  submitDisabled: boolean;
  busy?: boolean;
}

export function MCPFormBody({
  values,
  onChange,
  onSubmit,
  onCancel,
  submitLabel,
  hint,
  submitDisabled,
  busy,
}: FormBodyProps) {
  const id = useId();
  const disabled = busy || submitDisabled;
  const onEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing && !disabled) {
      e.preventDefault();
      onSubmit();
    }
  };
  return (
    <fieldset className="min-w-0 space-y-3" disabled={busy}>
      <div className="space-y-2">
        <Label htmlFor={`${id}-name`} className="text-xs">{t('settings.mcp.form.name')}</Label>
        <Input
          id={`${id}-name`}
          value={values.name}
          onInput={(e) => onChange({ name: e.currentTarget.value })}
          onKeyDown={onEnter}
          placeholder={t('settings.mcp.form.namePlaceholder')}
          className="h-8 text-sm"
        />
      </div>

      <div className="space-y-2">
        <Label className="text-xs">{t('settings.mcp.form.transport')}</Label>
        <div className="flex gap-1">
          {(['streamable-http', 'sse'] as const).map((tt) => {
            const active = values.transportType === tt;
            return (
              <Button
                key={tt}
                type="button"
                aria-pressed={active}
                variant={active ? 'default' : 'outline'}
                size="sm"
                className={active ? 'border border-transparent' : undefined}
                onClick={() => onChange({ transportType: tt })}
              >
                {tt}
              </Button>
            );
          })}
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor={`${id}-url`} className="text-xs">{t('settings.mcp.form.url')}</Label>
        <Input
          id={`${id}-url`}
          value={values.url}
          onInput={(e) => onChange({ url: e.currentTarget.value })}
          onKeyDown={onEnter}
          placeholder={t('settings.mcp.form.urlPlaceholder')}
          className="h-8 text-sm font-mono"
        />
      </div>

      <Separator />

      <div className="space-y-2">
        <Label className="text-xs">{t('settings.mcp.form.authType')}</Label>
        <div className="flex gap-1">
          <Button
            type="button"
            aria-pressed={values.authType === 'none'}
            variant={values.authType === 'none' ? 'default' : 'outline'}
            size="sm"
            className={values.authType === 'none' ? 'border border-transparent' : undefined}
            onClick={() => onChange({ authType: 'none' })}
          >
            {t('settings.mcp.form.authNone')}
          </Button>
          <Button
            type="button"
            aria-pressed={values.authType === 'bearer'}
            variant={values.authType === 'bearer' ? 'default' : 'outline'}
            size="sm"
            className={values.authType === 'bearer' ? 'border border-transparent' : undefined}
            onClick={() => onChange({ authType: 'bearer' })}
          >
            {t('settings.mcp.form.authBearer')}
          </Button>
        </div>
      </div>

      {values.authType === 'bearer' && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-bearerToken`} className="text-xs">{t('settings.mcp.form.bearerToken')}</Label>
          <PasswordInput
            id={`${id}-bearerToken`}
            autoComplete="off"
            value={values.bearerToken}
            onInput={(e) => onChange({ bearerToken: e.currentTarget.value })}
            onKeyDown={onEnter}
            placeholder={t('settings.mcp.form.bearerTokenPlaceholder')}
            className="h-8 text-sm font-mono"
          />
        </div>
      )}

      <Separator />

      <div className="space-y-2">
        <Label className="text-xs">{t('settings.mcp.form.headers')}</Label>
        <HeadersEditor rows={values.headers} onChange={(headers) => onChange({ headers })} />
      </div>

      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      <div className="flex justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="button" size="sm" onClick={onSubmit} disabled={disabled}>{submitLabel}</Button>
      </div>
    </fieldset>
  );
}

function isComplete(values: MCPFormValues) {
  return Boolean(values.name.trim() && values.url.trim()
    && (values.authType !== 'bearer' || values.bearerToken.trim()));
}

function configToValues(server: MCPServerConfig): MCPFormValues {
  return {
    name: server.name,
    transportType: server.transport.type,
    url: server.transport.url,
    authType: server.auth.type,
    bearerToken: server.auth.type === 'bearer' ? server.auth.token : '',
    headers: recordToHeaderRows(server.transport.headers),
  };
}

export { makeEmpty, isComplete, configToValues };
