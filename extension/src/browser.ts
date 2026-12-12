import * as vscode from 'vscode';
import * as path from 'node:path';
export class PhysicsFile extends vscode.TreeItem {
  constructor(
    readonly uri: vscode.Uri,
    readonly directory: boolean,
  ) {
    super(
      path.posix.basename(uri.path) || uri.path,
      directory ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    );
    this.resourceUri = uri;
    this.id = uri.toString();
    this.contextValue = 'physicsFile';
    this.iconPath = new vscode.ThemeIcon(directory ? 'folder' : 'file');
    this.command = {
      command: directory ? 'physics.open' : 'physics.openInPhysics',
      title: 'Open in Physics',
      arguments: [uri],
    };
    this.tooltip =
      uri.fsPath +
      (directory
        ? '\nClick the folder name to analyze it. Expand the arrow to browse.'
        : '\nClick to open this file.');
  }
}
export class PhysicsBrowser implements vscode.TreeDataProvider<PhysicsFile> {
  private changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  refresh() {
    this.changed.fire();
  }
  dispose() {
    this.changed.dispose();
  }
  getTreeItem(item: PhysicsFile) {
    return item;
  }
  async getChildren(item?: PhysicsFile): Promise<PhysicsFile[]> {
    if (!item) return (vscode.workspace.workspaceFolders || []).map((f) => new PhysicsFile(f.uri, true));
    if (!item.directory) return [];
    let timer: NodeJS.Timeout | undefined;
    try {
      const entries = await Promise.race([
        vscode.workspace.fs.readDirectory(item.uri),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Error('The directory did not respond within 10 seconds. Retry or check workspace access.'),
              ),
            10000,
          );
        }),
      ]);
      return entries
        .filter(([name]) => !name.startsWith('.'))
        .sort(
          (a, b) =>
            Number(!!(b[1] & vscode.FileType.Directory)) - Number(!!(a[1] & vscode.FileType.Directory)) ||
            a[0].localeCompare(b[0]),
        )
        .map(
          ([name, type]) =>
            new PhysicsFile(vscode.Uri.joinPath(item.uri, name), !!(type & vscode.FileType.Directory)),
        );
    } catch (e) {
      const hasCluster =
        vscode.env.remoteName && (await vscode.commands.getCommands(true)).includes('physics.hpc.dashboard');
      const actions = hasCluster ? ['Retry', 'Connection checks'] : ['Retry'];
      void vscode.window
        .showErrorMessage('Could not browse ' + item.uri.path + '. ' + String(e), ...actions)
        .then((answer) => {
          if (answer === 'Retry') this.changed.fire();
          if (answer === 'Connection checks') void vscode.commands.executeCommand('physics.hpc.dashboard');
        });
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}
