import * as vscode from 'vscode';
import * as path from 'node:path';
import { hostname } from 'node:os';

type Recent = { uri: string; label: string; activeHost?: boolean; path?: string };
type Row = vscode.TreeItem & {
  folder?: string;
  raw?: string;
  fromCluster?: boolean;
  aliases?: string[];
  children?: Row[];
};
function action(label: string, icon: string, command: string, args: any[] = [], tooltip?: string) {
  const i: Row = new vscode.TreeItem(label);
  i.iconPath = new vscode.ThemeIcon(icon);
  i.command = { command, title: label, arguments: args };
  i.tooltip = tooltip || label;
  return i;
}
function group(label: string, children: Row[], expanded = true) {
  const i: Row = new vscode.TreeItem(
    label,
    expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed,
  );
  i.id = 'physics.' + label;
  i.children = children;
  return i;
}
export function sameHost(uri: vscode.Uri) {
  const current = vscode.workspace.workspaceFolders?.[0]?.uri;
  return current
    ? uri.scheme === current.scheme && uri.authority === current.authority
    : uri.scheme === 'file';
}
export class WorkspaceTree implements vscode.TreeDataProvider<Row> {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly ctx: vscode.ExtensionContext;
  constructor(
    ctx: vscode.ExtensionContext,
    private current: () => vscode.Uri | undefined = () => undefined,
  ) {
    this.ctx = ctx;
    const reg = (id: string, fn: (...args: any[]) => unknown) =>
      ctx.subscriptions.push(
        vscode.commands.registerCommand('physics.' + id, async (...args) => {
          try {
            return await fn(...args);
          } catch (e) {
            void vscode.window.showErrorMessage(String(e));
          }
        }),
      );
    reg('pinsChanged', () => this.refresh());
    reg('settings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', '@ext:physics-ide.physics-science'),
    );
    reg('forget', async (row: Row) => {
      if (!row?.raw) return;
      await ctx.globalState.update(
        'scienceRecent',
        this.recent().filter((x) => x.uri !== row.raw),
      );
      this.refresh();
    });
    reg('removePin', async (row: Row) => {
      if (!row?.raw) return;
      if (row.fromCluster) await vscode.commands.executeCommand('physics.hpc.unpin', row.raw);
      await ctx.globalState.update(
        'sciencePinned',
        this.storedPins().filter((x) => x.uri !== row.raw && !row.aliases?.includes(x.uri)),
      );
      this.refresh();
    });
    reg('pinFolder', async (item?: vscode.Uri | Row) => {
      const uri =
        item && 'scheme' in item
          ? item
          : item?.raw
            ? vscode.Uri.parse(item.raw)
            : (
                await vscode.window.showOpenDialog({
                  canSelectFiles: false,
                  canSelectFolders: true,
                  canSelectMany: false,
                  title: 'Pin a calculation folder',
                  openLabel: 'Pin folder',
                })
              )?.[0];
      if (!uri) return;
      await this.pin(uri);
    });
  }
  dispose() {
    this.changed.dispose();
  }
  refresh() {
    this.changed.fire();
  }
  getTreeItem(i: Row) {
    return i;
  }
  private async hasHPC() {
    // The UI extension needs a workspace URI to map file: paths to an SSH authority.
    if (
      vscode.env.remoteName &&
      (vscode.env.remoteName !== 'ssh-remote' || !vscode.workspace.workspaceFolders?.length)
    )
      return false;
    return (await vscode.commands.getCommands(true)).includes('physics.hpc.pins');
  }
  private storedPins() {
    return this.ctx.globalState.get<Recent[]>('sciencePinned', []);
  }
  private recent() {
    return this.ctx.globalState.get<Recent[]>('scienceRecent', []);
  }
  async pin(uri: vscode.Uri) {
    const raw = uri.toString();
    if (await this.hasHPC()) {
      await vscode.commands.executeCommand('physics.hpc.pin', uri, true);
    } else
      await this.ctx.globalState.update('sciencePinned', [
        { uri: raw, label: path.posix.basename(uri.path) || uri.path },
        ...this.storedPins().filter((x) => x.uri !== raw),
      ]);
    this.refresh();
  }
  async remember(uri: vscode.Uri) {
    const raw = uri.toString();
    const other = this.recent().filter((x) => x.uri !== raw);
    await this.ctx.globalState.update(
      'scienceRecent',
      [{ uri: raw, label: path.posix.basename(uri.path) || uri.path }, ...other].slice(0, 24),
    );
    this.refresh();
  }
  async getChildren(item?: Row): Promise<Row[]> {
    if (item) return item.children || [];
    let clusterPins: Recent[] = [];
    try {
      if (await this.hasHPC())
        clusterPins = (await vscode.commands.executeCommand<Recent[]>('physics.hpc.pins')) || [];
    } catch {}
    // Keep standalone pins visible after the optional cluster extension is installed.
    const rows = (list: Recent[], pinned: boolean, fromCluster = false) =>
      list.flatMap((p) => {
        const uri = vscode.Uri.parse(p.uri);
        const current = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (p.activeHost === false || (p.activeHost === undefined && !sameHost(uri))) return [];
        const target = p.activeHost
          ? current?.with({ path: p.path || uri.path }) || vscode.Uri.file(p.path || uri.path)
          : uri;
        const i = action(p.label, pinned ? 'pinned' : 'history', 'physics.open', [target], target.fsPath);
        i.folder = target.path;
        i.contextValue = pinned ? 'physicsPinned' : 'physicsRecent';
        i.raw = p.uri;
        i.fromCluster = fromCluster;
        i.description = path.posix.basename(path.posix.dirname(target.path));
        return [i];
      });
    // Paths from the local UI extension can have a different URI scheme on SSH.
    const seen = new Map<string, Row>();
    const hpc3 = vscode.env.remoteName === 'ssh-remote' && /^hpc3[-.]/i.test(hostname());
    const unique = (row: Row) => {
      if (!row.folder) return true;
      const path = row.folder.replace(/\/+$/, '') || '/';
      const key = hpc3 ? path.replace(/^\/dfs6b\/pub(?=\/|$)/, '/pub') : path;
      const first = seen.get(key);
      if (first) {
        if (row.contextValue === 'physicsPinned' && row.raw) (first.aliases ??= []).push(row.raw);
        return false;
      }
      seen.set(key, row);
      return true;
    };
    const pinned = [...rows(clusterPins, true, true), ...rows(this.storedPins(), true)].filter(unique);
    const recent = rows(this.recent(), false).filter(unique).slice(0, 5);
    const current = this.current();
    const target = current?.fsPath;
    const targetHint = target
      ? 'Selected calculation · ' + target
      : 'Choose a calculation folder when prompted.';
    const choose = action(
      current ? 'Calculation' : 'Choose a Calculation…',
      current ? 'target' : 'folder-opened',
      'physics.open',
      [],
      targetHint + '\nClick to open a different calculation folder.',
    );
    if (current) choose.description = path.posix.basename(current.path) || current.path;
    const tool = (label: string, icon: string, command: string, hint: string) =>
      action(label, icon, command, [], hint + '\n' + targetHint);
    return [
      action(
        'Open File',
        'go-to-file',
        'physics.openFile',
        [],
        'Open a VASP file in the matching viewer or text editor.',
      ),
      action(
        'Open Calculation Folder',
        'folder-opened',
        'physics.open',
        [],
        'Select the folder with the inputs and results for one VASP run.',
      ),
      action(
        'Try Graphene Example',
        'beaker',
        'physics.example',
        [],
        'Explore a model crystal and its electronic bands in a separate example folder.',
      ),
      group('Pinned Calculations', [
        ...pinned,
        action(
          'Pin a Folder…',
          'add',
          'physics.pinFolder',
          [],
          'Choose a calculation folder to keep in this list.',
        ),
      ]),
      ...(recent.length ? [group('Recent Calculations', recent)] : []),
      group('Research Tools', [
        choose,
        action(
          'Edit Atomic Structure',
          'edit',
          'physics.openEditor',
          [],
          'Edit the active POSCAR or CONTCAR, or choose a structure from the selected calculation.',
        ),
        tool(
          'Compare Calculations',
          'diff',
          'physics.compare',
          'Compare results and overlay compatible plots for up to six folders.',
        ),
        tool(
          'Validate Inputs',
          'checklist',
          'physics.workflow.Validate',
          'Check saved VASP files and review proposed INCAR edits.',
        ),
        tool(
          'Monitor Convergence',
          'pulse',
          'physics.workflow.Monitor',
          'Track energy, forces, electronic steps and job status.',
        ),
        tool(
          'Calculation History',
          'history',
          'physics.workflow.History',
          'Review saved inputs, Slurm jobs, results and research notes.',
        ),
        tool(
          'Preview Slurm Job',
          'rocket',
          'physics.workflow.Submit',
          'Review the script and resources. Submission requires a separate confirmation.',
        ),
        tool(
          'Agent Tools',
          'plug',
          'physics.agentTools',
          'Share one calculation with an MCP client. Review proposed notes and input edits.',
        ),
        action(
          'Browse All Tools',
          'tools',
          'physics.actions',
          [],
          'See what each tool does and which folder it will use.',
        ),
      ]),
      action(
        'Setup & Help',
        'question',
        'physics.welcome',
        [],
        'Check Python, repair the environment or learn how to open your first run.',
      ),
      action(
        'Physics Settings',
        'settings-gear',
        'physics.settings',
        [],
        'Configure analysis and Slurm job defaults for this host.',
      ),
    ];
  }
}
