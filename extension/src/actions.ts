import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
const groups: [string, [string, string, string][]][] = [
  [
    'Open and compare',
    [
      ['physics.openFile', 'Open File', 'Open a VASP file in its viewer or inspect a text document.'],
      [
        'physics.open',
        'Open Calculation Folder',
        'Choose the folder containing the VASP inputs or outputs for one run.',
      ],
      [
        'physics.example',
        'Try Graphene Example',
        'Inspect the crystal and bands of a two-site model in a separate example folder.',
      ],
      [
        'physics.compare',
        'Compare Calculations',
        'Compare energies, sampled gaps, forces and elapsed time. Overlay compatible plots.',
      ],
      [
        'physics.openEditor',
        'Edit Atomic Structure',
        'Edit a POSCAR or CONTCAR from the selected calculation, or choose a structure file.',
      ],
      [
        'physics.restoreWorkspace',
        'Restore Workspace Tabs',
        'Reopen saved scientific views and editor tabs for this workspace.',
      ],
    ],
  ],
  [
    'Calculation workflow',
    [
      [
        'physics.workflow.Validate',
        'Validate Inputs',
        'Explain missing inputs and inconsistent settings. Review proposed edits before applying them.',
      ],
      [
        'physics.workflow.Monitor',
        'Monitor Convergence',
        'Track energy, forces and electronic iterations. Check the matching Slurm job on remote hosts.',
      ],
      [
        'physics.workflow.Submit',
        'Preview Slurm Job',
        'Review CPU resources and the VASP script. Submitting to Slurm requires confirmation.',
      ],
      [
        'physics.workflow.History',
        'Calculation History',
        'Review saved input snapshots, job receipts and notes.',
      ],
    ],
  ],
  [
    'Cluster Manager',
    [
      [
        'physics.hpc.dashboard',
        'Open Cluster Dashboard',
        'Check your connection, resource requests and job progress. Review a job before cancelling it.',
      ],
      [
        'physics.hpc.connect',
        'Connect to HPC3',
        'Reuse an available development allocation and open your remote workspace.',
      ],
      ['physics.hpc.other', 'Other SSH Hosts', 'Choose a host or configure a saved SSH profile.'],
    ],
  ],
  [
    'Optional coding assistants',
    [
      [
        'physics.agentTools',
        'Manage Agent Tools',
        'Choose a calculation to share with an MCP client, review access or stop sharing.',
      ],
    ],
  ],
  [
    'Settings and diagnostics',
    [
      [
        'physics.configureRuntime',
        'Choose Python Environment',
        'Choose a Python interpreter on this machine or remote host and verify the scientific backend.',
      ],
      [
        'physics.repairRuntime',
        'Repair Installation',
        'Build and verify a private Python environment on the active host.',
      ],
      ['physics.diagnostics', 'Run Diagnostics', 'Show scientific backend health in the Output panel.'],
      [
        'physics.cancel',
        'Stop Analysis Process',
        'Stop the scientific reader on this host. Running Slurm jobs continue.',
      ],
      [
        'physics.welcome',
        'Setup & Help',
        'Check the scientific environment and learn how to open a calculation.',
      ],
      ['physics.settings', 'Physics Settings', 'Set the Python path and defaults for Slurm jobs.'],
    ],
  ],
];
let existing: vscode.WebviewPanel | undefined;
export function actions(current: () => vscode.Uri | undefined = () => undefined) {
  if (existing) {
    existing.reveal();
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'physics.actions',
    'Physics · Tools',
    vscode.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [] },
  );
  const nonce = randomBytes(16).toString('hex');
  // Folder names can contain HTML. Never interpolate them into the document.
  const update = async () => {
    const commands = await vscode.commands.getCommands(true);
    if (existing !== panel) return;
    const target = current();
    void panel.webview.postMessage({
      folder: target?.fsPath,
      target: target?.toString(),
      commands: commands.filter((id) => id.startsWith('physics.hpc.')),
    });
  };
  panel.webview.html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>
*{box-sizing:border-box}
body{font:14px/1.5 var(--vscode-font-family);color:var(--vscode-foreground);padding:clamp(12px,4vw,40px);max-width:1050px;margin:auto}
h1,h2,p{margin:0}h1{font-size:26px;font-weight:550;letter-spacing:-.6px}
h2{margin:24px 0 9px;font-size:16px;font-weight:600}
p,small{color:var(--vscode-descriptionForeground)}
.target{border-left:3px solid var(--vscode-textLink-foreground);background:var(--vscode-editorWidget-background);padding:12px 15px;margin:16px 0;border-radius:4px}
.target b{display:block;font-weight:500;font-family:var(--vscode-editor-font-family);overflow-wrap:anywhere;margin:3px 0 5px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,236px),1fr));gap:10px}
[hidden]{display:none!important}
button{display:flex;flex-direction:column;align-items:start;gap:6px;text-align:left;background:transparent;color:inherit;border:1px solid var(--vscode-contrastBorder,var(--vscode-panel-border));padding:14px;cursor:pointer;border-radius:7px;font:inherit}
button:hover{background:var(--vscode-list-hoverBackground);border-color:var(--vscode-textLink-foreground)}
button:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:2px}
button strong{font-weight:550;color:var(--vscode-textLink-foreground)}
button span{color:var(--vscode-descriptionForeground);font-size:13px}
</style></head><body><h1>Research tools</h1>
<div class="target"><small>Selected calculation</small><b id="folder"></b><p>Validation, monitoring, job previews and history use this folder. Select a different Physics tab or open another calculation folder to change it.</p></div>
${groups.map(([heading, items]) => `<section ${items[0][0].startsWith('physics.hpc.') ? 'id="cluster" hidden' : ''}><h2>${heading}</h2><div class="grid">${items.map(([id, label, description]) => `<button data-command="${id}"><strong>${label}</strong><span>${description}</span></button>`).join('')}</div></section>`).join('')}
<script nonce="${nonce}">
const api=acquireVsCodeApi();
let target;
document.querySelectorAll('button').forEach(b=>b.onclick=()=>api.postMessage({id:b.dataset.command,target}));
window.addEventListener('message',({data})=>{
 target=data.target;
 document.getElementById('folder').textContent=data.folder||'Choose a folder when you start a tool.';
 const cluster=document.getElementById('cluster');
 cluster.querySelectorAll('button').forEach(b=>b.hidden=!data.commands.includes(b.dataset.command));
 cluster.hidden=!cluster.querySelector('button:not([hidden])');
});
api.postMessage('ready');
</script></body></html>`;
  existing = panel;
  panel.onDidDispose(() => (existing = undefined));
  panel.onDidChangeViewState(({ webviewPanel }) => {
    if (webviewPanel.active) void update();
  });
  const allowed = new Set(groups.flatMap(([, items]) => items.map(([id]) => id)));
  panel.webview.onDidReceiveMessage(async (message) => {
    if (message === 'ready') return update();
    const id = message?.id;
    if (typeof id !== 'string' || !allowed.has(id)) return;
    const usesSelection =
      id.startsWith('physics.workflow.') ||
      id === 'physics.compare' ||
      id === 'physics.agentTools' ||
      id === 'physics.openEditor';
    if (usesSelection && message.target !== current()?.toString()) {
      await update();
      void vscode.window.showInformationMessage(
        'The selected calculation changed. Check the folder and choose the tool again.',
      );
      return;
    }
    try {
      await vscode.commands.executeCommand(id);
    } catch (e) {
      void vscode.window.showErrorMessage(String(e));
    }
  });
}
