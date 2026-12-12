import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { hostname, homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Backend } from './backend';
import { serve, problem, timeoutMs } from './agentIpc';
import { assertScienceRun, runScienceTool } from './agentScience';
import { reviewAgentChange } from './agentReviews';
import { validateTool, reviewTools, scienceTools } from './agentSchema';
import { viewTools } from '../webview/agentSchema';

type Panel = vscode.WebviewPanel;
type Target = { uri: vscode.Uri; page: () => string; info: () => any };
type Bound = Target & { panel: Panel; identity: string; key: string };
type Shared = {
  server: Awaited<ReturnType<typeof serve>>;
  main: Bound;
  others: Bound[];
  timer: NodeJS.Timeout;
  expires: number;
};
type Pending = { panel: Panel; finish: (err?: Error, result?: unknown) => void };
const invalid = 'The shared calculation changed. Confirm the target with get_current_calculation.';
const duration = 60 * 60 * 1000;
const prompt =
  'Use the physics MCP tools. Start with get_current_calculation and get_view. Verify the host, folder and data sources. Inspect the visible plot using get_plot_data or capture_figure and check units and reference energies against saved results. Draft a concise note with evidence, limitations and a next check. Use add_research_note to offer it for review. Use only Physics tools. Do not write files directly or run jobs.';
const label = (uri: vscode.Uri) => path.basename(uri.fsPath);
async function identity(uri: vscode.Uri) {
  const s = await fs.lstat(uri.fsPath, { bigint: true });
  if (!s.isDirectory()) throw Error('Share an individual calculation folder.');
  return [await fs.realpath(uri.fsPath), s.dev, s.ino].join('\0');
}

export class AgentHost {
  private targets = new Map<Panel, Target>();
  private active?: Panel;
  private shared?: Shared;
  private pending = new Map<string, Pending>();
  private status?: vscode.StatusBarItem;
  private serial = 0;
  private comparisonKey = 1;
  constructor(
    private ctx: vscode.ExtensionContext,
    private backend: Backend,
  ) {}
  register(panel: Panel, target: Target) {
    this.targets.set(panel, target);
    if (panel.active) this.active = panel;
    return vscode.Disposable.from(
      panel.onDidChangeViewState(() => {
        if (panel.active) this.active = panel;
      }),
      new vscode.Disposable(() => {
        this.targets.delete(panel);
        if (this.active === panel) this.active = undefined;
        if (this.shared?.main.panel === panel) this.stop();
        else if (this.shared) this.shared.others = this.shared.others.filter((v) => v.panel !== panel);
      }),
    );
  }
  isShared(panel: Panel) {
    return this.shared?.main.panel === panel;
  }
  dispose() {
    this.stop();
    this.status?.dispose();
  }
  stop() {
    this.serial++;
    const s = this.shared;
    this.shared = undefined;
    if (!s) return;
    clearTimeout(s.timer);
    s.server.dispose();
    this.status?.hide();
    if (this.targets.has(s.main.panel))
      void s.main.panel.webview.postMessage({ type: 'agentSharing', enabled: false });
    for (const p of this.pending.values()) p.finish(Error(invalid));
  }
  private async bind(panel: Panel, key: string) {
    const t = this.targets.get(panel);
    if (!t || !t.info()) throw Error('Open a calculation folder in Physics and wait for it to load.');
    const { uri } = t;
    if (/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(uri.fsPath))
      throw Error('Choose a folder without hidden controls in its name.');
    await assertScienceRun(uri);
    const id = await identity(uri);
    const info = t.info();
    const canonical = id.split('\0')[0];
    if (
      !info ||
      info.opened_directory !== canonical ||
      !(info.files?.length || info.phonons || info.capabilities?.available?.length)
    )
      throw Error('Choose a loaded VASP run or the graphene example.');
    for (const target of [info.directory, info.md_directory, info.neb_directory].filter(Boolean)) {
      const rel = path.relative(canonical, target);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
        throw Error('This view references data outside the chosen folder. Open that run directly.');
    }
    return { ...t, panel, identity: id, key };
  }
  private async start(panel: Panel) {
    const rev = ++this.serial;
    const main = await this.bind(panel, 'run_1');
    const extra =
      main.info().directory !== main.info().opened_directory
        ? '\nElectronic results detected in ' +
          main.info().directory +
          '. Open that subfolder directly for input or note changes.\n'
        : '';
    const answer = await vscode.window.showWarningMessage(
      'Share this calculation with agent tools?',
      {
        modal: true,
        detail:
          hostname() +
          ' · ' +
          main.uri.fsPath +
          '\n' +
          extra +
          '\nFor one hour, MCP clients running under your account on this computer can request results, displayed figures, research notes and INCAR, KPOINTS or POSCAR. Your assistant may send them to its provider. It can adjust the view. You review writes and job drafts in Physics. No job submission or cancellation.\n\nStop from the status bar or close the tab. Your agent’s separate file and terminal permissions still apply.',
      },
      'Start sharing',
    );
    if (answer !== 'Start sharing') return;
    if (
      rev !== this.serial ||
      !this.targets.has(panel) ||
      !vscode.workspace.isTrusted ||
      main.identity !== (await identity(main.uri))
    )
      throw Error(invalid);
    const server = await serve((name, args, signal) => this.call(server.id, name, args, signal));
    if (rev !== this.serial || !this.targets.has(panel) || !vscode.workspace.isTrusted) {
      server.dispose();
      throw Error(invalid);
    }
    this.stop();
    this.shared = {
      main,
      others: [],
      server,
      expires: Date.now() + duration,
      timer: setTimeout(() => {
        if (this.shared?.server === server) {
          this.stop();
          void vscode.window.showInformationMessage(
            'Physics agent sharing expired. Choose Agent tools to share again.',
          );
        }
      }, duration),
    };
    this.status ??= vscode.window.createStatusBarItem(
      'physics.agentSharing',
      vscode.StatusBarAlignment.Right,
      90,
    );
    this.status.name = 'Physics agent access';
    this.status.command = 'physics.stopAgentSharing';
    this.status.text = '$(plug) Sharing · ' + label(main.uri).replace(/\$/g, '').slice(0, 38);
    this.status.tooltip =
      'Stop Physics agent sharing\n' +
      main.uri.fsPath +
      '\nExpires at ' +
      new Date(this.shared.expires).toLocaleTimeString();
    this.status.show();
    await panel.webview.postMessage({ type: 'agentSharing', enabled: true });
    if (!this.isShared(panel)) return;
    const action = await vscode.window.showInformationMessage(
      'Sharing ' + label(main.uri) + ' for one hour. Click Sharing in the status bar to stop.',
      'Copy prompt',
    );
    if (this.isShared(panel) && action) await this.action(action);
  }
  private async comparisons(s: Shared) {
    const options = [...this.targets.entries()]
      .filter(([p, t]) => p !== s.main.panel && t.uri.toString() !== s.main.uri.toString() && t.info())
      .map(([panel, t]) => ({
        panel,
        label: label(t.uri),
        description: t.uri.fsPath,
        picked: s.others.some((i) => i.panel === panel),
      }));
    if (!options.length) {
      void vscode.window.showInformationMessage('Open another calculation in a separate Physics tab first.');
      return;
    }
    const picked = await vscode.window.showQuickPick(options, {
      title: 'Share summaries for comparison',
      canPickMany: true,
      placeHolder: 'Select up to five other open calculations. Clear all to stop comparing.',
    });
    if (!picked || this.shared !== s) return;
    if (picked.length > 5) throw Error('Select up to five additional runs.');
    const next = await Promise.all(picked.map((p) => this.bind(p.panel, 'run_' + ++this.comparisonKey)));
    if (new Set([s.main, ...next].map((v) => v.identity)).size !== next.length + 1)
      throw Error('Choose each calculation once.');
    if (
      next.length &&
      (await vscode.window.showWarningMessage(
        'Share these comparison summaries?',
        {
          modal: true,
          detail:
            next.map((v) => v.uri.fsPath).join('\n') +
            '\n\nThe agent can compare energies, composition, sampling, convergence and warnings. Only the primary run allows edits.',
        },
        'Share summaries',
      )) !== 'Share summaries'
    )
      return;
    if (this.shared !== s || next.some((v) => !this.targets.has(v.panel))) throw Error(invalid);
    s.others = next;
  }
  private async action(choice: string) {
    if (choice === 'Copy prompt') {
      await vscode.env.clipboard.writeText(prompt);
      void vscode.window.showInformationMessage('Physics prompt copied. Paste it in your agent’s chat.');
      return;
    }
    if (choice === 'Stop sharing') {
      this.stop();
      return;
    }
    if (choice === 'Set up MCP connector…') return this.setup();
  }
  async menu(panel?: Panel, uri?: vscode.Uri) {
    if (!vscode.workspace.isTrusted) throw Error('Open a trusted calculation to use agent tools.');
    const s = this.shared;
    const match = (p?: Panel) =>
      p && this.targets.has(p) && (!uri || this.targets.get(p)?.uri.toString() === uri.toString());
    const p =
      panel ||
      (match(this.active) ? this.active : undefined) ||
      [...this.targets.keys()].find((x) => match(x));
    const t = p && this.targets.get(p);
    const choices: vscode.QuickPickItem[] = [];
    if (!s || s.main.panel !== p)
      choices.push(
        t
          ? {
              label: 'Share this calculation',
              description: label(t.uri),
              detail: t.uri.fsPath + (s ? ' · Ends the previous share' : ''),
            }
          : { label: 'Open a calculation…', detail: 'Choose a run, then select Agent tools in the tab.' },
      );
    if (s)
      choices.push(
        {
          label: 'Stop sharing',
          description: label(s.main.uri),
          detail: 'Ends access to ' + s.main.uri.fsPath + ' and any comparisons.',
        },
        {
          label: 'Choose comparison runs…',
          description: s.others.length + ' shared',
          detail: 'Compare summaries from other open Physics tabs.',
        },
      );
    choices.push(
      { label: 'Copy prompt', detail: 'Ask for a plot analysis and a reviewed research note.' },
      { label: 'Set up MCP connector…', detail: 'Copy MCP configuration for ' + hostname() + '.' },
    );
    const choice = await vscode.window.showQuickPick(choices, {
      title: s ? 'Agent tools · Sharing ' + label(s.main.uri) : 'Agent tools · Sharing is off',
      placeHolder: s
        ? 'Session ' + s.server.id + ' · Ends ' + new Date(s.expires).toLocaleTimeString()
        : 'Only a calculation you choose is shared. Review all writes in Physics.',
      matchOnDescription: true,
    });
    if (!choice) return;
    if (choice.label === 'Open a calculation…') return vscode.commands.executeCommand('physics.open');
    if (choice.label === 'Share this calculation' && p) return this.start(p);
    if (choice.label === 'Choose comparison runs…' && s) return this.comparisons(s);
    return this.action(choice.label);
  }
  private async setup() {
    const home = path.join(homedir(), '.local', 'share', 'physics-ide', 'agent');
    const file = path.join(home, 'physics-mcp.cjs');
    const existing = await fs.readFile(file).catch(() => undefined);
    const script = await fs.readFile(path.join(this.ctx.extensionPath, 'dist', 'physics-mcp.cjs'));
    if (!existing?.equals(script)) {
      const choice = await vscode.window.showInformationMessage(
        'Install the Physics MCP connector on ' + hostname() + '?',
        {
          modal: true,
          detail:
            file +
            '\n\nThis copies the bundled connector to a stable location. It uses Node.js 18+ and only works with explicit sharing. Connect a compatible MCP client.',
        },
        'Install connector',
      );
      if (choice !== 'Install connector') return;
      await fs.mkdir(home, { recursive: true, mode: 0o700 });
      const stat = await fs.lstat(home);
      if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)))
        throw Error('Choose a private Physics agent directory on this host.');
      const tmp = file + '.' + randomUUID();
      await fs.writeFile(tmp, script, { flag: 'wx', mode: 0o600 });
      await fs.rename(tmp, file);
    }
    const config = { mcpServers: { physics: { command: 'node', args: [file] } } };
    const action = await vscode.window.showInformationMessage(
      'Configure your MCP client on ' + hostname(),
      {
        modal: true,
        detail:
          'Use Node.js 18 or later. Add the physics entry to your client’s existing MCP servers and restart it. Keep your other servers.\n\n' +
          file,
      },
      'Copy JSON',
      'Copy connector path',
    );
    if (action)
      await vscode.env.clipboard.writeText(action === 'Copy JSON' ? JSON.stringify(config, null, 2) : file);
  }
  receive(panel: Panel, msg: any) {
    const p = this.pending.get(msg.requestId);
    if (p?.panel === panel) p.finish(msg.error ? Error(String(msg.error)) : undefined, msg.result);
  }
  private forward(s: Shared, name: string, args: any, signal: AbortSignal) {
    const panel = s.main.panel;
    if (!panel.visible) throw Error('Bring the shared Physics tab into view first.');
    const id = randomUUID();
    return new Promise<any>((resolve, reject) => {
      const cancel = () => finish(Error('Agent request cancelled.'));
      const timer = setTimeout(
        () =>
          finish(
            Error('The Physics tab did not respond. Bring it into view and wait for loading to finish.'),
          ),
        25000,
      );
      const finish = (err?: Error, result?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (err) reject(err);
        else if (result === undefined) reject(Error('Empty response from the Physics tab.'));
        else resolve(result);
      };
      this.pending.set(id, { panel, finish });
      signal.addEventListener('abort', cancel, { once: true });
      const msg =
        name === 'prepare_slurm_job'
          ? { type: 'agentJobDraft', id, options: args }
          : { type: 'agentRequest', id, method: name, params: args };
      void panel.webview.postMessage(msg).then(
        (delivered) => {
          if (!delivered) finish(Error('Reopen the shared Physics tab.'));
        },
        (e) => finish(Error(problem(e))),
      );
    });
  }
  private async call(id: string, name: string, args: any, signal: AbortSignal): Promise<any> {
    const s = this.shared;
    if (!s || s.server.id !== id) throw Error(invalid);
    const deadline = Math.min(Date.now() + timeoutMs, s.expires);
    const check = () => {
      if (
        this.shared !== s ||
        !this.targets.has(s.main.panel) ||
        !vscode.workspace.isTrusted ||
        signal.aborted ||
        Date.now() >= deadline
      )
        throw Error(invalid);
    };
    check();
    validateTool(name, args);
    const m = s.main;
    const selected =
      name === 'compare_calculations' ? [m, ...s.others.filter((v) => args.keys.includes(v.key))] : [m];
    const verify = async () => {
      check();
      for (const v of selected)
        if (
          !this.targets.has(v.panel) ||
          (v !== m && !s.others.includes(v)) ||
          v.identity !== (await identity(v.uri))
        )
          throw Error(invalid);
      check();
    };
    await verify();
    const runs = new Map(selected.map((v) => [v.key, v.uri]));
    let result: any;
    const science = scienceTools.some((t) => t.name === name);
    if (!science) {
      await assertScienceRun(m.uri);
      check();
    }
    if (name === 'get_current_calculation') {
      const info = m.info();
      const electronic = path.relative(info.opened_directory, info.directory);
      await verify();
      return {
        host: hostname(),
        folder: m.uri.fsPath,
        primary: m.key,
        tab: m.page(),
        visible: m.panel.visible,
        expires: new Date(s.expires).toISOString(),
        electronicSubfolder: electronic || '.',
        comparisons: s.others.map((v) => ({ key: v.key, folder: v.uri.fsPath })),
        scope:
          'Only open shared run data. Use get_view for live figures. Recheck after selecting comparison runs.',
      };
    }
    if (viewTools.some((t) => t.name === name)) result = await this.forward(s, name, args, signal);
    else if (science) result = await runScienceTool(name, args, m.uri, this.backend, runs);
    else {
      const info = m.info();
      if (info.opened_directory !== info.directory)
        throw Error(
          'Open and share the electronic run folder directly before changing inputs, saving notes or preparing a job.',
        );
      if (reviewTools.some((t) => t.name === name)) {
        result = await reviewAgentChange(name, args, m.uri, this.backend, check);
        if (result.saved || result.historyRecorded)
          void m.panel.webview.postMessage({ type: 'agentHistoryChanged' });
      } else if (name === 'prepare_slurm_job') {
        const ok = await vscode.window.showInformationMessage(
          'Fill in a CPU MPI job draft?',
          {
            modal: true,
            detail:
              m.uri.fsPath +
              '\n\n' +
              args.name +
              ' · ' +
              args.template +
              '\n' +
              args.nodes +
              ' nodes × ' +
              args.tasks +
              ' tasks per node · ' +
              args.memory +
              ' GiB per node · ' +
              args.hours +
              ' hours\n\nYou review the script and submit separately in Physics.',
          },
          'Fill in job draft',
        );
        if (ok !== 'Fill in job draft') return { accepted: false, submitted: false };
        await verify();
        const response = await this.forward(s, name, args, signal);
        result = {
          accepted: response?.accepted === true,
          submitted: false,
          next: 'Review host settings and generate the script preview in Physics.',
        };
      } else throw Error('Unknown tool.');
    }
    await verify();
    return result;
  }
}
