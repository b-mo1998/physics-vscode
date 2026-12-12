const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const code = buildSync({
  entryPoints: ['extension/src/jobs.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
}).outputFiles[0].text;
const m = { exports: {} };
vm.runInNewContext(code, { module: m, exports: m.exports });
const { scriptFor, templates } = m.exports;
const base = {
  template: 'vasp_std',
  name: 'test',
  account: 'LAB_ACCOUNT',
  partition: 'standard',
  nodes: 1,
  tasks: 4,
  memory: 8,
  hours: 1,
  modules: 'vasp/6.4.3',
};
test('all templates produce valid shell syntax with explicit resource directives', () => {
  for (const t of templates) {
    const script = scriptFor({ ...base, template: t.id });
    execFileSync('bash', ['-n'], { input: script });
    assert.match(script, /#SBATCH --ntasks-per-node=4/);
    assert.match(script, new RegExp('command -v ' + t.id));
    assert.match(script, /set -euo pipefail/);
  }
});
test('job options cannot inject shell commands or Slurm directives', () => {
  for (const key of ['name', 'account', 'partition', 'modules'])
    for (const value of ['x\n#SBATCH --nodes=80', 'x;touch /tmp/pwn', '$(id)', '`id`'])
      assert.throws(() => scriptFor({ ...base, [key]: value }));
  for (const value of [0, -1, 1.5, Infinity, 20000])
    assert.throws(() => scriptFor({ ...base, nodes: value }));
});

test('personal executable is validated and central VASP gets required interconnect settings', () => {
  const s = scriptFor({
    ...base,
    modules: 'intel/2022.2 openmpi/4.1.2/intel.2022.2',
    executable: '/data/home/vasp/bin/vasp_std',
  });
  assert.match(s, /mpirun .* \/data\/home\/vasp\/bin\/vasp_std/);
  for (const executable of ['/bin/vasp;id', '$(id)', 'relative/vasp', '/bin/vasp\nid'])
    assert.throws(() => scriptFor({ ...base, executable }));
  assert.match(scriptFor(base, 'HPC3'), /--constraint=mlx5_ib/);
  assert.match(scriptFor(base, 'HPC3'), /UCX_TLS=rc,mm/);
});

test('portable CPU template omits HPC3-specific constraints and requires explicit settings', () => {
  assert.doesNotMatch(scriptFor(base), /HPC3|mlx5|UCX_|uci.edu/);
  for (const field of ['partition', 'account', 'modules'])
    assert.throws(() => scriptFor({ ...base, [field]: undefined }));
});
