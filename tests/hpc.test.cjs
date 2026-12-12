// Isolated SSH and dashboard checks. Child process entry points are mocked on every path.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const entry = (file) =>
  buildSync({
    entryPoints: ['extension-hpc/src/' + file + '.ts'],
    platform: 'node',
    bundle: true,
    external: ['vscode'],
    format: 'cjs',
    write: false,
  }).outputFiles[0].text;
const bundle = {
  hpc: entry('hpc'),
  connect: entry('connect'),
  projects: entry('projects'),
  dashboard: entry('dashboard'),
  session: entry('session'),
  readiness: entry('readiness'),
};

function mock(name, settings = {}) {
  const config = {
    login: 'user@hpc3.example.edu',
    user: 'user',
    identityFile: '~/.ssh/id_ed25519',
    account: 'research',
    allocationHours: 72,
    remoteFolder: '/pub/user/vasp',
    configFile: '/home/user/.ssh/existing.conf',
  };
  const captured = [],
    alert = [],
    commands = [],
    saved = {},
    opts = {};
  const ctx = {
    subscriptions: [],
    globalState: {
      get: (key, d) => saved[key] ?? d,
      update: async (k, v) => {
        saved[k] = v;
      },
    },
    globalStorageUri: { fsPath: '' },
    extensionPath: path.resolve('extension-hpc'),
  };
  const panels = [];
  const handlers = new Map();
  const trees = new Map();
  const disposable = { dispose() {} };
  class EventEmitter {
    constructor() {
      this.events = [];
      this.event = (f) => {
        this.events.push(f);
        return disposable;
      };
    }
    fire() {
      this.events.forEach((f) => f());
    }
    dispose() {}
  }
  class Uri {
    constructor(o) {
      Object.assign(this, { authority: '' }, o);
      this.fsPath = this.path;
    }
    static from(o) {
      return new Uri(o);
    }
    static parse(value) {
      const u = new URL(value);
      return new Uri({
        scheme: u.protocol.slice(0, -1),
        authority: decodeURIComponent(u.host),
        path: decodeURIComponent(u.pathname),
      });
    }
    static joinPath(_uri, ...p) {
      return p.join('/');
    }
    toString() {
      return this.scheme + '://' + encodeURIComponent(this.authority) + this.path;
    }
    with(o) {
      return new Uri({ ...this, ...o });
    }
  }
  const vscode = {
    Uri,
    TreeItem: class {
      constructor(label, state) {
        this.label = label;
        this.collapsibleState = state;
      }
    },
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
    TreeItemCollapsibleState: { Expanded: 2, Collapsed: 1 },
    EventEmitter,
    StatusBarAlignment: { Left: 1 },
    FileType: { Directory: 2 },
    ConfigurationTarget: { Global: 1 },
    ViewColumn: { Active: 1 },
    env: { remoteName: settings.remote ? 'ssh-remote' : undefined },
    extensions: { getExtension: () => ({}) },
    workspace: {
      isTrusted: !settings.untrusted,
      onDidChangeWorkspaceFolders: () => disposable,
      onDidGrantWorkspaceTrust: () => disposable,
      fs: {
        stat: async () => ({ type: 2 }),
        readDirectory: async () => {
          if (settings.stalled) throw Error('Storage offline');
          return [];
        },
      },
      workspaceFolders: settings.remote
        ? [
            {
              uri: Uri.from({
                scheme: 'vscode-remote',
                authority: 'ssh-remote+' + settings.remote,
                path: '/pub/user',
              }),
            },
          ]
        : [],
      getConfiguration: () => ({
        get: (k) => config[k],
        inspect: (k) => ({ globalValue: config[k] }),
        update: async (k, v) => {
          config[k] = v;
          opts[k] = v;
        },
      }),
    },
    window: {
      registerTreeDataProvider: (key, tree) => {
        trees.set(key, tree);
        return disposable;
      },
      showInformationMessage: async (msg) => {
        alert.push(msg);
        return settings.choice;
      },
      showQuickPick: async (choices) => {
        const pick = settings.pick?.shift();
        return typeof pick === 'number' ? choices[pick] : pick;
      },
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showErrorMessage: (message) => {
        alert.push(message);
      },
      showWarningMessage: async (msg, ...args) => {
        alert.push(msg);
        return settings.choice;
      },
      showInputBox: async () => settings.input?.shift(),
      createWebviewPanel: () => {
        const p = {
          visible: true,
          webview: {
            onDidReceiveMessage: (f) => {
              p.send = f;
              return { dispose() {} };
            },
            postMessage: async (msg) => {
              p.last = msg;
            },
          },
          reveal() {
            this.revealed = true;
          },
          onDidChangeViewState() {
            return { dispose() {} };
          },
          onDidDispose(f) {
            p.dispose = f;
          },
        };
        panels.push(p);
        return p;
      },
    },
    commands: {
      getCommands: async () => (settings.standalone ? [] : ['physics.runtimeStatus']),
      registerCommand: (key, fn) => {
        handlers.set(key, fn);
        return disposable;
      },
      executeCommand: async (...args) => {
        commands.push(args);
        if (args[0] === 'physics.runtimeStatus')
          return { host: 'hpc3-l18-04', ok: true, message: 'Python available' };
        if (args[0] === 'physics.remoteTerminal') return { ok: true };
        return handlers.get(args[0])?.(...args.slice(1));
      },
    },
  };
  function execFile() {
    throw Error('No real commands in this test');
  }
  execFile[promisify.custom] = async (file, args) => {
    assert.equal(file, 'ssh');
    const cmd = args.at(-1);
    captured.push(cmd);
    if (cmd.startsWith('squeue'))
      return {
        stdout:
          '40233|vscode-sshd|RUNNING|hpc3-l18-04|14:43:51|1|9:16:09|1-00:00:00|standard|hpc3-l18-04|N/A|/opt/rcic/scripts/vscode-sshd.sh\n',
      };
    if (cmd.startsWith('sacct')) return { stdout: '' };
    if (cmd.startsWith('test -r')) return { stdout: 'HostName hpc3-l18-04\nPort 40229\n' };
    if (cmd.startsWith('printf')) {
      if (settings.badSSH) throw Error('Compute hop unavailable');
      return { stdout: 'Login banner\n/home/user\n' };
    }
    if (cmd.startsWith('python3')) return { stdout: '' };
    throw Error('Unexpected command ' + cmd);
  };
  const mod = { exports: {} };
  vm.runInNewContext(bundle[name], {
    exports: mod.exports,
    module: mod,
    require: (id) => (id === 'vscode' ? vscode : id === 'node:child_process' ? { execFile } : require(id)),
    process,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  return {
    api: mod.exports,
    trees,
    handlers,
    ctx,
    opts,
    captured,
    commands,
    panels,
    alert,
    config,
    saved,
    Uri,
  };
}
const fixture = {
  id: '40233',
  state: 'RUNNING',
  node: 'hpc3-l18-04',
  name: 'vscode-sshd',
  command: '/opt/rcic/scripts/vscode-sshd.sh',
};
const hooks = (list = []) => ({
  progress() {},
  readQueue: async () => list,
  token: { isCancellationRequested: false },
  configPath: '',
});

test('sacct filters partial and step records, orders completed jobs and retains workdirs', () => {
  const { parseHistory, remainingMs, formatTime } = mock('session').api;
  const row =
    '43|slab|COMPLETED|hpc3-03|4|00:00:42|00:03:00|gpu|2026-10-12T09:03:04|0:0|research|4096M|cpu=4,gres/gpu=1|/pub/user/x|z';
  const jobs = parseHistory(
    [
      row,
      row.replace('43|', '43.batch|'),
      row.replace('43|', '55_6|').replace('T09', 'T11'),
      row.replace('2026-10-12T09:03:04', 'Unknown'),
    ].join('\n'),
  );
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].id, '55_6');
  assert.equal(jobs[1].workdir, '/pub/user/x|z');
  assert.equal(jobs[1].gres, 'gres/gpu=1');
  assert.equal(remainingMs('1-00:00:00'), 86400000);
  assert.equal(remainingMs('03:20'), 200000);
  assert.equal(formatTime(remainingMs('14:43:51')), '14h 44m');
  assert.equal(remainingMs('UNLIMITED'), undefined);
});

test('stopping configuration midway leaves all settings untouched', async () => {
  const t = mock('connect', { input: ['newuser', 'newuser@example.com'] });
  assert.equal(await t.api.configure(), false);
  assert.deepEqual(t.opts, {});
});

test('no submission on declined allocation, concurrent appearance, or pending job', async () => {
  const t = mock('connect');
  await t.api.connect(t.ctx, hooks());
  assert.equal(t.alert.length, 1);
  assert.equal(t.captured.length, 0);
  await assert.rejects(t.api.connect(t.ctx, hooks([{ ...fixture, state: 'PENDING' }])), /duplicate/);
  const race = mock('connect', { choice: 'Submit allocation' });
  let count = 0;
  await assert.rejects(
    race.api.connect(race.ctx, { ...hooks(), readQueue: async () => (++count === 1 ? [] : [fixture]) }),
    /appeared/,
  );
  assert.equal(race.captured.length, 0);
});

test('reused SSH job preserves previous config and opens the requested remote URI', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'physics lab '));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const m = mock('connect'),
    configPath = path.join(tmp, 'hpc3.conf');
  m.ctx.globalStorageUri.fsPath = tmp;
  const h = { ...hooks([fixture]), configPath };
  await m.api.connect(m.ctx, h, '/pub/user/sub folder');
  assert.equal(m.opts.configFile, configPath);
  assert.equal(m.saved.lastSession.jobId, '40233');
  assert.equal(m.alert.length, 0);
  assert.match(await fs.readFile(configPath, 'utf8'), /Include "\/home\/user\/\.ssh\/existing\.conf"/);
  assert.equal(m.commands[0][0], 'vscode.openFolder');
  assert.equal(m.commands[0][1].scheme, 'vscode-remote');
  assert.equal(m.commands[0][1].path, '/pub/user/sub folder');
  await m.api.connect(m.ctx, h);
  assert.equal(m.commands[1][1].path, '/pub/user/vasp');
  assert.equal(m.saved.sshInclude, '/home/user/.ssh/existing.conf');
  const failed = mock('connect', { badSSH: true });
  failed.ctx.globalStorageUri.fsPath = tmp;
  const original = await fs.readFile(configPath, 'utf8');
  await assert.rejects(failed.api.connect(failed.ctx, h), /unavailable/);
  assert.equal(await fs.readFile(configPath, 'utf8'), original);
  assert.deepEqual(failed.opts, {});
  assert.deepEqual(await fs.readdir(tmp), ['hpc3.conf']);
});

test('pin registry matches HPC3 aliases without leaking local or unrelated SSH projects', async () => {
  const t = mock('projects', { remote: 'uci-vscode' }),
    pins = await t.api.projects(t.ctx, () => {});
  assert.equal(await pins.pin(), true);
  await pins.addPin({ location: 'hpc3', path: '/pub/user/run', name: 'Run' });
  await pins.pin(
    t.Uri.from({ scheme: 'vscode-remote', authority: 'ssh-remote+uci-vscode', path: '/dfs6b/pub/user/run/' }),
  );
  await assert.rejects(
    pins.addPin({ location: 'hpc3', path: '/dfs6b/pub/user/run', name: 'Dup' }),
    /already pinned/,
  );
  assert.equal(t.api.projectPath('/dfs6b/public/run'), '/dfs6b/public/run');
  await pins.pin(
    t.Uri.from({ scheme: 'vscode-remote', authority: 'ssh-remote+other', path: '/pub/user/run' }),
  );
  assert.equal(pins.read().filter((p) => p.activeHost).length, 2);
  await pins.open(pins.read()[1].uri);
  assert.deepEqual(t.commands.at(-1), ['physics.hpc.connect', '/pub/user/run']);
  await pins.unpin(pins.read()[0].uri);
  assert.equal(pins.read().length, 2);
  assert.equal(t.commands.at(-1)[0], 'physics.pinsChanged');
});

test('dashboard reveals its existing panel, verifies job before dispatch and only accepts allowed messages', async () => {
  const t = mock('dashboard');
  const ui = new t.api.Dashboard(
    t.ctx,
    () => ({ jobs: [fixture] }),
    async () => {},
    () => ({ dispose() {} }),
  );
  ui.open();
  ui.open();
  assert.equal(t.panels.length, 1);
  const panel = t.panels[0];
  assert(panel.revealed);
  assert.equal(panel.webview.html.includes('__NONCE__'), false);
  await panel.send({ command: 'ready' });
  assert.equal(panel.last.type, 'state');
  await panel.send({ command: 'arbitrary' });
  assert.equal(t.commands.length, 0);
  await panel.send({ command: 'cancel', args: fixture.id });
  assert.deepEqual(t.commands[0], ['physics.hpc.cancelJob', fixture.id]);
  ui.dispose();
  ui.open();
  assert.equal(t.panels.length, 2);
});
test('bounded diagnostics time out and convert SSH noise into actionable messages', async () => {
  const t = mock('readiness');
  await assert.rejects(
    t.api.bounded(new Promise(() => {}), 5, 'Remote filesystem unavailable'),
    /unavailable/,
  );
  assert.match(t.api.explain('Host key verification failed'), /fingerprint/);
  assert.match(t.api.explain('Could not resolve hostname'), /VPN/);
});

test('trusted SSH dashboard verifies editor and science independently from the on-demand terminal', async (t) => {
  const host = mock('hpc', { remote: 'uci-vscode' });
  t.after(() => host.ctx.subscriptions.forEach((sub) => sub.dispose()));
  await host.api.activate(host.ctx);
  await host.handlers.get('physics.hpc.dashboard')();
  const panel = host.panels[0];
  await panel.send({ command: 'ready' });
  assert.equal(panel.last.status, 'Connected');
  assert.equal(panel.last.stages.length, 6);
  assert.equal(panel.last.stages[4].state, 'waiting');
  assert.equal(panel.last.stages[5].state, 'done');
  assert.equal(panel.last.jobId, '40233');
  await panel.send({ command: 'terminal' });
  assert.equal(panel.last.stages[4].state, 'done');
  assert.equal(panel.last.stages[5].detail, 'Python available');
  await panel.send({ command: 'cancel', args: '40233' });
  assert.match(host.alert.at(-1), /disconnects the remote editor/);
  assert(!host.captured.some((c) => c.startsWith('scancel')));
});
test('restricted workspace exposes status without running remote commands or showing pins', async (t) => {
  const host = mock('hpc', { remote: 'uci-vscode', untrusted: true });
  t.after(() => host.ctx.subscriptions.forEach((sub) => sub.dispose()));
  await host.api.activate(host.ctx);
  await host.handlers.get('physics.hpc.dashboard')();
  const panel = host.panels[0];
  await panel.send({ command: 'ready' });
  assert.equal(panel.last.status, 'Restricted');
  assert.equal(panel.last.pins.length, 0);
  await panel.send({ command: 'connect' });
  await host.handlers.get('physics.hpc.connect')();
  assert.equal(host.commands.at(-1)[0], 'workbench.trust.manage');
  assert(!host.captured.length);
});

test('a responsive stat alone cannot mask a stalled remote directory listing', async (t) => {
  const host = mock('hpc', { remote: 'physics-hpc3', stalled: true });
  t.after(() => host.ctx.subscriptions.forEach((sub) => sub.dispose()));
  await host.api.activate(host.ctx);
  await host.handlers.get('physics.hpc.dashboard')();
  const panel = host.panels[0];
  await panel.send({ command: 'ready' });
  assert.equal(panel.last.status, 'Needs attention');
  assert.equal(panel.last.workspaceReady, false);
  assert.equal(panel.last.stages[3].state, 'error');
  assert.match(panel.last.stages[3].detail, /Open home/);
  assert.equal(await host.handlers.get('physics.hpc.jobAccount')(), 'research');
  assert(!host.commands.some((c) => c[0] === 'physics.runtimeStatus'));
});
test('direct home recovery skips the busy project and keeps the configured default', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'physics-recovery-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const m = mock('connect'),
    configPath = path.join(tmp, 'hpc3.conf');
  m.ctx.globalStorageUri.fsPath = tmp;
  await m.api.connect(m.ctx, { ...hooks([fixture]), configPath }, undefined, true);
  assert.equal(m.config.remoteFolder, '/pub/user/vasp');
  const opened = m.commands[0][1];
  assert.equal(opened.authority, 'ssh-remote+physics-hpc3-home');
  assert.equal(opened.path, '/home/user');
  assert(!m.captured.some((cmd) => cmd.includes('/pub/user/vasp')));
});

test('connection profile stays on the Mac in a remote window and does not roam via sync', () => {
  const manifest = require('../extension-hpc/package.json');
  assert.deepEqual(manifest.extensionKind, ['ui']);
  for (const property of Object.values(manifest.contributes.configuration.properties)) {
    assert.equal(property.scope, 'application');
    assert.equal(property.ignoreSync, true);
  }
});

test('HPC3 without Science can open the terminal and explains the optional VASP installation', async (t) => {
  const host = mock('hpc', { remote: 'physics-hpc3', standalone: true, choice: 'Install from VSIX…' });
  t.after(() => host.ctx.subscriptions.forEach((sub) => sub.dispose()));
  await host.api.activate(host.ctx);
  await host.handlers.get('physics.hpc.dashboard')();
  const panel = host.panels[0];
  await panel.send({ command: 'ready' });
  assert.equal(panel.last.status, 'Connected');
  assert.equal(panel.last.missing, true);
  assert.equal(panel.last.stages.at(-1).state, 'waiting');
  assert(
    host.trees
      .get('physics.hpc.connections')
      .getChildren()
      .some((r) => r.label === 'Running Jobs'),
  );
  await panel.send({ command: 'terminal' });
  assert.equal(host.commands.at(-1)[0], 'workbench.action.terminal.newWithCwd');
  assert.equal(host.commands.at(-1)[1].cwd, '/pub/user');
  await panel.send({ command: 'submit' });
  assert.equal(host.commands.at(-1)[0], 'workbench.extensions.action.installVSIX');
  assert(
    !host.commands.some(([k]) =>
      ['physics.runtimeStatus', 'physics.remoteTerminal', 'physics.workflow.Submit'].includes(k),
    ),
  );
  assert(!host.captured.some((cmd) => cmd.includes('sbatch')));
});

test('other SSH windows can open terminal and never read or cancel HPC3 jobs', async (t) => {
  const host = mock('hpc', { remote: 'other.cluster' });
  t.after(() => host.ctx.subscriptions.forEach((sub) => sub.dispose()));
  await host.api.activate(host.ctx);
  await host.handlers.get('physics.hpc.dashboard')();
  const panel = host.panels[0];
  await panel.send({ command: 'ready' });
  assert.equal(panel.last.status, 'Connected');
  assert.equal(panel.last.otherHost, 'other.cluster');
  assert.equal(await host.handlers.get('physics.hpc.jobAccount')(), '');
  await panel.send({ command: 'terminal' });
  assert.equal(host.commands.at(-1)[0], 'workbench.action.terminal.newWithCwd');
  for (const id of ['jobs', 'inspect', 'cancelJob', 'submit', 'history'])
    await host.handlers.get('physics.hpc.' + id)();
  assert.deepEqual(host.captured, []);
  assert(!host.commands.some(([id]) => id === 'physics.workflow.Submit'));
});

test('SSH profiles can be added, opened, edited and removed without modifying the managed profile', async () => {
  const host = mock('projects', {
    input: ['team-cluster', '/home/project', 'team-cluster', '/scratch/work'],
    pick: [2, 'Edit', 2, 'Remove profile'],
    choice: 'Remove profile',
  });
  const profiles = host.api.profiles(host.ctx, () => {});
  await profiles.add();
  await profiles.open('team-cluster');
  assert.equal(host.commands[0][0], 'vscode.openFolder');
  assert.equal(host.commands[0][1].authority, 'ssh-remote+team-cluster');
  assert.equal(host.commands[0][1].path, '/home/project');
  await profiles.manage();
  assert.equal(profiles.read()[0].folder, '/scratch/work');
  await profiles.manage();
  assert.equal(profiles.read().length, 0);
  assert.deepEqual(host.opts, {});
});

test('an SSH workspace pin keeps its host even when the same path exists locally', async () => {
  const host = mock('projects', { remote: 'team' });
  const pins = await host.api.projects(host.ctx, () => {});
  await pins.pin(host.Uri.from({ scheme: 'file', path: '/tmp' }), true);
  assert.equal(pins.read()[0].host, 'team');
});

test('job groups keep paused and transitioning jobs distinct, show reasons and format time clearly', () => {
  const s = mock('session').api;
  assert.equal(s.jobGroup('RUNNING'), 'active');
  assert.equal(s.jobGroup('PENDING'), 'pending');
  assert.equal(s.jobGroup('COMPLETING'), 'other');
  assert.equal(s.jobGroup('SUSPENDED'), 'other');
  assert.equal(s.jobStatus('TIMEOUT'), 'Time limit reached');
  assert.match(s.jobReason('(Resources)'), /requested resources/);
  assert.equal(s.jobTime('1-00:10:00'), '1d 10m');
  assert.equal(s.jobTime('00:30'), '30s');
  assert.equal(s.jobTime('0:00'), '0s');
});
test('managed aliases are reserved, and OpenSSH config handles Windows paths with spaces', () => {
  const s = mock('session').api;
  assert(!s.validAlias('uci-vscode'));
  assert(!s.validAlias('physics-hpc3-home'));
  const base = 'C:\\Users\\Team Member\\';
  const config = s.sshConfig({
    login: 'user@test.edu',
    user: 'user',
    identity: base + 'key',
    node: 'hpc3-x',
    port: 1234,
    jobId: '43',
    knownHosts: base + 'hosts',
    configPath: base + 'config',
  });
  assert(config.includes('ssh -F "C:/Users/Team Member/config"'));
  assert(config.includes('IdentityFile "C:/Users/Team Member/key"'));
});
