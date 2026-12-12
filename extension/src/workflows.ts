import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { Backend } from './backend';
import { scriptFor, templates, JobOptions } from './jobs';
const exec = promisify(execFile);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
// HPC3 reports the canonical mount even when the editor opened its /pub alias.
export function sameDirectory(a: string, b: string, hpc3 = true) {
  const key = (s: string) =>
    s
      .trim()
      .replace(/^\/dfs6b\/pub\//, hpc3 ? '/pub/' : '$&')
      .replace(/\/+$/, '');
  return !!a && !!b && key(a) === key(b);
}
// The generic script must never inherit HPC3 network or scheduler directives.
export function clusterProfile(): 'HPC3' | 'Slurm' {
  const target = vscode.workspace.getConfiguration?.('physics')?.get<string>('job.profile');
  if (target === 'hpc3') return 'HPC3';
  if (target === 'slurm') return 'Slurm';
  return vscode.env.remoteName === 'ssh-remote' && /^hpc3[-.]/i.test(hostname()) ? 'HPC3' : 'Slurm';
}
const remoteLinux = () => vscode.env.remoteName === 'ssh-remote' && process.platform === 'linux';
export async function jobDefaults() {
  const cfg = vscode.workspace.getConfiguration('physics');
  const defaults = Object.fromEntries(
    ['account', 'executable', 'hours', 'memory', 'tasks', 'nodes', 'modules', 'partition'].map((k) => [
      k,
      cfg.get<string | number>('job.' + k),
    ]),
  );
  if (!defaults.account && vscode.env.remoteName === 'ssh-remote' && clusterProfile() === 'HPC3') {
    try {
      defaults.account = (await vscode.commands.executeCommand<string>('physics.hpc.jobAccount')) || '';
    } catch {
      // Science works independently of the optional local manager.
    }
  }
  return defaults;
}
export class Workflows {
  private prepared?: { id: string; script: string; options: JobOptions; fingerprint: any };
  private submitting = false;
  constructor(
    private backend: Backend,
    private uri: vscode.Uri,
  ) {}
  private request(method: string, p: any = {}) {
    return this.backend.request(method, { ...p, path: this.uri.fsPath });
  }
  private saved() {
    if (
      vscode.workspace.textDocuments.some(
        (d) =>
          d.isDirty &&
          d.uri.with({ path: path.posix.dirname(d.uri.path) }).toString() === this.uri.toString(),
      )
    )
      throw Error('Save the calculation’s open input files before validation, preview or submission.');
  }
  private async scheduler() {
    if (!remoteLinux())
      return { state: '', message: 'Connect to the remote calculation to read Slurm status.' };
    try {
      const hpc3 = clusterProfile() === 'HPC3';
      const q = await exec('squeue', ['-h', '-u', process.env.USER || '', '-o', '%i|%T|%Z'], {
        timeout: 12000,
        maxBuffer: 1024 ** 2,
      });
      const jobs = q.stdout
        .split('\n')
        .map((l) => l.split('|'))
        .filter((a) => /^\d+$/.test(a[0]) && sameDirectory(a.slice(2).join('|'), this.uri.fsPath, hpc3));
      if (jobs.length)
        return {
          job_id: jobs[0][0],
          state: jobs[0][1],
          matching_jobs: jobs.length,
          source: 'squeue / exact working directory',
        };
      const events = await this.request('history');
      const last = events.find((e: any) => e.kind === 'job');
      if (!last) return { state: '', message: 'No Slurm job linked to this calculation.' };
      const id = last.payload.job_id;
      if (!/^\d+$/.test(id)) throw Error('Invalid recorded job ID.');
      const a = await exec('sacct', ['-n', '-P', '-j', id, '--format=JobIDRaw,State,ExitCode,WorkDir'], {
        timeout: 12000,
        maxBuffer: 1024 ** 2,
      });
      const row = a.stdout
        .split('\n')
        .map((l) => l.split('|'))
        .find((r) => r[0] === id && sameDirectory(r[3], this.uri.fsPath, hpc3));
      return row
        ? { job_id: id, state: row[1], exit_code: row[2], source: 'sacct / linked job' }
        : { state: '', job_id: id, message: 'Scheduler accounting has not returned a matching job record.' };
    } catch {
      return {
        state: '',
        message: 'Scheduler unavailable. File evidence remains visible; running status is unverified.',
      };
    }
  }
  async handle(method: string, p: any): Promise<any> {
    switch (method) {
      case 'monitor':
        return this.request('monitor', {
          scheduler: await this.scheduler(),
          ...(p?.record === false ? { record: false } : {}),
        });
      case 'validate':
        this.saved();
        return this.request('validate');
      case 'historyEvent':
        return this.request('history', { action: 'detail', payload: { id: p.id } });
      case 'history':
        return this.request('history');
      case 'note':
        return this.request('history', { action: 'note', payload: { text: String(p.text || '') } });
      case 'snapshot':
        return this.request('history', { action: 'snapshot', payload: { reason: 'Manual snapshot' } });
      case 'propose':
        this.saved();
        return this.request('propose', { codes: p.codes });
      case 'applyProposal': {
        this.saved();
        const proposal = await this.request('propose', { codes: p.codes });
        if (proposal.hash !== p.hash || proposal.after !== p.after)
          throw Error('Inputs or proposed edits changed. Generate a new preview.');
        const choice = await vscode.window.showWarningMessage(
          'Apply the reviewed INCAR changes to the editor? You can undo them before saving.',
          { modal: true },
          'Apply reviewed edits',
        );
        if (choice !== 'Apply reviewed edits') return false;
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(this.uri, 'INCAR'));
        if (hash(doc.getText()) !== proposal.hash || doc.isDirty)
          throw Error('INCAR changed since the preview. Revalidate.');
        await this.request('history', {
          action: 'snapshot',
          payload: { reason: 'Before reviewed INCAR edits' },
        });
        const edit = new vscode.WorkspaceEdit();
        edit.replace(
          doc.uri,
          new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)),
          proposal.after,
        );
        if (!(await vscode.workspace.applyEdit(edit))) throw Error('Could not apply the edit.');
        await this.request('history', {
          action: 'input_edit',
          payload: {
            file: 'INCAR',
            before: proposal.before,
            after: proposal.after,
            explanations: proposal.explanations,
            status: 'Applied to editor; not yet saved',
          },
        });
        await vscode.window.showTextDocument(doc, { preview: false });
        return true;
      }
      case 'jobTemplates':
        return {
          defaults: await jobDefaults(),
          templates,
          remote: remoteLinux(),
          hostName: hostname(),
          profile: clusterProfile(),
          source: clusterProfile() === 'HPC3' ? 'https://rcic.uci.edu/slurm/examples.html#vasp' : '',
        };
      case 'modules': {
        if (!remoteLinux())
          throw Error('Open the calculation using Remote SSH on a Linux cluster to list modules.');
        const r = await exec('bash', ['-lc', 'module -t avail vasp 2>&1'], {
          timeout: 15000,
          maxBuffer: 1024 ** 2,
        });
        return r.stdout;
      }
      case 'checkJob': {
        const preview = this.prepared;
        if (!preview || p.id !== preview.id) throw Error('Generate a fresh preview.');
        if (!remoteLinux()) throw Error('Connect to a Linux cluster using Remote SSH to check Slurm.');
        const t = await fs.mkdtemp(path.join(tmpdir(), 'physics-check-'));
        try {
          const f = path.join(t, 'job.sh');
          await fs.writeFile(f, preview.script);
          const modules = preview.options.modules
            .trim()
            .split(/\s+/)
            .map((m) => `'${m}'`)
            .join(' ');
          const available = await exec(
            'bash',
            [
              '-lc',
              `module purge && module load ${modules} && command -v ${preview.options.executable?.trim() || preview.options.template}`,
            ],
            { timeout: 20000, maxBuffer: 1024 ** 2 },
          );
          const r = await exec('sbatch', ['--test-only', f], {
            cwd: this.uri.fsPath,
            timeout: 20000,
            maxBuffer: 1024 ** 2,
          });
          return (
            'Module/executable check passed: ' +
            available.stdout +
            '\nSlurm test-only check passed (no job submitted).\n' +
            r.stdout +
            r.stderr
          );
        } finally {
          await fs.rm(t, { recursive: true, force: true });
        }
      }
      case 'previewJob': {
        this.saved();
        this.prepared = undefined;
        const script = scriptFor(p.options, clusterProfile());
        const report = await this.request('validate');
        if (
          (report.tags.LSORBIT?.toUpperCase().includes('T') ||
            report.tags.LNONCOLLINEAR?.toUpperCase().includes('T')) &&
          p.options.template !== 'vasp_ncl'
        )
          throw Error('SOC/noncollinear inputs require the vasp_ncl template.');
        if (p.options.template === 'vasp_gam') {
          const k = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(this.uri, 'KPOINTS')))
            .toString()
            .split('\n');
          if (
            !k[2]?.trim().toLowerCase().startsWith('g') ||
            !/^1\s+1\s+1$/.test(k[3]?.trim()) ||
            (k[4]?.trim() && !/^0(?:\.0*)?\s+0(?:\.0*)?\s+0(?:\.0*)?$/.test(k[4].trim()))
          )
            throw Error('The Gamma-only template requires an unshifted Gamma 1 × 1 × 1 KPOINTS mesh.');
        }
        const checks = ['Template parameter validation passed'];
        if (process.platform !== 'win32') {
          const t = await fs.mkdtemp(path.join(tmpdir(), 'physics-preview-'));
          try {
            const f = path.join(t, 'job.sh');
            await fs.writeFile(f, script);
            await exec('bash', ['-n', f], { timeout: 5000 });
            checks.push('Bash syntax check passed');
          } finally {
            await fs.rm(t, { recursive: true, force: true });
          }
        } else checks.push('Bash syntax will be checked when previewed on the Linux cluster.');
        const fingerprint = await this.request('input_fingerprint');
        this.prepared = { id: randomUUID(), script, options: p.options, fingerprint };
        return {
          ...this.prepared,
          validation: report,
          checks,
          note: 'This previews a real job. Module availability and scientific convergence depend on your cluster environment. No job has been submitted.',
        };
      }
      case 'submitJob': {
        if (this.submitting) throw Error('A submission is already in progress.');
        this.saved();
        const preview = this.prepared;
        if (!preview || p.id !== preview.id) throw Error('Generate and review a fresh job preview.');
        if (!remoteLinux())
          throw Error('Open this calculation on a Linux cluster using Remote SSH before submitting.');
        if (scriptFor(preview.options, clusterProfile()) !== preview.script)
          throw Error('The cluster profile changed. Generate a new preview.');
        const report = await this.request('validate');
        if (report.errors) throw Error('Resolve validation errors before submitting.');
        if (JSON.stringify(await this.request('input_fingerprint')) !== JSON.stringify(preview.fingerprint))
          throw Error('Inputs changed after preview. Generate a new preview.');
        const choice = await vscode.window.showWarningMessage(
          `Submit ${preview.options.name} on ${hostname()} from ${this.uri.fsPath}? ${preview.options.nodes} node(s), ${preview.options.tasks} MPI tasks per node, ${preview.options.memory} GB per node, ${preview.options.hours} hours. Charge account ${preview.options.account} on partition ${preview.options.partition}. ${report.warnings} input warning(s) remain.`,
          { modal: true },
          'Submit reviewed job',
        );
        if (choice !== 'Submit reviewed job') return { cancelled: true };
        if (this.submitting || this.prepared !== preview)
          throw Error('Preview has changed or was already submitted. Check job history.');
        this.submitting = true;
        this.prepared = undefined;
        try {
          this.saved();
          if (JSON.stringify(await this.request('input_fingerprint')) !== JSON.stringify(preview.fingerprint))
            throw Error('Inputs changed during confirmation. Preview again.');
          await this.request('history', {
            action: 'snapshot',
            payload: { reason: 'Inputs at job submission' },
          });
          const dir = path.join(this.uri.fsPath, '.physics-ide', 'jobs');
          await fs.mkdir(dir, { recursive: true });
          const file = path.join(dir, `${preview.id}.sh`);
          await fs.writeFile(file, preview.script, { flag: 'wx', mode: 0o600 });
          let response;
          try {
            response = await exec('sbatch', ['--parsable', file], {
              cwd: this.uri.fsPath,
              timeout: 30000,
              maxBuffer: 1024 ** 2,
            });
          } catch (e) {
            throw Error(
              'Submission did not return a receipt. Check squeue before retrying to avoid a duplicate job. ' +
                String(e),
            );
          }
          const id = response.stdout.trim().split('\n').at(-1)?.split(';')[0];
          if (!id || !/^\d+$/.test(id))
            throw Error('Slurm returned an unexpected receipt. Check the queue before retrying.');
          const record = {
            job_id: id,
            folder: this.uri.fsPath,
            script: preview.script,
            script_file: file,
            resources: preview.options,
            input_hashes: preview.fingerprint,
          };
          // Keep an independent receipt if the database becomes unavailable.
          let receiptSaved = false,
            historySaved = false;
          try {
            await fs.writeFile(file + '.receipt.json', JSON.stringify(record, null, 2));
            receiptSaved = true;
          } catch {}
          try {
            await this.request('history', { action: 'job', payload: record });
            historySaved = true;
          } catch {}
          if (!receiptSaved || !historySaved)
            vscode.window.showWarningMessage(
              `Job ${id} was submitted successfully. ${receiptSaved ? 'Its receipt is saved beside ' + file + '.' : 'The receipt file could not be written.'} ${historySaved ? 'Calculation history contains the job.' : 'History could not be updated; retain this job ID.'} Do not resubmit.`,
            );
          return record;
        } finally {
          this.submitting = false;
        }
      }
      default:
        throw Error('Unknown workflow request.');
    }
  }
}
