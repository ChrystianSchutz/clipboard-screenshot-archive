import { it, expect } from 'vitest';
import { exportOcr, pixelDiff } from './ocr-export';
import type { OcrResult } from './ocr';
const data: OcrResult = {
  width: 200,
  height: 200,
  engine: 'fixture',
  durationMs: 0,
  lines: ['Name', 'Value', 'Mars', '=1'].map((text, i) => {
    const x0 = (i % 2) * 100,
      y0 = Math.floor(i / 2) * 20;
    const box = { x0, y0, x1: x0 + 30, y1: y0 + 10 };
    return { text, box, confidence: 100, words: [{ text, box, confidence: 100 }] };
  }),
};
it('joins visual rows, escapes formulas and builds a Markdown table', () => {
  expect(exportOcr(data, 'Excel')).toBe("Name\tValue\nMars\t'=1");
  expect(exportOcr(data, 'CSV')).toContain('"Name","Value"');
  expect(exportOcr(data, 'Markdown table')).toBe('| Name | Value |\n| --- | --- |\n| Mars | =1 |');
});
it('flags only changed pixels', () => {
  const a = new Uint8ClampedArray(8),
    b = a.slice();
  b[5] = 12;
  expect(pixelDiff(a, b)).toBe(1);
  expect(a[4]).toBe(255);
});

it('keeps signed numbers numeric and escapes expressions', () => {
  const lines = data.lines.map((l, i) => {
    const text = ['-12.5', '+48 600', '-2+3', '=1'][i] ?? '';
    return { ...l, text, words: l.words.map((w) => ({ ...w, text })) };
  });
  expect(exportOcr({ ...data, lines }, 'Excel')).toBe("-12.5\t+48 600\n'-2+3\t'=1");
});
