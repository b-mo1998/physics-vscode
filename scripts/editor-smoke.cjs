// Only run this test in an isolated profile. No SSH session or VASP license required.
const vscode = require('vscode');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label));
async function opened(match) {
  for (let i = 0; i < 100; i++) {
    const found = tabs().filter((t) => match.test(t));
    if (found.length) {
      assert.equal(found.length, 1);
      return;
    }
    await pause(100);
  }
  throw Error('Missing tab ' + match + ' in ' + tabs().join(', '));
}
exports.run = async () => {
  const { PHYSICS_EXPECT: mode, PHYSICS_REPORT: report } = process.env;
  const result = { mode, success: false, version: require('../package.json').version };
  const run = vscode.commands.executeCommand;
  try {
    assert.ok(['science', 'both', 'hpc'].includes(mode));
    assert.ok(vscode.workspace.isTrusted);
    const enabled = [];
    for (const name of ['science', 'hpc']) {
      const ext = vscode.extensions.getExtension('physics-ide.physics-' + name);
      assert.equal(!!ext, mode === 'both' || name === mode, name + ' extension availability');
      if (!ext) continue;
      assert.equal(ext.packageJSON.version, result.version);
      await ext.activate();
      enabled.push(ext);
    }
    const list = await vscode.commands.getCommands(true);
    for (const ext of enabled)
      for (const { command } of ext.packageJSON.contributes.commands) assert(list.includes(command), command);
    const scratch = path.join(path.dirname(report), 'Sample calculation');
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'POSCAR'), 'Si\n1\n4 0 0\n0 4 0\n0 0 4\nSi\n1\nDirect\n0 0 0\n');
    const folder = vscode.Uri.file(scratch);
    if (mode !== 'hpc') {
      const health = await run('physics.runtimeStatus');
      assert(health.ok, health.message);
      result.python = health.message;
      await run('workbench.view.extension.physics');
      await run('physics.welcome');
      await run('physics.welcome');
      await opened(/Get started|Setup & Help/i);
      await run('physics.example');
      await opened(/Graphene/);
      await pause(1500);
      await run('physics.workflow.Validate');
      await opened(/Graphene/);
      await run('physics.actions');
      await opened(/Tools/i);
      await run('physics.compare');
      await run('physics.compare');
      await opened(/Compare/);
      await run('physics.pinFolder', folder);
      await run('physics.openInPhysics', vscode.Uri.joinPath(folder, 'POSCAR'));
      await opened(/POSCAR/);
      await pause(1100);
    }
    if (mode !== 'science') {
      await run('workbench.view.extension.physicsHPC');
      await run('physics.hpc.dashboard');
      await run('physics.hpc.dashboard');
      await opened(/Dashboard/);
      if (mode === 'hpc') await run('physics.hpc.pin', folder);
      const pins = await run('physics.hpc.pins');
      assert(pins.some((p) => p.uri === folder.toString()));
      await run('physics.hpc.unpin', folder.toString());
      assert.equal((await run('physics.hpc.pins')).length, 0);
    }
    result.tabs = tabs();
    result.success = true;
  } catch (e) {
    result.error = e.stack;
    throw e;
  } finally {
    fs.writeFileSync(report, JSON.stringify(result, null, 2));
  }
};
