import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

// Analytical two-site model. No copied VASP outputs or pseudopotentials.
export function exampleFiles() {
  const header = '2 2 1 1\n1 1 1 1 1\n1\nCAR\nGraphene model\n';
  const points = [
    [0, 0],
    [1 / 3, 1 / 3],
    [0.5, 0],
    [0, 0],
  ];
  const names = ['Γ', 'K', 'M', 'Γ'];
  let eigen = header + '2 123 2\n',
    kp = 'Graphene model\n41\nLine-mode\nReciprocal\n';
  for (let i = 0; i < 3; i++) {
    const a = points[i],
      b = points[i + 1];
    for (const k of [i, i + 1]) kp += points[k].join(' ') + ' 0 ! ' + names[k] + '\n';
    kp += '\n';
    for (let j = 0; j <= 40; j++) {
      const [x, y] = a.map((v, k) => v + ((b[k] - v) * j) / 40);
      const phase = (v: number) => 2 * Math.PI * v;
      const energy =
        2.7 *
        Math.sqrt(Math.max(0, 3 + 2 * (Math.cos(phase(x)) + Math.cos(phase(y)) + Math.cos(phase(x + y)))));
      eigen += '\n' + x + ' ' + y + ' 0 1\n1 ' + -energy + ' 2\n2 ' + energy + ' 0\n';
    }
  }
  return {
    POSCAR:
      'Graphene · two-site model\n1\n2.46 0 0\n-1.23 2.1304224933 0\n0 0 16\nC\n2\nDirect\n0 0 0.5\n0.6666666666667 0.3333333333333 0.5\n',
    KPOINTS: kp,
    EIGENVAL: eigen,
    'README.txt':
      'Illustrative graphene nearest-neighbor model (hopping 2.7 eV). Energies are relative to the Dirac point. This is not a VASP run. No submission inputs are supplied.\n',
  };
}
export async function example(ctx: vscode.ExtensionContext) {
  const uri = vscode.Uri.joinPath(ctx.globalStorageUri, 'Examples', 'Graphene model');
  const folder = uri.fsPath;
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(exampleFiles())) {
    try {
      await fs.writeFile(path.join(folder, name), text, { flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  void vscode.window.showInformationMessage(
    'Graphene example uses an analytical model. Open Bands & DOS to see the Γ–K–M–Γ path.',
  );
  // VS Code can assign the vscode-userdata scheme to global storage.
  // Open the directory written by this workspace host as a filesystem URI.
  return vscode.commands.executeCommand('physics.open', vscode.Uri.file(folder));
}
