import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { Backend } from './backend';

export function html(ctx: vscode.ExtensionContext, view: vscode.Webview, entry = 'webview') {
  view.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist')] };
  const nonce = randomBytes(18).toString('base64');
  const uri = (name: string) => view.asWebviewUri(vscode.Uri.joinPath(ctx.extensionUri, 'dist', name));
  return `<!doctype html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${view.cspSource} data: blob:; style-src ${view.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${view.cspSource}; worker-src blob:;"><link rel="stylesheet" href="${uri(entry + '.css')}"></head><body data-hpc="${vscode.env.remoteName === 'ssh-remote'}"><div id="root"></div><script nonce="${nonce}" src="${uri('plotly.min.js')}"></script><script nonce="${nonce}" src="${uri(entry + '.js')}"></script></body></html>`;
}
export async function savePresets(ctx: vscode.ExtensionContext, p: any) {
  if (!Array.isArray(p.figurePresets) || JSON.stringify(p.figurePresets).length > 128 * 1024)
    throw Error('Invalid or oversized preset list.');
  await ctx.globalState.update('figurePresets', p.figurePresets);
  return true;
}
export async function exportData(uri: vscode.Uri | undefined, p: any) {
  if (typeof p.content !== 'string' || Buffer.byteLength(p.content) > 96 * 1024 ** 2)
    throw Error('Export exceeds 96 MiB. Choose a smaller figure or dataset.');
  const name = String(p.name || 'physics-data.json').replace(/[^a-zA-Z0-9_.-]/g, '_');
  if (!/^[\w-][\w.-]*\.(?:csv|svg|png|pdf|json)$/i.test(name))
    throw Error('Choose a valid figure or data filename.');
  const target = await vscode.window.showSaveDialog({
    defaultUri: uri ? vscode.Uri.joinPath(uri, name) : undefined,
    saveLabel: 'Export',
  });
  if (!target) return false;
  await vscode.workspace.fs.writeFile(target, Buffer.from(p.content, p.base64 ? 'base64' : 'utf8'));
  return true;
}

let comparison: vscode.WebviewPanel | undefined;
let addToComparison: (uri: vscode.Uri) => { key: string; path: string };
export async function compare(ctx: vscode.ExtensionContext, backend: Backend, initial: vscode.Uri[]) {
  if (comparison) {
    comparison.reveal();
    if (initial.length)
      void comparison.webview.postMessage({ type: 'folders', folders: initial.map(addToComparison) });
    return;
  }
  const panel = (comparison = vscode.window.createWebviewPanel(
    'physics.compare',
    'Compare · Physics',
    vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true },
  ));
  const owner = Symbol('compare');
  const allowed = new Map<string, vscode.Uri>();
  function addOne(uri: vscode.Uri) {
    const key = uri.toString();
    allowed.set(key, uri);
    return { key, path: uri.path };
  }
  let disposed = false;
  panel.onDidDispose(() => {
    comparison = undefined;
    disposed = true;
    backend.cancel(owner);
  });
  panel.webview.onDidReceiveMessage(async (msg) => {
    if (!Number.isInteger(msg?.id) || !vscode.workspace.isTrusted) return;
    const p = msg.params || {};
    try {
      const folder = allowed.get(p.key);
      let result: any;
      switch (msg.method) {
        case 'ready':
          result = { folders: initial.map(addOne), figurePresets: ctx.globalState.get('figurePresets', []) };
          break;
        case 'choose': {
          const files = await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: true,
            openLabel: 'Compare',
            title: 'Choose calculation folders',
          });
          result = (files || []).map(addOne);
          break;
        }
        case 'compare':
          if (!folder) throw Error('Choose the calculation folder again.');
          result = await backend.request('compare', { path: folder.fsPath }, owner);
          break;
        case 'open':
          if (!folder) throw Error('Choose the calculation folder again.');
          await vscode.commands.executeCommand('physics.open', folder);
          result = true;
          break;
        case 'exportData':
          result = await exportData(folder || allowed.values().next().value, p);
          break;
        case 'listPresets':
          result = ctx.globalState.get('figurePresets', []);
          break;
        case 'savePresets':
          result = await savePresets(ctx, p);
          break;
        case 'persist':
          result = true;
          break;
        case 'cancel':
          backend.cancel(owner);
          result = true;
          break;
        default:
          throw Error('Unsupported comparison action.');
      }
      if (!disposed) void panel.webview.postMessage({ id: msg.id, result });
    } catch (e) {
      if (!disposed) void panel.webview.postMessage({ id: msg.id, error: (e as Error).message });
    }
  });
  addToComparison = addOne;
  panel.webview.html = html(ctx, panel.webview, 'compare');
}
