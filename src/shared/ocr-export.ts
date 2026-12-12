import type { OcrResult, OcrWord } from './ocr';
function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 12;
}
export function tableRows(data: OcrResult) {
  const words = data.lines.flatMap((l) => l.words).sort((a, b) => a.box.y0 - b.box.y0);
  const h = median(words.map((w) => w.box.y1 - w.box.y0));
  const groups: OcrWord[][] = [];
  for (const word of words) {
    const last = groups.at(-1),
      first = last?.[0];
    if (first && word.box.y0 - first.box.y0 < h * 0.65) last.push(word);
    else groups.push([word]);
  }
  const rows = groups.map((group) => {
    const cells: { x: number; text: string }[] = [];
    let right = -Infinity;
    for (const word of group.sort((a, b) => a.box.x0 - b.box.x0)) {
      const prev = cells.at(-1);
      if (prev && word.box.x0 - right < h * 1.25) prev.text += ' ' + word.text;
      else cells.push({ x: word.box.x0, text: word.text });
      right = word.box.x1;
    }
    return cells;
  });
  const anchors: number[] = [];
  for (const row of rows)
    for (const cell of row)
      if (!anchors.some((x) => Math.abs(x - cell.x) < h)) anchors.push(cell.x);
  anchors.sort((a, b) => a - b);
  if (anchors.length > 200 || !anchors.length) return data.lines.map((l) => [l.text]);
  return rows.map((row) => {
    const out = anchors.map(() => '');
    for (const cell of row) {
      const index = anchors.findIndex((x) => Math.abs(x - cell.x) < h);
      out[index] = [out[index], cell.text].filter(Boolean).join(' ');
    }
    return out;
  });
}
export function exportOcr(
  data: OcrResult,
  format: 'CSV' | 'Excel' | 'Markdown table' | 'Markdown',
) {
  if (format === 'Markdown') {
    const height = median(data.lines.map((l) => l.box.y1 - l.box.y0));
    let code = false;
    const out: string[] = [];
    for (const line of data.lines) {
      const s = line.text.trim();
      const isCode = /^(?:const |let |function |def |import |class |return |[{}])|[;{]$/.test(s);
      if (code !== isCode) {
        out.push('```');
        code = isCode;
      }
      out.push(
        code
          ? s
          : line.box.y1 - line.box.y0 > height * 1.35
            ? '## ' + s
            : s.replace(/^[•●▪*–]\s*/, '- '),
      );
    }
    if (code) out.push('```');
    return out.join('\n');
  }
  const rows = tableRows(data);
  if (format === 'Markdown table') {
    const lines = rows.map(
      (row) => '| ' + row.map((v) => v.replaceAll('|', '\\|')).join(' | ') + ' |',
    );
    if (rows[0]) lines.splice(1, 0, '| ' + rows[0].map(() => '---').join(' | ') + ' |');
    return lines.join('\n');
  }
  return rows
    .map((row) =>
      row
        .map((v) => {
          const text = v.replace(/[\t\r\n]/g, ' ');
          const safe =
            /^\s*[=+@-]/.test(text) && !/^[+-]?\d[\d .,]*%?$/.test(text.trim()) ? "'" + text : text;
          return format === 'Excel' ? safe : '"' + safe.replaceAll('"', '""') + '"';
        })
        .join(format === 'Excel' ? '\t' : ','),
    )
    .join('\n');
}
export function pixelDiff(left: Uint8ClampedArray, right: Uint8ClampedArray) {
  if (left.length !== right.length) throw Error('Different pixel counts');
  let changed = 0;
  for (let i = 0; i < left.length; i += 4) {
    if (
      left[i] !== right[i] ||
      left[i + 1] !== right[i + 1] ||
      left[i + 2] !== right[i + 2] ||
      left[i + 3] !== right[i + 3]
    ) {
      left[i] = 255;
      left[i + 1] = 35;
      left[i + 2] = 92;
      left[i + 3] = 255;
      changed++;
    } else left[i + 3] = (left[i + 3] ?? 0) * 0.32;
  }
  return changed;
}
