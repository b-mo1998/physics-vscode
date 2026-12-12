import * as vscode from 'vscode';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify, TextDecoder } from 'node:util';
import { userInfo } from 'node:os';
import type { Backend } from './backend';
import { clusterProfile, sameDirectory } from './workflows';

import { inputNames, inputLimit, scienceTools } from './agentSchema';
export { scienceTools } from './agentSchema';
const responseLimit = 96 * 1024;
const exec = promisify(execFile);

function validateRequest(name: string, params: any) {
  const spec = scienceTools.find((t) => t.name === name)?.inputSchema;
  if (!spec || !params || typeof params !== 'object' || Array.isArray(params))
    throw Error('Unknown science tool or invalid arguments.');
  for (const key of spec.required)
    if (!Object.hasOwn(params, key)) throw Error('Missing argument ' + key + '.');
  for (const [key, value] of Object.entries(params)) {
    if (!Object.hasOwn(spec.properties, key)) throw Error('Unsupported science tool argument.');
    const rule = spec.properties[key];
    if (
      rule.type === 'integer' &&
      !(
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= rule.minimum &&
        value <= rule.maximum
      )
    )
      throw Error('Invalid ' + key + '. ' + rule.description);
    if (rule.enum && !rule.enum.includes(value)) throw Error('Choose INCAR, KPOINTS or POSCAR.');
    if (
      rule.type === 'array' &&
      (!Array.isArray(value) ||
        !value.length ||
        value.length > rule.maxItems ||
        value.some((v) => typeof v !== 'string' || !v || v.length > rule.items.maxLength) ||
        new Set(value).size !== value.length)
    )
      throw Error('Choose up to five distinct calculation keys.');
  }
}

// Phonopy searches two levels below the opened directory, then looks one level
// deeper for optional supplements. Other readers cover only aliases and images.
// Check directory entries without reading scientific file contents or following
// links. Never traverse a whole research tree in response to an agent request.
export async function assertScienceRun(run: vscode.Uri) {
  if (!vscode.workspace.isTrusted) throw Error('Review workspace trust before sharing a calculation.');
  if (
    !['file', 'vscode-remote'].includes(run.scheme) ||
    !path.isAbsolute(run.fsPath) ||
    path.parse(run.fsPath).root === path.resolve(run.fsPath)
  )
    throw Error('Select a single calculation folder on the current host.');
  const root = await fs.lstat(run.fsPath);
  if (!root.isDirectory() || root.isSymbolicLink())
    throw Error('Share the actual calculation directory instead of a symbolic link.');
  let remaining = 25000;
  const queue: Array<[string, number]> = [[run.fsPath, 0]];
  const started = Date.now();
  for (let i = 0; i < queue.length; i++) {
    const [folder, depth] = queue[i];
    if (queue.length > 1024 || Date.now() - started > 5000)
      throw Error('This project is too large to check. Share an individual calculation folder.');
    const entries = await fs.readdir(folder, { withFileTypes: true });
    remaining -= entries.length;
    if (remaining < 0) throw Error('Choose one calculation instead of a large project directory.');
    const descend =
      depth < 2 ||
      (depth === 2 &&
        entries.some((e) =>
          /^(?:band\.ya?ml|mesh\.ya?ml|total_dos\.dat|dos\.dat|FORCE_CONSTANTS|FORCE_SETS)$/.test(e.name),
        ));
    for (const entry of entries) {
      // A POTCAR link to a library file is common. Never open the target.
      // A directory alias could expose an external phonon project, so reject it.
      if (entry.name.toUpperCase() === 'POTCAR' && entry.isSymbolicLink()) {
        const target = await fs.stat(path.join(folder, entry.name)).catch((e) => {
          if (e.code !== 'ENOENT') throw e;
        });
        if (!target || target.isFile()) continue;
      }
      if (entry.isSymbolicLink()) {
        // An unrelated link cannot be selected as an input or used as a
        // directory by the readers beyond the Phonopy search depth.
        if (
          depth === 3 &&
          !/^(?:(?:band|mesh|phonopy|phonopy_disp)\.ya?ml|(?:total_|projected_|partial_)?dos\.dat|FORCE_(?:CONSTANTS|SETS)|POSCAR(?:-unitcell)?|SPOSCAR)$/i.test(
            entry.name,
          )
        )
          continue;
        throw Error(
          'This folder contains a symbolic link. Share a self-contained calculation with regular files.',
        );
      }
      if (entry.isDirectory()) {
        if (descend && !entry.name.startsWith('.')) queue.push([path.join(folder, entry.name), depth + 1]);
      } else if (
        !entry.isFile() &&
        /^(?:INCAR|KPOINTS|OUTCAR|OSZICAR|POSCAR|CONTCAR|EIGENVAL|DOSCAR|PROCAR|WAVECAR|CHG.*)$/i.test(
          entry.name,
        )
      )
        throw Error('Scientific input and output paths must be regular files.');
    }
  }
}

const trim = (v: unknown, size = 500) => (typeof v === 'string' ? v.slice(0, size) : v);
const issue = (v: any) => ({
  code: trim(v.code, 96),
  severity: v.severity,
  source: trim(v.source, 160),
  message: trim(v.message, 700),
});
const next = (start: number, count: number, total: number) => (start + count < total ? start + count : null);
const byteLength = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
function checkSaved(folder: string, names: string[]) {
  for (const document of vscode.workspace.textDocuments) {
    const file = document.uri.fsPath;
    if (
      document.isDirty &&
      names.includes(path.basename(file).toUpperCase()) &&
      path.resolve(path.dirname(file)) === path.resolve(folder)
    )
      throw Error(
        'An input has unsaved changes. Save or discard the changes before reading this calculation.',
      );
  }
}

export async function readInput(
  folder: string,
  { file, offset = 0, limit = 8192 }: { file: string; offset?: number; limit?: number },
) {
  if (!inputNames.includes(file)) throw Error('Choose INCAR, KPOINTS or POSCAR.');
  checkSaved(folder, [file]);
  const target = path.join(folder, file);
  const stat = await fs.lstat(target);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > inputLimit)
    throw Error('Choose a regular unlinked input of at most 128 KiB.');
  const fd = await fs.open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
  );
  try {
    const current = await fd.stat();
    const same = (s: typeof current) =>
      s.isFile() &&
      s.nlink === 1 &&
      s.dev === stat.dev &&
      s.ino === stat.ino &&
      s.size === stat.size &&
      s.ctimeMs === stat.ctimeMs;
    if (!same(current)) throw Error('Input changed while opening it. Retry.');
    const bytes = Buffer.alloc(current.size);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await fd.read(bytes, count, bytes.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== bytes.length || !same(await fd.stat()) || !same(await fs.lstat(target)))
      throw Error('Input changed while reading. Retry.');
    checkSaved(folder, [file]);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw Error('Input must be a UTF-8 text file.');
    const chars = Array.from(text);
    if (offset > chars.length) throw Error('Character offset exceeds input length.');
    return {
      file,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      text: chars.slice(offset, offset + limit).join(''),
      characters: chars.length,
      offset,
      nextOffset: next(offset, limit, chars.length),
    };
  } finally {
    await fd.close();
  }
}

function bands(data: any, { spin = 0, offset = 0, limit = 16, bandOffset = 0, bandLimit = 12 }: any) {
  const channel = data.energies[spin];
  if (!channel || offset >= data.n_kpoints || bandOffset >= data.n_bands)
    throw Error('Choose an available spin, band and k-point. Indices start at zero.');
  const gap = data.gap;
  return {
    source: data.source,
    energies: 'eV as written to EIGENVAL, before any plot reference shift',
    fermi_eV: data.fermi?.value ?? null,
    fermiSource: data.fermi?.provenance ?? null,
    sampledGap: gap
      ? {
          gap_eV: gap.gap,
          vbm_eV: gap.vbm,
          cbm_eV: gap.cbm,
          vbmKpoint: gap.vbm_kpoint,
          cbmKpoint: gap.cbm_kpoint,
          direct: gap.vbm_kpoint === gap.cbm_kpoint,
        }
      : null,
    caveat: gap
      ? 'Sampled k-points only. Directness compares sampled indices.'
      : 'No reliable sampled gap. Do not assume zero gap or infer a metal from missing data.',
    lineMode: data.line_mode,
    xAxis: data.x_title,
    labels: data.labels
      .slice(0, 128)
      .map((v: any) => ({ index: v.index, x: v.position, label: trim(v.label, 48) })),
    labelCount: data.labels.length,
    segmentBreaks: data.segment_breaks.filter((i: number) => i >= offset && i < offset + limit),
    spins: data.energies.length,
    kpoints: data.n_kpoints,
    bands: data.n_bands,
    spin,
    offset,
    bandOffset,
    nextOffset: next(offset, limit, data.n_kpoints),
    nextBandOffset: next(bandOffset, bandLimit, data.n_bands),
    samples: channel.slice(offset, offset + limit).map((row: number[], i: number) => ({
      index: offset + i,
      x: data.x[offset + i],
      energies_eV: row.slice(bandOffset, bandOffset + bandLimit),
    })),
    issues: data.issues.slice(0, 12).map(issue),
    projectionsAvailable: data.projection_available,
    wannierAvailable: data.wannier_available,
  };
}

async function scheduler(folder: string) {
  if (vscode.env.remoteName !== 'ssh-remote' || process.platform !== 'linux')
    return { state: '', message: 'Slurm requires a Linux SSH workspace. Showing file evidence only.' };
  try {
    const hpc3 = clusterProfile() === 'HPC3';
    const canonical = await fs.realpath(folder);
    const matches = (candidate: string) =>
      candidate === folder ||
      candidate === canonical ||
      (hpc3 &&
        candidate.trim() === candidate &&
        folder.trim() === folder &&
        sameDirectory(candidate, folder, true));
    const { stdout } = await exec(
      'squeue',
      ['-h', '-r', '-u', userInfo().username, '-o', '%i|%T|%M|%l|%L|%C|%b|%P|%R|%Z'],
      {
        timeout: 12000,
        maxBuffer: 1024 ** 2,
      },
    );
    const jobs = stdout
      .split('\n')
      .map((s) => s.split('|'))
      .filter((v) => /^\d+(?:_\d+)?$/.test(v[0]) && matches(v.slice(9).join('|')))
      .map(([id, state, elapsed, wallLimit, remaining, cpus, gres, partition, reasonOrNodes]) => ({
        id,
        state,
        elapsed,
        wallLimit,
        remaining,
        cpus,
        gres,
        partition,
        reasonOrNodes: trim(reasonOrNodes, 160),
      }));
    const source = 'squeue / exact working directory';
    if (jobs.length === 1) return { source, job_id: jobs[0].id, state: jobs[0].state, jobs };
    return {
      source,
      jobs: jobs.slice(0, 20),
      matchingJobs: jobs.length,
      state: '',
      message: jobs.length
        ? 'Multiple jobs share the folder. Files cannot be attributed to one job.'
        : 'No current job matched. Queue absence alone cannot establish completion.',
    };
  } catch {
    return { state: '', message: 'Slurm query failed. Running status is unverified.' };
  }
}

function monitorSummary(data: any, limit: number) {
  const incomplete = Object.values(data.sources).some((s: any) => s.progress < 1 && !s.partial);
  return {
    status: data.status,
    scheduler: data.scheduler,
    sources: data.sources,
    updatedUnixSeconds: data.updated_at,
    incomplete,
    caution: incomplete
      ? 'Reader still catching up. Repeat this tool before using the latest values.'
      : undefined,
    recentActivity: data.recent_activity,
    elapsedSeconds: data.elapsed_s,
    ionicConvergenceMessage: data.ionic_converged,
    completionFooter: data.completion_footer,
    energySource: data.energy_source,
    energyUnits: 'eV (F, E0, E, EK), K (T)',
    ionic: data.energy.slice(-limit),
    electronic: data.electronic.slice(-limit),
    electronicSource: 'OSZICAR, energy and delta in eV',
    forces: data.forces.slice(-limit),
    forceSource: 'OUTCAR, maximum force norm in eV/Å',
    notices: data.notices.slice(0, 12).map((v: string) => trim(v)),
  };
}

function structure(data: any, { offset = 0, limit = 16 }: any) {
  if (offset >= data.n_atoms) throw Error('Atom index exceeds the available sites.');
  return {
    source: trim(data.source, 128),
    formula: trim(data.full_formula),
    atoms: data.n_atoms,
    spaceGroup: data.space_group_symbol,
    spaceGroupNumber: data.space_group_number,
    latticeRows_A: data.lattice,
    angles_deg: data.angles,
    volume_A3: data.volume,
    offset,
    nextOffset: next(offset, limit, data.n_atoms),
    sites: data.species.slice(offset, offset + limit).map((species: string, i: number) => ({
      index: offset + i,
      species: trim(species, 12),
      fractional: data.frac_coords[offset + i],
      selectiveDynamics: data.selective_dynamics?.[offset + i],
    })),
  };
}

function metadata(source: any) {
  return Object.fromEntries(
    [
      'system',
      'functional',
      'kmesh',
      'spin_mode',
      'n_bands',
      'n_electrons',
      'n_kpoints',
      'vasp_version',
      'formula',
      'encut',
      'e_fermi',
    ].map((k) => {
      const v = source[k];
      return [
        k,
        v
          ? {
              value: trim(v.value),
              source: trim(v.provenance.source, 100),
              estimated: v.provenance.estimated,
              units: ['encut', 'e_fermi'].includes(k) ? 'eV' : undefined,
            }
          : null,
      ];
    }),
  );
}

async function compareRuns(run: vscode.Uri, keys: string[], backend: Backend, runs: Map<string, vscode.Uri>) {
  const current = Array.from(runs).find(([, v]) => v.toString() === run.toString());
  if (!current) throw Error('Open and share the current calculation again.');
  const selected = new Map([current]);
  for (const key of keys) {
    const uri = runs.get(key);
    if (!uri) throw Error('Unknown calculation key. Use only explicitly shared calculation keys.');
    selected.set(key, uri);
  }
  if (selected.size < 2) throw Error('Choose at least one other shared calculation.');
  const result = [];
  for (const [key, uri] of selected) {
    await assertScienceRun(uri);
    const data = await backend.request('compare', { path: uri.fsPath });
    if (data.loading) {
      result.push({ key, loading: true, progress: data.progress });
      continue;
    }
    result.push({
      key,
      loading: false,
      formula: trim(data.formula),
      atoms: data.atoms,
      freeEnergy_eV: data.energy,
      energySource: data.energy_source,
      sampledGap_eV: data.gap,
      fermi_eV: data.fermi,
      fermiSource: data.fermi_source,
      maxForce_eV_per_A: data.max_force,
      elapsedSeconds: data.elapsed_s,
      ionicConvergenceConfirmed: data.converged,
      pathHash: data.bands?.path_hash ?? null,
      lineMode: data.bands?.line_mode ?? null,
      notices: data.notices.slice(0, 8).map((v: string) => trim(v, 300)),
    });
  }
  const first = result[0];
  return {
    runs: result,
    loading: result.some((r) => r.loading),
    sameSampledPath:
      first.pathHash && result.every((r) => r.pathHash)
        ? result.every((r) => r.pathHash === first.pathHash && r.lineMode === first.lineMode)
        : null,
    sameComposition:
      first.formula && result.every((r) => r.formula)
        ? result.every((r) => r.formula === first.formula && r.atoms === first.atoms)
        : null,
    interpretation:
      'Retry while loading. Compare free energies only for equivalent composition and settings. Gaps are sampled. Null means unverified or unavailable.',
  };
}

async function execute(
  name: string,
  p: any,
  run: vscode.Uri,
  backend: Backend,
  runs: Map<string, vscode.Uri>,
) {
  if (name === 'compare_calculations') return compareRuns(run, p.keys, backend, runs);
  const folder = run.fsPath;
  await assertScienceRun(run);
  switch (name) {
    case 'read_inputs':
      return readInput(folder, p);
    case 'read_research_notes': {
      const page = await backend.request('history', {
        path: folder,
        action: 'research_notes',
        payload: { before_id: p.beforeId, limit: p.limit ?? 2 },
      });
      // Notes can include multibyte text. Preserve whole entries and move the
      // cursor back if the initial batch is too large for a single tool reply.
      const notes = page.notes.map((note: any) => ({
        id: note.id,
        timestampUnixSeconds: note.timestamp,
        text: note.text,
      }));
      let nextBeforeId = page.next_before_id;
      while (notes.length > 1 && byteLength(notes) > responseLimit - 1024) {
        notes.pop();
        nextBeforeId = notes.at(-1).id;
      }
      return { notes, nextBeforeId };
    }
    case 'validate_inputs': {
      checkSaved(folder, inputNames);
      const data = await backend.request('validate', { path: folder, inspect_potcar: false });
      const { offset = 0, limit = 20 } = p;
      return {
        errors: data.errors,
        warnings: data.warnings,
        checkedUnixSeconds: data.checked_at,
        scope:
          'Saved inputs in the selected folder only. POTCAR checks excluded. Run Validate inputs in Physics before submitting.',
        issues: data.issues.slice(offset, offset + limit).map((v: any) => ({
          ...issue(v),
          suggestedChanges: Object.fromEntries(
            Object.entries(v.edits || {}).map(([k, value]) => [k, trim(value, 100)]),
          ),
        })),
        offset,
        nextOffset: next(offset, limit, data.issues.length),
      };
    }
  }
  const info = await backend.request('discover', { path: folder });
  // Discovery supports band/ and structure/ subfolders. Do not pass an
  // unverified backend path to a second reader or to the scheduler.
  const canonical = await fs.realpath(folder);
  const relative = path.relative(canonical, info.directory);
  if (relative && !/^(?:band|bands|structure)$/i.test(relative))
    throw Error('The detected calculation is outside this share. Open its exact folder in Physics.');
  const root = relative ? path.join(folder, relative) : folder;
  const diagnosis = info.issues.slice(0, 12).map(issue);
  const origin = { sourceFolder: relative || '.', diagnostics: diagnosis };
  if (name === 'inspect_band_structure') {
    if (!info.capabilities.available.includes('bands'))
      return {
        ...origin,
        available: false,
        reason: trim(info.capabilities.reasons.bands || 'No usable EIGENVAL.'),
      };
    const data = await backend.request('load', { path: folder, page: 'bands' });
    return { ...origin, available: true, ...bands(data, p) };
  }
  const outcar = info.files.find((f: any) => f.role === 'outcar' && path.dirname(f.path) === info.directory);
  const jobs = name === 'check_job_status' ? await scheduler(folder) : undefined;
  const status = await backend.request('monitor', {
    path: name === 'check_job_status' ? folder : root,
    scheduler: jobs,
    record: false,
    trust_outcar: relative && jobs ? true : outcar?.usable !== false,
  });
  if (name === 'check_job_status')
    return {
      sourceFolder: '.',
      diagnostics: relative ? [] : diagnosis,
      ...monitorSummary(status, p.limit ?? 12),
    };
  const crystal = info.capabilities.available.includes('structure')
    ? structure(await backend.request('load', { path: folder, page: 'structure' }), p)
    : null;
  return {
    ...origin,
    savedFilesOnly: true,
    metadata: metadata(info.metadata),
    capabilities: info.capabilities.available,
    phonons: info.phonons,
    files: info.files
      .filter((f: any) => f.role !== 'potcar')
      .slice(0, 48)
      .map((f: any) => ({
        name: trim(f.name, 128),
        role: f.role,
        bytes: f.bytes,
        usable: f.usable,
      })),
    structure: crystal,
    convergence: monitorSummary(status, 4),
    scope: relative
      ? 'The electronic results are in a subfolder. Share it directly for input, notes and scheduler tools.'
      : undefined,
  };
}

export async function runScienceTool(
  name: string,
  params: any,
  run: vscode.Uri,
  backend: Backend,
  runs: Map<string, vscode.Uri>,
): Promise<any> {
  validateRequest(name, params);
  const result = await execute(name, params, run, backend, runs);
  if (byteLength(result) > responseLimit) throw Error('Result too large. Use a smaller page limit.');
  return result;
}
