import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import { homedir, hostname } from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export type Launch = { file: string; standalone?: boolean; lib?: string };
type Health = { python: string; version: string; core: string };
// Run on the workspace host. VS Code Remote SSH, containers and WSL can use
// a different operating system from the computer displaying the editor.
const windows = process.platform === 'win32';
const root = windows
  ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Physics')
  : path.join(homedir(), '.local', 'share', 'physics-ide');
const managed = path.join(root, 'environments');
const expand = (p: string) => (/^~[\\/]/.test(p) ? path.join(homedir(), p.slice(2)) : p);
const hostName = () => (vscode.env.remoteName ? 'remote host ' + hostname() : 'this computer');

export const venvPython = (dir: string) =>
  windows ? path.join(dir, 'Scripts', 'python.exe') : path.join(dir, 'bin', 'python');

// Ask the Windows launcher for paths only. Selecting an absent launcher
// version directly can prompt for a Python download or open the Store.
function windowsExecutables() {
  const executables: string[] = [];
  for (const folder of (process.env.PATH || '').split(';')) {
    const absolute = folder.trim().replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(absolute) || /[\\/]Microsoft[\\/]WindowsApps[\\/]?$/i.test(absolute)) continue;
    for (const name of ['python.exe', 'python3.exe']) executables.push(path.join(absolute, name));
  }
  return executables;
}

export function launcherPaths(list: string) {
  return list.split(/\r?\n/).flatMap((line) => {
    const found = line.match(/(?:^|\s)"?([a-z]:[\\/].*?[\\/]python(?:3(?:\.\d+)?)?\.exe)"?\s*$/i);
    return found ? [found[1]] : [];
  });
}

async function installedPython(): Promise<string[]> {
  const paths: string[] = [];
  const { VIRTUAL_ENV, CONDA_PREFIX } = process.env;
  if (VIRTUAL_ENV) paths.push(venvPython(VIRTUAL_ENV));
  if (CONDA_PREFIX) paths.push(windows ? path.join(CONDA_PREFIX, 'python.exe') : venvPython(CONDA_PREFIX));
  if (windows) {
    // The fully qualified paths avoid aliases that trigger a Store installation.
    paths.push(...windowsExecutables());
    try {
      paths.push(...launcherPaths(await run({ file: 'py.exe' }, ['-0p'], 5000)));
    } catch {
      // The optional Windows launcher is not installed with every Python distribution.
    }
    if (process.env.LOCALAPPDATA) {
      for (const version of ['313', '314', '312'])
        paths.push(
          path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python' + version, 'python.exe'),
        );
    }
  } else {
    paths.push('python3.13', 'python3.14', 'python3.12', 'python3', 'python');
    if (process.platform === 'darwin') {
      for (const version of ['3.13', '3.14', '3.12']) {
        paths.push(
          '/opt/homebrew/bin/python' + version,
          '/usr/local/bin/python' + version,
          '/Library/Frameworks/Python.framework/Versions/' + version + '/bin/python3',
        );
      }
    }
  }
  return paths;
}

function installationAdvice(error: Error) {
  if (/ensurepip|No module named (?:venv|pip)|python3[.\d]*-venv/i.test(error.message))
    return 'Install Python with venv and pip on this host, or select an existing scientific environment.';
  if (/no matching distribution|requires a different python|could not find a version/i.test(error.message))
    return 'A required package is unavailable. Try 64-bit Python 3.13 and check your pip package index.';
  if (/EACCES|permission denied|read-only file system|EPERM|Access is denied/i.test(error.message))
    return 'Check write permission for ' + managed + ' or select an existing scientific environment.';
  if (/ENOSPC|No space left|disk quota|disk full/i.test(error.message))
    return 'Free space on this host or select an existing scientific environment.';
  return 'Check the Python installation, package index access and available disk space.';
}

export function environment(l: Launch) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    OPENBLAS_NUM_THREADS: '1',
    OMP_NUM_THREADS: '1',
  };
  // Windows environment names are case insensitive.
  for (const key of Object.keys(env)) {
    if (
      /^(PYTHONPATH|PYTHONHOME|PYLAUNCHER_ALLOW_INSTALL|PYLAUNCHER_ALWAYS_INSTALL|PIP_TARGET|PIP_PREFIX|PIP_USER|PIP_ROOT)$/i.test(
        key,
      )
    )
      delete env[key];
  }
  if (l.lib) env.LD_LIBRARY_PATH = [l.lib, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  return env;
}
export function serverArgs(l: Launch, base: string) {
  return l.standalone ? [] : ['-u', path.join(base, 'backend', 'server.py')];
}
export function run(
  l: Launch,
  args: string[],
  timeout: number,
  input = '',
  token?: vscode.CancellationToken,
  onLine?: (s: string) => void,
) {
  return new Promise<string>((resolve, reject) => {
    if (token?.isCancellationRequested) return reject(new vscode.CancellationError());
    const c = spawn(l.file, args, { env: environment(l), cwd: homedir(), stdio: 'pipe', windowsHide: true });
    let out = '',
      err = '',
      failure: Error | undefined;
    const stop = (e: Error) => {
      failure = e;
      c.kill('SIGKILL');
    };
    const t = setTimeout(() => stop(Error('Timed out while checking ' + l.file)), timeout);
    const sub = token?.onCancellationRequested(() => stop(new vscode.CancellationError()));
    c.on('error', (e) => {
      failure = e;
    });
    c.stdin.on('error', () => {});
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (b) => {
      out = (out + b).slice(-8192);
      onLine?.(b.toString());
    });
    c.stderr.on('data', (b) => {
      err = (err + b).slice(-8192);
      onLine?.(b.toString());
    });
    c.once('close', (code) => {
      clearTimeout(t);
      sub?.dispose();
      if (failure) return reject(failure);
      if (code !== 0)
        return reject(
          Error(
            (err.trim() || out.trim()).split('\n').slice(-3).join(' ') || 'Interpreter stopped unexpectedly.',
          ),
        );
      resolve(out.trim());
    });
    c.stdin.end(input);
  });
}

export class ScientificRuntime {
  private choiceFile: string;
  private current?: Launch;
  private checking?: Promise<Launch>;
  private settingUp?: Promise<boolean>;
  private result?: Health;
  private changed = new vscode.EventEmitter<void>();
  readonly onChange = this.changed.event;
  readonly output = vscode.window.createOutputChannel('Physics · Scientific Backend');
  constructor(private ctx: vscode.ExtensionContext) {
    this.choiceFile = path.join(ctx.globalStorageUri.fsPath, 'runtime.json');
  }
  dispose() {
    this.output.dispose();
    this.changed.dispose();
  }
  reset() {
    this.current = undefined;
    this.result = undefined;
    this.checking = undefined;
    this.changed.fire();
  }
  private async probe(l: Launch, token?: vscode.CancellationToken) {
    const result = await run(
      l,
      serverArgs(l, this.ctx.extensionPath),
      25000,
      '{"id":1,"method":"health"}\n',
      token,
    );
    const health = JSON.parse(result.split('\n').at(-1)!).result;
    if (!health?.python || health.version !== this.ctx.extension.packageJSON.version)
      throw Error(
        'Unexpected scientific runtime version. Select a compatible interpreter or repair the installation.',
      );
    return health as Health;
  }
  private async choices() {
    const cfg = vscode.workspace.getConfiguration('physics');
    const standalone = cfg.get<string>('backendExecutable')?.trim();
    const configured = cfg.get<string>('pythonPath')?.trim();
    const bundled = path.resolve(
      vscode.env.appRoot,
      '..',
      'physics-backend',
      windows ? 'physics-backend.exe' : 'physics-backend',
    );
    const choices: Launch[] = [];
    try {
      const saved = JSON.parse(await fs.readFile(this.choiceFile, 'utf8'));
      if (saved.source === JSON.stringify([standalone, configured]) && typeof saved.choice?.file === 'string')
        choices.push(saved.choice);
    } catch {}
    if (standalone) choices.push({ file: expand(standalone), standalone: true });
    if (configured && configured !== 'python3') choices.push({ file: expand(configured) });
    if (!vscode.env.remoteName && existsSync(bundled)) choices.push({ file: bundled, standalone: true });
    // Keep the shared launcher used by existing macOS installs and HPC3.
    if (!windows) choices.push({ file: path.join(root, 'python') });
    for (const file of await installedPython()) choices.push({ file });
    const seen = new Set<string>();
    return choices.filter(({ file }) => {
      const key = windows ? file.toLowerCase() : file;
      if (seen.has(key)) return false;
      seen.add(key);
      return !path.isAbsolute(file) || existsSync(file);
    });
  }
  private async detect() {
    if (!vscode.workspace.isTrusted)
      throw Error('Trust your calculation folder to enable scientific parsing.');
    for (const l of await this.choices()) {
      try {
        this.result = await this.probe(l);
        this.current = l;
        this.output.appendLine('Verified ' + l.file + ' · Python ' + this.result.python);
        return l;
      } catch (e) {
        this.output.appendLine(l.file + ' · ' + String(e));
      }
    }
    throw Error(
      'No working scientific environment on ' +
        hostName() +
        '. Open Physics → Setup & Help. Choose Set up Python to create a private environment or Choose Python to use an existing interpreter.',
    );
  }
  resolve() {
    if (this.current) return Promise.resolve(this.current);
    if (!this.checking) this.checking = this.detect().finally(() => (this.checking = undefined));
    return this.checking;
  }
  async status(verify = false) {
    if (verify && this.current) {
      try {
        this.result = await this.probe(this.current);
      } catch {
        this.reset();
      }
    }
    try {
      const l = await this.resolve();
      const h = this.result!;
      return {
        ok: true,
        message: 'Python ' + h.python + ' · Physics ' + h.version,
        interpreter: l.file,
        core: h.core,
        host: hostname(),
      };
    } catch (e) {
      return { ok: false, message: (e as Error).message, host: hostname() };
    }
  }
  private async select(l: Launch, token?: vscode.CancellationToken) {
    const health = await this.probe(l, token);
    if (token?.isCancellationRequested) throw new vscode.CancellationError();
    const cfg = vscode.workspace.getConfiguration('physics');
    const source = JSON.stringify([
      cfg.get<string>('backendExecutable')?.trim(),
      cfg.get<string>('pythonPath')?.trim(),
    ]);
    await fs.mkdir(path.dirname(this.choiceFile), { recursive: true, mode: 0o700 });
    const tmp = this.choiceFile + '.' + randomUUID();
    await fs.writeFile(tmp, JSON.stringify({ source, choice: l }), { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, this.choiceFile);
    this.result = health;
    this.current = l;
    this.changed.fire();
    this.output.appendLine('Selected ' + l.file);
    void vscode.window.showInformationMessage(
      'Physics is ready on ' + hostName() + ' · Python ' + health.python,
    );
    return true;
  }
  async setup(repair = false) {
    if (!vscode.workspace.isTrusted) throw Error('Set up Physics only in a trusted workspace.');
    if (!this.settingUp) this.settingUp = this.configure(repair).finally(() => (this.settingUp = undefined));
    return this.settingUp;
  }
  private async checkBase(l: Launch): Promise<Launch> {
    const data = JSON.parse(
      await run(
        l,
        [
          '-I',
          '-c',
          'import sys,json,venv,ensurepip,struct;print(json.dumps([*sys.version_info[:2],struct.calcsize("P"),sys.base_prefix,sys.executable]))',
        ],
        8000,
      ),
    );
    if (data[0] !== 3 || data[1] < 12 || data[1] > 14 || data[2] !== 8)
      throw Error('Repair needs 64-bit Python 3.12–3.14.');
    return {
      file: data[4],
      // HPC installations may require the interpreter's shared library
      // even when creating and activating a separate environment.
      lib: process.platform === 'linux' ? path.join(data[3], 'lib') : undefined,
    };
  }
  private async configure(repair: boolean) {
    await this.checking?.catch(() => {});
    const selected = this.current;
    const options = [
      {
        label: '$(search)  Detect Python',
        detail: 'Check installed interpreters and scientific dependencies on ' + hostName(),
        id: 'detect',
      },
      {
        label: '$(tools)  Repair installation',
        detail: 'Create a fresh isolated environment with the tested dependencies',
        id: 'repair',
      },
      {
        label: '$(folder-opened)  Choose interpreter',
        detail: 'Select a Python executable on ' + hostName(),
        id: 'custom',
      },
      {
        label: '$(output)  View diagnostics',
        detail: 'Show interpreter paths and startup errors',
        id: 'log',
      },
    ];
    const choice = repair
      ? 'repair'
      : (
          await vscode.window.showQuickPick(options, {
            title: 'Scientific Python · ' + hostName(),
            placeHolder: selected?.file || 'Choose a setup method',
          })
        )?.id;
    if (!choice) return false;
    if (choice === 'log') {
      this.output.show();
      return false;
    }
    if (choice === 'detect') {
      this.reset();
      const status = await this.status();
      if (status.ok) {
        void vscode.window.showInformationMessage(status.message + ' · ' + status.interpreter);
        return true;
      }
      if (
        (await vscode.window.showWarningMessage(status.message, 'Repair installation')) !==
        'Repair installation'
      )
        return false;
    }
    if (choice === 'custom') {
      const file = await vscode.window.showInputBox({
        title: 'Python executable on ' + hostName(),
        prompt: 'Enter the absolute path of an environment with the scientific packages installed.',
        value: selected && !selected.standalone ? selected.file : '',
        validateInput: (s) => (path.isAbsolute(expand(s.trim())) ? null : 'Use an absolute path or ~/…'),
      });
      if (!file) return false;
      try {
        return await this.select({ file: expand(file.trim()) });
      } catch (e) {
        this.output.appendLine(file + ' · ' + String(e));
        this.output.show(true);
        throw Error(
          'Physics could not verify that interpreter on ' +
            hostName() +
            '. Check the executable path and packages, or choose Repair installation.',
        );
      }
    }
    let base: Launch | undefined;
    for (const l of await this.choices()) {
      if (l.standalone) continue;
      try {
        base = await this.checkBase(l);
        break;
      } catch (e) {
        this.output.appendLine(l.file + ' · ' + String(e));
      }
    }
    if (!base) {
      const file = await vscode.window.showInputBox({
        title: 'Choose 64-bit Python 3.12–3.14 with venv and pip',
        prompt: 'Install or load Python 3.13 on ' + hostName() + ', then enter its full executable path.',
        placeHolder: windows ? 'C:\\Python313\\python.exe' : '/path/to/python3.13',
        validateInput: (s) => (path.isAbsolute(expand(s.trim())) ? null : 'Use an absolute path'),
      });
      if (!file) return false;
      try {
        base = await this.checkBase({ file: expand(file.trim()) });
      } catch (e) {
        this.output.appendLine(String(e));
        throw Error(
          'Choose 64-bit Python 3.12–3.14 with venv and pip on ' + hostName() + '. ' + (e as Error).message,
        );
      }
    }
    const installer = base;
    const requirements = path.join(this.ctx.extensionPath, 'backend', 'requirements.txt');
    const packages = (await fs.readFile(requirements, 'utf8'))
      .split('\n')
      .filter((line) => line && !line.startsWith('#'))
      .join(', ');
    const yes = 'Create environment';
    if (
      (await vscode.window.showInformationMessage(
        'Install scientific packages on ' + hostName() + '?',
        {
          modal: true,
          detail:
            'Python: ' +
            installer.file +
            '\nLocation: ' +
            managed +
            '\n\nDownload ' +
            packages +
            ' and their dependencies via pip. Your existing environment and calculation files will stay intact.',
        },
        yes,
      )) !== yes
    )
      return false;
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Physics setup', cancellable: true },
      async (progress, token) => {
        let dir: string | undefined;
        try {
          await fs.mkdir(managed, { recursive: true, mode: 0o700 });
          dir = await fs.mkdtemp(path.join(managed, 'science-'));
          const python = { file: venvPython(dir), lib: installer.lib };
          progress.report({ message: 'Creating isolated Python…' });
          await run(installer, ['-I', '-m', 'venv', dir], 90000, '', token);
          progress.report({ message: 'Installing packages…', increment: 20 });
          await run(
            python,
            [
              '-I',
              '-m',
              'pip',
              'install',
              '--disable-pip-version-check',
              '--only-binary=:all:',
              '--retries',
              '1',
              '--timeout',
              '30',
              '-r',
              requirements,
            ],
            600000,
            '',
            token,
            (s) => this.output.append(s),
          );
          progress.report({ message: 'Verifying scientific backend…', increment: 70 });
          return await this.select(python, token);
        } catch (e) {
          if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
          if (e instanceof vscode.CancellationError) return false;
          this.output.appendLine(String(e));
          this.output.show(true);
          throw Error(
            'Installation failed on ' +
              hostName() +
              '. Your existing environment was preserved. ' +
              installationAdvice(e as Error) +
              ' See the Physics output for details.',
          );
        }
      },
    );
  }
}
