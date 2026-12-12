const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const vm = require('node:vm'),
  path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const compiled = buildSync({
  entryPoints: ['extension/src/runtime.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['vscode'],
  write: false,
}).outputFiles[0].text;

function host(platform = 'linux', options = {}) {
  const win = platform === 'win32',
    paths = win ? path.win32 : path.posix;
  const home = win ? 'C:\\Users\\Test User' : '/home/test';
  const local = paths.join(home, 'AppData', 'Local');
  const executable = win ? 'C:\\Program Files\\Python313\\python.exe' : '/usr/bin/python3.13';
  const root = win ? paths.join(local, 'Physics') : paths.join(home, '.local/share/physics-ide');
  const installed = paths.join(root, 'environments', 'science-test');
  const calls = [],
    changes = [],
    logs = [];
  let selected,
    asked = 0;
  const env = {
    LOCALAPPDATA: local,
    PATH: win ? 'C:\\Windows;C:\\Users\\A\\AppData\\Local\\Microsoft\\WindowsApps' : '/usr/bin',
    PYTHONHOME: 'unrelated',
    PythonPath: 'bad',
    PYLAUNCHER_ALLOW_INSTALL: '1',
    ...options.env,
  };
  const vscode = {
    env: { remoteName: options.remote ? 'ssh-remote' : undefined, appRoot: paths.join(home, 'Code', 'app') },
    workspace: {
      isTrusted: options.trusted !== false,
      getConfiguration: () => ({ get: (k) => options.cfg?.[k] }),
    },
    EventEmitter: class {
      fire() {}
      dispose() {}
    },
    ProgressLocation: { Notification: 1 },
    CancellationError: class extends Error {},
    window: {
      createOutputChannel: () => ({
        appendLine: (s) => logs.push(s),
        append: (s) => logs.push(s),
        show() {},
        dispose() {},
      }),
      showInformationMessage: async (_text, opts, yes) => {
        if (opts?.modal) {
          asked++;
          return options.reject ? undefined : yes;
        }
      },
      withProgress: async (_, fn) =>
        fn({ report() {} }, { onCancellationRequested: () => ({ dispose() {} }) }),
      showInputBox: async () => options.manual,
    },
  };
  const io = {
    readFile: async (f) => {
      if (f.endsWith('requirements.txt')) return 'numpy\n';
      if (!selected) throw Error('No saved choice');
      return selected;
    },
    mkdir: async () => {},
    mkdtemp: async () => installed,
    writeFile: async (_f, text) => {
      selected = text;
    },
    rename: async () => changes.push('selected'),
    rm: async (f) => changes.push('cleaned ' + f),
  };
  function spawn(file, args, settings) {
    calls.push({ file, args, settings });
    const c = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    queueMicrotask(() => {
      let code = 0;
      if (file === 'py.exe') c.stdout.write(' -V:3.13 *  ' + executable + '\r\n');
      else if (args.includes('-c'))
        c.stdout.write(JSON.stringify([3, options.minor || 13, 8, paths.dirname(executable), executable]));
      else if (args.includes('pip') && options.fail) {
        code = 1;
        c.stderr.write('No matching distribution found for a package');
      } else if (args.includes('-u') || args.length === 0)
        c.stdout.write(
          JSON.stringify({
            result: { python: '3.13.1', version: options.badHealth ? '0.0' : '1.0', core: 'core' },
          }),
        );
      c.stdout.end();
      c.stderr.end();
      c.emit('close', code);
    });
    return c;
  }
  const module = { exports: {} };
  const imports = {
    'node:fs/promises': io,
    'node:path': paths,
    'node:os': { homedir: () => home, hostname: () => 'compute' },
    'node:fs': {
      existsSync: (f) => f === executable || f.startsWith(installed) || options.other?.includes(f),
    },
    'node:child_process': { spawn },
    vscode,
  };
  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    process: { platform, env },
    require: (k) => imports[k] || require(k),
    setTimeout,
    clearTimeout,
  });
  const create = () =>
    new module.exports.ScientificRuntime({
      globalStorageUri: { fsPath: paths.join(home, 'user') },
      extensionPath: paths.join(home, 'Physics extension'),
      extension: { packageJSON: { version: '1.0' } },
    });
  return {
    runtime: create(),
    create,
    ...module.exports,
    calls,
    changes,
    logs,
    executable,
    installed,
    asked: () => asked,
  };
}
test('Windows discovery respects Conda and venv layouts, including spaces and non-ASCII paths', async () => {
  const v = 'C:\\Users\\One\\science env',
    c = 'C:\\Miniconda\\envs\\crystal';
  const h = host('win32', {
    env: { VIRTUAL_ENV: v, CONDA_PREFIX: c },
    other: [v + '\\Scripts\\python.exe', c + '\\python.exe'],
  });
  const found = (await h.runtime.choices()).map((l) => l.file);
  assert.deepEqual([...found], [v + '\\Scripts\\python.exe', c + '\\python.exe', h.executable]);
  assert.deepEqual(
    [
      ...h.launcherPaths(
        ' -3.13-64   C:\\Users\\宮城\\Python 3\\python.exe\r\n -V:3.12 * "D:\\Apps\\python.exe"\r\n',
      ),
    ],
    ['C:\\Users\\宮城\\Python 3\\python.exe', 'D:\\Apps\\python.exe'],
  );
  assert.equal(h.calls.find((c) => c.file === 'py.exe').args[0], '-0p');
});
for (const platform of ['win32', 'darwin', 'linux']) {
  test(
    platform + ' repair uses the correct executable and persists only after verifying health',
    async () => {
      const h = host(platform, { remote: platform === 'linux' });
      assert(await h.runtime.setup(true));
      assert.equal(h.asked(), 1);
      const expected = h.installed + (platform === 'win32' ? '\\Scripts\\python.exe' : '/bin/python');
      const install = h.calls.find((c) => c.args.includes('pip'));
      assert.equal(install.file, expected);
      assert(install.args.includes('--only-binary=:all:'));
      assert.equal(h.calls.find((c) => c.args.includes('venv')).file, h.executable);
      assert(h.calls.at(-1).args.includes('-u'));
      assert.deepEqual(h.changes, ['selected']);
      const health = await h.create().status();
      assert.equal(health.interpreter, expected);
      assert(health.ok);
      assert.equal(h.calls.at(-1).settings.env.PYTHONUTF8, '1');
      assert.equal(h.calls.at(-1).settings.env.PYTHONIOENCODING, 'utf-8');
      assert.equal(h.calls.at(-1).settings.windowsHide, true);
      for (const k of ['PYTHONHOME', 'PythonPath', 'PYLAUNCHER_ALLOW_INSTALL'])
        assert(!(k in install.settings.env));
      if (platform === 'linux') assert.equal(install.settings.env.LD_LIBRARY_PATH, '/usr/bin/lib');
    },
  );
}
test('Existing HPC3 wrapper is selected on SSH and bundled runtime stays local', async () => {
  const wrapper = '/home/test/.local/share/physics-ide/python',
    bundle = '/home/test/Code/physics-backend/physics-backend';
  const local = host('darwin', { other: [wrapper, bundle] }),
    remote = host('linux', { remote: true, other: [wrapper, bundle] });
  assert.equal((await local.runtime.status()).interpreter, bundle);
  assert.equal(local.calls[0].args.length, 0);
  assert.equal((await remote.runtime.status()).interpreter, wrapper);
  assert.equal(remote.calls[0].args[0], '-u');
});
test('Declining setup and unsupported interpreters leave the host untouched', async () => {
  for (const opts of [{ reject: true }, { minor: 11 }, { minor: 15 }]) {
    const h = host('win32', opts);
    assert.equal(await h.runtime.setup(true), false);
    assert.equal(
      h.calls.some((c) => c.args.includes('venv') || c.args.includes('pip')),
      false,
    );
    assert.deepEqual(h.changes, []);
  }
  const restricted = host('win32', { trusted: false });
  assert.equal((await restricted.runtime.status()).ok, false);
  await assert.rejects(restricted.runtime.setup(true), /trusted workspace/);
  assert.equal(restricted.calls.length, 0);
});
test('A failed install or invalid backend preserves the prior runtime and cleans the new environment', async () => {
  for (const reason of ['fail', 'badHealth']) {
    const h = host('linux', { [reason]: true });
    await assert.rejects(
      h.runtime.setup(true),
      reason === 'fail' ? /required package is unavailable/ : /existing environment was preserved/,
    );
    assert.deepEqual(h.changes, ['cleaned ' + h.installed]);
  }
});
