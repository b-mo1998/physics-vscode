// Read only the numeric arrays in rendered Physics charts. Plotly may also hold
// arbitrary hover strings, callbacks and DOM references. Never serialize them.
type Chart = HTMLElement & { data: any[]; layout: any; _fullLayout: any };
export const caption = (s: unknown) => (typeof s === 'string' ? s.slice(0, 120) : '');
const numeric = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function visiblePlots() {
  return Array.from(document.querySelectorAll<Chart>('.app .plot[data-plot-title]')).filter(
    (node) => node.clientWidth && node.clientHeight,
  );
}

export function rendered(plot: Chart | undefined): boolean {
  return !!(plot?.dataset.snapshot && plot?.data?.length && plot._fullLayout);
}

function axis(input: any, current: any) {
  const type = current?.type || 'linear';
  const ticks = input?.tickvals || [];
  return {
    label: caption(input?.title?.text ?? input?.title),
    type,
    // Plotly stores the visible range of a logarithmic axis as exponents.
    range: current?.range?.slice(0, 2).map((x: number) => numeric(type === 'log' ? 10 ** x : x)),
    ...(ticks.length
      ? {
          ticks: ticks
            .slice(0, 64)
            .map((v: number, i: number) => ({ at: numeric(v), label: caption(input.ticktext?.[i]) })),
          tickCount: ticks.length,
        }
      : {}),
  };
}

export function describePlot(plot: Chart, index: number) {
  const title = caption(plot.dataset.plotTitle);
  if (!rendered(plot)) return { index, title, ready: false };
  return {
    index,
    title,
    ready: true,
    snapshot: Number(plot.dataset.snapshot),
    x: axis(plot.layout.xaxis, plot._fullLayout.xaxis),
    y: axis(plot.layout.yaxis, plot._fullLayout.yaxis),
    traceCount: plot.data.length,
    traces: plot.data.slice(0, 16).map((t, i) => ({
      index: i,
      name: caption(t.name) || 'Series ' + (i + 1),
      visible: t.visible !== false && t.visible !== 'legendonly',
    })),
  };
}

export function plotValues(plot: Chart, args: any) {
  const { trace: index = 0, offset = 0, limit = 128, snapshot } = args;
  if (!rendered(plot)) throw Error('No rendered plot at this index. Check get_view or show the Inspector.');
  if (snapshot !== undefined && snapshot !== Number(plot.dataset.snapshot))
    throw Error('This plot was refreshed. Start at offset 0 on the updated chart.');
  const t = plot.data[index];
  if (!t || t.visible === false || t.visible === 'legendonly')
    throw Error('No visible trace at this index. Check get_view.');
  const grid = Array.isArray(t.z?.[0]);
  const width = grid ? t.z[0].length : 0;
  const count = grid ? t.z.length * width : Math.max(t.x?.length || 0, t.y?.length || 0);
  if (!count || offset >= count) throw Error('Offset exceeds the plotted trace.');
  const end = Math.min(count, offset + limit);
  const rows = Array.from({ length: end - offset }, (_, i) => offset + i);
  const name = caption(t.name) || 'Series ' + (index + 1);
  const extra: Record<string, unknown> = {};
  if (grid) {
    extra.gridShape = [t.z.length, width];
    extra.z = rows.map((k) => numeric(t.z[Math.floor(k / width)]?.[k % width]));
    extra.zLabel = caption(t.colorbar?.title?.text);
  } else if (Array.isArray(t.marker?.color)) {
    extra.markerValues = rows.map((k) => numeric(t.marker.color[k]));
    extra.markerLabel = caption(t.marker.colorbar?.title?.text);
  }
  if (Array.isArray(t.customdata)) {
    extra.custom = rows.map((k) => {
      const row = t.customdata[k];
      return Array.isArray(row) ? row.slice(0, 4).map(numeric) : numeric(row);
    });
    extra.customLabel =
      name === 'Spin texture'
        ? 'kz (fractional), mx, my, mz'
        : name === '|ΔE|'
          ? 'Ionic step, electronic iteration'
          : name.startsWith('Branch ')
            ? 'q-point index'
            : name.startsWith('Projected')
              ? 'PROCAR weight'
              : 'Projected magnetization';
  }
  return {
    plot: describePlot(plot, args.plot ?? 0),
    trace: index,
    name,
    type: caption(t.type) || 'scatter',
    mode: caption(t.mode),
    offset,
    count,
    nextOffset: end < count ? end : null,
    x: rows.map((k) => numeric(t.x?.[grid ? k % width : k])),
    y: rows.map((k) => numeric(t.y?.[grid ? Math.floor(k / width) : k])),
    ...extra,
  };
}

export async function captureChart(plot: Chart) {
  if (!rendered(plot)) throw Error('Show a chart first, then check the plot index with get_view.');
  const version = plot.dataset.snapshot;
  const width = Math.min(1280, Math.max(480, plot.clientWidth));
  const height = Math.min(960, Math.max(360, plot.clientHeight));
  const image = new Image();
  image.src = await window.Plotly.toImage(plot, { format: 'svg', width, height });
  await image.decode();
  if (!plot.isConnected || version !== plot.dataset.snapshot)
    throw Error('Plot changed during capture. Please try again.');
  return png(image, caption(plot.dataset.plotTitle));
}

// Draw just the requested canvas or Plotly image onto a solid theme background.
// Bound both the dimensions and encoded PNG size before it crosses the bridge.
export function png(source: HTMLCanvasElement | HTMLImageElement, title: string) {
  if (!source.width || !source.height) throw Error('Show the figure to capture it.');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('Image capture is unavailable.');
  for (let max = 1280; max >= 320; max = Math.floor(max * 0.75)) {
    const scale = Math.min(1, max / Math.max(source.width, source.height));
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(source.height * scale));
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/png').split(',')[1];
    if (data && data.length <= 1024 * 1024)
      return { data, mimeType: 'image/png', title, width: canvas.width, height: canvas.height };
  }
  throw Error('Figure exceeds the capture size limit. Use Export instead.');
}
