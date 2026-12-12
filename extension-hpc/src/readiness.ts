import { shellQuote } from './session';
/** Separate process: a blocked shared-filesystem syscall must not freeze the editor. */
export function folderProbe(folder: string) {
  if (!folder.startsWith('/') || /[\0\r\n]/.test(folder))
    throw Error('Remote folder must be an absolute path.');
  const child = `import os,sys\np=sys.argv[1]\nwith os.scandir(p) as items:\n next(items,None)\ntry: os.stat(os.path.join(p,'.vscode'))\nexcept FileNotFoundError: pass`;
  const parent = `import subprocess,sys\np=subprocess.Popen(['python3','-c',${JSON.stringify(child)},${JSON.stringify(folder)}],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)\ntry: sys.exit(p.wait(timeout=6))\nexcept subprocess.TimeoutExpired:\n p.kill()\n sys.exit(124)`;
  return 'python3 -c ' + shellQuote(parent);
}
export async function chooseReachableFolder(
  preferred: string,
  home: string,
  probe: (folder: string) => Promise<void>,
) {
  try {
    await probe(preferred);
    return { folder: preferred, fallback: false };
  } catch {
    if (preferred === home)
      throw Error('HPC3 is reachable, but your home folder did not respond. No workspace was opened.');
    await probe(home).catch(() => {
      throw Error(
        'HPC3 is reachable, but neither the project nor home folder responded. No workspace was opened.',
      );
    });
    return { folder: home, fallback: true };
  }
}

export async function bounded<T>(check: Thenable<T>, timeout: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(message)), timeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function explain(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/Permission denied \(publickey|Too many authentication failures/i.test(message))
    return 'SSH authentication failed. Check your username, identity file and unlocked key, then reconnect.';
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(message))
    return 'SSH could not verify the host key. Verify the hostname and fingerprint with your cluster administrator.';
  if (/Could not resolve hostname|No route to host|Network is unreachable/i.test(message))
    return 'Cannot reach the login host. Check your network, VPN and HPC3 login address.';
  if (/Connection refused|Connection reset by peer|Connection closed by/i.test(message))
    return 'SSH closed the connection. Refresh the allocation status and reconnect.';
  if (/timed out|ETIMEDOUT/i.test(message) || (error as { killed?: boolean })?.killed)
    return 'The cluster did not respond in time. Check your VPN and retry the connection.';
  if (/Command failed:/.test(message)) {
    // Avoid echoing raw invocations and generated scripts in notifications.
    const line = message
      .split('\n')
      .slice(1)
      .find((s) => /error|failed|denied|not found/i.test(s));
    return (
      line?.slice(0, 240) || 'The remote command did not finish. Check your SSH settings and development job.'
    );
  }
  return message;
}
