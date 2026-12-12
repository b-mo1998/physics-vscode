const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { build } = require('esbuild');

// Use the real socket, stdio server and validation code. A test-specific registry
// keeps discovery and consent probes independent of any open editor sessions.
async function rig(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'));
  const prefix = 'physics-test-' + randomBytes(6).toString('hex');
  const dir =
    process.platform === 'win32'
      ? path.join(os.homedir(), prefix)
      : path.join('/tmp', prefix + '-' + process.getuid());
  const live = [];
  t.after(() => {
    for (const s of live) s.dispose();
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await build({
    entryPoints: ['extension/src/agentIpc.ts', 'extension/src/agentServer.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outdir: scratch,
    define: { PHYSICS_VERSION: JSON.stringify(require('../package.json').version) },
    plugins: [
      {
        name: 'isolated-registry',
        setup(builder) {
          builder.onLoad({ filter: /agentIpc\.ts$/ }, ({ path: file }) => {
            const contents = fs
              .readFileSync(file, 'utf8')
              .replace("'.physics-agent'", JSON.stringify(prefix))
              .replace("'physics-mcp-'", JSON.stringify(prefix + '-'));
            assert.ok(contents.includes(prefix));
            return { contents, loader: 'ts' };
          });
        },
      },
    ],
  });
  const ipc = require(path.join(scratch, 'agentIpc.js'));
  const child = spawn(process.execPath, [path.join(scratch, 'agentServer.js')], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let serial = 0;
  function send(method, params, id) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  }
  async function rpc(method, params) {
    const id = ++serial;
    send(method, params, id);
    const message = await lines.next();
    assert.equal(message.done, false);
    const response = JSON.parse(message.value);
    assert.equal(response.id, id);
    return response;
  }
  assert.equal((await rpc('tools/list')).error.code, -32600);
  const hello = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  assert.equal(hello.result.serverInfo.name, 'physics');
  send('notifications/initialized', {});
  return {
    rpc,
    send,
    call: async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result,
    share: async (handler) => {
      const s = await ipc.serve(handler);
      live.push(s);
      return s;
    },
  };
}
test(
  'MCP session selection is explicit, revocable and never follows another tab',
  { timeout: 12000 },
  async (t) => {
    const { rpc, call, share } = await rig(t);
    const tools = (await rpc('tools/list')).result.tools;
    assert.equal(new Set(tools.map((x) => x.name)).size, 15);
    assert.ok(tools.every((x) => x.inputSchema.additionalProperties === false));
    assert.ok((await call('get_current_calculation')).isError);
    const invoked = [];
    const a = await share(async (name) => {
      invoked.push(name);
      if (name === 'capture_figure') return { mimeType: 'image/png', data: 'iVBORw0KGgo=', plot: 0 };
      return { run: 'α' };
    });
    const b = await share(async () => ({ run: 'β' }));
    assert.match((await call('get_current_calculation')).content[0].text, /Several Physics windows/);
    assert.ok((await call('get_view')).isError);
    assert.deepEqual(invoked, []);
    const first = await call('get_current_calculation', { session: a.id });
    assert.deepEqual(JSON.parse(first.content[0].text), { run: 'α', session: a.id });
    for (const [name, args] of [
      ['read_inputs', { file: '../INCAR' }],
      ['read_inputs', { file: 'POTCAR' }],
      ['get_view', { path: '/tmp' }],
      ['submit_job', {}],
      ['set_view', { command: 'anything' }],
      ['add_research_note', { text: '😀'.repeat(4001) }],
    ])
      assert.ok((await call(name, args)).isError, name);
    assert.deepEqual(invoked, ['get_current_calculation']);
    const fig = (await call('capture_figure', { plot: 0 })).content;
    assert.deepEqual(JSON.parse(fig[0].text), { plot: 0 });
    assert.equal(fig[1].type, 'image');
    assert.equal(fig[1].mimeType, 'image/png');
    a.dispose();
    assert.ok((await call('get_view')).isError);
    const second = await call('get_current_calculation');
    assert.deepEqual(JSON.parse(second.content[0].text), { run: 'β', session: b.id });
    assert.ok((await call('get_current_calculation', { session: a.id })).isError);
    assert.ok((await call('get_view')).isError);
  },
);
test(
  'MCP cancellation closes a pending request and later calls remain usable',
  { timeout: 12000 },
  async (t) => {
    const { share, call, send, rpc } = await rig(t);
    let entered, aborted;
    const start = new Promise((resolve) => {
      entered = resolve;
    });
    const done = new Promise((resolve) => {
      aborted = resolve;
    });
    const s = await share(async (name, args, signal) => {
      if (name === 'get_current_calculation') return { run: 'model' };
      if (name === 'capture_figure') return { mimeType: 'text/html', data: 'bad response' };
      return new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted();
            resolve({ saved: false });
          },
          { once: true },
        );
        entered();
      });
    });
    assert.ok(!(await call('get_current_calculation', { session: s.id })).isError);
    assert.ok((await call('capture_figure')).isError);
    send('tools/call', { name: 'add_research_note', arguments: { text: 'draft' } }, 'review');
    await start;
    send('notifications/cancelled', { requestId: 'review' });
    await done;
    assert.deepEqual((await rpc('ping')).result, {});
  },
);
