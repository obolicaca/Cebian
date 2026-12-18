import { serviceGroups, type Service } from '@/lib/page-actions/ball';
import { label } from '@/lib/page-actions/ball-labels';

export const translationGroups = (Object.keys(serviceGroups) as (keyof typeof serviceGroups)[]).map(key => ({
  key,
  options: serviceGroups[key],
  paired: key !== 'otherGroup',
}));

const marks = {
  google: ['G', '#4285eb'],
  microsoft: ['M', '#0584c4'],
  vivaldi: ['V', '#db303c'],
  volcengine: [null, '#2761d8'],
  youdao: [null, '#e93d41'],
  alibaba: [null, '#f57313'],
  so360: ['360', '#179555'],
  iTranslate: ['i', '#2376de'],
  pons: ['P', '#188851'],
  lara: ['L', '#855ad2'],
  chat: [null, '#e95308'],
  model: [null, '#7668b4'],
  local: [null, '#576576'],
  googleApi: ['G', '#4285eb'],
  azure: ['M', '#0584c4'],
} satisfies Record<Exclude<Service, 'unavailable'>, [string | null, string]>;

// 使用对称 SVG 替代 Unicode 符号，避免不同系统字体度量偏移导致图标在方框内不居中。
function SymbolIcon({ service }: { service: 'chat' | 'model' | 'local' }) {
  if (service === 'chat') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
        <path d="M8 2Q8 8 14 8Q8 8 8 14Q8 8 2 8Q8 8 8 2Z" />
      </svg>
    );
  }
  if (service === 'model') {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
        <path d="M8 1.5Q8 8 14.5 8Q8 8 8 14.5Q8 8 1.5 8Q8 8 8 1.5Z" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
      <circle cx="8" cy="8" r="5.2" />
      <circle cx="8" cy="8" r="2.1" />
    </svg>
  );
}

export function ServiceMark({ service, className }: { service: Service; className: string }) {
  if (service === 'unavailable') return null;
  const [mark, color] = marks[service];
  return (
    <span aria-hidden className={className} style={{ color, fontSize: service === 'so360' ? 10 : 14, lineHeight: 1 }}>
      {service === 'chat' || service === 'model' || service === 'local'
        ? <SymbolIcon service={service} />
        : (mark ?? label(service)[0])}
    </span>
  );
}
