import { build } from 'esbuild';
import { copyFile, mkdir, cp, readFile, writeFile, rm } from 'node:fs/promises';
import { relative, sep } from 'node:path';

// Stage a minimal analysis runtime. Keep desktop-only Qt modules and test
// fixtures out of the cross-platform VSIX. The structure exporter uses NumPy.
const stage = 'extension/backend';
await rm(stage, { recursive: true, force: true });
const uiFiles = new Set([
  '',
  '__init__.py',
  'pages',
  'pages/__init__.py',
  'pages/structure',
  'pages/structure/__init__.py',
  'pages/structure/export.py',
]);
await cp('backend', stage, {
  recursive: true,
  filter: (p) => {
    const name = relative('backend', p).split(sep).join('/');
    if (
      /(__pycache__|\.pyc$|\.DS_Store|\.pytest_cache|^vendor\/vasp_analyzer\/(?:__main__.py|resources\/icons|services\/(?:appearance|loader|settings)\.py)$)/.test(
        name,
      )
    )
      return false;
    const match = /^vendor\/vasp_analyzer\/ui(?:\/(.*))?$/.exec(name);
    return !match || uiFiles.has(match[1] || '');
  },
});
const version = JSON.parse(await readFile('package.json', 'utf8')).version;
const common = { bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], sourcemap: true };
await mkdir('extension/dist', { recursive: true });
await Promise.all([
  build({
    ...common,
    entryPoints: ['extension/src/agentServer.ts'],
    outfile: 'extension/dist/physics-mcp.cjs',
    target: 'node18',
    define: { PHYSICS_VERSION: JSON.stringify(version) },
  }),
  build({ ...common, entryPoints: ['extension/src/extension.ts'], outfile: 'extension/dist/extension.js' }),
  build({ ...common, entryPoints: ['extension-hpc/src/hpc.ts'], outfile: 'extension-hpc/dist/hpc.js' }),
  build({
    entryPoints: { webview: 'extension/webview/main.tsx', compare: 'extension/webview/Compare.tsx' },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    outdir: 'extension/dist',
    minify: true,
    sourcemap: true,
  }),
  copyFile('node_modules/plotly.js-dist-min/plotly.min.js', 'extension/dist/plotly.min.js'),
]);
const notices = [
  'Physics — Scientific Workspaces',
  'VASP Analyzer, revision 76892bc. Local changes include POSCAR scale handling and a streaming Phonopy parser. See backend/vendor/VASP-ANALYZER-LICENSE.',
  'Third-party components bundled in this extension follow. Additional notices are retained in the distributed browser code. Python packages installed separately keep their own licenses.',
];
for (const name of ['react', 'react-dom', 'scheduler', 'three', 'plotly.js-dist-min']) {
  const dir = 'node_modules/' + name + '/';
  const { version } = JSON.parse(await readFile(dir + 'package.json', 'utf8'));
  notices.push(name + ' ' + version + '\n\n' + (await readFile(dir + 'LICENSE', 'utf8')));
}
await writeFile('extension/dist/THIRD-PARTY-NOTICES.txt', notices.join('\n\n'));
