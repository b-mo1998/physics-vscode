import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
const out = resolve('build/extensions');
mkdirSync(out, { recursive: true });
const cli = resolve('node_modules/@vscode/vsce/vsce');
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
for (const cwd of ['extension', 'extension-hpc']) {
  const spec = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  assert.equal(spec.version, version);
  assert(!spec.extensionDependencies && !spec.extensionPack, 'Packages must be independently installable');
  if (cwd === 'extension')
    assert(
      readFileSync(join(cwd, 'backend/server.py'), 'utf8').includes("'version':'" + version + "'"),
      'Update the scientific protocol version.',
    );
  const cmd = (args) =>
    execFileSync(process.execPath, [cli, ...args, '--no-dependencies'], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
  const files = cmd(['ls'])
    .trim()
    .split(/\r?\n/)
    .map((f) => f.replaceAll('\\', '/'));
  for (const f of [
    spec.icon,
    'LICENSE',
    'README.md',
    'CHANGELOG.md',
    spec.main.replace(/^\.\//, ''),
    ...(cwd === 'extension'
      ? [
          'backend/server.py',
          'backend/vendor/VASP-ANALYZER-LICENSE',
          'dist/THIRD-PARTY-NOTICES.txt',
          'dist/physics-mcp.cjs',
          'dist/compare.js',
          'dist/webview.js',
        ]
      : ['media/dashboard.html']),
  ]) {
    assert(files.includes(f), 'Missing file ' + f);
  }
  for (const f of files) {
    assert(
      !/(?:^|\/)(?:node_modules|src|webview|__pycache__|\.ssh|\.git|POTCAR|\.env)(?:\/|$)|\.(?:pyc|map|vsix|pem|sqlite3)$/.test(
        f,
      ),
      'Unexpected file ' + f,
    );
    if (cwd === 'extension-hpc') assert(!f.startsWith('backend/'));
  }
  console.log(
    cmd([
      'package',
      '--allow-missing-repository',
      '--out',
      join(out, spec.name + '-' + version + '.vsix'),
    ]).trim(),
  );
}
