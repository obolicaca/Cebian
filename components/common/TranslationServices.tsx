import { requiresChineseTarget, serviceGroups, type Service } from '@/lib/page-actions/ball';
import { label } from '@/lib/page-actions/ball-labels';

export const translationGroups = (Object.keys(serviceGroups) as (keyof typeof serviceGroups)[]).map(key => ({
  key,
  options: serviceGroups[key],
  paired: key !== 'otherGroup',
}));

export function serviceName(service: Service) {
  return requiresChineseTarget(service) ? `${label(service)} · ${label('restrictedPair')}` : label(service);
}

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
  chat: ['✧', '#e95308'],
  model: ['✦', '#7668b4'],
  local: ['◎', '#576576'],
  googleApi: ['G', '#4285eb'],
  azure: ['M', '#0584c4'],
} satisfies Record<Exclude<Service, 'unavailable'>, [string | null, string]>;

export function ServiceMark({ service, className }: { service: Service; className: string }) {
  if (service === 'unavailable') return null;
  const [mark, color] = marks[service];
  return (
    <span aria-hidden className={className} style={{ color, fontSize: service === 'so360' ? 10 : 14 }}>
      {mark ?? label(service)[0]}
    </span>
  );
}
