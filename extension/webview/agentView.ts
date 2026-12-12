import type { ViewerHandle } from './Viewer';
import { viewTools, scientificPages } from './agentSchema';
import { captureChart, caption, describePlot, plotValues, png, rendered, visiblePlots } from './agentPlots';

type Settings = {
  energyMin: number;
  energyMax: number;
  reference: string;
  cell: boolean;
  bonds: boolean;
  ghosts: boolean;
  style: string;
  opacity: number;
  showSurface: boolean;
};

export type ViewContext = {
  page: string;
  busy: boolean;
  changed: boolean;
  stopped: boolean;
  playing: boolean;
  data: any;
  params: any;
  warnings: number;
  selected: number[];
  settings: Settings;
  viewer: ViewerHandle | null;
  navigate: (page: string) => void;
  apply: (changes: Partial<Settings>, next?: Record<string, unknown>) => void;
};

function valid(rule: any, value: any): boolean {
  if (rule.enum) return rule.enum.includes(value);
  if (rule.type === 'boolean') return typeof value === 'boolean';
  if (rule.type === 'string')
    return typeof value === 'string' && value.length >= rule.minLength && value.length <= rule.maxLength;
  if (rule.type === 'array')
    return (
      Array.isArray(value) &&
      value.length >= rule.minItems &&
      value.length <= rule.maxItems &&
      new Set(value).size === value.length &&
      value.every((v) => valid(rule.items, v))
    );
  return (
    Number.isFinite(value) &&
    (rule.type === 'number' || Number.isSafeInteger(value)) &&
    (rule.minimum == null || value >= rule.minimum) &&
    (rule.maximum == null || value <= rule.maximum)
  );
}

export function validateRequest(method: string, args: any) {
  const schema = viewTools.find((t) => t.name === method)?.inputSchema;
  if (!schema || typeof args !== 'object' || !args || Array.isArray(args))
    throw Error('Invalid scientific view request.');
  const props: Record<string, unknown> = schema.properties;
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(props, key) || !valid(props[key], value))
      throw Error('Unsupported view argument or value. Check the tool schema.');
  }
  if (method === 'set_view' && !Object.keys(args).length) throw Error('Choose at least one display setting.');
  if (method === 'capture_figure' && args.plot !== undefined && args.viewer !== undefined)
    throw Error('Choose a plot or the 3D view.');
}

function display(ctx: ViewContext) {
  const { page, data: d, params: p, settings, selected, viewer } = ctx;
  if (!d) return {};
  if (page === 'Bands') {
    const projection = d.projection;
    const selection = projection?.selection;
    const fermi = Number.isFinite(d.fermi?.value) ? d.fermi.value : null;
    // Traces are grouped by origin and then by spin channel. Large band
    // plots can contain thousands of series, so publish spans, not all names.
    const plain = (d.n_bands ?? 0) * (d.energies?.length ?? 0);
    const traceGroups = [];
    if (plain) traceGroups.push({ source: 'EIGENVAL', first: 0, count: plain });
    if (projection) traceGroups.push({ source: 'PROCAR', first: plain, count: plain });
    if (d.wannier)
      traceGroups.push({
        source: 'Wannier',
        first: projection ? 2 * plain : plain,
        count: d.wannier.energies.length,
      });
    return {
      energyMin: settings.energyMin,
      energyMax: settings.energyMax,
      unit: 'eV',
      reference: fermi === null ? 'absolute' : settings.reference,
      fermi,
      fermiSource: caption(d.fermi?.provenance?.source),
      bands: d.n_bands,
      kpoints: d.n_kpoints,
      lineMode: d.line_mode,
      spinChannels: d.energies?.length,
      traceGroups,
      traceOrder:
        'In the bands plot, trace index = group first + spin index × bands + band index. Wannier traces use only the band index.',
      dosSpinDownMirrored: (d.dos?.total?.length ?? 0) > 1,
      sampledGap: d.gap?.gap ?? null,
      gapCaution: 'Sampled k-points only. A missing gap does not establish metallicity.',
      hasDOS: !!d.dos,
      hasPROCAR: !!d.projection_available,
      elements: d.elements?.slice(0, 64).map(caption),
      atomCount: d.n_atoms,
      projection: projection ? (projection.spin ? p.projectionDisplay : 'weight') : 'none',
      ...(projection
        ? {
            availableOrbitals: projection.orbitals?.slice(0, 32).map(caption),
            element: caption(selection?.element),
            atoms: selection?.atoms?.slice(0, 128),
            atomFilterCount: selection?.atoms?.length,
            projectedAtomCount: projection.atoms?.length,
            orbitals: selection?.orbitals?.slice(0, 32).map(caption),
            spinComponentsAvailable: !!projection.spin,
            textureBand:
              projection.spin && p.projectionDisplay !== 'weight' ? (p.textureBand ?? 1) - 1 : undefined,
          }
        : {}),
      wannier: !!d.wannier,
      wannierAvailable: !!d.wannier_available,
    };
  }
  const s = page === 'Structure' ? d : d.structure;
  const { cell, bonds, style, ghosts } = settings;
  return {
    ...(s && viewer
      ? {
          camera: viewer.camera(),
          cell,
          style,
          bonds: style !== 'space' && bonds,
          ghosts: page !== 'Phonons' && ghosts,
          atomCount: s.n_atoms,
          latticeAngstrom: s.lattice?.slice(0, 3).map((row: number[]) => row.slice(0, 3)),
          formula: caption(s.full_formula),
          selectionCount: selected.length,
          selection: selected.slice(0, 32).map((index) => ({
            index,
            element: caption(s.species[index]),
            fractional: s.frac_coords[index]?.slice(0, 3),
          })),
        }
      : {}),
    ...(page === 'Structure' ? { repeats: p.repeats || [1, 1, 1] } : {}),
    ...(page === 'Charge'
      ? {
          source: caption(d.source),
          units: caption(d.units),
          axis: p.axis ?? 2,
          fraction: d.slice?.fraction ?? p.fraction ?? 0.5,
          isovalue: d.isovalue,
          sliceReduced: d.slice_reduced,
          opacity: settings.opacity,
          showSurface: settings.showSurface,
        }
      : {}),
    ...(page === 'MD' || page === 'NEB'
      ? {
          frame: d.frame,
          frames: d.n_frames || d.n_images,
          time: d.frame_time,
          timeUnit: caption(d.time_unit),
          indexing: !!d.indexing,
        }
      : {}),
    ...(page === 'Phonons' ? { q: d.q, qPoints: d.n_qpoints, branch: d.branch, branches: d.n_branches } : {}),
  };
}

const visualKeys = ['cell', 'bonds', 'ghosts', 'style', 'direction'];
const controls: Record<string, string[]> = {
  Structure: visualKeys,
  MD: [...visualKeys, 'frame'],
  NEB: [...visualKeys, 'frame'],
  Charge: [...visualKeys, 'opacity', 'showSurface', 'axis', 'fraction'],
  Phonons: ['direction', 'q', 'branch'],
  Bands: [
    'energyMin',
    'energyMax',
    'reference',
    'projection',
    'orbitals',
    'atoms',
    'element',
    'textureBand',
    'wannier',
  ],
};

function bands(ctx: ViewContext, args: any) {
  const { data: d, settings } = ctx;
  const min = args.energyMin ?? settings.energyMin,
    max = args.energyMax ?? settings.energyMax;
  if (min >= max || Math.max(Math.abs(min), Math.abs(max)) > 1e6)
    throw Error('Choose an increasing energy range within ±1,000,000 eV.');
  if (args.reference === 'fermi' && !Number.isFinite(d.fermi?.value))
    throw Error('No verified Fermi reference. Select absolute energies.');
  const mode = args.projection;
  if ((args.element || args.atoms || args.orbitals || args.textureBand != null) && (!mode || mode === 'none'))
    throw Error('Specify a projection to use these filters.');
  if (args.wannier && !d.wannier_available) throw Error('No Wannier bands are available.');
  if (!mode && args.wannier === undefined) return;
  const next = { ...ctx.params, wannier: args.wannier ?? !!ctx.params.wannier };
  if (mode === 'none') {
    delete next.projection;
    delete next.projectionDisplay;
    delete next.textureBand;
  } else if (mode) {
    if (!d.projection_available) throw Error('No PROCAR is available.');
    if (args.element && (args.atoms || !d.elements.includes(args.element)))
      throw Error('Use a listed element or explicit atom indices.');
    if (args.atoms?.some((i: number) => i >= d.n_atoms))
      throw Error('Atom index exceeds the structure size.');
    if (
      args.orbitals?.some(
        (name: string) =>
          !/^[-+a-zA-Z0-9_().^]+$/.test(name) || (d.projection && !d.projection.orbitals.includes(name)),
      )
    )
      throw Error('Select valid PROCAR orbital names.');
    if (args.textureBand != null && (mode === 'weight' || args.textureBand >= d.n_bands))
      throw Error('Choose a valid band for a spin component.');
    next.projection = {
      element: args.element || '',
      atoms: args.atoms || [],
      orbitals: args.orbitals || [],
    };
    next.projectionDisplay = mode;
    next.textureBand = (args.textureBand ?? 0) + 1;
  }
  return next;
}

// Validate the complete operation before touching the current tab.
export function changeView(ctx: ViewContext, args: any) {
  const { page, data, params, viewer } = ctx;
  const keys = Object.keys(args);
  if (args.page) {
    if (keys.length !== 1) throw Error('Switch page first, then choose display settings.');
    if (['History', 'Submit', 'Validate', 'Editor', 'Inputs'].includes(page))
      throw Error('Select a science page yourself to leave this form or editor.');
    ctx.navigate(args.page);
    return { requestedPage: args.page, check: 'Wait for get_view to report ready.' };
  }
  if (
    !data &&
    page === 'Bands' &&
    (params.projection || params.wannier) &&
    args.projection === 'none' &&
    keys.every((k) => k === 'projection' || (k === 'wannier' && !args.wannier))
  ) {
    ctx.apply({}, {});
    return { page, check: 'Wait for the plain bands to load.' };
  }
  if (!data || keys.some((k) => !controls[page]?.includes(k)))
    throw Error('This control is unavailable on the current page. Check get_view.');
  if (!viewer && keys.some((k) => visualKeys.includes(k))) throw Error('Show the 3D viewer first.');
  if (args.direction) {
    if (keys.length !== 1) throw Error('Set camera direction in a separate request.');
    viewer!.orient(args.direction);
    return { page, camera: viewer!.camera() };
  }
  let next;
  if (page === 'Bands') next = bands(ctx, args);
  if (args.frame != null) {
    if (args.frame >= (data.n_frames || data.n_images)) throw Error('Choose an indexed frame or image.');
    next = { frame: args.frame };
  }
  if (args.q != null || args.branch != null) {
    const q = args.q ?? data.q,
      branch = args.branch ?? data.branch;
    if (!(q < data.n_qpoints && branch < data.n_branches)) throw Error('Choose an available phonon mode.');
    next = { q, branch };
  }
  if (args.axis != null || args.fraction != null)
    next = {
      ...params,
      axis: args.axis ?? params.axis ?? 2,
      fraction: args.fraction ?? params.fraction ?? 0.5,
    };
  const changed = Object.fromEntries(
    Object.keys(ctx.settings)
      .filter((k) => Object.hasOwn(args, k))
      .map((k) => [k, args[k]]),
  );
  ctx.apply(changed, next);
  return { page, requested: keys, check: 'Verify the display with get_view once ready.' };
}

export async function useViewTool(method: string, args: any, ctx: ViewContext) {
  validateRequest(method, args);
  const plots = visiblePlots();
  const { page, changed, playing, stopped, warnings } = ctx;
  const busy =
    ctx.busy ||
    !!document.querySelector('.workflow .loading') ||
    plots.some((plot) => !rendered(plot) && !plot.parentElement?.querySelector('[role=alert]'));
  const ready =
    scientificPages.includes(page) &&
    !busy &&
    !stopped &&
    (!!ctx.data || (page === 'Monitor' && !!plots.length));
  const status = { page, ready, busy, changed, stopped, playing, warnings };
  if (method === 'get_view')
    return {
      ...status,
      pages: scientificPages,
      viewer: !!ctx.viewer,
      ...(!ready && !busy && page === 'Bands' && (ctx.params.projection || ctx.params.wannier)
        ? { recovery: 'Use set_view with projection set to none to reload plain bands.' }
        : {}),
      settings: ready ? display(ctx) : {},
      plots: ready ? plots.map(describePlot) : [],
    };
  if (busy) throw Error('The scientific view is loading. Check get_view after it finishes.');
  if (method === 'set_view') {
    if (document.querySelector('dialog[open]')) throw Error('Close the export dialog first.');
    if (document.querySelector('[data-projection-draft]'))
      throw Error('Choose Apply projection in the tab before changing views.');
    return changeView(ctx, args);
  }
  if (!ready) throw Error('Select a loaded scientific plot or structure first.');
  const plot = plots[args.plot ?? 0];
  if (method === 'get_plot_data') return { ...status, settings: display(ctx), ...plotValues(plot, args) };
  if (args.viewer) {
    if (!ctx.viewer) throw Error('No 3D viewer is open.');
    return png(ctx.viewer.frame(), page + ' · crystal');
  }
  return captureChart(plot);
}
