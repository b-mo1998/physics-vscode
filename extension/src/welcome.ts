import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { ScientificRuntime } from './runtime';

let visible: vscode.WebviewPanel | undefined;
export function welcome(runtime: ScientificRuntime) {
  if (visible) {
    visible.reveal();
    return;
  }
  const panel = (visible = vscode.window.createWebviewPanel(
    'physics.welcome',
    'Physics · Get started',
    vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [] },
  ));
  const nonce = randomBytes(18).toString('base64');
  const report = async () => {
    const [status, commands] = await Promise.all([runtime.status(), vscode.commands.getCommands(true)]);
    if (visible === panel)
      void panel.webview.postMessage({ ...status, hpcAvailable: commands.includes('physics.hpc.dashboard') });
  };
  panel.onDidChangeViewState(({ webviewPanel }) => {
    if (webviewPanel.active) void report();
  });
  const sub = runtime.onChange(() => void report());
  panel.onDidDispose(() => {
    visible = undefined;
    sub.dispose();
  });
  panel.webview.onDidReceiveMessage(async (id) => {
    if (id === 'ready') {
      await report();
      return;
    }
    if (
      ![
        'openFile',
        'open',
        'example',
        'hpc.dashboard',
        'compare',
        'configureRuntime',
        'repairRuntime',
        'diagnostics',
        'actions',
        'settings',
      ].includes(id)
    )
      return;
    try {
      await vscode.commands.executeCommand('physics.' + id);
    } catch (e) {
      void vscode.window.showErrorMessage(String(e));
    }
    if (['configureRuntime', 'repairRuntime'].includes(id)) await report();
  });
  panel.webview.html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>
 :root{--line:var(--vscode-panel-border);--quiet:var(--vscode-descriptionForeground);--accent:var(--vscode-textLink-foreground)}
 *{box-sizing:border-box}body{font:14px/1.5 var(--vscode-font-family);color:var(--vscode-foreground);max-width:890px;margin:clamp(20px,7vh,96px) auto;padding:0 clamp(12px,4vw,42px) 28px}h1,h2,p{margin:0}h1{font-size:clamp(26px,4vw,36px);letter-spacing:-.03em;font-weight:570;margin:12px 0 2px}h2{font-size:16px;font-weight:580}p,small{color:var(--quiet)}.brand{display:flex;align-items:center;gap:10px;color:var(--accent);font-size:12px;font-weight:650;letter-spacing:.12em}.brand span{color:var(--quiet);letter-spacing:normal;font-weight:400}
 .row,.buttons{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.buttons{margin:22px 0 32px}.row{justify-content:space-between}section{padding:20px 0;border-top:1px solid var(--line)}button{border:1px solid var(--vscode-contrastBorder,transparent);border-radius:5px;padding:7px 13px;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);font:inherit;cursor:pointer}
 button:hover{background:var(--vscode-button-secondaryHoverBackground)}.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}.primary:hover{background:var(--vscode-button-hoverBackground)}button:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:2px}button.link{color:var(--accent);background:none;padding:5px 0}button.link:hover{text-decoration:underline}.status{border:1px solid var(--line);border-radius:9px;padding:18px 20px;background:var(--vscode-editorWidget-background);margin-bottom:28px}#detail{overflow-wrap:anywhere;margin:7px 0 12px;font:12px/1.55 var(--vscode-editor-font-family)}.links{display:flex;gap:16px;flex-wrap:wrap;align-items:center}.status h2:before{content:'●';color:var(--vscode-editorWarning-foreground);margin-right:8px}.status.ok h2:before{color:var(--vscode-testing-iconPassed)}svg{width:26px;height:26px}[hidden]{display:none!important}.row>div{flex:1 1 330px}.row small{overflow-wrap:anywhere}section p{margin-top:4px}.status{margin-bottom:22px}.buttons{margin-bottom:20px}.buttons button{flex-shrink:1}
 </style></head><body>
 <div class="brand"><svg viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><ellipse cx="20" cy="20" rx="18" ry="7"/><ellipse cx="20" cy="20" rx="18" ry="7" transform="rotate(60 20 20)"/><ellipse cx="20" cy="20" rx="18" ry="7" transform="rotate(-60 20 20)"/><circle cx="20" cy="20" r="2" fill="currentColor"/></svg>PHYSICS <span> / &nbsp; ${vscode.env.remoteName ? 'Remote workspace' : 'Local workspace'}</span></div>
 <h1>Open a VASP calculation</h1><p>Choose the folder for one run. Physics finds the available structures, bands and trajectories.</p>
 <div class="buttons"><button class="primary" data-id="open">Open calculation folder…</button><button data-id="openFile">Open file…</button><button class="link" data-id="example">Try graphene example</button></div>
 <section class="status"><div class="row"><h2 id="health" role="status">Checking your Python environment…</h2><small id="location"></small></div>
 <p id="detail">Checking Python, dependencies and the analysis engine.</p>
 <div class="links"><button data-id="repairRuntime">Repair installation…</button><button class="link" data-id="configureRuntime">Choose Python</button><button class="link" data-id="diagnostics">Run diagnostics</button></div></section>
 <section class="row"><div><h2>Find a calculation</h2><p>In the Physics sidebar, expand <b>Files and Folders</b>. Click a folder name to analyze it or its arrow to browse. In Explorer, right-click a folder and select <b>Open in Physics</b>.</p></div></section>
 <section class="row"><div><h2>Work with a run</h2><p>Open <b>Research Tools</b> to check inputs, monitor convergence or preview a Slurm job. The selected calculation follows the last Physics tab you used. Changing directories in a terminal leaves that selection in place.</p></div><button data-id="actions">Browse all tools</button></section>
 <section class="row"><div><h2>Remote calculations</h2><p>${vscode.env.remoteName ? 'Physics reads files and runs Python on this remote host. Choose a folder here to analyze the saved outputs.' : 'Connect with Remote SSH and install Physics in the remote window to read calculations on the cluster.'}</p></div><button hidden data-id="hpc.dashboard">Cluster dashboard</button></section>
 <section class="row"><div><h2>Compare calculations</h2><p>Compare up to six folders and overlay compatible plots.</p></div><button data-id="compare">Compare</button></section>
 <section class="links"><button class="link" data-id="settings">Physics settings</button></section>
 <script nonce="${nonce}">const api=acquireVsCodeApi(),q=s=>document.querySelector(s);
 document.querySelectorAll('button').forEach(b=>b.onclick=()=>api.postMessage(b.dataset.id));
 window.addEventListener('message',({data:d})=>{q('[data-id="hpc.dashboard"]').hidden=!d.hpcAvailable;q('.status').classList.toggle('ok',d.ok);q('#health').textContent=d.ok?'Ready to analyze calculations':'Set up Python to start analyzing';q('#location').textContent=d.host;q('#detail').textContent=d.message+(d.interpreter?' · '+d.interpreter:'');q('[data-id=repairRuntime]').className=d.ok?'link':'primary';q('[data-id=repairRuntime]').textContent=d.ok?'Repair installation…':'Set up Python…';});api.postMessage('ready');</script></body></html>`;
}
