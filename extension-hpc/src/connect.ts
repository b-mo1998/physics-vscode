import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { chooseReachableFolder, folderProbe } from './readiness';
import {
  parseConnection,
  sshConfig,
  shellQuote,
  validLogin,
  validUser,
  validIdentity,
  validFolder,
  validHours,
  Job,
} from './session';

const exec = promisify(execFile);
export const script = '/opt/rcic/scripts/vscode-sshd.sh';
export const cfg = () => vscode.workspace.getConfiguration('physicsHPC');
export const microsoftSSH = () => !!vscode.extensions.getExtension('ms-vscode-remote.remote-ssh');
export async function ensureSSH() {
  if (microsoftSSH() || vscode.extensions.getExtension('jeanp413.open-remote-ssh')) return true;
  const choice = await vscode.window.showInformationMessage(
    'To open remote folders, install or enable Remote - SSH in VS Code or Open Remote - SSH in VSCodium.',
    'Find SSH extensions',
  );
  if (choice) await vscode.commands.executeCommand('workbench.extensions.search', 'remote ssh');
  return false;
}
export const aliases = ['physics-hpc3', 'physics-hpc3-home', 'uci-vscode'];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const absolute = (s: string) => (s.startsWith('~/') ? path.join(homedir(), s.slice(2)) : s);

export function configured() {
  return !!(cfg().get('user') && cfg().get('login'));
}

export function loginSettings() {
  const login = cfg().get('login', '').trim(),
    user = cfg().get('user', '').trim();
  const identity = cfg().get('identityFile', '~/.ssh/id_ed25519').trim();
  if (!validLogin(login) || !validUser(user))
    throw Error('Check your username and user@hostname in HPC3 Cluster Settings.');
  if (!validIdentity(identity))
    throw Error('Choose an absolute SSH identity file path in HPC3 Cluster Settings.');
  return { login, user, identity };
}

export async function configure() {
  const draft = new Map<string, string | number>();
  const fields: Array<[string, string, string, (s: string) => boolean]> = [
    ['user', 'HPC3 username', 'Your username for SSH and Slurm on HPC3', validUser],
    ['login', 'SSH login', 'username@hostname', validLogin],
    [
      'identityFile',
      'SSH key path',
      'Path on this computer, such as ~/.ssh/id_ed25519. Never paste the key itself.',
      validIdentity,
    ],
    [
      'remoteFolder',
      'Default project folder',
      'Absolute path, or leave blank to resume your last folder',
      (s) => !s || validFolder(s),
    ],
    [
      'account',
      'Slurm account',
      'Your project account for new editor jobs. Leave blank to reuse an existing session.',
      (s) => !s || /^[A-Za-z0-9_-]+$/.test(s),
    ],
    [
      'allocationHours',
      'Editor session length (hours)',
      '1 to 96 hours for new sessions. Running sessions stay unchanged.',
      (s) => /^\d+$/.test(s) && validHours(+s),
    ],
  ];
  for (const [index, [key, name, prompt, valid]] of fields.entries()) {
    const value = await vscode.window.showInputBox({
      title: 'HPC3 Cluster Settings · ' + name + ' (' + (index + 1) + ' of ' + fields.length + ')',
      prompt,
      value:
        key === 'login' && cfg().get('login') === cfg().get('user') + '@hpc3.rcic.uci.edu'
          ? draft.get('user') + '@hpc3.rcic.uci.edu'
          : String(cfg().get(key, '') || (key === 'login' ? draft.get('user') + '@hpc3.rcic.uci.edu' : '')),
      ignoreFocusOut: true,
      validateInput: (s) => (valid(s.trim()) ? undefined : prompt),
    });
    if (value === undefined) return false;
    draft.set(key, key === 'allocationHours' ? +value : value.trim());
  }
  for (const [key, value] of draft)
    if (value !== cfg().get(key)) await cfg().update(key, value, vscode.ConfigurationTarget.Global);
  return true;
}

export async function login(command: string, timeout = 25000) {
  const { login, identity } = loginSettings();
  const { stdout } = await exec(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=12',
      '-o',
      'StrictHostKeyChecking=yes',
      '-i',
      absolute(identity),
      login,
      command,
    ],
    { timeout, maxBuffer: 2 * 1024 ** 2 },
  );
  return stdout;
}

export async function compute(config: string, command: string, timeout = 12000) {
  return (
    await exec(
      'ssh',
      ['-F', config, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'physics-hpc3', command],
      { timeout, killSignal: 'SIGKILL' },
    )
  ).stdout;
}

type ConnectCallbacks = {
  readQueue: () => Promise<Job[]>;
  progress: (msg: string) => void;
  configPath: string;
  token: vscode.CancellationToken;
};
async function allocation(ctx: vscode.ExtensionContext, { readQueue, token, progress }: ConnectCallbacks) {
  progress('Looking for a running HPC3 editor session');
  const jobs = await readQueue();
  if (token.isCancellationRequested) return;
  const candidates = jobs.filter((j) => j.command === script && j.state === 'RUNNING');
  if (candidates.length > 1) {
    const chosen = await vscode.window.showQuickPick(
      candidates.map((job) => ({
        label: job.id + ' · ' + job.node,
        description: job.remaining + ' remaining',
        job,
      })),
      { title: 'Choose the HPC3 editor session to reuse' },
    );
    return chosen?.job;
  }
  if (candidates.length === 1) return candidates[0];
  const pending = jobs.find((j) => j.command === script || j.name === 'vscode-sshd');
  if (pending)
    throw Error(
      'Development job ' +
        pending.id +
        ' is ' +
        pending.state +
        '. Check its details and retry when ready. No duplicate was requested.',
    );
  const account = cfg().get<string>('account') || '',
    hours = cfg().get('allocationHours', 96);
  if (!/^[A-Za-z0-9_-]+$/.test(account) || !validHours(hours))
    throw Error(
      'Set the Slurm account and development hours in HPC3 Cluster Settings before requesting an allocation.',
    );
  const choice = await vscode.window.showWarningMessage(
    'No editor session is running on HPC3. Submit a ' +
      hours +
      '-hour editor job to Slurm account ' +
      account +
      '? No existing job will be cancelled.',
    { modal: true },
    'Submit allocation',
  );
  if (choice !== 'Submit allocation' || token.isCancellationRequested) return;
  // Recheck after the dialog. A different editor may have created an allocation meanwhile.
  const pendingNow = (await readQueue()).find((j) => j.command === script || j.name === 'vscode-sshd');
  if (pendingNow) throw Error('Development job ' + pendingNow.id + ' appeared. Reconnect to use it.');
  if (token.isCancellationRequested) return;
  const output = await login(
    'sbatch --parsable --account=' + account + ' --time=' + hours + ':00:00 ' + script,
  ).catch(() => {
    throw Error('No allocation receipt returned. Refresh the queue before retrying to avoid a duplicate.');
  });
  const id = output.trim().split('\n').at(-1)!.split(';')[0];
  if (!/^\d+$/.test(id))
    throw Error('Slurm returned an unexpected receipt. Check the queue before retrying.');
  await ctx.globalState.update('managedJobId', id);
  const deadline = Date.now() + 600000;
  let absent = 0;
  while (Date.now() < deadline && !token.isCancellationRequested) {
    const job = (await readQueue()).find((j) => j.id === id);
    if (job?.state === 'RUNNING') return job;
    if (!job && ++absent >= 3)
      throw Error('Allocation ' + id + ' is no longer in the queue. Check Job History.');
    progress('Allocation ' + id + ' · ' + (job?.state || 'Checking'));
    await wait(3000);
  }
  if (token.isCancellationRequested) {
    void vscode.window.showInformationMessage('Connection stopped. Allocation ' + id + ' was preserved.');
    return;
  }
  throw Error('Allocation ' + id + ' is still pending. Reconnect later.');
}

async function address(job: Job, token: vscode.CancellationToken) {
  for (let i = 0; i < 5; i++) {
    if (token.isCancellationRequested) return;
    // Slurm may report RUNNING just before the per-job SSH configuration is written.
    const output = await login(
      'test -r ~/vscode-sshd-' + job.id + '.out && cat ~/vscode-sshd-' + job.id + '.out || true',
    );
    if (/^\s*Port\s+\d+\s*$/m.test(output)) {
      const connection = parseConnection(output);
      if (connection.node.split('.')[0] !== job.node.split('.')[0])
        throw Error('SSH host and scheduler node disagree. Refresh the queue before reconnecting.');
      return connection;
    }
    await wait(1500);
  }
  throw Error(
    'Development job ' + job.id + ' has not published its SSH address. Check its output and reconnect.',
  );
}

async function prepareScience(ctx: vscode.ExtensionContext, config: string, serverRoot: string) {
  const source = path.join(path.dirname(ctx.extensionPath), 'physics-ide.physics-science');
  // Ordinary VSCodium VSIX users manage their own server and extensions.
  try {
    await fs.access(path.join(source, 'package.json'));
  } catch {
    return false;
  }
  const manifest = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw Error('Invalid scientific extension version.');
  const extensionRoot = serverRoot + '/extensions/physics-ide.physics-science-' + manifest.version;
  const files = [
    'package.json',
    'dist/extension.js',
    'dist/webview.js',
    'dist/compare.js',
    'dist/compare.css',
    'dist/webview.css',
    'backend/server.py',
    'backend/discovery.py',
  ];
  const ready = await compute(
    config,
    files.map((file) => 'test -s ' + shellQuote(extensionRoot + '/' + file)).join(' && ') +
      ' && echo PHYSICS_INSTALLED || true',
  );
  if (!ready.includes('PHYSICS_INSTALLED')) {
    const archive = path.join(ctx.globalStorageUri.fsPath, 'science-' + randomUUID() + '.tar.gz'),
      remoteArchive = serverRoot + '/' + path.basename(archive);
    try {
      await exec(
        'tar',
        ['--exclude=src', '--exclude=webview', '--exclude=__pycache__', '-czf', archive, '-C', source, '.'],
        { timeout: 30000 },
      );
      await compute(config, 'mkdir -p ' + shellQuote(extensionRoot), 25000);
      await exec('scp', ['-F', config, '-o', 'BatchMode=yes', archive, 'physics-hpc3:' + remoteArchive], {
        timeout: 60000,
      });
      await compute(
        config,
        'tar -xzf ' +
          shellQuote(remoteArchive) +
          ' -C ' +
          shellQuote(extensionRoot) +
          ' && rm ' +
          shellQuote(remoteArchive),
        30000,
      );
    } finally {
      await fs.unlink(archive).catch(() => {});
    }
  }
  return true;
}

export async function connect(
  ctx: vscode.ExtensionContext,
  hooks: ConnectCallbacks,
  requestedFolder?: string,
  homeOnly = false,
) {
  const { token, progress, configPath } = hooks;
  if (!configured() && !(await configure())) return;
  if (!(await ensureSSH())) return;
  const profile = loginSettings();
  const preferred = (
    requestedFolder ||
    cfg().get<string>('remoteFolder') ||
    ctx.globalState.get<string>('lastRemoteFolder')
  )?.replace(/^\/dfs6b\/pub(?=\/|$)/, '/pub');
  if (preferred && !validFolder(preferred))
    throw Error('Use an absolute remote directory in HPC3 Cluster Settings.');
  const job = await allocation(ctx, hooks);
  if (!job || token.isCancellationRequested) return;
  progress('Using HPC3 editor job ' + job.id + ' on ' + job.node);
  const connection = await address(job, token);
  if (!connection || token.isCancellationRequested) return;
  const store = ctx.globalStorageUri.fsPath;
  await fs.mkdir(store, { recursive: true, mode: 0o700 });
  const remoteCfg = vscode.workspace.getConfiguration('remote.SSH');
  const current = absolute(remoteCfg.inspect<string>('configFile')?.globalValue || '~/.ssh/config');
  const include =
    path.resolve(current) === path.resolve(configPath)
      ? ctx.globalState.get<string>('sshInclude') || '~/.ssh/config'
      : current;
  const previous = await fs.readFile(configPath, 'utf8').catch(() => '');
  const config = sshConfig({
    ...profile,
    ...connection,
    jobId: job.id,
    knownHosts: path.join(store, 'known_hosts'),
    configPath,
    include,
  });
  // Verify a candidate outside the active config so a failed connection cannot replace a working route.
  const staging = configPath + '.' + randomUUID();
  const trial = sshConfig({
    ...profile,
    ...connection,
    jobId: job.id,
    knownHosts: path.join(store, 'known_hosts'),
    configPath: staging,
    include,
  });
  let remoteHome = '';
  try {
    await fs.writeFile(staging, trial, { mode: 0o600, flag: 'wx' });
    remoteHome = (await compute(staging, 'printf "\\n%s\\n" "$HOME"', 25000)).trim().split('\n').at(-1) || '';
    if (!/^\/[A-Za-z0-9_./-]+$/.test(remoteHome)) throw Error('Cannot determine the remote home directory.');
    if (token.isCancellationRequested) return;
    await fs.writeFile(staging, config, { mode: 0o600 });
    if (previous !== config) await fs.rename(staging, configPath);
  } finally {
    await fs.unlink(staging).catch(() => {});
  }
  await ctx.globalState.update('sshInclude', include);
  if (current !== configPath)
    await remoteCfg.update('configFile', configPath, vscode.ConfigurationTarget.Global);
  await ctx.globalState.update('lastSession', {
    jobId: job.id,
    node: connection.node,
    port: connection.port,
    managed: ctx.globalState.get('managedJobId') === job.id,
  });
  const serverRoot = remoteHome + '/.local/share/physics-ide/server';
  async function serverPath(alias: string, root: string) {
    const values = vscode.workspace
      .getConfiguration('remote.SSH')
      .get<Record<string, string>>('serverInstallPath', {});
    if (values[alias] !== root)
      await remoteCfg.update(
        'serverInstallPath',
        { ...values, [alias]: root },
        vscode.ConfigurationTarget.Global,
      );
  }
  let managedServer = false;
  if (!microsoftSSH()) {
    progress('Checking scientific workspace installation');
    managedServer = await prepareScience(ctx, configPath, serverRoot);
    if (managedServer) await serverPath('physics-hpc3', serverRoot);
  }
  if (token.isCancellationRequested) return;
  progress('Checking the remote folder');
  const target = await chooseReachableFolder(
    homeOnly ? remoteHome : preferred || remoteHome,
    remoteHome,
    async (folder) => {
      await compute(configPath, folderProbe(folder));
    },
  );
  if (token.isCancellationRequested) return;
  if (target.fallback) {
    const choice = await vscode.window.showWarningMessage(
      'HPC3 is reachable, but ' +
        preferred +
        ' did not respond or could not be read. Open home instead? Your project default is preserved.',
      'Open home folder',
      'Cancel',
    );
    if (choice !== 'Open home folder') return;
  }
  let authority = 'ssh-remote+physics-hpc3';
  if (target.fallback || homeOnly) authority = 'ssh-remote+physics-hpc3-home';
  if ((target.fallback || homeOnly) && managedServer) {
    const home = serverRoot + '-home';
    await compute(
      configPath,
      'mkdir -p ' +
        shellQuote(home) +
        ' && ' +
        ['bin', 'extensions']
          .map(
            (dir) =>
              '(! test -d ' +
              shellQuote(serverRoot + '/' + dir) +
              ' || test -e ' +
              shellQuote(home + '/' + dir) +
              ' || ln -s ' +
              shellQuote(serverRoot + '/' + dir) +
              ' ' +
              shellQuote(home + '/' + dir) +
              ')',
          )
          .join(' && '),
    );
    await serverPath('physics-hpc3-home', home);
  }
  if (token.isCancellationRequested) return;
  progress('Opening ' + target.folder);
  const folder = vscode.Uri.from({ scheme: 'vscode-remote', authority, path: target.folder });
  const currentUri = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (currentUri?.toString() === folder.toString() && vscode.env.remoteName) {
    // vscode.openFolder on the current URI may be a no-op after a failed remote host startup.
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  } else {
    const managed =
      !!vscode.env.remoteName && aliases.some((alias) => currentUri?.authority === 'ssh-remote+' + alias);
    await vscode.commands.executeCommand('vscode.openFolder', folder, {
      forceNewWindow: !managed,
      forceReuseWindow: managed,
    });
  }
}
