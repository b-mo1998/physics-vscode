export type Folder = { key: string; path: string };
type Bands = {
  energies: number[][][];
  x: number[];
  labels: { position: number; label: string }[];
  segment_breaks: number[];
  line_mode: boolean;
  path_hash: string;
  x_title: string;
};
export type Result = {
  directory: string;
  formula: string | null;
  atoms: number | null;
  energy: number | null;
  energy_source: string | null;
  gap: number | null;
  fermi: number | null;
  fermi_source: string | null;
  max_force: number | null;
  elapsed_s: number | null;
  converged: boolean | null;
  bands: Bands | null;
  dos: { energies: number[]; total: number[][] } | null;
  convergence: { step: number; F: number }[];
  notices: string[];
};
export type Run = Folder & { data?: Result; error?: string; loading?: boolean; progress?: number };
export type Mode = 'Bands' | 'DOS' | 'Convergence';
export const metrics = [
  ['formula', 'Composition', 'POSCAR / CONTCAR'],
  ['atoms', 'Atoms', 'Structure'],
  ['energy', 'Free energy · eV', 'Last complete ionic step, F'],
  ['gap', 'Sampled gap · eV', 'EIGENVAL, sampled points only'],
  ['fermi', 'Fermi level · eV', 'Reference for electronic energies'],
  ['max_force', 'Max force · eV/Å', 'OUTCAR, final complete force block'],
  ['elapsed_s', 'Elapsed · s', 'OUTCAR, elapsed wall time'],
  ['converged', 'Ionic convergence', 'OUTCAR, explicit convergence message'],
] as const;
export function value(d: Result | undefined, k: (typeof metrics)[number][0]) {
  const v = d?.[k];
  if (v === undefined || v === null) return '';
  if (typeof v === 'boolean') return v ? 'Confirmed' : 'Unconfirmed';
  return v;
}
export const titleFor = (run: Run, i: number) =>
  String.fromCharCode(65 + i) + ' · ' + (run.path.split('/').filter(Boolean).at(-1) || run.path);
export function summaryCSV(runs: Run[]) {
  const cell = (v: any) =>
    typeof v === 'number'
      ? String(v)
      : '"' + (/^\s*[=+@-]/.test(String(v)) ? "'" : '') + String(v ?? '').replaceAll('"', '""') + '"';
  const table = [
    ['Folder', 'Data directory', ...metrics.map((m) => m[1]), 'Energy source', 'Fermi source', 'Notices'],
    ...runs.map((r) => [
      r.path,
      r.data?.directory,
      ...metrics.map((m) => value(r.data, m[0])),
      r.data?.energy_source,
      r.data?.fermi_source,
      r.error || r.data?.notices.join(' | '),
    ]),
  ];
  return table.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
export function overlay(runs: Run[], mode: Mode, relative: boolean) {
  const colors = ['#68a9ff', '#e7a76d', '#50c5ad', '#c499ed', '#ed9dca', '#75cede'];
  const traces: any[] = [],
    warnings: string[] = [];
  let reference: Bands | undefined;
  for (const [index, run] of runs.entries()) {
    const d = run.data;
    if (!d) continue;
    const label = titleFor(run, index).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const warn = (reason: string) => warnings.push(titleFor(run, index) + ' · ' + reason);
    const color = colors[index % colors.length];
    const base = {
      type: 'scatter',
      mode: 'lines',
      name: label,
      legendgroup: run.key,
      line: { color, width: 1.6 },
      marker: { color, size: 4 },
    };
    if (mode === 'Convergence') {
      if (!d.convergence.length) {
        warn('No complete ionic energies.');
        continue;
      }
      traces.push({
        ...base,
        x: d.convergence.map((p) => p.step),
        y: d.convergence.map((p) => p.F),
        mode: 'lines+markers',
      });
      continue;
    }
    const offset = relative ? d.fermi : 0;
    if (offset == null) {
      warn('Fermi level unavailable. Choose file energies to view this run.');
      continue;
    }
    if (mode === 'DOS') {
      if (!d.dos) {
        warn('Missing usable DOSCAR.');
        continue;
      }
      d.dos.total.forEach((channel, s) =>
        traces.push({
          ...base,
          name: label + (d.dos!.total.length > 1 ? (s ? ' ↓' : ' ↑') : ''),
          x: d.dos!.energies.map((e) => e - offset),
          y: channel.map((v) => (s ? -v : v)),
          line: { ...base.line, dash: s ? 'dot' : 'solid' },
        }),
      );
      continue;
    }
    const b = d.bands;
    if (!b) {
      warn('No usable eigenvalues for this overlay.');
      continue;
    }
    if (reference && (reference.path_hash !== b.path_hash || reference.line_mode !== b.line_mode)) {
      warn('Different k-point path or sampling. Excluded from this overlay.');
      continue;
    }
    reference ??= b;
    const breaks = new Set(b.segment_breaks);
    b.energies.forEach((spin, s) => {
      const x: (number | null)[] = [],
        y: (number | null)[] = [],
        customdata: (number | null)[] = [];
      // One trace per spin, broken between branches and path segments.
      for (let band = 0; band < (spin[0]?.length || 0); band++) {
        for (let i = 0; i < spin.length; i++) {
          if (i && breaks.has(i)) {
            x.push(null);
            y.push(null);
            customdata.push(null);
          }
          x.push(b.x[i]);
          y.push(spin[i][band] - offset);
          customdata.push(band + 1);
        }
        x.push(null);
        y.push(null);
        customdata.push(null);
      }
      traces.push({
        ...base,
        x,
        y,
        customdata,
        mode: b.line_mode ? 'lines' : 'markers',
        name: label + (b.energies.length > 1 ? (s ? ' ↓' : ' ↑') : ''),
        line: { color, width: 1.25, dash: s ? 'dot' : 'solid' },
        hovertemplate: 'Band %{customdata} · %{y:.4f} eV<extra>%{fullData.name}</extra>',
      });
    });
  }
  const electronic = relative ? 'E − Eꜰ (eV)' : 'File energy (eV)';
  const layout: any = {
    showlegend: true,
    legend: { orientation: 'h', y: 1.02, yanchor: 'bottom', x: 0 },
    margin: { l: 68, r: 26, t: 50, b: 60 },
    xaxis: {
      title: { text: mode === 'Bands' ? reference?.x_title : mode === 'DOS' ? electronic : 'Ionic step' },
    },
    yaxis: {
      title: {
        text: mode === 'Bands' ? electronic : mode === 'DOS' ? 'DOS (states/eV)' : 'Free energy F (eV)',
      },
    },
  };
  if (mode === 'Bands' && reference?.labels.length)
    Object.assign(layout.xaxis, {
      tickvals: reference.labels.map((l) => l.position),
      ticktext: reference.labels.map((l) => l.label),
    });
  return { traces, layout, warnings };
}
