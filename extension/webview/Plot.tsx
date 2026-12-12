import React, { useEffect, useRef, useState } from 'react';
import { rpc, host } from './bridge';
import { FigureDialog } from './FigureDialog';
declare global {
  interface Window {
    Plotly: any;
  }
}
let nextSnapshot = 0;
const lightPalette: Record<string, string> = {
  '#68a9ff': '#175cb4',
  '#70acff': '#175cb4',
  '#7eb2fa': '#175cb4',
  '#6faeff': '#175cb4',
  '#e7a76d': '#bd591c',
  '#e9b66f': '#b06a19',
  '#ed9dca': '#9b327e',
  '#50c5ad': '#148371',
  '#c499ed': '#8750b7',
  '#edbd73': '#a3690a',
  '#e58ba5': '#c5406a',
  '#75cede': '#197893',
};
export function Plot({
  traces,
  layout = {},
  title = '',
  onClick,
}: {
  traces: any[];
  layout?: any;
  title?: string;
  onClick?: (e: any) => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [source, setSource] = useState<any>();
  const handler = useRef(onClick);
  handler.current = onClick;
  const [theme, setTheme] = useState(document.body.className);
  useEffect(() => {
    const node = el.current;
    if (!node) return;
    const resize = new ResizeObserver(() => {
      if (node.clientWidth && node.clientHeight && (node as any)._fullLayout)
        void window.Plotly.Plots.resize(node)?.catch(() => {});
    });
    resize.observe(node);
    const observer = new MutationObserver(() =>
      setTheme(document.body.className + document.body.dataset.vscodeThemeId),
    );
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['class', 'data-vscode-theme-id'],
    });
    return () => {
      resize.disconnect();
      observer.disconnect();
      window.Plotly.purge(node);
    };
  }, []);
  useEffect(() => {
    const node = el.current;
    if (!node) return;
    let active = true;
    const css = getComputedStyle(document.body);
    const light = theme.includes('light');
    const color = css.getPropertyValue('--vscode-editor-foreground').trim() || '#cbd5e1';
    const grid = light ? 'rgba(25,50,80,.14)' : 'rgba(164,188,217,.17)';
    const tint = (v: any) => (typeof v === 'string' && light ? lightPalette[v] || v : v);
    const data = traces.map((t) => ({
      ...t,
      ...(t.line?.color ? { line: { ...t.line, color: tint(t.line.color) } } : {}),
      ...(typeof t.marker?.color === 'string'
        ? { marker: { ...t.marker, color: tint(t.marker.color) } }
        : {}),
    }));
    const saved = host.getState()?.plotRanges?.[title];
    const signature = JSON.stringify([
      layout.xaxis?.range,
      layout.yaxis?.range,
      layout.xaxis?.title,
      layout.yaxis?.title,
    ]);
    const ranges = saved?.signature === signature ? saved.ranges : {};
    const base = {
      uirevision: title + signature,
      autosize: true,
      paper_bgcolor: 'transparent',
      plot_bgcolor: 'transparent',
      font: { family: '-apple-system, BlinkMacSystemFont, sans-serif', size: 12, color },
      margin: { l: 60, r: 18, t: 25, b: 50 },
      showlegend: false,
      hovermode: 'closest',
      ...layout,
      colorway: layout.colorway?.map(tint) || [
        light ? '#175cb4' : '#68a9ff',
        '#e77a3c',
        '#49ab93',
        '#9773e3',
      ],
      xaxis: { automargin: true, gridcolor: grid, zerolinecolor: grid, ...layout.xaxis, ...ranges?.xaxis },
      yaxis: { automargin: true, gridcolor: grid, zerolinecolor: grid, ...layout.yaxis, ...ranges?.yaxis },
    };
    const clicked = (event: any) => handler.current?.(event);
    const relayout = (event: any) => {
      if (!active || !Object.keys(event).some((k) => k.startsWith('xaxis.') || k.startsWith('yaxis.')))
        return;
      const axes: any = {};
      for (const axis of ['xaxis', 'yaxis']) {
        const a = (node as any).layout?.[axis];
        if (a?.range && a.range.every(Number.isFinite))
          axes[axis] = { range: [...a.range], autorange: !!a.autorange };
      }
      const state = host.getState() || {};
      state.plotRanges = { ...state.plotRanges, [title]: { signature, ranges: axes } };
      host.setState(state);
      void rpc('persist', state).catch(() => {});
    };
    try {
      window.Plotly.react(node, data, base, {
        responsive: true,
        displaylogo: false,
        scrollZoom: true,
        modeBarButtonsToRemove: ['toImage', 'select2d', 'lasso2d'],
      })
        .then(() => {
          if (!active) return;
          node.dataset.snapshot = String(++nextSnapshot);
          setError('');
          if (handler.current) (node as any).on('plotly_click', clicked);
          (node as any).on('plotly_relayout', relayout);
        })
        .catch((e: Error) => {
          if (active) setError(e.message);
        });
    } catch (e) {
      setError((e as Error).message);
    }
    return () => {
      active = false;
      delete node.dataset.snapshot;
      (node as any).removeListener?.('plotly_click', clicked);
      (node as any).removeListener?.('plotly_relayout', relayout);
    };
  }, [traces, layout, theme, title]);
  function open() {
    const chart = el.current as any;
    if (!chart?.layout) return;
    const axes: any = {};
    for (const key of ['xaxis', 'yaxis']) {
      const axis = chart.layout[key];
      axes[key] = {
        ...layout[key],
        ...(axis?.range && !axis.autorange ? { range: [...axis.range], autorange: false } : {}),
      };
    }
    setSource({
      title,
      traces: traces.map((t, i) => ({ ...t, visible: chart.data?.[i]?.visible ?? t.visible })),
      layout: { ...layout, ...axes },
    });
  }
  return (
    <div className="plot-card">
      <div className="card-heading">
        <h3>{title}</h3>
        <button
          onClick={open}
          disabled={!!error || !traces.length}
          aria-label={'Export ' + title}
          title="Export SVG, PDF, PNG or CSV"
        >
          Export ↗
        </button>
      </div>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      <div className="plot" data-plot-title={title} ref={el} />
      {source && <FigureDialog source={source} onClose={() => setSource(undefined)} />}
    </div>
  );
}
