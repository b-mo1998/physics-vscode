import * as vscode from 'vscode';
import * as path from 'node:path';
import { Dashboard, DashboardState, Stage } from './dashboard';
import { bounded, explain } from './readiness';
import {
  parseJobs,
  parseHistory,
  validId,
  formatTime,
  remainingMs,
  shellQuote,
  Job,
  jobGroup,
  jobReason,
  jobTime,
  jobStatus,
} from './session';
import { cfg, connect, configure, configured, login, loginSettings, script, compute } from './connect';
import {
  projects,
  profiles,
  currentUri,
  hpc3,
  projectPath,
  hostName,
  otherRemote,
  sshWorkspace,
} from './projects';

const run = vscode.commands.executeCommand.bind(vscode.commands);
type Runtime = { ok: boolean; message: string; host?: string };
const scienceAvailable = async () =>
  (await vscode.commands.getCommands(true)).includes('physics.runtimeStatus');
async function offerScience() {
  const install = 'Install from VSIX…';
  const choice = await vscode.window.showInformationMessage(
    'VASP job previews use Physics — Scientific Workspaces. Install or enable the Science extension on this SSH host. You can manage Slurm jobs without it.',
    install,
    'Show installed extensions',
  );
  if (choice === install) return run('workbench.extensions.action.installVSIX');
  if (choice) return run('workbench.extensions.search', '@installed physics');
}
const stageNames = [
  'Login and job queue',
  'Editor session',
  'Compute node connection',
  'Project folder',
  'Terminal',
  'Physics tools (optional)',
];
const defaults = [
  'Refresh to check access',
  'Waiting for the queue',
  'Connect to an HPC3 editor session',
  'Open a folder on HPC3',
  'Open terminal to verify the shell',
  'Open a trusted HPC3 workspace',
];
const stages = () => stageNames.map((name, i): Stage => ({ name, state: 'waiting', detail: defaults[i] }));

export async function activate(ctx: vscode.ExtensionContext) {
  const changed = new vscode.EventEmitter<void>();
  const log = vscode.window.createOutputChannel('HPC · Cluster Manager');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 30);
  status.command = 'physics.hpc.dashboard';
  status.show();
  ctx.subscriptions.push(status, changed, log);
  const configPath = path.join(ctx.globalStorageUri.fsPath, 'hpc3.conf');
  const events = () => changed.fire();
  const pins = await projects(ctx, events),
    ssh = profiles(ctx, events);

  let jobs: Job[] = [],
    history: Job[] = [],
    queueTime = 0,
    historyTime = 0;
  let progress = '',
    connectError = '',
    historyError = '',
    missing = false;
  let check = stages(),
    runtimeHost = '',
    scienceTime = 0;
  let listedAt = 0;
  let active: Job | undefined,
    refreshing: Promise<void> | undefined,
    connecting = false;
  function stage(i: number, state: Stage['state'], detail: string) {
    check[i] = { name: stageNames[i], state, detail };
  }
  function state(): DashboardState {
    const trusted = vscode.workspace.isTrusted,
      remote = hpc3(),
      setup = !configured(),
      other = otherRemote();
    const workspaceReady = trusted && (remote || other) && check[3].state === 'done';
    const error = connectError || check.slice(0, 5).find((s) => s.state === 'error')?.detail || '';
    const duration = active && remainingMs(active.remaining);
    let status = 'Disconnected',
      detail = 'Connect to open your project on HPC3.',
      tone: Stage['state'] = 'waiting';
    if (!trusted) {
      status = 'Restricted';
      detail = 'Review workspace trust to enable SSH, projects and jobs.';
    } else if (connecting) {
      status = 'Connecting';
      tone = 'checking';
      detail = progress;
    } else if (other) {
      status = error
        ? 'Needs attention'
        : workspaceReady
          ? 'Connected'
          : currentUri()
            ? 'Checking'
            : 'No folder open';
      tone = error ? 'error' : workspaceReady ? 'done' : currentUri() ? 'checking' : 'waiting';
      detail = currentUri()
        ? 'This workspace uses ' +
          (hostName() || 'a remote connection') +
          '. To manage HPC3 jobs, open an HPC3 workspace.'
        : 'Open a folder on this host to access its files and terminal.';
    } else if (setup) {
      status = 'Setup needed';
      detail = 'Set up your UCI login for HPC3, or choose SSH Cluster Profiles for another cluster.';
    } else if (error) {
      status = 'Needs attention';
      tone = 'error';
      detail = workspaceReady
        ? 'Your folder is open. Review the connection checks below.'
        : 'Review the connection checks below.';
    } else if (workspaceReady) {
      status = 'Connected';
      tone = 'done';
      detail =
        check[5].state === 'error'
          ? 'Workspace ready. Check the scientific environment.'
          : 'Remote workspace available.';
    } else if (refreshing) {
      status = 'Checking';
      tone = 'checking';
      detail = 'Verifying workspace and allocation.';
    } else if (active)
      detail = 'Your HPC3 editor job is running. Connect to open your project in this window.';
    else if (check[1].state === 'waiting' && queueTime) detail = check[1].detail;
    return {
      jobs: trusted && !other ? jobs : [],
      history: trusted && !other ? history : [],
      otherHost: other ? hostName() || 'Remote workspace' : '',
      profiles: trusted ? ssh.read() : [],
      sshWorkspace: !!sshWorkspace(),
      queueTime,
      historyTime,
      historyError,
      pins: trusted ? pins.read() : [],
      stages: other ? check.slice(3, 5) : check,
      jobId: active?.id,
      node: active?.node,
      remaining: duration !== undefined ? formatTime(duration - (Date.now() - queueTime)) : active?.remaining,
      folder: other
        ? currentUri()?.path || 'No folder open'
        : remote
          ? projectPath(currentUri()!.path)
          : cfg().get('remoteFolder')
            ? projectPath(cfg().get('remoteFolder', ''))
            : '',
      lastFolder: trusted ? ctx.globalState.get('lastRemoteFolder', '') : '',
      status,
      detail,
      tone,
      error,
      busy: connecting || !!refreshing,
      connecting,
      setup,
      trusted,
      remote,
      workspaceReady,
      canPin: !!currentUri(),
      missing,
    };
  }
  function emit() {
    const s = state();
    status.text =
      (s.error ? '$(warning)' : s.connecting ? '$(sync~spin)' : '$(remote)') +
      ' ' +
      (s.otherHost || 'HPC3') +
      ' · ' +
      s.status +
      (s.remaining ? ' · ' + s.remaining + ' left on editor job' : '');
    status.tooltip = s.error || s.detail;
    changed.fire();
  }
  function ensureQueue() {
    if (otherRemote()) throw Error('Open a local or HPC3 window to manage HPC3 jobs.');
    if (!configured()) throw Error('Use HPC3 Cluster Settings to set up your login first.');
  }
  async function readQueue() {
    const { user } = loginSettings();
    const text = await login(
      'squeue -h -r -u ' + shellQuote(user) + " -o '%i|%j|%T|%N|%L|%C|%M|%l|%P|%R|%b|%o'",
    );
    const rows = parseJobs(text, true);
    if (rows.length !== text.split(/\r?\n/).filter((line) => /^\d+(?:[_+.]|\|)/.test(line)).length)
      throw Error(
        'Slurm returned an unrecognized job ID or an incomplete queue row. Check the scheduler before requesting an allocation.',
      );
    jobs = rows;
    queueTime = Date.now();
    stage(0, 'done', 'Queue available for ' + user);
    return jobs;
  }
  async function recent() {
    try {
      const { user } = loginSettings();
      const text = await login(
        'sacct -X -n -P -u ' +
          shellQuote(user) +
          ' -S now-24hours --format=JobID,JobName,State,NodeList,AllocCPUS,Elapsed,Timelimit,Partition,End,ExitCode,Account,ReqMem,AllocTRES,WorkDir',
        15000,
      );
      history = parseHistory(text);
      historyTime = Date.now();
      historyError = '';
    } catch {
      historyError = 'Job history is unavailable. Running and queued jobs are checked separately.';
    }
  }
  async function workspaceCheck(force: boolean) {
    const folder = currentUri();
    if (!folder || !vscode.env.remoteName) {
      stage(3, 'waiting', defaults[3]);
      stage(4, 'waiting', defaults[4]);
      stage(5, 'waiting', defaults[5]);
      scienceTime = 0;
      runtimeHost = '';
      return;
    }
    try {
      const stat = await bounded(vscode.workspace.fs.stat(folder), 8000, 'Workspace timed out.');
      if (!(stat.type & vscode.FileType.Directory)) throw Error('Unavailable');
      // A cached stat can succeed while readdir on the shared mount is stalled.
      if (force || check[3].state !== 'done' || Date.now() - listedAt > 90000) {
        await bounded(vscode.workspace.fs.readDirectory(folder), 8000, 'Directory listing timed out.');
        listedAt = Date.now();
      }
      stage(3, 'done', 'Remote editor can access ' + folder.path);
      if (check[4].state === 'waiting') stage(4, 'waiting', defaults[4]);
    } catch {
      stage(
        3,
        'error',
        otherRemote()
          ? 'The remote folder did not respond. Check your SSH connection and refresh.'
          : 'The remote folder did not respond. Retry with Refresh or use Open home folder to check the home filesystem.',
      );
      stage(4, 'waiting', 'Waiting for workspace access');
      stage(5, 'waiting', 'Waiting for workspace access');
      scienceTime = 0;
      runtimeHost = '';
      return;
    }
    if (otherRemote()) return;
    if (!force && Date.now() - scienceTime < 180000) return;
    scienceTime = Date.now();
    stage(5, 'checking', 'Checking the remote interpreter');
    emit();
    try {
      missing = !(await scienceAvailable());
      if (missing) {
        runtimeHost = '';
        stage(
          5,
          'waiting',
          'Install Physics on this SSH host for VASP previews. Cluster tools work independently.',
        );
        return;
      }
      const r = await bounded(
        run<Runtime>('physics.runtimeStatus'),
        20000,
        'Scientific tools timed out. Retry after the SSH session finishes starting.',
      );
      if (!r) throw Error('No response from the scientific extension.');
      runtimeHost = r.host?.split('.')[0] || '';
      missing = false;
      stage(5, r.ok ? 'done' : 'error', r.message);
    } catch (e) {
      runtimeHost = '';
      missing = /not found|not registered/i.test(String(e));
      stage(
        5,
        missing ? 'waiting' : 'error',
        missing ? 'Install Physics on this SSH host for VASP previews.' : explain(e),
      );
    }
  }
  async function inspect(force: boolean) {
    if (!vscode.workspace.isTrusted || !configured() || otherRemote()) {
      if (!otherRemote() || !vscode.workspace.isTrusted) check = stages();
      active = undefined;
      jobs = [];
      history = [];
      queueTime = historyTime = 0;
      if (vscode.workspace.isTrusted && vscode.env.remoteName) await workspaceCheck(force);
      return;
    }
    if (!queueTime) stage(0, 'checking', 'Reading the queue');
    const workspace = workspaceCheck(force);
    try {
      await readQueue();
    } catch (e) {
      active = undefined;
      stage(0, 'error', explain(e));
      stage(1, 'waiting', 'Queue unavailable');
      stage(2, 'waiting', 'Waiting for login');
      await workspace;
      return;
    }
    const historyCheck = force || Date.now() - historyTime >= 180000 ? recent() : Promise.resolve();
    await workspace;
    const last = ctx.globalState.get<{ jobId: string }>('lastSession');
    const candidates = jobs.filter((j) => j.command === script && j.state === 'RUNNING');
    const possible = runtimeHost
      ? candidates.filter((j) => j.node.split('.')[0] === runtimeHost)
      : candidates;
    active = possible.find((j) => j.id === last?.jobId) || (possible.length === 1 ? possible[0] : undefined);
    if (active) {
      stage(1, 'done', active.id + ' on ' + active.node);
      if (runtimeHost && active.node.split('.')[0] === runtimeHost && check[3].state === 'done') {
        stage(2, 'done', 'Remote extension host responded from ' + runtimeHost);
      } else if (last?.jobId === active.id) {
        try {
          await compute(configPath, 'true');
          stage(2, 'done', 'SSH connection to ' + active.node + ' verified');
        } catch (e) {
          stage(2, 'error', explain(e) + ' Reconnect to rebuild the compute route.');
        }
      } else stage(2, 'waiting', 'Connect to verify this job’s SSH address');
    } else {
      const pending = jobs.find((j) => j.command === script && j.state === 'PENDING');
      stage(
        1,
        'waiting',
        candidates.length
          ? 'Connect to choose the editor session to use.'
          : pending
            ? 'Editor job ' + pending.id + ' is waiting to start.'
            : 'No editor session is running. Connect to request one.',
      );
      stage(2, 'waiting', defaults[2]);
    }
    emit();
    await historyCheck;
  }
  function refresh(force = true): Promise<void> {
    if (connecting) return Promise.resolve();
    if (refreshing) return refreshing;
    if (force) connectError = '';
    refreshing = inspect(force)
      .catch((e) => {
        connectError = explain(e);
      })
      .finally(() => {
        refreshing = undefined;
        emit();
      });
    emit();
    return refreshing;
  }
  const dashboard = new Dashboard(ctx, state, refresh, changed.event);
  ctx.subscriptions.push(dashboard);
  const remember = () => {
    const uri = currentUri();
    if (uri && hpc3() && !uri.authority.endsWith('-home'))
      void ctx.globalState.update('lastRemoteFolder', projectPath(uri.path));
  };
  remember();
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      remember();
      void refresh();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void refresh();
    }),
  );
  const timer = setInterval(() => {
    if (
      dashboard.visible ||
      hpc3() ||
      (!otherRemote() && vscode.window.state.focused && ctx.globalState.get('lastSession'))
    )
      void refresh(false);
  }, 30000);
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) });

  function register(name: string, fn: (...args: any[]) => unknown) {
    ctx.subscriptions.push(
      vscode.commands.registerCommand('physics.hpc.' + name, async (...args) => {
        try {
          if (!vscode.workspace.isTrusted && name !== 'dashboard') {
            if (name === 'pins') return [];
            if (name === 'connect') return run('workbench.trust.manage');
            throw Error('Review workspace trust to use cluster tools.');
          }
          return await fn(...args);
        } catch (e) {
          if (name === 'addPin') throw e;
          const error = explain(e);
          log.appendLine(name + ' · ' + error);
          if (name === 'connect') connectError = error;
          if (name === 'terminal') stage(4, 'error', error);
          emit();
          if (!dashboard.visible || !['connect', 'terminal'].includes(name))
            void vscode.window.showErrorMessage(error);
        }
      }),
    );
  }
  register('dashboard', (jobId?: string) => dashboard.open(jobId));
  register('log', () => log.show());
  register('pins', pins.read);
  register('jobAccount', () => (hpc3() ? cfg().get('account', '') : ''));
  register('pin', pins.pin);
  register('unpin', pins.unpin);
  register('openProject', pins.open);
  register('addPin', pins.addPin);
  register('other', ssh.manage);
  register('addProfile', ssh.add);
  register('history', () => {
    ensureQueue();
    dashboard.open(undefined, true);
  });
  register('openProfile', ssh.open);
  register('jobs', async () => {
    ensureQueue();
    await refresh();
    await run('physics.hpc.jobsView.focus');
  });
  register('configure', async () => {
    if (connecting || !(await configure())) return;
    if (refreshing) await refreshing;
    history = [];
    jobs = [];
    active = undefined;
    check = stages();
    historyTime = queueTime = scienceTime = 0;
    await refresh();
  });
  register('jobSettings', async () => {
    if (!hpc3()) throw Error('Open an HPC3 project to change VASP job defaults on that host.');
    if (!(await scienceAvailable())) return offerScience();
    return run('workbench.action.openSettings', '@ext:physics-ide.physics-science physics.job');
  });
  register('terminal', async () => {
    const cwd = currentUri();
    if (!cwd || !sshWorkspace()) throw Error('Open a folder over SSH before starting a remote terminal.');
    stage(4, 'checking', 'Opening the remote shell…');
    emit();
    if (hpc3() && (await scienceAvailable())) {
      const result = await bounded(
        run<{ ok: boolean }>('physics.remoteTerminal'),
        15000,
        'Remote shell startup timed out. Reconnect and retry.',
      );
      if (!result?.ok) throw Error('Could not start an HPC3 shell. Reconnect and retry.');
      stage(4, 'done', 'Remote shell started in ' + cwd.path);
    } else {
      // A UI extension runs locally. Ask the workbench to use its remote terminal service.
      await bounded(
        run('workbench.action.terminal.newWithCwd', { cwd: cwd.path }),
        15000,
        'Remote shell startup timed out. Reconnect and retry.',
      );
      stage(4, 'done', 'Opened the terminal panel for ' + cwd.path + '. Check the shell prompt.');
    }
    emit();
  });
  register('submit', async () => {
    if (!hpc3()) throw Error('Open a calculation in your HPC3 workspace to preview a submission.');
    if (!(await scienceAvailable())) return offerScience();
    await run('physics.workflow.Submit');
  });
  register('inspect', async (id?: string) => {
    ensureQueue();
    if (!id) {
      await readQueue();
      if (!jobs.length) return vscode.window.showInformationMessage('No HPC3 jobs are waiting or running.');
      id = (
        await vscode.window.showQuickPick(
          jobs.map((j) => ({ label: j.id + ' · ' + j.name, id: j.id })),
          { title: 'Job details' },
        )
      )?.id;
    }
    if (!id) return;
    if (!validId(id) || !jobs.some((j) => j.id === id)) throw Error('Refresh to choose an existing job.');
    const content = await login('scontrol show job ' + id);
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument({ content, language: 'plaintext' }),
    );
  });
  let cancelling = false;
  register('cancelJob', async (id?: string) => {
    ensureQueue();
    if (cancelling) return;
    cancelling = true;
    try {
      const profile = JSON.stringify(loginSettings());
      const current = await readQueue();
      if (!current.length)
        return vscode.window.showInformationMessage('No HPC3 jobs are waiting or running.');
      if (!id)
        id = (
          await vscode.window.showQuickPick(
            current.map((j) => ({ label: j.id + ' · ' + j.name, description: j.state, id: j.id })),
            { title: 'Select one job to cancel' },
          )
        )?.id;
      if (!id) return;
      const job = current.find((j) => j.id === id);
      if (!job || !validId(id)) throw Error('That job is no longer in your queue.');
      const warning =
        job.state === 'PENDING'
          ? ' This removes the job from the queue.'
          : job.command === script
            ? ' This disconnects the remote editor.'
            : ' This terminates the calculation.';
      const choice = await vscode.window.showWarningMessage(
        'Cancel HPC3 Slurm job ' + id + ' · ' + job.name + '?' + warning,
        { modal: true },
        'Cancel this job',
      );
      if (choice !== 'Cancel this job') return;
      const latest = await readQueue();
      if (
        profile !== JSON.stringify(loginSettings()) ||
        !latest.some(
          (j) => j.id === id && j.name === job.name && j.command === job.command && j.state === job.state,
        )
      )
        throw Error('The selected job or cluster settings changed. Refresh and check the queue.');
      ensureQueue();
      await login('scancel ' + id);
      await refresh();
    } finally {
      cancelling = false;
      emit();
    }
  });
  register('home', () => run('physics.hpc.connect', undefined, true));
  register('connect', async (requestedFolder?: string, homeOnly = false) => {
    if (connecting) return;
    connecting = true;
    connectError = '';
    progress = 'Preparing the connection';
    emit();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'HPC3', cancellable: true },
        async (ui, token) => {
          const report = (message: string) => {
            progress = message;
            ui.report({ message });
            log.appendLine(message);
            emit();
          };
          await connect(ctx, { token, progress: report, configPath, readQueue }, requestedFolder, homeOnly);
        },
      );
    } finally {
      connecting = false;
      emit();
      void refresh(false);
    }
  });

  function item(label: string, icon: string, command: string, description?: string, args: unknown[] = []) {
    const i = new vscode.TreeItem(label);
    i.command = { command: 'physics.hpc.' + command, title: label, arguments: args };
    i.description = description;
    i.tooltip = description ? label + ' · ' + description : label;
    i.iconPath = new vscode.ThemeIcon(icon);
    return i;
  }
  const jobItem = (j: Job) => {
    const waiting = jobGroup(j.state) === 'pending';
    const name = j.command === script ? 'Editor session' : j.name || 'Slurm job';
    const info = waiting
      ? jobReason(j.reason)
      : j.state === 'RUNNING'
        ? jobTime(j.remaining) + ' left'
        : jobStatus(j.state);
    const row = item(
      name,
      waiting ? 'clock' : j.state === 'RUNNING' ? 'play-circle' : 'info',
      'inspect',
      j.id + ' · ' + info,
      [j.id],
    );
    row.tooltip = [
      j.name + ' · Job ' + j.id,
      jobStatus(j.state),
      info,
      'Requested time limit · ' + jobTime(j.limit),
      'View Slurm job details',
    ].join('\n');
    return row;
  };
  type Group = vscode.TreeItem & { children?: vscode.TreeItem[] };
  const group = (name: string, children: vscode.TreeItem[], expanded: boolean) => {
    const row: Group = new vscode.TreeItem(
      name,
      expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
    );
    row.id = name;
    row.children = children;
    row.description = String(children.length);
    return row;
  };
  const tree = (id: string, get: () => Group[]) =>
    ctx.subscriptions.push(
      vscode.window.registerTreeDataProvider<Group>('physics.hpc.' + id, {
        onDidChangeTreeData: changed.event,
        getTreeItem: (i) => i,
        getChildren: (i) => i?.children || get(),
      }),
    );
  tree('connections', () => {
    const s = state();
    if (!s.trusted)
      return [
        item('Cluster Dashboard', 'dashboard', 'dashboard', 'Restricted'),
        item('Manage workspace trust', 'shield', 'connect'),
      ];
    const actions: Group[] = [
      item(
        s.otherHost || s.setup ? 'Cluster Dashboard' : 'HPC3 Dashboard',
        s.error ? 'warning' : s.workspaceReady ? 'pass' : 'dashboard',
        'dashboard',
        s.status + (s.remaining ? ' · ' + s.remaining + ' left on editor job' : ''),
      ),
    ];
    if (!s.otherHost) {
      actions.push(
        item(
          s.connecting
            ? 'Connecting…'
            : s.remote
              ? 'Reconnect to HPC3'
              : s.setup
                ? 'Set up HPC3…'
                : 'Connect to HPC3',
          'remote',
          'connect',
        ),
      );
    }
    if (s.sshWorkspace)
      actions.push(item('Open Remote Terminal', 'terminal', 'terminal', s.otherHost || 'HPC3'));
    if (s.remote && check[3].state === 'error') actions.push(item('Open Home Folder', 'home', 'home'));
    if (s.remote)
      actions.push(item(missing ? 'Set Up VASP Job Previews…' : 'Preview VASP Job…', 'send', 'submit'));
    if (!s.otherHost && !s.setup) {
      const running = jobs.filter((j) => jobGroup(j.state) === 'active');
      const waiting = jobs.filter((j) => jobGroup(j.state) === 'pending');
      const other = jobs.filter((j) => jobGroup(j.state) === 'other');
      if (running.length) actions.push(group('Running Jobs', running.map(jobItem), true));
      if (waiting.length) actions.push(group('Jobs Waiting to Start', waiting.map(jobItem), true));
      if (other.length) actions.push(group('Other Job States', other.map(jobItem), true));
      if (history.length)
        actions.push(
          group(
            'Job History · 24 Hours',
            history.map((j) =>
              item(
                j.name || j.id,
                j.state === 'COMPLETED' ? 'pass' : 'warning',
                'dashboard',
                jobStatus(j.state) + ' · ' + j.id,
                [j.id],
              ),
            ),
            false,
          ),
        );
      else actions.push(item('Job History', 'history', 'history', 'Last 24 hours'));
    }
    const profiles = ssh.read();
    if (profiles.length)
      actions.push(
        group(
          'Saved SSH Clusters',
          profiles.map((p) => item(p.alias, 'remote-explorer', 'openProfile', p.folder, [p.alias])),
          true,
        ),
      );
    actions.push(
      item(
        'SSH Cluster Profiles…',
        'remote-explorer',
        'other',
        profiles.length ? 'Open, edit or remove' : 'Add a host',
      ),
    );
    if (!s.otherHost && !s.setup) actions.push(item('HPC3 Cluster Settings…', 'settings-gear', 'configure'));
    if (s.otherHost) actions.push(item('Connect to HPC3', 'remote', 'connect', 'Open a new window'));
    return actions;
  });
  tree('jobsView', () =>
    !vscode.workspace.isTrusted
      ? [item('Manage workspace trust', 'shield', 'connect')]
      : otherRemote()
        ? [item('HPC3 jobs require an HPC3 window', 'info', 'dashboard')]
        : !configured()
          ? [item('Set Up HPC3…', 'settings-gear', 'configure')]
          : [
              item(
                'HPC3 · Dashboard',
                'dashboard',
                'dashboard',
                check[0].state === 'error'
                  ? 'Queue unavailable'
                  : queueTime
                    ? jobs.length + ' jobs'
                    : 'Refresh to check',
              ),
              ...jobs.map((j) => {
                const row = jobItem(j);
                row.description = jobStatus(j.state) + ' · ' + row.description;
                return row;
              }),
            ],
  );
  emit();
  void run('physics.pinsChanged').then(
    () => {},
    () => {},
  );
  if (vscode.env.remoteName || ctx.globalState.get('lastSession')) void refresh(false);
}
