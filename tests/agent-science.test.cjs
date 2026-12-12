const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { promisify } = require('node:util');
const { buildSync } = require('esbuild');

const script = buildSync({
  entryPoints: ['extension/src/agentScience.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['vscode'],
  write: false,
}).outputFiles[0].text;

const uri = (fsPath) => ({ fsPath, scheme: 'file', toString: () => fsPath });
const data = (p) => ({
  directory: p,
  capabilities: { available: ['structure', 'bands'] },
  issues: [],
  metadata: {},
  files: [{ name: 'POTCAR', role: 'potcar', path: path.join(p, 'POTCAR') }],
});
const monitor = {
  status: 'unknown',
  sources: { OSZICAR: { progress: 1 } },
  energy: [
    { step: 1, F: -5 },
    { step: 2, F: -6 },
  ],
  electronic: [],
  forces: [],
  notices: [],
  energy_source: 'OSZICAR',
};
async function harness(t) {
  const base = await fs.mkdtemp(path.join(tmpdir(), 'physics-agent-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const folder = await fs.realpath(base);
  const run = uri(folder),
    runs = new Map([['run_1', run]]);
  const vscode = { workspace: { isTrusted: true, textDocuments: [] }, env: { remoteName: undefined } };
  const calls = [],
    commands = [];
  const backend = {
    async request(method, args) {
      calls.push([method, args]);
      if (method === 'discover') return data(args.path);
      if (method === 'monitor') return { ...monitor, scheduler: args.scheduler };
      throw Error('Unexpected backend operation ' + method);
    },
  };
  const child = { execFile: () => {} };
  child.execFile[promisify.custom] = async (file, args) => {
    commands.push([file, args]);
    return {
      stdout:
        '421_3|RUNNING|2:00|1:00:00|58:00|4|gpu:1|gpu|node|' +
        folder +
        '\n' +
        '999|PENDING|0|2:00|2:00|2|gpu:1|gpu|Resources|' +
        folder +
        '-other\n',
    };
  };
  const module = { exports: {} };
  vm.runInNewContext(script, {
    module,
    exports: module.exports,
    require: (id) => (id === 'vscode' ? vscode : id === 'node:child_process' ? child : require(id)),
    process: { platform: 'linux' },
    Buffer,
  });
  const call = (name, args = {}) => module.exports.runScienceTool(name, args, run, backend, runs);
  return { vscode, base, folder, run, runs, backend, commands, calls, call, ...module.exports };
}

test('only trusted host selections and documented arguments can reach the science backend', async (t) => {
  const h = await harness(t);
  assert.equal(h.scienceTools.length, 7);
  for (const tool of h.scienceTools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    await assert.rejects(h.call(tool.name, { path: '../other' }));
  }
  await assert.rejects(h.call('history', { action: 'list' }));
  await assert.rejects(h.call('inspect_band_structure', { offset: -1 }));
  await assert.rejects(h.call('inspect_calculation', { limit: '1' }));
  await assert.rejects(h.call('check_job_status', { limit: 100000 }));
  await assert.rejects(h.call('validate_inputs', { inspect_potcar: true }));
  await assert.rejects(h.call('read_inputs', { file: 'POTCAR' }));
  await assert.rejects(h.call('read_inputs', { file: '../INCAR' }));
  await assert.rejects(h.call('read_research_notes', { beforeId: 0 }));
  await assert.rejects(h.assertScienceRun({ ...h.run, scheme: 'https' }));
  h.vscode.workspace.isTrusted = false;
  await assert.rejects(h.call('check_job_status'), /trust/);
  await assert.rejects(h.call('read_inputs', { file: 'INCAR' }), /trust/);
  assert.equal(h.calls.length + h.commands.length, 0);
});

test('saved UTF-8 inputs paginate by code point and preserve the SHA-256 of all original bytes', async (t) => {
  const h = await harness(t);
  const source = '# ⚛️ 🧪\r\nENCUT = 450\r\n';
  const input = path.join(h.folder, 'INCAR');
  await fs.writeFile(input, source);
  const a = await h.call('read_inputs', { file: 'INCAR', limit: 6 });
  const b = await h.call('read_inputs', { file: 'INCAR', offset: a.nextOffset });
  assert.equal(b.nextOffset, null);
  assert.equal(a.text + b.text, source);
  assert.equal(a.sha256, createHash('sha256').update(source).digest('hex'));
  assert.equal(b.sha256, a.sha256);
  h.vscode.workspace.textDocuments.push({ isDirty: true, uri: uri(input) });
  await assert.rejects(h.call('read_inputs', { file: 'INCAR' }), /unsaved/);
  h.vscode.workspace.textDocuments = [];
  await fs.writeFile(input, Buffer.from([0x80]));
  await assert.rejects(h.call('read_inputs', { file: 'INCAR' }));
  await fs.writeFile(input, Buffer.alloc(128 * 1024 + 1));
  await assert.rejects(h.call('read_inputs', { file: 'INCAR' }), /128 KiB/);
  assert.equal(h.calls.length, 0);
});

test('unshared symbolic link targets and multiply linked inputs cannot supply agent data', async (t) => {
  const h = await harness(t);
  const extra = await fs.mkdtemp(path.join(tmpdir(), 'physics-outside-'));
  t.after(() => fs.rm(extra, { recursive: true, force: true }));
  const hidden = path.join(extra, 'outside');
  await fs.writeFile(hidden, 'other run');
  try {
    await fs.symlink(hidden, path.join(h.folder, 'POTCAR'), 'file');
  } catch (e) {
    if (e.code === 'EPERM') return t.skip('No symlink privilege');
    throw e;
  }
  await h.assertScienceRun(h.run);
  await fs.link(hidden, path.join(h.folder, 'INCAR'));
  await assert.rejects(h.call('read_inputs', { file: 'INCAR' }), /unlinked/);
  const image = path.join(h.folder, 'neb', '01');
  await fs.mkdir(image, { recursive: true });
  await fs.symlink(hidden, path.join(image, 'POSCAR'), 'file');
  await assert.rejects(h.call('inspect_calculation'), /symbolic link/);
  assert.equal(h.calls.length, 0);
});

test('research notes use only the notes query, validation skips POTCAR and excludes raw tags', async (t) => {
  const h = await harness(t);
  h.backend.request = async (method, p) => {
    if (method === 'history') {
      assert.equal(p.action, 'research_notes');
      assert.equal(p.payload.before_id, 5);
      return { notes: [{ id: 2, timestamp: 17, text: 'charged', private: 'secret' }], next_before_id: 2 };
    }
    assert.equal(method, 'validate');
    assert.equal(p.inspect_potcar, false);
    return {
      errors: 0,
      warnings: 1,
      tags: { SYSTEM: 'secret' },
      issues: [{ code: 'ISTART', edits: { ISTART: '0' }, detail: 'secret' }],
    };
  };
  const a = await h.call('read_research_notes', { beforeId: 5 });
  assert.equal(a.notes[0].text, 'charged');
  assert.equal(a.nextBeforeId, 2);
  const b = await h.call('validate_inputs');
  assert.equal(b.issues[0].suggestedChanges.ISTART, '0');
  assert.match(b.scope, /POTCAR checks excluded/);
  assert(!JSON.stringify([a, b]).includes('secret'));
});

test('bands return absolute file energies, labels, provenance and independent spin/k/band slices', async (t) => {
  const h = await harness(t);
  h.backend.request = async (method, p) => {
    if (method === 'discover') return data(p.path);
    assert.equal(p.page, 'bands');
    return {
      energies: [
        [
          [0, 1],
          [1, 2],
        ],
        [
          [2, 3],
          [3, 4],
        ],
      ],
      x: [0, 1],
      line_mode: true,
      n_bands: 2,
      n_kpoints: 2,
      labels: [{ index: 0, label: 'Γ', position: 0 }],
      segment_breaks: [],
      issues: [],
      fermi: { value: 1, provenance: { source: 'DOSCAR' } },
      gap: { gap: 1, vbm: 1, cbm: 2, vbm_kpoint: 0, cbm_kpoint: 1 },
      dos: { secret: true },
    };
  };
  const b = await h.call('inspect_band_structure', { spin: 1, offset: 1, limit: 1, bandLimit: 1 });
  assert.equal(b.samples[0].energies_eV[0], 3);
  assert.equal(b.nextOffset, null);
  assert.equal(b.nextBandOffset, 1);
  assert.equal(b.sampledGap.direct, false);
  assert.equal(b.fermiSource.source, 'DOSCAR');
  assert.equal(b.labels[0].label, 'Γ');
  assert(!JSON.stringify(b).includes('secret'));
  await assert.rejects(h.call('inspect_band_structure', { bandOffset: 2 }));
});

test('structure data omits raw inputs, respects inconsistent OUTCAR and does not record history', async (t) => {
  const h = await harness(t);
  h.backend.request = async (method, p) => {
    if (method === 'discover') {
      const info = data(p.path);
      info.metadata.incar_tags = { SYSTEM: 'secret' };
      info.files.push({ name: 'OUTCAR', path: path.join(h.folder, 'OUTCAR'), role: 'outcar', usable: false });
      return info;
    }
    if (method === 'monitor') {
      assert.equal(p.record, false);
      assert.equal(p.trust_outcar, false);
      return monitor;
    }
    assert.equal(p.page, 'structure');
    return {
      species: ['C', 'Si'],
      n_atoms: 2,
      frac_coords: [
        [0, 0, 0],
        [0.5, 0.5, 0.5],
      ],
      sites: [{ secret: true }],
    };
  };
  const result = await h.call('inspect_calculation', { offset: 1, limit: 1 });
  assert.equal(result.structure.sites[0].species, 'Si');
  assert(!JSON.stringify(result).match(/secret|POTCAR/));
  assert.equal(h.commands.length, 0);
});

test('job checks call only squeue in Linux SSH windows and restrict output to the exact working directory', async (t) => {
  const h = await harness(t);
  const local = await h.call('check_job_status', { limit: 1 });
  assert.equal(h.commands.length, 0);
  assert.equal(local.ionic[0].F, -6);
  assert.equal(local.ionic.length, 1);
  h.vscode.env.remoteName = 'ssh-remote';
  const remote = await h.call('check_job_status');
  assert.deepEqual(
    h.commands.map(([cmd]) => cmd),
    ['squeue'],
  );
  assert.equal(remote.scheduler.job_id, '421_3');
  assert.equal(remote.scheduler.jobs.length, 1);
  assert.equal(remote.scheduler.jobs[0].cpus, '4');
  assert(h.calls.filter(([name]) => name === 'monitor').every(([, p]) => p.record === false));
});

test('comparison accepts only shared keys, always includes current run and distinguishes incompatible paths', async (t) => {
  const h = await harness(t);
  const other = path.join(h.folder, 'other');
  await fs.mkdir(other);
  h.runs.set('run_2', uri(other));
  await assert.rejects(h.call('compare_calculations', { keys: [other] }));
  await assert.rejects(h.call('compare_calculations', { keys: ['run_1'] }));
  assert.equal(h.calls.length, 0);
  h.backend.request = async (method, p) => {
    assert.equal(method, 'compare');
    return {
      atoms: 2,
      formula: 'C2',
      notices: [],
      bands: { path_hash: p.path === other ? 'B' : 'A', energies: ['secret'] },
    };
  };
  const result = await h.call('compare_calculations', { keys: ['run_2'] });
  assert.equal(result.runs.length, 2);
  assert.equal(result.sameSampledPath, false);
  assert.equal(result.sameComposition, true);
  assert(!JSON.stringify(result).includes('secret'));
});
