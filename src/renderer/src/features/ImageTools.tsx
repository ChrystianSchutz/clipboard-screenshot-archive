import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { exportOcr, pixelDiff } from '@shared/ocr-export';
import type { ScreenshotDetails } from '@shared/screenshots';
import { api } from '../api';

const tools = ['Frame', 'Arrow', 'Text', 'Blur', 'Redact', 'Crop'] as const;
interface Point {
  x: number;
  y: number;
}
interface Action {
  start: Point;
  end: Point;
  tool: (typeof tools)[number];
  text: string;
  color: string;
}
function draw(canvas: HTMLCanvasElement, source: ImageBitmap, actions: Action[]) {
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('Canvas unavailable');
  ctx.drawImage(source, 0, 0);
  for (const { start, end, tool, text, color } of actions) {
    const x = Math.min(start.x, end.x),
      y = Math.min(start.y, end.y),
      w = Math.abs(end.x - start.x),
      h = Math.abs(end.y - start.y);
    if (tool !== 'Text' && tool !== 'Arrow' && (!w || !h)) continue;
    const thickness = Math.max(2, canvas.width / 300);
    ctx.save();
    ctx.lineWidth = thickness;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    if (tool === 'Crop') {
      const cut = ctx.getImageData(x, y, w, h);
      canvas.width = w;
      canvas.height = h;
      ctx.putImageData(cut, 0, 0);
    } else if (tool === 'Frame') ctx.strokeRect(x, y, w, h);
    else if (tool === 'Redact') {
      ctx.fillStyle = '#000';
      ctx.fillRect(x, y, w, h);
    } else if (tool === 'Text') {
      ctx.font = 'bold ' + String(Math.max(16, thickness * 6)) + 'px sans-serif';
      ctx.fillText(text, start.x, start.y);
    } else if (tool === 'Blur') {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
      ctx.filter = 'blur(10px)';
      ctx.drawImage(canvas, 0, 0);
    } else {
      const angle = Math.atan2(end.y - start.y, end.x - start.x);
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
      for (const a of [angle - 0.5, angle + 0.5]) {
        ctx.moveTo(end.x, end.y);
        ctx.lineTo(end.x - 5 * thickness * Math.cos(a), end.y - 5 * thickness * Math.sin(a));
      }
      ctx.stroke();
    }
    ctx.restore();
  }
}
async function bitmap(id: number) {
  const bytes = await api.library['library:png'](id);
  if (!bytes) throw Error('Missing image');
  return createImageBitmap(new Blob([Uint8Array.from(bytes)], { type: 'image/png' }));
}
export function ImageTools({
  id,
  other,
  notify,
  onSaved,
}: {
  id: number;
  other: number;
  notify: (msg: string) => void;
  onSaved: (id: number) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const anchor = useRef<Point | null>(null);
  const [source, setSource] = useState<ImageBitmap>();
  const [details, setDetails] = useState<ScreenshotDetails | null>(null);
  const [actions, setActions] = useState<Action[]>([]);
  const [tool, setTool] = useState<Action['tool']>('Frame');
  const [text, setText] = useState('Label');
  const [color, setColor] = useState('#ff2750');
  const [diff, setDiff] = useState(false);
  const [status, setStatus] = useState('');
  const [format, setFormat] = useState<Parameters<typeof exportOcr>[1]>('Markdown');
  useEffect(() => {
    let closed = false,
      img: ImageBitmap | undefined;
    void bitmap(id).then(
      (value) => {
        if (closed) value.close();
        else {
          img = value;
          setSource(value);
        }
      },
      () => notify('Image unavailable'),
    );
    const refresh = () => void api.screenshots.details(id).then(setDetails);
    refresh();
    const off = api.screenshots.onUpdated((value) => {
      if (value === id) refresh();
    });
    return () => {
      closed = true;
      img?.close();
      off();
    };
  }, [id, notify]);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !source) return;
    draw(canvas, source, diff ? [] : actions);
    if (!diff) return;
    let stale = false;
    void bitmap(other).then(
      (b) => {
        try {
          if (stale) return;
          if (canvas.width !== b.width || canvas.height !== b.height) {
            setStatus('Choose images with equal dimensions.');
            return;
          }
          const ctx = canvas.getContext('2d');
          if (!ctx) throw Error('Canvas unavailable');
          const a = ctx.getImageData(0, 0, b.width, b.height);
          ctx.clearRect(0, 0, b.width, b.height);
          ctx.drawImage(b, 0, 0);
          const count = pixelDiff(a.data, ctx.getImageData(0, 0, b.width, b.height).data);
          ctx.putImageData(a, 0, 0);
          setStatus(String(count) + ' changed pixels in pink');
        } finally {
          b.close();
        }
      },
      () => {
        if (!stale) setStatus('Reference unavailable');
      },
    );
    return () => {
      stale = true;
    };
  }, [source, actions, diff, other]);
  function point(e: PointerEvent<HTMLCanvasElement>) {
    const c = e.currentTarget,
      r = c.getBoundingClientRect();
    return {
      x: Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * c.width),
      y: Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * c.height),
    };
  }
  async function save() {
    try {
      const blob = await new Promise<Blob | null>((resolve) => ref.current?.toBlob(resolve));
      if (!blob) throw Error();
      const saved = await api.library['library:edit'](new Uint8Array(await blob.arrayBuffer()));
      onSaved(saved);
    } catch {
      notify('Cannot save image. Check crop size.');
    }
  }
  const result = details?.text.result;
  const output = result ? exportOcr(result, format) : '';
  return (
    <>
      <div className="libbar">
        {other > 0 && other !== id && (
          <button
            onClick={() => {
              setStatus('');
              setDiff(!diff);
            }}
          >
            {diff ? 'Back to editor' : 'Compare with #' + String(other)}
          </button>
        )}
        {diff ? (
          status
        ) : (
          <>
            {tools.map((t) => (
              <button key={t} aria-pressed={t === tool} onClick={() => setTool(t)}>
                {t}
              </button>
            ))}
            <input
              type="color"
              aria-label="Ink"
              value={color}
              onChange={(e) => setColor(e.target.value)}
            />
            {tool === 'Text' && (
              <input
                aria-label="Annotation"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            )}
            <button disabled={!actions.length} onClick={() => setActions(actions.slice(0, -1))}>
              Undo
            </button>
            <button disabled={!actions.length} onClick={() => void save()}>
              Save copy
            </button>
          </>
        )}
      </div>
      {!diff && (
        <small>
          Drag on the image. Blur is cosmetic. Use Redact for secrets. Redact replaces pixels in the
          saved copy. The original stays in history.
        </small>
      )}
      <canvas
        ref={ref}
        aria-label="Screenshot editor"
        onPointerDown={(e) => {
          if (diff || !source) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          anchor.current = point(e);
        }}
        onPointerCancel={() => {
          anchor.current = null;
        }}
        onPointerUp={(e) => {
          const start = anchor.current;
          anchor.current = null;
          if (start && !diff) setActions([...actions, { start, end: point(e), tool, text, color }]);
        }}
      />
      {result ? (
        <>
          <div className="libbar">
            {(['Markdown', 'CSV', 'Excel', 'Markdown table'] as const).map((f) => (
              <button key={f} aria-pressed={format === f} onClick={() => setFormat(f)}>
                {f}
              </button>
            ))}
            <button
              onClick={() =>
                void api.screenshots.copyText(output).then(
                  () => notify('Copied'),
                  () => notify('Copy failed'),
                )
              }
            >
              Copy output
            </button>
          </div>
          <textarea aria-label="OCR output" rows={6} readOnly value={output} />
        </>
      ) : (
        <small>OCR: {details?.text.state ?? 'Loading'}</small>
      )}
    </>
  );
}
