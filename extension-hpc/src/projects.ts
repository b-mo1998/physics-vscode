import * as vscode from 'vscode';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { ProjectPin, repairRemotePins } from './pins';
import { validAlias, validFolder } from './session';
import { aliases, microsoftSSH, ensureSSH } from './connect';

export const currentUri = () => vscode.workspace.workspaceFolders?.[0]?.uri;
export const hostName = (u = currentUri()) =>
  u?.scheme === 'vscode-remote' ? u.authority.replace(/^ssh-remote\+/, '') : '';
export const hpc3 = () =>
  (currentUri()?.authority.startsWith('ssh-remote+') && aliases.includes(hostName())) || false;
export const otherRemote = () => !!vscode.env.remoteName && !hpc3();
export const sshWorkspace = () =>
  currentUri()?.scheme === 'vscode-remote' && currentUri()?.authority.startsWith('ssh-remote+');
const run = vscode.commands.executeCommand.bind(vscode.commands);
export function projectPath(folder: string) {
  return folder.replace(/^\/dfs6b\/pub(?=\/|$)/, '/pub').replace(/\/+$/, '') || '/';
}
function pinKey(uri: vscode.Uri) {
  if (aliases.includes(hostName(uri))) return 'hpc3:' + projectPath(uri.path);
  return uri.toString();
}

export async function projects(ctx: vscode.ExtensionContext, changed: () => void) {
  const key = 'pinnedProjects';
  const get = () => ctx.globalState.get<ProjectPin[]>(key, []);
  const before = get(),
    fixed = repairRemotePins(before, existsSync);
  if (JSON.stringify(before) !== JSON.stringify(fixed)) await ctx.globalState.update(key, fixed);
  function read() {
    const seen = new Set<string>();
    return get()
      .map((pin) => {
        const host = hostName(vscode.Uri.parse(pin.uri));
        const path = aliases.includes(host) ? projectPath(pin.path) : pin.path;
        return {
          ...pin,
          path,
          host,
          activeHost:
            (host === hostName() && !!host === !!vscode.env.remoteName) || (hpc3() && aliases.includes(host)),
        };
      })
      .filter((pin) => {
        const identity = pinKey(vscode.Uri.parse(pin.uri));
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      });
  }
  async function save(pins: ProjectPin[]) {
    await ctx.globalState.update(key, pins);
    changed();
    void run('physics.pinsChanged').then(
      () => {},
      () => {},
    );
    return true;
  }
  async function add(uri: vscode.Uri, label?: string) {
    if (uri.scheme !== 'file' && !(uri.scheme === 'vscode-remote' && uri.authority.startsWith('ssh-remote+')))
      throw Error('Pin a local folder or an SSH project.');
    if (aliases.includes(hostName(uri))) uri = uri.with({ path: projectPath(uri.path) });
    const pins = get(),
      raw = uri.toString();
    if (pins.some((p) => pinKey(vscode.Uri.parse(p.uri)) === pinKey(uri))) {
      if (label !== undefined) throw Error('This folder is already pinned.');
      return true;
    }
    if (pins.length >= 50) throw Error('Unpin a project before adding more than 50 folders.');
    const title = label?.trim().slice(0, 120) || path.posix.basename(uri.path) || uri.path;
    return save([...pins, { uri: raw, path: uri.path, label: title }]);
  }
  async function pin(value?: string | vscode.Uri, fromWorkspace = false) {
    const root = currentUri();
    let uri = value ? (typeof value === 'string' ? vscode.Uri.parse(value) : vscode.Uri.from(value)) : root;
    if (!uri) throw Error('Open a workspace folder to pin it.');
    // A command crossing from a remote extension host can arrive as a file URI.
    if (
      uri.scheme === 'file' &&
      root?.scheme === 'vscode-remote' &&
      (fromWorkspace === true || !existsSync(uri.fsPath))
    )
      uri = root.with({ path: uri.path });
    return add(uri);
  }
  async function addPin(input: { path: string; name: string; location: string }) {
    if (
      typeof input?.path !== 'string' ||
      typeof input.name !== 'string' ||
      !['hpc3', 'local', 'workspace'].includes(input.location)
    )
      throw Error('Enter a valid project folder.');
    const folder = input.path.trim();
    if (!folder || /[\r\n\0]/.test(folder)) throw Error('Use an absolute folder path.');
    const root = currentUri();
    if (input.location === 'hpc3' || (input.location === 'workspace' && root?.scheme === 'vscode-remote')) {
      if (!validFolder(folder)) throw Error('Remote paths must start with /.');
      const authority = input.location === 'hpc3' ? 'ssh-remote+physics-hpc3' : root!.authority;
      return add(
        vscode.Uri.from({ scheme: 'vscode-remote', authority, path: path.posix.normalize(folder) }),
        input.name,
      );
    }
    if (input.location === 'workspace' && vscode.env.remoteName)
      throw Error('Open a remote workspace first.');
    if (!path.isAbsolute(folder)) throw Error('Use an absolute local folder path.');
    const uri = vscode.Uri.file(path.normalize(folder));
    if (!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory))
      throw Error('Choose a folder, not a file.');
    return add(uri, input.name);
  }
  async function open(value?: string) {
    const pins = read();
    if (!value) {
      if (!pins.length) return run('physics.hpc.dashboard');
      value = (
        await vscode.window.showQuickPick(
          pins.map((p) => ({ ...p, description: (p.host || 'Local') + ' · ' + p.path })),
          { title: 'Open a pinned project' },
        )
      )?.uri;
    }
    const pin = pins.find((p) => p.uri === value);
    if (!pin) return;
    const uri = vscode.Uri.parse(pin.uri);
    if (aliases.includes(pin.host)) return run('physics.hpc.connect', projectPath(uri.path));
    if (uri.scheme === 'vscode-remote' && !(await ensureSSH())) return;
    if (uri.scheme === 'file' || (uri.scheme === 'vscode-remote' && uri.authority.startsWith('ssh-remote+')))
      await run('vscode.openFolder', uri, { forceNewWindow: true });
  }
  async function unpin(value: string) {
    const identity = pinKey(vscode.Uri.parse(value));
    // Remove all spellings of this pin so an old mount path cannot resurface.
    return save(get().filter((p) => pinKey(vscode.Uri.parse(p.uri)) !== identity));
  }
  return { read, pin, addPin, open, unpin };
}

export type Profile = { alias: string; folder: string };
export function profiles(ctx: vscode.ExtensionContext, changed: () => void) {
  const read = () => ctx.globalState.get<Profile[]>('sshProfiles', []);
  const save = async (list: Profile[]) => {
    await ctx.globalState.update('sshProfiles', list);
    changed();
  };
  async function configure(profile?: Profile) {
    const alias = await vscode.window.showInputBox({
      title: 'SSH Cluster Profile · 1 of 2 · Host name',
      prompt:
        'Enter an existing host alias from your SSH config. Cluster profiles open folders through Remote SSH.',
      value: profile?.alias || '',
      ignoreFocusOut: true,
      validateInput: (a) =>
        !validAlias(a.trim())
          ? 'Use an existing SSH alias without spaces. For HPC3 use HPC3 Cluster Settings.'
          : read().some((p) => p.alias === a.trim() && p.alias !== profile?.alias)
            ? 'This profile already exists.'
            : undefined,
    });
    if (!alias) return;
    const folder = await vscode.window.showInputBox({
      title: 'SSH Cluster Profile · 2 of 2 · Starting folder',
      prompt: 'Enter the full path to your project on ' + alias.trim() + ', such as /home/user/project.',
      value: profile?.folder || '',
      ignoreFocusOut: true,
      validateInput: (f) => (!validFolder(f.trim()) ? 'Use an absolute remote folder path.' : undefined),
    });
    if (!folder) return;
    await save([
      ...read().filter((p) => p.alias !== profile?.alias),
      { alias: alias.trim(), folder: folder.trim() },
    ]);
  }
  async function open(alias: string) {
    if (!(await ensureSSH())) return;
    const p = read().find((item) => item.alias === alias);
    if (!p || !validAlias(p.alias) || !validFolder(p.folder)) throw Error('Check the SSH profile settings.');
    await run(
      'vscode.openFolder',
      vscode.Uri.from({ scheme: 'vscode-remote', authority: 'ssh-remote+' + p.alias, path: p.folder }),
      { forceNewWindow: true },
    );
  }
  async function manage() {
    const list = read();
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: '$(add) Add SSH cluster profile…',
          description: 'Save a host and starting folder',
          action: 'add',
        },
        {
          label: '$(remote) Browse SSH hosts…',
          description: 'Connect without a saved profile',
          action: 'browse',
        },
        ...list.map((p) => ({
          label: p.alias,
          description: p.folder,
          detail: 'Open, edit or remove this profile',
          action: 'edit',
          profile: p,
        })),
      ],
      {
        title: 'SSH Cluster Profiles',
        placeHolder: 'Use Remote SSH for other clusters. Managed Slurm jobs are available on HPC3.',
      },
    );
    if (!choice) return;
    if (choice.action === 'browse') {
      if (!(await ensureSSH())) return;
      return run(microsoftSSH() ? 'opensshremotes.openEmptyWindow' : 'openremotessh.openEmptyWindow');
    }
    if ('profile' in choice) {
      const p = choice.profile as Profile;
      const action = await vscode.window.showQuickPick(['Open', 'Edit', 'Remove profile'], {
        title: p.alias + ' · ' + p.folder,
      });
      if (action === 'Open') return open(p.alias);
      if (action === 'Edit') return configure(p);
      if (action === 'Remove profile') {
        const answer = await vscode.window.showWarningMessage(
          'Remove the saved shortcut for ' +
            p.alias +
            '? Your SSH configuration and files will stay in place.',
          { modal: true },
          'Remove profile',
        );
        if (answer === 'Remove profile') return save(read().filter((item) => item.alias !== p.alias));
      }
      return;
    }
    return configure();
  }
  return { read, manage, open, add: () => configure() };
}
