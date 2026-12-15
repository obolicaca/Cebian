import { expect, it } from 'vitest';
import { pngFilename } from './model';

it('names the flattened image as a single safe PNG file', () => {
  expect(pngFilename('图表.v2.webp')).toBe('图表.v2.png');
  expect(pngFilename('截图')).toBe('截图.png');
  expect(pngFilename('图/表.PNG')).toBe('图_表.png');
  expect(pngFilename('.jpg')).toBe('image.png');
});
