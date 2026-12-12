// Private same-account transport. No listening TCP port, SSH forward or shared filesystem endpoint.
import { randomBytes, createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import { homedir } from 'node:os';
import * as path from 'node:path';

const windows = process.platform === 'win32';
const uid = process.getuid?.() ?? createHash('sha256').update(homedir()).digest('hex').slice(0, 12);
// The macOS TMPDIR can differ between GUI editors, terminals and signed agents.
// On a cluster, /tmp is node-local even when the home directory is shared.
const dir = windows ? path.join(homedir(), '.physics-agent') : path.join('/tmp', 'physics-mcp-' + uid);
const address = (id: string) =>
  windows ? '\\\\.\\pipe\\physics-' + uid + '-' + id : path.join(dir, id + '.sock');
const registry = (id: string) => path.join(dir, id + '.json');
const sessionPattern = /^[0-9a-f]{24}$/;
export const timeoutMs = 175000;
const offline =
  'Open a Physics calculation on this computer or SSH node, then choose Agent tools → Share this calculation.';
const disconnected =
  'Physics sharing ended or the editor closed. Check the result in Physics before retrying a change.';
export const problem = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Call = (name: string, args: any, signal: AbortSignal) => Promise<any>;

async function checkedDir(create = false) {
  if (create)
    await fs.mkdir(dir, { mode: 0o700 }).catch((e) => {
      if (e.code !== 'EEXIST') throw e;
    });
  const s = await fs.lstat(dir);
  if (!s.isDirectory() || (!windows && (s.uid !== uid || (s.mode & 0o077) !== 0)))
    throw Error('The Physics session directory must be private to your user account.');
}
async function secret(id: string) {
  if (!sessionPattern.test(id)) throw Error('Invalid Physics session.');
  const s = await fs.lstat(registry(id));
  if (
    !s.isFile() ||
    s.size !== 64 ||
    s.nlink !== 1 ||
    (!windows && (s.uid !== uid || (s.mode & 0o077) !== 0))
  )
    throw Error('Invalid session record.');
  const token = await fs.readFile(registry(id), 'utf8');
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid session record.');
  return token;
}

// Read one bounded newline-delimited message, without converting partial UTF-8 code points.
function frame(s: net.Socket, limit: number, done: (msg: any) => void) {
  let total = 0;
  const chunks: Buffer[] = [];
  const receive = (chunk: Buffer) => {
    const end = chunk.indexOf(10);
    total += end < 0 ? chunk.length : end;
    if (total > limit) {
      s.destroy(Error('Physics message too large.'));
      return;
    }
    chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
    if (end < 0) return;
    s.off('data', receive);
    let value;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      s.destroy(Error('Invalid Physics message.'));
      return;
    }
    done(value);
  };
  s.on('data', receive);
}

export async function serve(call: Call) {
  await checkedDir(true);
  const id = randomBytes(12).toString('hex'),
    token = randomBytes(32).toString('hex');
  const clients = new Set<net.Socket>();
  let stopped = false;
  const server = net.createServer((s) => {
    if (stopped || clients.size >= 24) {
      s.destroy();
      return;
    }
    clients.add(s);
    const cancel = new AbortController();
    const timer = setTimeout(() => s.destroy(), timeoutMs);
    s.setTimeout(4000, () => s.destroy());
    s.on('error', () => {});
    s.once('end', () => cancel.abort());
    s.once('close', () => {
      clearTimeout(timer);
      clients.delete(s);
      cancel.abort();
    });
    const send = (msg: any) => {
      if (s.destroyed || stopped) return;
      const result = JSON.stringify(msg);
      s.end(
        (Buffer.byteLength(result) > 1600000
          ? JSON.stringify({ error: 'Result too large. Select fewer samples.' })
          : result) + '\n',
      );
    };
    frame(s, 512 * 1024, (req) => {
      if (req?.token !== token || typeof req.name !== 'string') {
        s.destroy();
        return;
      }
      s.setTimeout(0);
      if (req.name === 'ping') {
        send({ result: true });
        return;
      }
      Promise.resolve()
        .then(() => call(req.name, req.args, cancel.signal))
        .then((result) => send({ result }))
        .catch((e) => send({ error: problem(e).slice(0, 1200) }));
    });
  });
  const dispose = () => {
    if (stopped) return;
    stopped = true;
    for (const s of clients) s.destroy();
    server.close();
    void fs.unlink(registry(id)).catch(() => {});
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address(id), () => {
      server.off('error', reject);
      server.on('error', dispose);
      resolve();
    });
  });
  try {
    await fs.writeFile(registry(id), token, { flag: 'wx', mode: 0o600 });
  } catch (e) {
    dispose();
    throw e;
  }
  return { id, dispose };
}

export async function request(id: string, name: string, args: unknown, signal?: AbortSignal) {
  await checkedDir();
  const token = await secret(id).catch(() => {
    throw Error(disconnected);
  });
  if (signal?.aborted) throw Error('Cancelled.');
  return new Promise<any>((resolve, reject) => {
    const s = net.createConnection(address(id));
    const abort = () => s.destroy();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, name === 'ping' ? 1200 : timeoutMs);
    s.once('error', () => reject(Error(disconnected)));
    s.once('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(Error(disconnected));
    });
    s.once('connect', () => s.write(JSON.stringify({ name, args, token }) + '\n'));
    frame(s, 1600000, (res) => {
      if (Object.hasOwn(res || {}, 'result')) resolve(res.result);
      else reject(Error(typeof res?.error === 'string' ? res.error : 'Invalid Physics response.'));
      s.destroy();
    });
  });
}

export async function sessions() {
  try {
    await checkedDir();
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const names = await fs.readdir(dir);
  const alive: string[] = [];
  for (const name of names) {
    if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
    const id = name.slice(0, 24);
    if (!windows && !names.includes(id + '.sock')) continue;
    alive.push(id);
  }
  const valid: string[] = [];
  for (let i = 0; i < alive.length; i += 10) {
    await Promise.all(
      alive.slice(i, i + 10).map(async (id) => {
        try {
          await request(id, 'ping', {});
          valid.push(id);
        } catch {}
      }),
    );
  }
  return valid.sort();
}
export async function chooseSession(session?: string) {
  const ids = await sessions();
  if (!ids.length) throw Error(offline);
  if (session && !ids.includes(session))
    throw Error('Session is no longer shared. Call get_current_calculation again.');
  if (!session && ids.length > 1)
    throw Error(
      'Several Physics windows are sharing. Ask the user for the session ID shown in Agent tools, then pass session. Available IDs: ' +
        ids.join(', '),
    );
  return session || ids[0];
}
