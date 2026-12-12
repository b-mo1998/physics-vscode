import './FigureDialog.css';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { rpc, host } from './bridge';
import { plotCSV, pdfBytes, printPng, toBase64, rasterize } from './figure';

const initial = {
  width: 85,
  ratio: 0.75,
  dpi: 600,
  font: 'Arial',
  size: 9,
  stroke: 1,
  primary: '#1e62bd',
  secondary: '#c05a1e',
  ink: '#182538',
  transparent: false,
};
type Settings = typeof initial;
type Preset = { name: string; settings: Settings };
type Source = { title: string; traces: any[]; layout: any };
function label(axis: any) {
  return axis?.title?.text ?? (typeof axis?.title === 'string' ? axis.title : '');
}
function figure(source: Source, settings: Settings, x: string, y: string) {
  const { traces, layout } = source;
  const w = settings.width,
    h = +(w * settings.ratio).toFixed(2),
    unit = 96 / 25.4;
  const width = Math.round(w * unit),
    height = Math.round(h * unit);
  const fontsize = (settings.size * 96) / 72;
  const background = settings.transparent ? 'rgba(0,0,0,0)' : '#fff';
  const font = { color: settings.ink, size: fontsize, family: settings.font };
  const colors = [settings.primary, settings.secondary, '#10796d', '#8049a6', '#9d2867', '#6e7612'];
  const groups = new Map<string, number>();
  const styled = traces.map((t, k) => {
    if (t.type && t.type !== 'scatter' && t.type !== 'scattergl') return t;
    const key =
      t.line?.color ?? (typeof t.marker?.color === 'string' ? t.marker.color : t.legendgroup || k.toString());
    if (!groups.has(key)) groups.set(key, groups.size);
    const color = colors[groups.get(key)! % colors.length];
    const marker = t.marker?.color;
    return {
      ...t,
      line: { ...t.line, color, width: (settings.stroke * 96) / 72 },
      marker: { ...t.marker, ...(!marker || typeof marker === 'string' ? { color } : {}) },
    };
  });
  const axis = (input: any, text: string) => ({
    ...input,
    title: { text, standoff: 6, font },
    tickfont: font,
    automargin: true,
    color: settings.ink,
    linecolor: settings.ink,
    showline: true,
    gridcolor: 'rgba(128,128,128,.18)',
    zerolinecolor: '#8b96a1',
    zerolinewidth: 1,
  });
  return {
    w,
    h,
    width,
    height,
    traces: styled,
    layout: {
      showlegend: false,
      ...layout,
      autosize: false,
      width,
      height,
      font,
      paper_bgcolor: background,
      plot_bgcolor: background,
      margin: { t: 12, r: 14, b: Math.round(fontsize * 3.2), l: Math.round(fontsize * 4.2) },
      colorway: colors,
      xaxis: axis(layout.xaxis, x),
      yaxis: axis(layout.yaxis, y),
      legend: { ...layout.legend, font, bgcolor: background },
    },
  };
}

export function FigureDialog({ source, onClose }: { source: Source; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [format, setFormat] = useState('SVG'),
    [s, set] = useState(initial);
  const [x, setX] = useState(label(source.layout.xaxis)),
    [y, setY] = useState(label(source.layout.yaxis));
  const [saved, setSaved] = useState<Preset[]>(host.getState()?.figurePresets || []);
  const [name, setName] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState('');
  const csv = format === 'CSV',
    vector = format === 'SVG';
  const height = +(s.width * s.ratio).toFixed(2);
  const tw = Math.round((s.width * s.dpi) / 25.4),
    th = Math.round((height * s.dpi) / 25.4);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    let active = true;
    rpc('listPresets')
      .then((p) => {
        if (active && Array.isArray(p)) setSaved(p);
      })
      .catch(() => {});
    return () => {
      active = false;
      node?.close();
    };
  }, []);
  useEffect(() => {
    setPreview('');
    setError('');
    if (csv) return;
    let live = true;
    const timer = setTimeout(async () => {
      const node = document.createElement('div');
      Object.assign(node.style, { position: 'fixed', left: '-4000px', top: 0, pointerEvents: 'none' });
      document.body.append(node);
      try {
        const size = figure(source, s, x, y);
        await window.Plotly.newPlot(node, size.traces, size.layout, { staticPlot: true, displayModeBar: false });
        const image = await window.Plotly.toImage(node, { format: 'svg', width: size.width, height: size.height });
        if (live) setPreview(image);
      } catch (e) {
        if (live) setError('Preview failed. ' + (e as Error).message);
      } finally {
        window.Plotly.purge(node);
        node.remove();
      }
    }, 220);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [s, x, y, csv, source]);
  async function presets(remove = false) {
    const title = name.trim();
    if (!title) return;
    const latest = await rpc('listPresets').catch(() => saved);
    const next = (Array.isArray(latest) ? latest : saved).filter((p) => p.name !== title);
    if (!remove) next.unshift({ name: title, settings: s });
    setError('');
    setBusy(true);
    try {
      await rpc('savePresets', { figurePresets: next });
      host.setState({ ...host.getState(), figurePresets: next });
      setSaved(next);
      if (remove) setName('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function download() {
    setBusy(true);
    setError('');
    try {
      const stem = (source.title || 'figure')
        .replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 120);
      const filename = (stem || 'figure') + '.' + format.toLowerCase();
      let content: string,
        base64 = false;
      if (csv) content = plotCSV(source.traces, label(source.layout.xaxis), label(source.layout.yaxis));
      else if (vector) {
        const svg = decodeURIComponent(preview.slice(preview.indexOf(',') + 1));
        const doc = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
        if (doc.localName !== 'svg') throw Error('Invalid figure. Try PNG.');
        doc.setAttribute('width', s.width + 'mm');
        doc.setAttribute('height', height + 'mm');
        content = new XMLSerializer().serializeToString(doc);
      } else {
        const { context, canvas } = await rasterize(preview, tw, th);
        content = await toBase64(
          format === 'PDF'
            ? await pdfBytes(context.getImageData(0, 0, tw, th), s.width, height, s.transparent)
            : await printPng(canvas, s.dpi),
        );
        base64 = true;
      }
      if (await rpc('exportData', { name: filename, content, base64 })) onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const picked = saved.find((p) => p.name === name.trim());
  return createPortal(
    <dialog
      ref={dialog}
      className="figure-dialog"
      aria-label="Export figure"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="figure-heading">
        <div>
          <strong>Export figure</strong>
          <p className="hint">{source.title}</p>
        </div>
        <button disabled={busy} onClick={onClose} aria-label="Close export dialog">
          ✕
        </button>
      </div>
      <div className="format-picker">
        {['SVG', 'PDF', 'PNG', 'CSV'].map((f) => (
          <button key={f} aria-pressed={format === f} disabled={busy} onClick={() => setFormat(f)}>
            {f}
          </button>
        ))}
      </div>
      {csv ? (
        <p className="csv-summary">
          Export the plotted series before zoom, including the current energy reference and any display sampling.
          CSV keeps the original axis labels and numeric precision.
        </p>
      ) : (
        <div className="figure-layout">
          <div className="figure-proof">
            <div className="proof-image">
              {preview ? (
                <img src={preview} alt="Print preview" />
              ) : (
                <span>{error ? 'Preview unavailable' : 'Preparing preview…'}</span>
              )}
            </div>
            <p>
              {s.width} × {height} mm {vector ? ' · SVG' : ` · ${tw} × ${th} px`}
            </p>
            <p className="hint">
              {vector
                ? 'Vector traces with embedded raster layers for heatmaps.'
                : format === 'PDF'
                  ? 'Single-page PDF with a lossless raster figure. For editable lines, use SVG.'
                  : 'PNG with print resolution embedded.'}{' '}
              {s.transparent ? 'Preview shown on white.' : ''}
            </p>
          </div>
          <fieldset disabled={busy}>
            <div className="figure-fields">
              {saved.length > 0 && (
                <label className="field full">
                  Saved style
                  <select
                    value={picked?.name || ''}
                    onChange={(e) => {
                      const p = saved.find((v) => v.name === e.target.value);
                      setName(p?.name || '');
                      set({ ...initial, ...p?.settings });
                    }}
                  >
                    <option value="">Default</option>
                    {saved.map((p) => (
                      <option key={p.name}>{p.name}</option>
                    ))}
                  </select>
                </label>
              )}
              <label className="field">
                Column width
                <select value={s.width} onChange={(e) => set({ ...s, width: +e.target.value })}>
                  <option value={85}>Single · 85 mm</option>
                  <option value={130}>Wide · 130 mm</option>
                  <option value={180}>Double · 180 mm</option>
                </select>
              </label>
              <label className="field">
                Aspect ratio
                <select value={s.ratio} onChange={(e) => set({ ...s, ratio: +e.target.value })}>
                  <option value={0.625}>8 ∶ 5</option>
                  <option value={0.75}>4 ∶ 3</option>
                  <option value={1}>Square</option>
                  <option value={1.25}>4 ∶ 5</option>
                </select>
              </label>
              <label className="field">
                Typeface
                <select value={s.font} onChange={(e) => set({ ...s, font: e.target.value })}>
                  {['Arial', 'Times New Roman', 'Georgia', 'Courier New'].map((f) => (
                    <option key={f}>{f}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                Text size
                <select value={s.size} onChange={(e) => set({ ...s, size: +e.target.value })}>
                  {[7, 8, 9, 10, 11, 12, 14, 16].map((f) => (
                    <option key={f} value={f}>
                      {f} pt
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Line width
                <select value={s.stroke} onChange={(e) => set({ ...s, stroke: +e.target.value })}>
                  {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3].map((f) => (
                    <option key={f} value={f}>
                      {f} pt
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Resolution
                <select disabled={vector} value={s.dpi} onChange={(e) => set({ ...s, dpi: +e.target.value })}>
                  {[300, 600].map((f) => (
                    <option key={f} value={f}>
                      {f} dpi
                    </option>
                  ))}
                </select>
              </label>
              <div className="figure-colors full">
                {(['primary', 'secondary', 'ink'] as const).map((k, i) => (
                  <label key={k} className="field">
                    {['Series 1', 'Series 2', 'Text & axes'][i]}
                    <input type="color" value={s[k]} onChange={(e) => set({ ...s, [k]: e.target.value })} />
                  </label>
                ))}
              </div>
              <label className="toggle full">
                <input
                  type="checkbox"
                  checked={s.transparent}
                  onChange={(e) => set({ ...s, transparent: e.target.checked })}
                />
                Transparent background
              </label>
              <label className="field full">
                X-axis label
                <input value={x} maxLength={128} onChange={(e) => setX(e.target.value)} />
              </label>
              <label className="field full">
                Y-axis label
                <input value={y} maxLength={128} onChange={(e) => setY(e.target.value)} />
              </label>
            </div>
            <label className="field">
              Style name
              <input
                placeholder="My journal style"
                maxLength={48}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <div className="actions">
              <button disabled={!name.trim()} onClick={() => presets()}>
                {picked ? 'Update' : 'Save'} style
              </button>
              {picked && <button onClick={() => presets(true)}>Remove style</button>}
            </div>
            <p className="hint">Style presets exclude plot labels.</p>
          </fieldset>
        </div>
      )}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <div className="figure-buttons">
        <button disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button className="primary" onClick={download} disabled={busy || (!csv && !preview)}>
          {busy ? 'Saving…' : 'Save ' + format + '…'}
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
