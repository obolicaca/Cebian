import { createLucideIcon } from 'lucide-react';

export const RegionCapture = createLucideIcon('RegionCapture', [
  ['path', { d: 'M8 3v13h13M3 8h13v13', key: 'crop' }],
]);

export const WindowCapture = createLucideIcon('WindowCapture', [
  ['rect', { x: '3.5', y: '4.5', width: '17', height: '15', rx: '2.5', key: 'frame' }],
  ['path', { d: 'M3.5 9h17m-13-2.2h.01', key: 'title-bar' }],
]);

export const ScrollingCapture = createLucideIcon('ScrollingCapture', [
  ['path', {
    d: 'M10 20H7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v3M8.5 8H14m2 4v8m-3-3 3 3 3-3',
    key: 'page-and-arrow',
  }],
]);

export const PageRecording = createLucideIcon('PageRecording', [
  ['path', { d: 'm4 8 6 13 1.8-5.2 5.2-1.8L4 8Z', key: 'pointer' }],
  ['circle', { cx: '17.5', cy: '6.5', r: '2', key: 'record-dot' }],
]);

export const NetworkRecording = createLucideIcon('NetworkRecording', [
  ['circle', { cx: '5.5', cy: '12', r: '2.5', key: 'source' }],
  ['circle', { cx: '18.5', cy: '6.5', r: '2.5', key: 'upper-target' }],
  ['circle', { cx: '18.5', cy: '17.5', r: '2.5', key: 'lower-target' }],
  ['path', { d: 'm8 11 8.2-3.5M8 13l8.2 3.5', key: 'links' }],
]);

export const CombinedRecording = createLucideIcon('CombinedRecording', [
  ['path', { d: 'm12 4 8.5 4.6L12 13 3.5 8.6 12 4ZM20.5 12 12 16.5 3.5 12m17 4-8.5 4.5L3.5 16', key: 'layers' }],
]);
