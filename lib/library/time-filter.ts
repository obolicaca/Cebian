import { t } from '@/lib/i18n';

export function timeChoices() {
  return [['', t('vfs.library.modifiedAt')], ['1', t('common.historyGroup.today')], ['yesterday', t('vfs.library.yesterday')], ...[3, 7, 30].map(n => [String(n), t('chat.libraryPicker.lastDays', [n])])];
}

export function withinDays(range: string, now = new Date()) {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(day); end.setDate(end.getDate() + (range === 'yesterday' ? 0 : 1));
  day.setDate(day.getDate() + (range === 'yesterday' ? -1 : 1 - Number(range)));
  return (time?: number) => !range || (time !== undefined && time >= +day && time < +end);
}
