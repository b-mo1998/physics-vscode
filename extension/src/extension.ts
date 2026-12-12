import { PhysicsBrowser } from './browser';
import { physicsPage } from './fileRouting';
import { actions } from './actions';
import { Workflows } from './workflows';
import * as vscode from 'vscode';
import * as path from 'node:path';
import { hostname } from 'node:os';
import { WorkspaceTree } from './sidebar';
import { example } from './example';
import { compare, exportData, savePresets, html } from './panels';
import { welcome } from './welcome';
import { AgentHost } from './agentHost';
import { Backend } from './backend';

const openViews = new Map<string, { uri: string; page: string; state?: any }>();
const panels = new Map<vscode.WebviewPanel, { uri: string; page: string; document: boolean }>();
let tree: WorkspaceTree;
let backend: Backend;
let agents: AgentHost;
let activeCalculation: vscode.Uri | undefined;
function error(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}
function at(base: vscode.Uri, fsPath: string) {
  const file = vscode.Uri.file(fsPath);
  return base.scheme === 'file' ? file : base.with({ path: file.path });
}
async function hasClusterManager() {
  return (await vscode.commands.getCommands(true)).includes('physics.hpc.dashboard');
}
function selectCalculation(uri?: vscode.Uri) {
  if (activeCalculation?.toString() === uri?.toString()) return;
  activeCalculation = uri;
  tree.refresh();
}
async function workspaceStat(uri: vscode.Uri) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      vscode.workspace.fs.stat(uri),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Access timed out')), 10000);
      }),
    ]);
  } catch (e) {
    const remote = vscode.env.remoteName && (await hasClusterManager());
    const action = remote ? 'Check connection' : 'Open another folder';
    void vscode.window
      .showErrorMessage('Cannot access ' + uri.path + '. ' + error(e), 'Retry', action)
      .then((v) => {
        if (v === 'Retry') void vscode.commands.executeCommand('physics.openInPhysics', uri);
        if (v === action)
          void vscode.commands.executeCommand(remote ? 'physics.hpc.dashboard' : 'physics.open');
      });
    throw new vscode.CancellationError();
  } finally {
    clearTimeout(timer);
  }
}
function requireTrust() {
  if (!vscode.workspace.isTrusted) throw Error('Trust this workspace to use scientific tools.');
}
export async function activate(ctx: vscode.ExtensionContext) {
  backend = new Backend(ctx);
  agents = new AgentHost(ctx, backend);
  ctx.subscriptions.push(backend, agents);
  tree = new WorkspaceTree(ctx, () => activeCalculation);
  ctx.subscriptions.push(tree, vscode.window.registerTreeDataProvider('physics.calculations', tree));
  const command = (id: string, fn: (...args: any[]) => any) =>
    ctx.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args) => {
        try {
          return await fn(...args);
        } catch (e) {
          if (id === 'physics.remoteTerminal') throw e;
          if (!(e instanceof vscode.CancellationError)) {
            backend.output.appendLine(id + ' failed. ' + error(e));
            void vscode.window.showErrorMessage(error(e));
          }
        }
      }),
    );
  command('physics.welcome', () => welcome(backend.runtime));
  command('physics.agentTools', () => agents.menu(undefined, activeCalculation));
  command('physics.stopAgentSharing', () => agents.stop());
  command('physics.actions', () => actions(() => activeCalculation));
  command('physics.example', () => example(ctx));
  command('physics.compare', (uri?: vscode.Uri, selection?: vscode.Uri[]) => {
    requireTrust();
    const folders = selection?.length
      ? selection
      : uri
        ? [uri]
        : activeCalculation
          ? [activeCalculation]
          : [];
    return compare(ctx, backend, folders);
  });
  command('physics.remoteTerminal', async () => {
    requireTrust();
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!vscode.env.remoteName || !root)
      throw Error('Connect to a remote workspace before opening the HPC3 terminal.');
    const terminal = vscode.window.createTerminal({
      name: 'HPC3 · ' + path.posix.basename(root.path),
      cwd: root,
    });
    terminal.show();
    const pid = await terminal.processId;
    if (!pid || terminal.exitStatus)
      throw Error('The remote shell did not start. Check the workspace and reconnect.');
    return { ok: true };
  });
  command('physics.runtimeStatus', () => backend.runtime.status(true));
  command('physics.configureRuntime', () => backend.runtime.setup());
  command('physics.repairRuntime', () => backend.runtime.setup(true));
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('physics.pythonPath') || e.affectsConfiguration('physics.backendExecutable'))
        backend.runtime.reset();
    }),
  );
  const browser = new PhysicsBrowser();
  ctx.subscriptions.push(
    browser,
    vscode.window.registerTreeDataProvider('physics.files', browser),
    vscode.workspace.onDidChangeWorkspaceFolders(() => browser.refresh()),
  );
  command('physics.refreshBrowser', () => browser.refresh());
  command('physics.openInPhysics', async (uri?: vscode.Uri) => {
    requireTrust();
    if (!uri) return vscode.commands.executeCommand('physics.openFile');
    const stat = await workspaceStat(uri);
    if (stat.type & vscode.FileType.Directory) return openCalculation(uri);
    const page = physicsPage(path.posix.basename(uri.path));
    if (page === 'Structure') {
      if (stat.size > 4 * 1024 ** 2) {
        void vscode.window.showInformationMessage(
          'Structure exceeds the 4 MiB interactive editing limit. Opening the text document.',
        );
        return vscode.commands.executeCommand('vscode.openWith', uri, 'default');
      }
      return vscode.commands.executeCommand('vscode.openWith', uri, 'physics.structureEditor');
    }
    if (page) return openCalculation(uri.with({ path: path.posix.dirname(uri.path) }), page);
    return vscode.commands.executeCommand('vscode.openWith', uri, 'default');
  });
  for (const page of ['Validate', 'Monitor', 'History', 'Submit'])
    command('physics.workflow.' + page, () =>
      vscode.commands.executeCommand('physics.open', activeCalculation, page),
    );
  command('physics.openFile', async () => {
    requireTrust();
    const selected = await vscode.window.showOpenDialog({
      canSelectFolders: false,
      canSelectFiles: true,
      canSelectMany: false,
      title: 'Open scientific file',
      openLabel: 'Open File',
    });
    const uri = selected?.[0];
    if (!uri) return;
    await vscode.commands.executeCommand('physics.openInPhysics', uri);
  });
  command('physics.refresh', async () => {
    await backend.request('clear');
    tree.refresh();
  });
  command('physics.cancel', () => backend.stop());
  command('physics.diagnostics', async () => {
    const status = await backend.runtime.status(true);
    backend.output.appendLine(JSON.stringify(status, null, 2));
    backend.output.show();
    if (
      !status.ok &&
      (await vscode.window.showWarningMessage(status.message, 'Repair installation')) ===
        'Repair installation'
    )
      return backend.runtime.setup(true);
  });
  command('physics.restoreWorkspace', async () => {
    for (const v of ctx.workspaceState.get<any[]>('scienceViews', [])) {
      if (!openViews.has(v.uri + '::' + v.page))
        await vscode.commands.executeCommand('physics.open', vscode.Uri.parse(v.uri), v.page, true);
    }
    for (const raw of ctx.workspaceState.get<string[]>('nativeTabs', [])) {
      const uri = vscode.Uri.parse(raw);
      try {
        if (
          !vscode.window.tabGroups.all.some((g) =>
            g.tabs.some((t) => (t.input as any)?.uri?.toString() === raw),
          )
        )
          await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), {
            preview: false,
            preserveFocus: true,
          });
      } catch {}
    }
  });

  // Folder pickers, sidebar pins and Explorer folder actions already identify a directory.
  // Avoid blocking the tab on a second metadata request against a busy cluster mount.
  async function openCalculation(resource?: vscode.Uri, initial = 'Structure', forceNew = false) {
    requireTrust();
    let uri = resource;
    if (!uri) {
      const selected = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        title: 'Open calculation folder',
        openLabel: 'Open Calculation Folder',
      });
      uri = selected?.[0];
    }
    if (!uri) return;
    // Explorer passes a URI array as its second argument on multi-selection.
    if (typeof initial !== 'string') initial = 'Structure';
    if (!['file', 'vscode-remote'].includes(uri.scheme))
      throw Error('Choose a folder on this computer or the active SSH host.');
    selectCalculation(uri);
    if (!forceNew) {
      const match = Array.from(panels.entries())
        .filter(([, v]) => v.uri === uri!.toString() && !v.document)
        .sort((a, b) => Number(b[1].page === initial) - Number(a[1].page === initial))[0];
      if (match) {
        match[0].reveal();
        // The first discovery request can still be in flight on a slow SSH mount.
        // Keep the latest destination even if the webview has no listener yet.
        match[1].page = initial;
        await match[0].webview.postMessage({ type: 'navigate', page: initial });
        return;
      }
    }
    void ctx.workspaceState.update('lastCalculation', uri.toString());
    const panel = vscode.window.createWebviewPanel(
      'physics.calculation',
      `${path.posix.basename(uri.path)} · Physics`,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [ctx.extensionUri] },
    );
    bindPanel(ctx, panel, uri, initial);
  }
  command('physics.open', openCalculation);
  command('physics.openEditor', async (uri?: vscode.Uri) => {
    requireTrust();
    const text = vscode.window.activeTextEditor?.document.uri;
    if (!uri && text && physicsPage(path.posix.basename(text.path)) === 'Structure') uri = text;
    if (!uri && activeCalculation) {
      const info = await backend.request('discover', { path: activeCalculation.fsPath });
      const f =
        info.files.find((x: any) => x.role === 'poscar') || info.files.find((x: any) => x.role === 'contcar');
      if (f) uri = at(activeCalculation, f.path);
    }
    if (!uri)
      uri = (
        await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          title: 'Select POSCAR, CONTCAR or a .vasp file',
          openLabel: 'Edit structure',
        })
      )?.[0];
    if (!uri) return;
    if (physicsPage(path.posix.basename(uri.path)) !== 'Structure')
      throw Error('Select POSCAR, CONTCAR or a .vasp file.');
    await vscode.commands.executeCommand('physics.openInPhysics', uri);
  });
  ctx.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      'physics.structureEditor',
      {
        async resolveCustomTextEditor(document, panel) {
          bindPanel(
            ctx,
            panel,
            document.uri.with({ path: path.posix.dirname(document.uri.path) }),
            'Editor',
            document,
          );
        },
      },
      { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true },
    ),
  );
  ctx.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('physics.calculation', {
      async deserializeWebviewPanel(panel, state: any) {
        if (state?.uri)
          bindPanel(ctx, panel, vscode.Uri.parse(state.uri), state.page || 'Structure', undefined, state);
        else panel.dispose();
      },
    }),
  );
  ctx.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => tree.refresh()));
  tree.refresh();
  if (
    vscode.workspace.isTrusted &&
    vscode.window.tabGroups.all.every((g) => g.tabs.length === 0) &&
    ctx.workspaceState.get<any[]>('scienceViews', []).length
  )
    await vscode.commands.executeCommand('physics.restoreWorkspace');
  ctx.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs(() => {
      const tabs = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .map((t) => (t.input as any)?.uri)
        .filter((u: any) => u && ['file', 'vscode-remote'].includes(u.scheme))
        .map((u: any) => u.toString());
      void ctx.workspaceState.update('nativeTabs', [...new Set(tabs)]);
    }),
  );
  if (
    vscode.env.uriScheme === 'physics-ide' &&
    !vscode.workspace.workspaceFolders?.length &&
    vscode.window.tabGroups.all.every((g) => g.tabs.length === 0)
  )
    welcome(backend.runtime);
  if (
    vscode.workspace.isTrusted &&
    vscode.workspace.getConfiguration('physics').get('autoOpen') &&
    vscode.window.tabGroups.all.every((g) => g.tabs.length === 0)
  ) {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (root && ['file', 'vscode-remote'].includes(root.scheme))
      void vscode.workspace.fs.readDirectory(root).then(
        (entries) => {
          const route = [
            'POSCAR',
            'CONTCAR',
            'CHGCAR',
            'EIGENVAL',
            'DOSCAR',
            'XDATCAR',
            'band.yaml',
            'INCAR',
          ].find((f) => entries.some(([name]) => f === name));
          if (route && vscode.window.tabGroups.all.every((g) => !g.tabs.length))
            void vscode.commands.executeCommand('physics.open', root, physicsPage(route));
        },
        (e) => backend.output.appendLine('Workspace not ready. ' + error(e)),
      );
  }
}
function bindPanel(
  ctx: vscode.ExtensionContext,
  panel: vscode.WebviewPanel,
  uri: vscode.Uri,
  initial: string,
  document?: vscode.TextDocument,
  restored?: any,
) {
  if (initial === 'Assistant') initial = 'Inputs';
  const owner = Symbol('calculation');
  const meta = { uri: uri.toString(), page: initial, document: !!document };
  panels.set(panel, meta);
  if (panel.active) selectCalculation(uri);
  const workflow = new Workflows(backend, uri);
  let viewKey = uri.toString() + '::' + initial;
  const persist = (state: any) => {
    meta.page = state.page;
    if (document) return;
    delete state.figurePresets;
    openViews.delete(viewKey);
    viewKey = uri.toString() + '::' + state.page;
    openViews.set(viewKey, { uri: uri.toString(), page: state.page, state });
    void ctx.workspaceState.update('scienceViews', [...openViews.values()].slice(-30));
    void ctx.workspaceState.update('view:' + viewKey, state);
  };
  let info: any;
  let disposed = false;
  let updateSequence = 0;
  let editing = false;
  const post = (msg: any) => {
    if (!disposed) void panel.webview.postMessage(msg);
  };
  const loadInfo = async () => {
    info = await backend.request('discover', { path: uri.fsPath }, owner);
    return info;
  };
  const updateDocument = async () => {
    if (!document) return;
    const sequence = ++updateSequence;
    try {
      const d = await backend.request('edit', { text: document.getText() });
      if (sequence === updateSequence) post({ type: 'document', data: d, dirty: document.isDirty });
    } catch (e) {
      post({ type: 'documentError', error: error(e) });
    }
  };
  const subscriptions: vscode.Disposable[] = [];
  if (!document) subscriptions.push(agents.register(panel, { uri, page: () => meta.page, info: () => info }));
  if (document)
    subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.toString() === document.uri.toString()) void updateDocument();
      }),
      vscode.workspace.onDidSaveTextDocument((d) => {
        if (d === document) post({ type: 'saved' });
      }),
    );
  subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((d) => {
      if (
        path.posix.dirname(d.uri.path) === uri.path &&
        ['INCAR', 'KPOINTS', 'POSCAR', 'CONTCAR'].includes(path.posix.basename(d.uri.path))
      )
        void backend
          .request('history', {
            path: uri.fsPath,
            action: 'snapshot',
            payload: { reason: 'Saved ' + path.posix.basename(d.uri.path) },
          })
          .catch(() => {});
    }),
  );
  let historyTimer: NodeJS.Timeout | undefined;
  const recordInputs = (file: vscode.Uri) => {
    if (['INCAR', 'KPOINTS', 'POSCAR', 'CONTCAR', 'POTCAR'].includes(path.posix.basename(file.path))) {
      clearTimeout(historyTimer);
      historyTimer = setTimeout(
        () =>
          void backend
            .request('history', {
              path: uri.fsPath,
              action: 'snapshot',
              payload: { reason: 'Input files changed on disk' },
            })
            .catch(() => {}),
        500,
      );
    }
  };
  subscriptions.push({ dispose: () => clearTimeout(historyTimer) });
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(
      uri,
      '{POSCAR,CONTCAR,INCAR,KPOINTS,POTCAR,OUTCAR,EIGENVAL,DOSCAR,CHGCAR,XDATCAR,OSZICAR,band.yaml}',
    ),
  );
  subscriptions.push(
    watcher.onDidChange(recordInputs),
    watcher.onDidCreate(recordInputs),
    watcher.onDidDelete(recordInputs),
  );
  subscriptions.push(
    watcher,
    watcher.onDidChange(() => post({ type: 'changed' })),
    watcher.onDidCreate(() => post({ type: 'changed' })),
    watcher.onDidDelete(() => post({ type: 'changed' })),
  );
  subscriptions.push(
    panel.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.method === 'agentResponse') return agents.receive(panel, msg);
      if (!msg || typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
      const reply = (result: any) => post({ id: msg.id, result });
      try {
        requireTrust();
        const p = msg.params || {};
        switch (msg.method) {
          case 'ready': {
            const info = await loadInfo();
            if (!document && !disposed) void tree.remember(uri);
            initial = meta.page;
            const available = info.capabilities.available;
            if (!document && initial === 'Structure' && !available.includes('structure')) {
              if (available.includes('bands') || available.includes('dos')) initial = 'Bands';
              else if (available.includes('md_trajectory')) initial = 'MD';
              else if (available.includes('neb_path')) initial = 'NEB';
              else if (info.phonons) initial = 'Phonons';
              else if (info.files.length) initial = 'Inputs';
            }
            meta.page = initial;
            reply({
              info,
              page: initial,
              uri: uri.toString(),
              state: {
                ...(restored || ctx.workspaceState.get<any>('view:' + viewKey)),
                figurePresets: ctx.globalState.get('figurePresets', []),
              },
              remote: vscode.env.remoteName || 'local',
              hostName: hostname(),
              hpcAvailable: await hasClusterManager(),
              customEditor: !!document,
              agentSharing: agents.isShared(panel),
            });
            if (document) void updateDocument();
            if (!document && !disposed && info.files.length && info.directory === info.opened_directory)
              void backend
                .request('history', {
                  path: uri.fsPath,
                  action: 'snapshot',
                  payload: { reason: 'Calculation opened' },
                })
                .then(() => backend.request('monitor', { path: uri.fsPath }))
                .catch(() => {});
            break;
          }
          case 'persist':
            persist({ ...p, uri: uri.toString() });
            reply(true);
            break;
          case 'agentTools':
            if (document) throw Error('Open a calculation folder first.');
            await agents.menu(panel);
            reply(true);
            break;
          case 'workflow':
            reply(await workflow.handle(p.action, p));
            break;
          case 'pin':
            await tree.pin(uri);
            reply(true);
            break;
          case 'hasClusterManager':
            reply(await hasClusterManager());
            break;
          case 'connection':
            if (!(await hasClusterManager())) {
              await vscode.commands.executeCommand('workbench.action.showRemoteMenu');
              reply(true);
              break;
            }
            await vscode.commands.executeCommand('physics.hpc.dashboard');
            reply(true);
            break;
          case 'load':
            if (!['structure', 'bands', 'dos', 'charge', 'md', 'neb', 'phonons'].includes(p.page))
              throw Error('Unknown page.');
            reply(await backend.request('load', { ...p, path: uri.fsPath }, owner));
            break;
          case 'refresh':
            await backend.request('clear');
            reply(await loadInfo());
            if (document) void updateDocument();
            break;
          case 'split':
            await vscode.commands.executeCommand('workbench.action.splitEditorRight');
            reply(true);
            break;
          case 'newTab':
            await vscode.commands.executeCommand('physics.open', uri, p.page, true);
            reply(true);
            break;
          case 'inspect':
            reply(await backend.request('discover', { path: uri.fsPath }));
            break;
          case 'openFile': {
            info = info || (await loadInfo());
            const file = info.files.find((f: any) => f.path === p.path);
            if (!file) throw Error('File is not part of this calculation index.');
            if (file.bytes > 32 * 1024 ** 2) {
              const page = physicsPage(file.name);
              if (page && page !== 'Inputs') {
                await vscode.commands.executeCommand('physics.open', uri, page);
                reply(true);
                break;
              }
              if (
                (await vscode.window.showWarningMessage(
                  'This file is larger than 32 MiB. Opening it as text can be slow.',
                  'Open as text',
                )) !== 'Open as text'
              ) {
                reply(false);
                break;
              }
            }
            await vscode.window.showTextDocument(
              await vscode.workspace.openTextDocument(at(uri, file.path)),
              {
                viewColumn: vscode.ViewColumn.Beside,
                preview: false,
              },
            );
            reply(true);
            break;
          }
          case 'openEditor': {
            info = info || (await loadInfo());
            const file =
              info.files.find((f: any) => f.role === 'poscar') ||
              info.files.find((f: any) => f.role === 'contcar');
            if (!file) throw Error('The structure editor requires a POSCAR or CONTCAR.');
            await vscode.commands.executeCommand('physics.openInPhysics', at(uri, file.path));
            reply(true);
            break;
          }
          case 'edit': {
            if (!document) throw Error('Open the Atomic Structure Editor to modify coordinates.');
            if (editing) throw Error('Wait for the previous edit to finish.');
            editing = true;
            try {
              const version = document.version;
              const next = await backend.request('edit', { ...p, text: document.getText() });
              if (document.version !== version)
                throw Error(
                  'The document changed during this operation. Retry using the updated coordinates.',
                );
              const edit = new vscode.WorkspaceEdit();
              edit.replace(
                document.uri,
                new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
                next.text,
              );
              if (!(await vscode.workspace.applyEdit(edit)))
                throw Error('The editor could not apply this change.');
              reply(true);
            } finally {
              editing = false;
            }
            break;
          }
          case 'save':
            if (document) reply(await document.save());
            else throw Error('No editable structure is open.');
            break;
          case 'undo':
            await vscode.commands.executeCommand('undo');
            reply(true);
            break;
          case 'redo':
            await vscode.commands.executeCommand('redo');
            reply(true);
            break;
          case 'exportStructure': {
            if (!document) throw Error('Open the structure editor first.');
            const format = ['cif', 'xyz', 'poscar'].includes(p.format) ? p.format : 'poscar';
            const d = await backend.request('edit', {
              text: document.getText(),
              operation: 'export',
              format,
            });
            const target = await vscode.window.showSaveDialog({
              defaultUri: vscode.Uri.joinPath(
                uri,
                format === 'poscar' ? 'POSCAR.edited' : `structure.${format}`,
              ),
            });
            if (target) await vscode.workspace.fs.writeFile(target, Buffer.from(d.text));
            reply(!!target);
            break;
          }
          case 'exportData':
            reply(await exportData(uri, p));
            break;
          case 'listPresets':
            reply(ctx.globalState.get('figurePresets', []));
            break;
          case 'savePresets':
            reply(await savePresets(ctx, p));
            break;
          case 'compare':
            await compare(ctx, backend, [uri]);
            reply(true);
            break;
          case 'repairRuntime':
            reply(await backend.runtime.setup(true));
            break;
          case 'openDiscovered': {
            if (!info?.directory || !['Validate', 'History', 'Submit', 'Monitor'].includes(p.page))
              throw Error('Refresh the calculation to inspect its detected folder.');
            await vscode.commands.executeCommand('physics.open', at(uri, info.directory), p.page);
            reply(true);
            break;
          }
          case 'openFolder':
            await vscode.commands.executeCommand('physics.open');
            reply(true);
            break;
          case 'cancel':
            backend.cancel(owner);
            reply(true);
            break;
          default:
            throw Error('Unsupported webview action.');
        }
      } catch (e) {
        post({ id: msg.id, error: error(e) });
      }
    }),
  );
  panel.webview.html = html(ctx, panel.webview);
  panel.onDidDispose(() => {
    disposed = true;
    backend.cancel(owner);
    panels.delete(panel);
    if (!document) openViews.delete(viewKey);
    if (
      activeCalculation?.toString() === uri.toString() &&
      ![...panels.values()].some((p) => p.uri === uri.toString())
    )
      selectCalculation(undefined);
    void ctx.workspaceState.update('scienceViews', [...openViews.values()]);
    subscriptions.forEach((x) => x.dispose());
  });
  panel.onDidChangeViewState((e) => {
    if (e.webviewPanel.active) selectCalculation(uri);
  });
}
export function deactivate() {
  agents?.dispose();
  backend?.stop();
}
