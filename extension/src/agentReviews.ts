import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readInput } from './agentScience';
import type { Backend } from './backend';

import { inputNames as inputs, inputLimit as maxBytes, maxNote, maxReason, reviewTools } from './agentSchema';
export { reviewTools } from './agentSchema';

// Reject hidden direction overrides and control characters before rendering a review.
const unsafe =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff\ufeff]/u;
function plain(value: unknown, limit: number, label: string) {
  if (typeof value !== 'string' || value.length > limit * 2) throw Error('Invalid ' + label + '.');
  const text = value.replace(/\r\n/g, '\n');
  if (!text.trim() || unsafe.test(text) || Array.from(text).length > limit)
    throw Error(`Provide plain ${label} with 1 to ${limit} visible characters, without hidden controls.`);
  return text;
}

async function location(folder: string) {
  const stat = await fs.lstat(folder);
  if (!stat.isDirectory()) throw Error('Open the real calculation folder before reviewing a change.');
  return [await fs.realpath(folder), stat.dev, stat.ino].join('\0');
}

async function checkHistory(folder: string) {
  const dir = path.join(folder, '.physics-ide');
  for (const item of [
    '',
    'history.sqlite3',
    'history.sqlite3-wal',
    'history.sqlite3-shm',
    'history.sqlite3-journal',
  ]) {
    const stat = await fs.lstat(path.join(dir, item)).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (stat && (item ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))
      throw Error('Run history cannot use linked folders, linked databases or special files.');
  }
}

async function readSaved(folder: string, file: string, expected: string) {
  const input = await readInput(folder, { file, limit: maxBytes });
  if (input.nextOffset !== null || input.sha256 !== expected)
    throw Error('The saved input changed. Read the complete file again before proposing an edit.');
  if (unsafe.test(input.text.replace(/\r\n/g, '\n')))
    throw Error('Review the existing input manually for hidden controls.');
  return input.text;
}

// Use ephemeral, read-only documents for both sides. A dismissed preview never
// changes a workspace document, creates a file or triggers the editor’s Auto Save.
async function preview(file: string, text: string, before: string | undefined, check: () => void) {
  const scheme = 'physics-review-' + randomUUID();
  const original = vscode.Uri.from({ scheme, path: '/Saved/' + file + '.txt' });
  const proposed = vscode.Uri.from({ scheme, path: '/Proposed/' + file + '.txt' });
  const provider = vscode.workspace.registerTextDocumentContentProvider(scheme, {
    provideTextDocumentContent(uri) {
      if (uri.toString() === proposed.toString()) return text;
      if (uri.toString() === original.toString()) return before;
    },
  });
  const tabs = () =>
    vscode.window.tabGroups.all.flatMap((group) =>
      group.tabs.filter((tab) => {
        const input = tab.input;
        return input instanceof vscode.TabInputTextDiff
          ? input.modified.toString() === proposed.toString() &&
              input.original.toString() === original.toString()
          : input instanceof vscode.TabInputText && input.uri.toString() === proposed.toString();
      }),
    );
  let timer: NodeJS.Timeout | undefined;
  try {
    const options = { viewColumn: vscode.ViewColumn.Beside, preview: false };
    if (before === undefined) {
      const doc = await vscode.workspace.openTextDocument(proposed);
      check();
      await vscode.window.showTextDocument(doc, options);
    } else {
      await vscode.commands.executeCommand(
        'vscode.diff',
        original,
        proposed,
        file + ' · Saved ↔ Proposed',
        options,
      );
    }
    check();
    const action = await Promise.race([
      vscode.window.showInformationMessage(
        `Review the proposed ${file} ${before === undefined ? 'note' : 'changes'}. Continue within 90 seconds to confirm.`,
        'Continue…',
        'Decline',
      ),
      new Promise<undefined>((resolve, reject) => {
        const end = Date.now() + 90000;
        timer = setInterval(() => {
          try {
            check();
            if (Date.now() >= end || !tabs().length) resolve(undefined);
          } catch (e) {
            reject(e);
          }
        }, 1000);
      }),
    ]);
    check();
    return action === 'Continue…' && !!tabs().length;
  } finally {
    clearInterval(timer);
    const own = tabs();
    try {
      if (own.length) await vscode.window.tabGroups.close(own, true);
    } finally {
      provider.dispose();
    }
  }
}

let reviewing = false;
export async function reviewAgentChange(
  tool: string,
  params: any,
  run: vscode.Uri,
  backend: Backend,
  ensureCurrent: () => void,
) {
  const check = () => {
    if (!vscode.workspace.isTrusted) throw Error('Review workspace trust before using agent tools.');
    ensureCurrent();
  };
  check();
  if (reviewing) throw Error('Finish the current review in Physics first.');
  const descriptor = reviewTools.find((item) => item.name === tool);
  if (
    !descriptor ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params) ||
    Object.keys(params).some((key) => !descriptor.inputSchema.required.includes(key)) ||
    descriptor.inputSchema.required.some((key) => !Object.hasOwn(params, key))
  )
    throw Error('Use the required Physics review fields only.');
  const folder = path.resolve(run.fsPath);
  if (
    !['file', 'vscode-remote'].includes(run.scheme) ||
    !path.isAbsolute(run.fsPath) ||
    path.parse(folder).root === folder ||
    unsafe.test(folder) ||
    /[\n\t]/.test(folder)
  )
    throw Error('Open a local or SSH calculation folder to review a change.');
  reviewing = true;
  try {
    const id = await location(folder);
    const target = hostname() + ' · ' + folder;
    const recheck = async () => {
      check();
      if (id !== (await location(folder))) throw Error('The calculation folder changed. Review again.');
      await checkHistory(folder);
      check();
    };
    await recheck();
    if (tool === 'add_research_note') {
      const text = plain(params.text, maxNote, 'research note').trim();
      const declined = { status: 'declined', saved: false };
      if (
        (text.length > 500 || text.split('\n').length > 8) &&
        !(await preview('research', text, undefined, check))
      )
        return declined;
      check();
      const action = await vscode.window.showWarningMessage(
        'Save this agent draft to Run history?',
        { modal: true, detail: target + '\n\n' + text },
        'Save note',
      );
      if (action !== 'Save note') return declined;
      await recheck();
      check();
      try {
        const saved = await backend.request('history', { path: folder, action: 'note', payload: { text } });
        if (saved !== true) throw Error();
      } catch {
        throw Error('Could not confirm the note was saved. Check Run history before trying again.');
      }
      return { status: 'saved', saved: true };
    }

    const { file, expected_sha256: expected } = params;
    if (!inputs.includes(file) || typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected))
      throw Error('Choose INCAR, KPOINTS or POSCAR with the saved sha256 from read_inputs.');
    const reason = plain(params.reason, maxReason, 'reason').trim();
    const proposal = plain(params.text, maxBytes, 'replacement text');
    const uri = vscode.Uri.joinPath(run, file);
    const before = await readSaved(folder, file, expected);
    check();
    const doc = await vscode.workspace.openTextDocument(uri);
    const version = doc.version;
    const verifyDocument = () => {
      check();
      if (doc.isDirty || doc.isClosed || doc.version !== version || doc.getText() !== before)
        throw Error(file + ' changed or has unsaved edits. Review the current file first.');
    };
    verifyDocument();
    const after = doc.eol === vscode.EndOfLine.CRLF ? proposal.replace(/\n/g, '\r\n') : proposal;
    if (Buffer.byteLength(after) > maxBytes) throw Error('Replacement exceeds 128 KiB.');
    if (after === before) throw Error('The proposed input matches the saved file.');
    const declined = { status: 'declined', file, applied: false };
    if (!(await preview(file, after, before, check))) return declined;
    verifyDocument();
    const autoSave = () => vscode.workspace.getConfiguration('files', uri).get('autoSave', 'off') !== 'off';
    const automatic = autoSave();
    const action = await vscode.window.showWarningMessage(
      'Apply the reviewed ' + file + ' changes in the editor?',
      {
        modal: true,
        detail:
          target +
          '\n\nAgent’s reason\n' +
          reason +
          '\n\nPhysics will record the edit in Run history. ' +
          (automatic
            ? 'Auto Save is on. VS Code may save this edit immediately.'
            : 'Review or undo the edit before saving.'),
      },
      'Apply reviewed edit',
    );
    if (action !== 'Apply reviewed edit') return declined;
    await recheck();
    await readSaved(folder, file, expected);
    verifyDocument();
    if (automatic !== autoSave()) throw Error('Auto Save changed during review. Review the edit again.');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(before.length)), after);
    if (!(await vscode.workspace.applyEdit(edit)))
      throw Error('VS Code declined the edit. Read the file again.');

    // An edit is already visible. Report any subsequent failure without implying a retry is safe.
    const result = { status: 'applied', applied: true, file, autoSave: automatic, historyRecorded: false };
    try {
      await recheck();
      check();
      result.historyRecorded =
        (await backend.request('history', {
          path: folder,
          action: 'input_edit',
          payload: {
            file,
            before,
            after,
            explanations: [reason],
            status: 'Approved agent edit applied in the editor. Disk save unverified.',
          },
        })) === true;
    } catch {}
    try {
      await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.Beside });
    } catch {}
    if (!result.historyRecorded) {
      const warning =
        file + ' was edited, but Run history could not be confirmed. Check the editor before retrying.';
      void vscode.window.showWarningMessage(warning);
      return { ...result, warning };
    }
    return result;
  } finally {
    reviewing = false;
  }
}
