const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  vm = require('node:vm'),
  path = require('node:path');
const { buildSync } = require('esbuild');
function load(file, vscode = {}, modules = {}) {
  const script = buildSync({
    entryPoints: ['extension/' + file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
  }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(script, {
    module,
    exports: module.exports,
    require: (id) => (id === 'vscode' ? vscode : (modules[id] ?? require(id))),
    process,
    Buffer,
    setTimeout,
    clearTimeout,
  });
  return module.exports;
}
const { overlay, summaryCSV } = load('webview/comparison.ts');
const run = (id = 'one', shift = 1) => ({
  key: id,
  path: '/calc/' + id,
  data: {
    fermi: shift,
    formula: 'Si2',
    notices: [],
    bands: {
      line_mode: true,
      path_hash: 'ab',
      energies: [
        [
          [1, 3],
          [2, 4],
        ],
      ],
      labels: [],
      x: [0, 0.5],
      segment_breaks: [1],
    },
    dos: {
      energies: [1, 3],
      total: [
        [1, 3],
        [4, 8],
      ],
    },
    convergence: [{ step: 1, F: -20 }],
  },
});

test('energy references, independent offsets and missing Fermi values', () => {
  const a = run(),
    b = run('two', 2),
    c = run('three', null);
  const { traces, warnings } = overlay([a, b, c], 'Bands', true);
  assert.equal(traces.length, 2);
  assert.equal(warnings.length, 1);
  assert.deepEqual([...traces[0].y], [0, null, 1, null, 2, null, 3, null]);
  assert.deepEqual([...traces[1].y], [-1, null, 0, null, 1, null, 2, null]);
  assert.equal(overlay([a, b, c], 'Bands', false).traces.length, 3);
});
test('exclude incompatible paths, mirror spin once, retain full energy', () => {
  const a = run(),
    b = run('two');
  b.data.bands.path_hash = 'cd';
  assert.equal(overlay([a, b], 'Bands', true).traces.length, 1);
  const d = overlay([a, b], 'DOS', true);
  assert.equal(d.traces.length, 4);
  assert.deepEqual([...d.traces[1].y], [-4, -8]);
  assert.deepEqual(overlay([a], 'Convergence', true).traces[0].y, [-20]);
});
test('summary CSV escapes notes, guards formulas, preserves numerical negatives and raw precision', () => {
  const a = run();
  a.data.notices = ['=A1"'];
  a.data.energy = -19.43216789;
  const c = summaryCSV([a]);
  assert.match(c, /-19.43216789/);
  assert.ok(c.includes("'=A1"));
});
test('HPC3 project and scheduler mount aliases match without prefix matching', () => {
  const { sameDirectory } = load('src/workflows.ts');
  assert.ok(sameDirectory('/dfs6b/pub/a/vasp/', '/pub/a/vasp'));
  assert.ok(!sameDirectory('/dfs6b/pub/a/vasp-other', '/pub/a/vasp'));
});
test('example contains an actual K-point crossing and no submission data', () => {
  const f = load('src/example.ts').exampleFiles();
  assert.ok(!f.POTCAR && !f.INCAR);
  const lines = f.EIGENVAL.trim().split('\n');
  assert.equal(lines[5], '2 123 2');
  assert.ok(Math.abs(+lines[8 + 4 * 40].split(' ')[1]) < 1e-6);
});
test('export dialog cancellation does not write and invalid extensions are rejected', async () => {
  const { exportData } = load('src/panels.ts', { window: { showSaveDialog: async () => undefined } });
  await assert.rejects(exportData(undefined, { name: 'my.sh', content: 'x' }));
  assert.equal(await exportData(undefined, { name: 'graphene.csv', content: 'x' }), false);
});
test('all user-facing command IDs are distinct across the two extensions', () => {
  const commands = ['extension', 'extension-hpc'].flatMap((d) =>
    require('../' + d + '/package.json').contributes.commands.map((c) => c.command),
  );
  assert.equal(new Set(commands).size, commands.length);
});

test('HPC3 can borrow the optional companion account, never a hard-coded binary', async () => {
  const cfg = { 'job.modules': 'intel/2022.2 openmpi/4.1.2/intel.2022.2' };
  const vscode = {
    env: { remoteName: 'ssh-remote' },
    workspace: { getConfiguration: () => ({ get: (key) => cfg[key] }) },
    commands: {
      executeCommand: async (key) => {
        assert.equal(key, 'physics.hpc.jobAccount');
        return 'lab';
      },
    },
  };
  const { jobDefaults, clusterProfile } = load('src/workflows.ts', vscode, {
    'node:os': { hostname: () => 'hpc3-l18-04' },
  });
  assert.equal(clusterProfile(), 'HPC3');
  assert.equal((await jobDefaults()).account, 'lab');
  assert.equal((await jobDefaults()).executable, undefined);
  cfg['job.profile'] = 'slurm';
  assert.equal(clusterProfile(), 'Slurm');
  assert.equal((await jobDefaults()).account, undefined);
  cfg['job.modules'] = 'vasp/6.4';
  assert.equal((await jobDefaults()).executable, undefined);
  cfg['job.account'] = 'other';
  cfg['job.executable'] = '/my/bin/vasp_std';
  assert.equal((await jobDefaults()).account, 'other');
  assert.equal((await jobDefaults()).executable, cfg['job.executable']);
});
test('a preview rejects a template that would run a different VASP binary', () => {
  const { scriptFor } = load('src/jobs.ts');
  assert.throws(
    () =>
      scriptFor({
        template: 'vasp_ncl',
        name: 'test',
        account: 'research',
        partition: 'standard',
        nodes: 1,
        tasks: 4,
        memory: 8,
        hours: 1,
        modules: 'intel/2022.2',
        executable: '/home/user/bin/vasp_std',
      }),
    /does not match/,
  );
});
