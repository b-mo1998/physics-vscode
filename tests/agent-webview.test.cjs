const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');

const source = buildSync({
  stdin: {
    contents: "export * from './agentView';export * from './agentJobDraft';",
    resolveDir: 'extension/webview',
  },
  platform: 'browser',
  bundle: true,
  format: 'cjs',
  write: false,
}).outputFiles[0].text;

function chart(trace) {
  return {
    clientWidth: 450,
    clientHeight: 400,
    dataset: { snapshot: '3', plotTitle: 'Electronic band structure' },
    layout: {
      xaxis: { title: { text: 'Wave vector' }, tickvals: [0, 1, 2], ticktext: ['Γ', 'K', 'Γ'] },
      yaxis: { title: { text: 'Energy (eV)' } },
    },
    _fullLayout: { xaxis: { type: 'linear', range: [0, 2] }, yaxis: { type: 'linear', range: [-4, 1] } },
    data: [trace],
  };
}

function harness(plot) {
  const calls = [];
  const ctx = {
    page: 'Bands',
    busy: false,
    changed: false,
    playing: false,
    stopped: false,
    warnings: 0,
    params: {},
    selected: [],
    data: {
      energies: [[1, 2, 3]],
      fermi: { value: 3.5, provenance: { source: 'DOSCAR' } },
      n_bands: 1,
      n_atoms: 2,
      projection_available: true,
      elements: ['C'],
    },
    settings: {
      energyMin: -10,
      energyMax: 10,
      reference: 'fermi',
      cell: true,
      bonds: false,
      ghosts: true,
      style: 'ball',
      showSurface: false,
      opacity: 0.5,
    },
    navigate: (page) => calls.push(page),
    apply: (changes, next) => calls.push({ changes, next }),
  };
  const module = { exports: {} };
  const document = { querySelectorAll: () => (plot ? [plot] : []), querySelector: () => null };
  vm.runInNewContext(source, { module, document });
  const { useViewTool, readDraft, draftDefaults } = module.exports;
  const request = async (method, args = {}) =>
    JSON.parse(JSON.stringify(await useViewTool(method, args, ctx)));
  return { request, ctx, calls, document, readDraft, draftDefaults };
}

test('shared charts describe the actual zoom, units, Fermi reference and bounded numeric samples', async () => {
  const t = {
    x: [0, 0.5, null, 2],
    y: [-3, 1.281273, 2, Infinity],
    customdata: [0, 0.7, 'do not share', [3, 4]],
    name: 'Projected band 1',
    text: ['do not share'],
  };
  const plot = chart(t),
    { request, ctx } = harness(plot);
  ctx.data.history = 'do not share';
  ctx.params.notes = 'do not share';
  const v = await request('get_view');
  assert.equal(v.settings.fermi, 3.5);
  assert.equal(v.settings.fermiSource, 'DOSCAR');
  assert.equal(v.plots[0].y.label, 'Energy (eV)');
  assert.deepEqual(v.plots[0].y.range, [-4, 1]);
  assert.deepEqual(v.plots[0].x.ticks[1], { at: 1, label: 'K' });
  const first = await request('get_plot_data', { limit: 2 });
  assert.equal(first.count, 4);
  assert.deepEqual(first.y, [-3, 1.281273]);
  assert.deepEqual(first.custom, [0, 0.7]);
  assert.equal(first.nextOffset, 2);
  const end = await request('get_plot_data', { snapshot: first.plot.snapshot, offset: first.nextOffset });
  assert.deepEqual(end.x, [null, 2]);
  assert.deepEqual(end.y, [2, null]);
  assert.deepEqual(end.custom, [null, [3, 4]]);
  assert.equal(end.nextOffset, null);
  assert.doesNotMatch(JSON.stringify([v, first, end]), /do not share/);
  plot.dataset.snapshot = '4';
  await assert.rejects(request('get_plot_data', { snapshot: 3 }), /refreshed/);
  await assert.rejects(request('get_plot_data', { offset: 4 }), /Offset/);
  t.visible = 'legendonly';
  await assert.rejects(request('get_plot_data'), /visible/);
});

test('heatmap paging crosses rows without dropping skewed cells or mislabelling units', async () => {
  const plot = chart({
    type: 'heatmap',
    x: [1, 4, 7],
    y: [3, 5],
    z: [
      [1, 2, 3],
      [4, 5, 6],
    ],
    colorbar: { title: { text: 'e/Å³' } },
  });
  const { request, ctx } = harness(plot);
  ctx.page = 'Charge';
  ctx.data = { source: 'CHGCAR', slice_reduced: true };
  ctx.params = { axis: 1, fraction: 0.8 };
  const data = await request('get_plot_data', { offset: 2, limit: 2 });
  assert.deepEqual(data.gridShape, [2, 3]);
  assert.deepEqual(data.x, [7, 1]);
  assert.deepEqual(data.y, [3, 5]);
  assert.deepEqual(data.z, [3, 4]);
  assert.equal(data.zLabel, 'e/Å³');
  assert.equal(data.settings.axis, 1);
  plot.data = [
    {
      type: 'scatter',
      x: [-1, 0.3],
      y: [5, 6],
      marker: { color: [0.1, 0.2], colorbar: { title: { text: 'e/Å³' } } },
    },
  ];
  const scatter = await request('get_plot_data');
  assert.deepEqual(scatter.markerValues, [0.1, 0.2]);
  assert.equal(scatter.markerLabel, 'e/Å³');
});

test('live convergence log axes return physical ranges and step indices', async () => {
  const plot = chart({
    name: '|ΔE|',
    x: [1, 2],
    y: [1e-4, 4e-5],
    customdata: [
      [3, 4],
      [3, 5],
    ],
  });
  plot._fullLayout.yaxis = { type: 'log', range: [-8, -3] };
  const { request, ctx } = harness(plot);
  ctx.page = 'Monitor';
  ctx.data = undefined;
  const values = await request('get_plot_data');
  assert.deepEqual(values.plot.y.range, [1e-8, 1e-3]);
  assert.deepEqual(values.custom, [
    [3, 4],
    [3, 5],
  ]);
});

test('view tools reject arbitrary parameters, unsupported pages, invalid controls and oversized arrays', async () => {
  const { request, calls, ctx } = harness();
  for (const args of [
    {},
    { page: 'Inputs' },
    { page: 'Submit' },
    { page: 'MD', frame: 1 },
    { frame: 0 },
    { energyMin: 10 },
    { energyMin: NaN },
    { reference: 'bad' },
    { energyMax: 3, execution: 'save' },
    { atoms: [0, 0] },
    { atoms: ['1'] },
    { atoms: Array(129).fill(0) },
    { atoms: [2], projection: 'weight' },
    { orbitals: ['**'], projection: 'weight' },
    { textureBand: 1, projection: 'x' },
    { wannier: true },
    JSON.parse('{"__proto__":{}}'),
  ])
    await assert.rejects(request('set_view', args));
  for (const args of [
    { plot: -1 },
    { plot: 1.5 },
    { offset: Infinity },
    { trace: '2' },
    { limit: 0 },
    { limit: 513 },
    { history: true },
  ])
    await assert.rejects(request('get_plot_data', args));
  await assert.rejects(request('save'));
  await assert.rejects(request('get_view', { path: '/tmp/other' }));
  await assert.rejects(request('capture_figure', { plot: 0, viewer: true }));
  ctx.data.fermi = undefined;
  assert.equal((await request('get_view')).settings.reference, 'absolute');
  await assert.rejects(request('set_view', { reference: 'fermi' }));
  assert.equal(calls.length, 0);
});

test('set_view only applies validated controls for the current tab and respects busy state', async () => {
  const { ctx, request, calls, document } = harness();
  await request('set_view', {
    energyMin: -2,
    energyMax: 3,
    reference: 'absolute',
    projection: 'weight',
    orbitals: ['pz'],
    atoms: [1],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
    changes: { energyMin: -2, energyMax: 3, reference: 'absolute' },
    next: {
      wannier: false,
      projection: { element: '', atoms: [1], orbitals: ['pz'] },
      projectionDisplay: 'weight',
      textureBand: 1,
    },
  });
  await request('set_view', { page: 'MD' });
  assert.equal(calls[1], 'MD');
  ctx.page = 'MD';
  ctx.data = { n_frames: 8, frame: 0 };
  ctx.viewer = { orient: (key) => calls.push(key), camera: () => ({ zoom: 2 }) };
  await request('set_view', { frame: 7, cell: false });
  assert.equal(calls[2].next.frame, 7);
  assert.equal(calls[2].changes.cell, false);
  await assert.rejects(request('set_view', { frame: 8 }));
  await request('set_view', { direction: 'c*' });
  assert.equal(calls[3], 'c*');
  ctx.busy = true;
  await assert.rejects(request('set_view', { page: 'MD' }));
  ctx.busy = false;
  ctx.page = 'Submit';
  await assert.rejects(request('set_view', { page: 'Bands' }));
  ctx.page = 'Bands';
  document.querySelector = (key) => key === 'dialog[open]';
  await assert.rejects(request('set_view', { page: 'Structure' }));
  assert.equal(calls.length, 4);
});

test('agent cannot overwrite unsaved projection filters and can recover a failed overlay', async () => {
  const { ctx, request, calls, document } = harness();
  document.querySelector = (key) => key.includes('projection-draft');
  await assert.rejects(request('set_view', { page: 'MD' }), /Apply projection/);
  assert.equal(calls.length, 0);
  document.querySelector = () => null;
  ctx.params = { projection: { orbitals: ['invalid'] }, wannier: true };
  ctx.data = undefined;
  assert.match((await request('get_view')).recovery, /plain bands/);
  await assert.rejects(request('set_view', { projection: 'none', orbitals: ['invalid'] }));
  await request('set_view', { projection: 'none' });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ changes: {}, next: {} }]);
});

test('job drafts only prefill resource fields and use trusted profile settings', () => {
  const { ctx, readDraft, draftDefaults } = harness();
  const draft = { template: 'vasp_ncl', name: 'test-soc', nodes: 1, tasks: 10, memory: 16, hours: 8 };
  const templates = {
    templates: [{ id: 'vasp_ncl' }],
    defaults: { account: 'example', partition: 'standard', modules: 'vasp/6', executable: '/opt/vasp_std' },
  };
  const initial = draftDefaults({ options: readDraft(draft, ctx), templates });
  assert.deepEqual(JSON.parse(JSON.stringify(initial)), {
    ...templates.defaults,
    ...draft,
    executable: '/opt/vasp_ncl',
  });
  for (const change of [
    { modules: 'other' },
    { account: 'other' },
    { executable: 'other' },
    { name: 'a;b' },
    { template: 'sbatch' },
    { tasks: 5.5 },
    { nodes: 0 },
    { memory: 4097 },
    { hours: 337 },
  ])
    assert.throws(() => readDraft({ ...draft, ...change }, ctx));
  assert.throws(() => draftDefaults({ options: { ...draft, template: 'vasp_gam' }, templates }));
  for (const page of ['History', 'Submit', 'Validate', 'Editor'])
    assert.throws(() => readDraft(draft, { ...ctx, page }));
});
