const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

const js = buildSync({
  entryPoints: ['extension/src/agentReviews.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['vscode'],
  write: false,
}).outputFiles[0].text;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const uri = (fsPath, scheme = 'file') => ({ fsPath, scheme, toString: () => scheme + ':' + fsPath });
const note = 'add_research_note',
  edit = 'propose_input_changes';
async function setup(t, file = 'INCAR', before = 'ENCUT = 370\n') {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'physics-review-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const folder = path.join(await fs.realpath(dir), 'Run 1');
  await fs.mkdir(folder);
  const run = uri(folder, 'vscode-remote');
  const input = path.join(folder, file);
  await fs.writeFile(input, before);
  const tabs = [],
    diffs = [],
    modals = [],
    backendCalls = [],
    applied = [],
    shown = [];
  const state = { active: true, continue: true, approve: true, autoSave: 'off' };
  const doc = {
    uri: uri(input, run.scheme),
    positionAt: (n) => n,
    version: 1,
    isDirty: false,
    isClosed: false,
    eol: before.includes('\r\n') ? 2 : 1,
    getText: () => before,
  };
  class TabInputTextDiff {
    constructor(original, modified) {
      Object.assign(this, { original, modified });
    }
  }
  class TabInputText {
    constructor(uri) {
      this.uri = uri;
    }
  }
  let provider;
  const vscode = {
    Uri: {
      from: (q) => uri(q.path, q.scheme),
      joinPath: (base, name) => uri(path.join(base.fsPath, name), base.scheme),
    },
    ViewColumn: { Beside: 2 },
    EndOfLine: { CRLF: 2 },
    TabInputText,
    TabInputTextDiff,
    Range: class {
      constructor(start, end) {
        Object.assign(this, { start, end });
      }
    },
    WorkspaceEdit: class {
      replace(target, range, text) {
        Object.assign(this, { target, range, text });
      }
    },
    workspace: {
      isTrusted: true,
      textDocuments: [doc],
      openTextDocument: async (u) => {
        if (u.scheme.startsWith('physics-review-'))
          return { uri: u, getText: () => provider.provideTextDocumentContent(u) };
        assert.equal(u.toString(), doc.uri.toString());
        return doc;
      },
      registerTextDocumentContentProvider: (scheme, p) => {
        assert.match(scheme, /^physics-review-/);
        provider = p;
        return {
          dispose: () => {
            provider = undefined;
          },
        };
      },
      applyEdit: async (e) => {
        applied.push(e);
        return state.acceptEdit !== false;
      },
      getConfiguration: () => ({ get: () => state.autoSave }),
    },
    window: {
      tabGroups: {
        all: [{ tabs }],
        close: async (own) => {
          for (const tab of own) tabs.splice(tabs.indexOf(tab), 1);
          return true;
        },
      },
      showTextDocument: async (d) => {
        shown.push(d.getText());
        if (d !== doc) tabs.push({ input: new TabInputText(d.uri) });
      },
      showInformationMessage: async (_message, accept) => {
        if (state.cancelDiff) tabs.length = 0;
        return state.continue ? accept : undefined;
      },
      showWarningMessage: async (message, opts, accept) => {
        modals.push({ message, ...opts, accept });
        await state.duringReview?.();
        return state.approve ? accept : undefined;
      },
    },
    commands: {
      executeCommand: async (name, original, modified) => {
        assert.equal(name, 'vscode.diff');
        assert.match(original.scheme, /^physics-review-/);
        assert.equal(original.scheme, modified.scheme);
        diffs.push([
          provider.provideTextDocumentContent(original),
          provider.provideTextDocumentContent(modified),
        ]);
        tabs.push({ input: new TabInputTextDiff(original, modified) });
      },
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(js, {
    module,
    exports: module.exports,
    require: (id) => (id === 'vscode' ? vscode : require(id)),
    Buffer,
    process,
    setInterval,
    clearInterval,
  });
  const backend = {
    request: async (method, params) => {
      assert.equal(method, 'history');
      assert.equal(params.path, folder);
      backendCalls.push(params);
      return !state.failedHistory;
    },
  };
  const check = () => {
    if (!state.active) throw Error('Sharing ended');
  };
  const call = (name, p) => module.exports.reviewAgentChange(name, p, run, backend, check);
  const proposal = {
    file,
    expected_sha256: sha(before),
    text: 'ENCUT = 450\n',
    reason: 'Check basis convergence.',
  };
  t.after(() => {
    assert.equal(tabs.length, 0);
    assert.equal(provider, undefined);
  });
  return {
    run,
    folder,
    input,
    workspace: vscode.workspace,
    doc,
    proposal,
    state,
    call,
    diffs,
    modals,
    backendCalls,
    applied,
    shown,
  };
}

test('research note shows exact target and normalized Unicode draft before one append', async (t) => {
  const h = await setup(t);
  const text = 'ΔE = 0.06 eV\nΓ–M–K–Γ';
  h.state.duringReview = async () => {
    assert.equal(h.backendCalls.length, 0);
  };
  const saved = await h.call(note, { text: '  ' + text.replace('\n', '\r\n') + '  ' });
  assert(saved.saved);
  assert.equal(h.modals[0].modal, true);
  assert(h.modals[0].detail.endsWith(h.folder + '\n\n' + text));
  assert.equal(h.backendCalls.length, 1);
  assert.equal(h.backendCalls[0].action, 'note');
  assert.equal(h.backendCalls[0].payload.text, text);
  assert.equal(h.applied.length, 0);
});

test('long draft has a scrollable preview, and declines never modify history', async (t) => {
  const h = await setup(t);
  h.state.approve = false;
  const text = 'x'.repeat(1000);
  assert.equal((await h.call(note, { text })).status, 'declined');
  assert.deepEqual(h.shown, [text]);
  assert(h.modals[0].detail.endsWith(text));
  h.state.continue = false;
  assert.equal((await h.call(note, { text })).saved, false);
  assert.equal(h.modals.length, 1);
  assert.equal(h.backendCalls.length, 0);
});

test('untrusted or invalid requests cannot reach previews, history or the editor', async (t) => {
  const h = await setup(t);
  for (const args of [
    {},
    { text: '' },
    { text: '\u202eReverse' },
    { text: '\0' },
    { text: 'z'.repeat(4001) },
    { text: 'valid', path: '/other' },
  ])
    await assert.rejects(h.call(note, args));
  for (const file of ['POTCAR', '/INCAR', 'INCAR/../../INCAR', 'POSCAR\\..\\INCAR', 'incar', null])
    await assert.rejects(h.call(edit, { ...h.proposal, file }));
  for (const override of [
    { path: '/tmp' },
    { expected_sha256: '0'.repeat(64) },
    { text: 'x'.repeat(131073) },
    { text: 'a\0b' },
    { text: h.doc.getText() },
    { reason: '' },
  ])
    await assert.rejects(h.call(edit, { ...h.proposal, ...override }));
  await assert.rejects(h.call('submitJob', {}));
  h.workspace.isTrusted = false;
  await assert.rejects(h.call(note, { text: 'draft' }), /trust/);
  await assert.rejects(h.call(edit, h.proposal), /trust/);
  assert.equal(h.modals.length + h.diffs.length + h.applied.length + h.backendCalls.length, 0);
});

test('declining the diff, dismissing its tab or rejecting the final confirmation leaves the file alone', async (t) => {
  const h = await setup(t);
  h.state.continue = false;
  assert.equal((await h.call(edit, h.proposal)).applied, false);
  h.state.continue = true;
  h.state.cancelDiff = true;
  assert.equal((await h.call(edit, h.proposal)).applied, false);
  assert.equal(h.modals.length, 0);
  h.state.cancelDiff = false;
  h.state.approve = false;
  assert.equal((await h.call(edit, h.proposal)).applied, false);
  assert.equal(h.modals.length, 1);
  assert.equal(h.applied.length + h.backendCalls.length, 0);
});

test('approved replacement is the exact diff, undoable and recorded as an editor edit', async (t) => {
  for (const file of ['INCAR', 'POSCAR', 'KPOINTS']) {
    const before = 'Saved input\r\n';
    const h = await setup(t, file, before);
    h.state.autoSave = 'afterDelay';
    h.state.duringReview = async () => {
      assert.equal(h.applied.length + h.backendCalls.length, 0);
    };
    const r = await h.call(edit, h.proposal);
    const after = 'ENCUT = 450\r\n';
    assert(r.applied && r.historyRecorded && r.autoSave);
    assert.deepEqual(h.diffs, [[before, after]]);
    const modal = h.modals[0];
    assert(modal.modal && modal.detail.includes(h.folder) && modal.detail.includes(h.proposal.reason));
    assert.match(modal.detail, /Auto Save is on/);
    assert.equal(h.applied.length, 1);
    assert.equal(h.applied[0].target.toString(), h.doc.uri.toString());
    assert.equal(h.applied[0].range.end, before.length);
    assert.equal(h.applied[0].text, after);
    assert.equal(h.backendCalls[0].action, 'input_edit');
    assert.equal(h.backendCalls[0].payload.before, before);
    assert.equal(h.backendCalls[0].payload.after, after);
    assert.equal(await fs.readFile(h.input, 'utf8'), before);
  }
});

test('dirty, stale, revoked and changed-target proposals are never applied', async (t) => {
  for (const mutate of [
    (h) => h.doc.version++,
    (h) => (h.doc.isDirty = true),
    (h) => (h.doc.isClosed = true),
    (h) => (h.state.active = false),
    (h) => (h.workspace.isTrusted = false),
    (h) => (h.state.autoSave = 'onFocusChange'),
    (h) => fs.writeFile(h.input, 'ENCUT = 320\n'),
    async (h) => {
      await fs.rename(h.folder, h.folder + ' old');
      await fs.mkdir(h.folder);
      await fs.writeFile(h.input, h.doc.getText());
    },
  ]) {
    const h = await setup(t);
    h.state.duringReview = () => mutate(h);
    await assert.rejects(h.call(edit, h.proposal));
    assert.equal(h.applied.length + h.backendCalls.length, 0);
  }
  const h = await setup(t);
  h.doc.isDirty = true;
  await assert.rejects(h.call(edit, h.proposal));
  h.state.duringReview = () => {
    h.state.active = false;
  };
  await assert.rejects(h.call(note, { text: 'draft' }), /Sharing ended/);
  assert.equal(h.diffs.length + h.backendCalls.length, 0);
});

test('links to other inputs, history folders and SQLite sidecars are refused', async (t) => {
  const h = await setup(t);
  const external = h.folder + ' elsewhere';
  const dir = path.join(h.folder, '.physics-ide');
  await fs.mkdir(external);
  try {
    await fs.symlink(external, dir, 'dir');
  } catch (e) {
    if (e.code === 'EPERM') return t.skip('symlink privileges unavailable');
    throw e;
  }
  await assert.rejects(h.call(note, { text: 'draft' }), /linked/);
  await fs.unlink(dir);
  await fs.mkdir(dir);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const db = path.join(dir, 'history.sqlite3' + suffix);
    h.state.duringReview = () => fs.symlink(path.join(external, 'database'), db);
    await assert.rejects(h.call(note, { text: 'draft' }), /linked/);
    await fs.unlink(db);
  }
  h.state.duringReview = async () => {
    await fs.rename(h.input, h.input + '.original');
    await fs.symlink(h.input + '.original', h.input);
  };
  await assert.rejects(h.call(edit, h.proposal));
  assert.equal(h.applied.length + h.backendCalls.length, 0);
});

test('one review at a time, with no automatic retry on an uncertain outcome', async (t) => {
  const h = await setup(t);
  h.state.duringReview = async () => {
    await assert.rejects(h.call(note, { text: 'second' }), /current review/);
  };
  h.state.failedHistory = true;
  await assert.rejects(h.call(note, { text: 'first' }), /Check Run history/);
  assert.equal(h.backendCalls.length, 1);
  const r = await h.call(edit, h.proposal);
  assert(r.applied && !r.historyRecorded && r.warning);
  assert.equal(h.backendCalls.length, 2);
  assert.equal(h.applied.length, 1);
});
