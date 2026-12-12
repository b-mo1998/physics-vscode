const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

function load(file, vscode, host = 'hpc3-22-17') {
  const code = buildSync({
    entryPoints: ['extension/src/' + file + '.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['vscode'],
    write: false,
  }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: (id) => (id === 'vscode' ? vscode : id === 'node:os' ? { hostname: () => host } : require(id)),
  });
  return module.exports;
}

function uri(path, scheme = 'file', authority = '') {
  return {
    path,
    scheme,
    authority,
    fsPath: path,
    toString: () => scheme + '://' + authority + path,
    with: (changes) => uri(changes.path, scheme, authority),
  };
}

function host({ remote = false, hostname, workspace = true } = {}) {
  const calls = [],
    messages = [],
    state = new Map(),
    registered = new Map();
  let selected, receive;
  const panel = {
    onDidDispose() {},
    onDidChangeViewState() {},
    webview: {
      onDidReceiveMessage(fn) {
        receive = fn;
      },
      postMessage(data) {
        messages.push(data);
      },
    },
  };
  const vscode = {
    env: { remoteName: remote ? 'ssh-remote' : undefined },
    workspace: { workspaceFolders: workspace ? [{ uri: uri('/runs') }] : undefined },
    EventEmitter: class {
      fire() {}
    },
    TreeItem: class {
      constructor(label) {
        this.label = label;
      }
    },
    TreeItemCollapsibleState: { Expanded: 2, Collapsed: 1 },
    ThemeIcon: class {},
    Uri: {
      file: uri,
      parse: (raw) => {
        const u = new URL(raw);
        return uri(u.pathname, u.protocol.slice(0, -1), u.host);
      },
    },
    ViewColumn: { Active: 1 },
    window: { createWebviewPanel: () => panel, showInformationMessage: (message) => messages.push(message) },
    commands: {
      registerCommand: (id, fn) => registered.set(id, fn),
      getCommands: async () => [...registered.keys()],
      executeCommand: async (id, ...args) => {
        calls.push([id, ...args]);
        return registered.get(id)?.(...args);
      },
    },
  };
  const context = {
    subscriptions: [],
    globalState: { get: (k, d) => state.get(k) ?? d, update: async (k, v) => state.set(k, v) },
  };
  const { WorkspaceTree } = load('sidebar', vscode, hostname);
  const current = () => selected;
  const tree = new WorkspaceTree(context, current);
  const children = async (label) => (await tree.getChildren()).find((r) => r.label === label)?.children ?? [];
  const pins = async () =>
    (await children('Pinned Calculations')).filter((row) => row.contextValue === 'physicsPinned');
  return {
    tree,
    children,
    pins,
    panel,
    current,
    change: (u) => {
      selected = u;
    },
    receive: (event) => receive(event),
    messages,
    vscode,
    calls,
    registered,
    execute: vscode.commands.executeCommand,
  };
}

test('Physics works alone and shows the current calculation for tools', async () => {
  const h = host();
  const selected = uri('/runs/example');
  let tools = await h.children('Research Tools');
  assert.match(
    tools.find((row) => row.command.command === 'physics.workflow.Validate').tooltip,
    /Choose a calculation/,
  );
  h.change(selected);
  await h.tree.remember(selected);
  tools = await h.children('Research Tools');
  const workflows = tools.filter((row) => row.command.command.startsWith('physics.workflow.'));
  assert.equal(workflows.length, 4);
  for (const workflow of workflows) assert.ok(workflow.tooltip.includes(selected.path));
  assert.equal((await h.children('Recent Calculations')).length, 1);
  await h.tree.pin(selected);
  assert.equal((await h.children('Recent Calculations')).length, 0);
  const [pin] = await h.pins();
  assert.equal(pin.command.arguments[0].fsPath, selected.path);
  await h.execute('physics.removePin', pin);
  assert.equal((await h.pins()).length, 0);
  assert.equal((await h.children('Recent Calculations')).length, 1);
});

test('independent remote paths and SSH windows without a workspace stay host-local', async () => {
  const other = host({ remote: true, hostname: 'other-campus' });
  for (const path of ['/dfs6b/pub/alice', '/pub/alice']) await other.tree.pin(uri(path));
  assert.equal((await other.pins()).length, 2);
  const empty = host({ remote: true, workspace: false });
  await empty.tree.pin(uri('/calc'));
  assert.equal((await empty.pins()).length, 1);
  assert.equal(empty.calls.length, 0);
});

test('tool browser stops a stale folder selection', async () => {
  const h = host();
  const first = uri('/runs/<sample>'),
    second = uri('/runs/another');
  h.change(first);
  load('actions', h.vscode).actions(h.current);
  await h.receive('ready');
  assert.equal(h.messages[0].folder, first.fsPath);
  assert.ok(!h.panel.webview.html.includes(first.path));
  h.change(second);
  const id = 'physics.workflow.Submit';
  await h.receive({ id, target: first.toString() });
  assert.equal(h.calls.length, 0);
  assert.equal(h.messages[1].folder, second.fsPath);
  await h.receive({ id, target: second.toString() });
  await h.receive({ id: 'some.other.command' });
  assert.deepEqual(h.calls, [[id]]);
});
