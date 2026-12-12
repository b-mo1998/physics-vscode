export type JobOptions = {
  template: string;
  name: string;
  account: string;
  partition: string;
  nodes: number;
  tasks: number;
  memory: number;
  hours: number;
  modules: string;
  executable?: string;
};
export const templates = [
  { id: 'vasp_std', name: 'VASP standard (MPI)' },
  { id: 'vasp_gam', name: 'VASP Gamma only (MPI)' },
  { id: 'vasp_ncl', name: 'VASP noncollinear / SOC (MPI)' },
];
export function scriptFor(o: JobOptions, profile: 'HPC3' | 'Slurm' = 'Slurm') {
  if (!templates.some((t) => t.id === o.template)) throw Error('Choose a VASP template.');
  for (const key of ['name', 'account', 'partition'] as const)
    if (typeof o[key] !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(o[key]))
      throw Error(`Invalid ${key}. Use letters, numbers, dots, underscores or hyphens.`);
  for (const [key, max] of [
    ['nodes', 128],
    ['tasks', 1024],
    ['memory', 4096],
    ['hours', 336],
  ] as const)
    if (!Number.isInteger(o[key]) || o[key] < 1 || o[key] > max)
      throw Error(`${key} must be an integer from 1 to ${max}.`);
  if (typeof o.modules !== 'string' || !o.modules.trim())
    throw Error('Enter the CPU modules used to run VASP on your cluster.');
  if (/cuda|gpu/i.test(o.modules))
    throw Error(
      'These templates use CPU MPI VASP. Select a CPU module. GPU submission requires a separate resource template.',
    );
  const modules = o.modules.trim().split(/\s+/);
  if (!modules.length || modules.some((m) => !/^[A-Za-z0-9][A-Za-z0-9_./+-]*$/.test(m)))
    throw Error('Enter the exact available VASP module name (and dependencies if required).');
  const executable = o.executable?.trim() || o.template;
  if (!/^(?:vasp_(?:std|gam|ncl)|\/[A-Za-z0-9_./+-]+)$/.test(executable))
    throw Error('Executable must be a VASP variant or a plain absolute path.');
  const variant = executable.split('/').at(-1);
  if (templates.some((t) => t.id === variant) && variant !== o.template)
    throw Error('The VASP executable does not match the selected template. Check the executable path.');
  const central = profile === 'HPC3' && modules.some((m) => m.startsWith('vasp/'));
  return `#!/bin/bash -l
# Physics · ${profile} CPU MPI${profile === 'HPC3' ? '\n# Based on https://rcic.uci.edu/slurm/examples.html#vasp' : ''}
#SBATCH --job-name=${o.name}
#SBATCH --account=${o.account}
#SBATCH --partition=${o.partition}
#SBATCH --nodes=${o.nodes}
#SBATCH --ntasks-per-node=${o.tasks}
#SBATCH --cpus-per-task=1
${central ? '#SBATCH --constraint=mlx5_ib' : ''}
#SBATCH --mem=${o.memory}G
#SBATCH --time=${o.hours}:00:00
#SBATCH --output=slurm-%j.out
#SBATCH --error=slurm-%j.err
set -euo pipefail
cd "$SLURM_SUBMIT_DIR"
module purge
module load ${modules.map((m) => `'${m}'`).join(' ')}
export OMP_NUM_THREADS=1
export MKL_NUM_THREADS=1
export OPENBLAS_NUM_THREADS=1
${central ? 'export UCX_TLS=rc,mm\nexport UCX_NET_DEVICES=mlx5_0:1' : ''}
command -v ${executable}
mpirun -np "$SLURM_NTASKS" ${central ? '-mca pml ucx ' : ''}${executable}
`;
}
