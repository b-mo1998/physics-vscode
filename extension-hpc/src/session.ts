export type Job = {
  id: string;
  name: string;
  state: string;
  node: string;
  remaining: string;
  command: string;
  cpus?: string;
  elapsed?: string;
  limit?: string;
  partition?: string;
  reason?: string;
  gres?: string;
  ended?: string;
  exit?: string;
  account?: string;
  memory?: string;
  workdir?: string;
};
export const validId = (s: string) => /^\d+(?:_\d+)?$/.test(s);
export const validUser = (s: string) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(s);
export const validLogin = (s: string) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(s);
export const validAlias = (s: string) =>
  /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(s) && !/^(?:physics-hpc3(?:-home|-login)?|uci-vscode)$/i.test(s);
export const validFolder = (s: string) => s.startsWith('/') && !/[\0\r\n]/.test(s);
export const validIdentity = (s: string) => /^(?:~?\/|[A-Za-z]:[\\/])[^"\r\n\0%]+$/.test(s);
function sshPath(s: string) {
  return /^[A-Za-z]:[\\/]/.test(s) ? s.replaceAll('\\', '/') : s;
}
export const validHours = (n: number) => Number.isInteger(n) && n >= 1 && n <= 96;

export function parseJobs(text: string, extended = false): Job[] {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      const [id, name, state, node, remaining, ...rest] = line.split('|');
      const [cpus, elapsed, limit, partition, reason, gres, ...cmd] = rest;
      if (!validId(id) || !state || !remaining || (extended && !cmd.length)) return [];
      return [
        {
          id,
          name,
          state,
          node,
          remaining,
          ...(extended ? { cpus, elapsed, limit, partition, reason, gres } : {}),
          command: (extended ? cmd : rest).join('|'),
        },
      ];
    });
}

// Only full allocation records. Ignore .batch and .extern steps, login banners and partial rows.
export function parseHistory(text: string): Job[] {
  const jobs: Job[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [
      id,
      name,
      state,
      node,
      cpus,
      elapsed,
      limit,
      partition,
      ended,
      exit,
      account,
      memory,
      resources,
      ...folder
    ] = line.split('|');
    if (!validId(id) || !state || !folder.length || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(ended)) continue;
    if (/^(PENDING|RUNNING|SUSPENDED|CONFIGURING|COMPLETING|RESIZING|STAGE_OUT)$/.test(state)) continue;
    const gres = resources
      .split(',')
      .filter((r) => r.startsWith('gres/'))
      .join(', ');
    jobs.push({
      id,
      name,
      state,
      node,
      cpus,
      elapsed,
      limit,
      partition,
      ended,
      exit,
      account,
      memory,
      gres,
      workdir: folder.join('|'),
      command: '',
      remaining: '',
    });
  }
  return jobs.sort((a, b) => b.ended!.localeCompare(a.ended!)).slice(0, 20);
}

export function remainingMs(duration: string) {
  const match = duration.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return;
  return (+(match[1] || 0) * 86400 + +(match[2] || 0) * 3600 + +match[3] * 60 + +match[4]) * 1000;
}

export function formatTime(ms: number) {
  const m = Math.ceil(Math.max(0, ms) / 60000);
  return m > 0 ? (m >= 60 ? Math.floor(m / 60) + 'h ' : '') + (m % 60) + 'm' : 'Expiring';
}

export function parseConnection(text: string) {
  const node = text.match(/^\s*HostName\s+(\S+)\s*$/m)?.[1];
  const port = Number(text.match(/^\s*Port\s+(\d+)\s*$/m)?.[1]);
  if (!node || !/^hpc3-[A-Za-z0-9.-]+$/.test(node) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error('The allocation did not provide a valid compute-node address and port.');
  return { node, port };
}

export function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function sshConfig(p: {
  login: string;
  user: string;
  identity: string;
  node: string;
  port: number;
  jobId: string;
  knownHosts: string;
  configPath: string;
  include?: string;
}) {
  if (
    !validLogin(p.login) ||
    !validUser(p.user) ||
    !/^hpc3-[A-Za-z0-9.-]+$/.test(p.node) ||
    !/^\d+$/.test(p.jobId) ||
    !Number.isInteger(p.port) ||
    p.port < 1 ||
    p.port > 65535
  )
    throw Error('Invalid SSH session fields.');
  const include = p.include || '~/.ssh/config';
  if (
    include === p.configPath ||
    [p.identity, p.knownHosts, p.configPath, include].some((v) => !validIdentity(v))
  )
    throw Error('Invalid SSH file path.');
  const [loginUser, loginHost] = p.login.split('@');
  // Win32 OpenSSH expects a double-quoted config argument, even when spaces are present.
  const proxyConfig = /^[A-Za-z]:[\\/]/.test(p.configPath)
    ? '"' + sshPath(p.configPath) + '"'
    : shellQuote(p.configPath);
  return `Host physics-hpc3-login
    HostName ${loginHost}
    Port 22
    User ${loginUser}
    IdentityFile "${sshPath(p.identity)}"
    IdentitiesOnly yes
    BatchMode yes
    StrictHostKeyChecking yes
Host physics-hpc3 physics-hpc3-home
    HostName ${p.node}
    Port ${p.port}
    User ${p.user}
    ProxyCommand ssh -F ${proxyConfig} -W %h:%p physics-hpc3-login
    IdentityFile "${sshPath(p.identity)}"
    IdentitiesOnly yes
    HostKeyAlias physics-hpc3-job-${p.jobId}
    UserKnownHostsFile "${sshPath(p.knownHosts)}"
    StrictHostKeyChecking accept-new
    ServerAliveInterval 30
    ServerAliveCountMax 3

Host *
    Include "${sshPath(include)}"
`;
}

/** Keep transitions separate from jobs actually running or waiting for a node. */
export function jobGroup(state: string) {
  if (state === 'RUNNING') return 'active';
  if (state === 'PENDING') return 'pending';
  return 'other';
}

export function jobStatus(state: string) {
  const labels: Record<string, string> = {
    RUNNING: 'Running',
    PENDING: 'Waiting to start',
    COMPLETING: 'Finishing',
    CONFIGURING: 'Starting',
    SUSPENDED: 'Suspended',
    COMPLETED: 'Completed',
    FAILED: 'Failed',
    TIMEOUT: 'Time limit reached',
    NODE_FAIL: 'Node failure',
    OUT_OF_MEMORY: 'Out of memory',
    PREEMPTED: 'Preempted',
  };
  return labels[state] || (state.startsWith('CANCELLED') ? 'Cancelled' : state);
}

export function jobTime(value?: string) {
  if (!value || value === 'N/A' || value === '(null)') return '—';
  if (value === 'UNLIMITED') return 'Unlimited';
  const ms = remainingMs(value);
  if (ms === undefined) return value;
  const minutes = Math.floor(ms / 60000);
  const parts = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60, (ms / 1000) % 60];
  return (
    parts
      .map((n, i) => (n ? n + ['d', 'h', 'm', 's'][i] : ''))
      .filter(Boolean)
      .join(' ') || '0s'
  );
}

export function jobReason(value?: string) {
  if (!value || value === 'None' || value === '(null)') return 'Slurm has not reported a reason yet.';
  const reasons: Record<string, string> = {
    Resources: 'Waiting for the requested resources',
    Priority: 'Higher-priority jobs are ahead in the queue',
    Dependency: 'Waiting for another job to finish',
    DependencyNeverSatisfied: 'A required job did not meet its dependency condition',
    JobHeldUser: 'Held by the user',
    JobHeldAdmin: 'Held by an administrator',
    PartitionTimeLimit: 'The requested time exceeds the partition limit',
    BeginTime: 'Waiting for the requested start time',
    QOSMaxJobsPerUserLimit: 'The limit on simultaneous jobs has been reached',
  };
  return reasons[value.replace(/^\(|\)$/g, '')] || value;
}
