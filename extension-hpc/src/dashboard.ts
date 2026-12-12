import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Job, jobTime, jobStatus, jobReason } from './session';
import type { ProjectPin } from './pins';
import type { Profile } from './projects';
const displayJob = (job: Job) => ({
  ...job,
  label: jobStatus(job.state),
  waitFor: jobReason(job.reason),
  duration: jobTime(job.elapsed),
  limitText: jobTime(job.limit),
  remainingText: jobTime(job.remaining),
});

export type Stage = { name: string; state: 'done' | 'waiting' | 'error' | 'checking'; detail: string };
export type DashboardState = {
  jobs: Job[];
  otherHost: string;
  profiles: Profile[];
  sshWorkspace: boolean;
  history: Job[];
  historyError: string;
  historyTime: number;
  queueTime: number;
  stages: Stage[];
  pins: ProjectPin[];
  jobId?: string;
  node?: string;
  remaining?: string;
  folder: string;
  lastFolder: string;
  status: string;
  detail: string;
  tone: Stage['state'];
  busy: boolean;
  connecting: boolean;
  error: string;
  setup: boolean;
  trusted: boolean;
  remote: boolean;
  canPin: boolean;
  missing: boolean;
  workspaceReady: boolean;
};

export class Dashboard implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private ready = false;
  private focusJob?: string;
  constructor(
    private ctx: vscode.ExtensionContext,
    private read: () => DashboardState,
    private refresh: () => Promise<void>,
    private changed: vscode.Event<void>,
  ) {}

  get visible() {
    return !!this.panel?.visible;
  }

  open(jobId?: string, history = false) {
    this.focusJob = history ? 'history' : jobId;
    if (this.panel) {
      this.panel.reveal();
      if (this.ready && this.focusJob) this.revealJob();
      void this.refresh();
      return;
    }
    const template = readFileSync(join(this.ctx.extensionPath, 'media', 'dashboard.html'), 'utf8');
    const panel = (this.panel = vscode.window.createWebviewPanel(
      'physics.connection',
      this.read().otherHost || this.read().setup ? 'Cluster Dashboard' : 'HPC3 · Dashboard',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
    ));
    panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'server.svg');
    const update = () => {
      if (this.ready && panel.visible && this.panel === panel) {
        const s = this.read();
        void panel.webview.postMessage({
          type: 'state',
          ...s,
          jobs: s.jobs.map(displayJob),
          history: s.history?.map(displayJob) || [],
        });
      }
    };
    const listeners = [
      this.changed(update),
      panel.onDidChangeViewState(() => {
        if (panel.visible) update();
      }),
      panel.webview.onDidReceiveMessage(async (m) => {
        try {
          if (m?.command === 'ready') {
            this.ready = true;
            update();
            this.revealJob();
            await this.refresh();
          } else await this.handle(panel, m);
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          if (m?.command === 'addPin') await panel.webview.postMessage({ type: 'pinResult', error });
          else void vscode.window.showErrorMessage(error);
        }
        update();
      }),
    ];
    panel.onDidDispose(() => {
      for (const sub of listeners) sub.dispose();
      this.panel = undefined;
      this.ready = false;
    });
    panel.webview.html = template.replaceAll('__NONCE__', randomBytes(16).toString('hex'));
  }

  private revealJob() {
    if (this.focusJob) void this.panel?.webview.postMessage({ type: 'job', id: this.focusJob });
    this.focusJob = undefined;
  }

  private async handle(panel: vscode.WebviewPanel, m: { command: string; args?: unknown }) {
    const run = vscode.commands.executeCommand.bind(vscode.commands);
    if (m.command === 'trust') return run('workbench.trust.manage');
    if (m.command === 'refresh') return this.refresh();
    if (!vscode.workspace.isTrusted) throw Error('Trust this workspace to use the HPC3 controls.');
    const actions = [
      'home',
      'connect',
      'configure',
      'submit',
      'jobSettings',
      'other',
      'pin',
      'terminal',
      'log',
    ];
    if (actions.includes(m.command)) return run('physics.hpc.' + m.command);
    if (m.command === 'repair') {
      const state = this.read();
      if (!state.remote) return;
      if (state.missing) return run('physics.hpc.submit');
      await run('physics.repairRuntime');
      await this.refresh();
    } else if (m.command === 'openProfile') {
      const profile = this.read().profiles.find((p) => p.alias === m.args);
      if (profile) await run('physics.hpc.openProfile', profile.alias);
    } else if (m.command === 'browsePin') {
      const [folder] =
        (await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          title: 'Choose a folder to pin',
          openLabel: 'Use folder',
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
        })) || [];
      if (folder)
        await panel.webview.postMessage({
          type: 'pinBrowse',
          path: folder.scheme === 'file' ? folder.fsPath : folder.path,
          location: folder.scheme === 'file' ? 'local' : 'workspace',
        });
    } else if (m.command === 'addPin') {
      const ok = await run('physics.hpc.addPin', m.args);
      if (!ok) throw Error('Could not pin this folder.');
      await panel.webview.postMessage({ type: 'pinResult' });
    } else if (m.command === 'unpin' || m.command === 'open') {
      const pin = this.read().pins.find((p) => p.uri === m.args);
      if (pin) await run(m.command === 'open' ? 'physics.hpc.openProject' : 'physics.hpc.unpin', pin.uri);
    } else if (m.command === 'inspect' || m.command === 'cancel') {
      if (!this.read().jobs.some((j) => j.id === m.args))
        throw Error('Refresh the queue to select an active job.');
      await run(m.command === 'inspect' ? 'physics.hpc.inspect' : 'physics.hpc.cancelJob', m.args);
    }
  }

  dispose() {
    this.panel?.dispose();
  }
}
