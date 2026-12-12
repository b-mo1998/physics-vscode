import * as vscode from 'vscode';
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { homedir } from 'node:os';
import * as readline from 'node:readline';
import { ScientificRuntime, environment, serverArgs } from './runtime';
interface Task {
  id: number;
  method: string;
  params: any;
  owner?: symbol;
  resolve: (value: any) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
}
// The Python adapter is serial. Keep the queue here so a cancelled panel
// cannot terminate a different panel's edit, monitor or history operation.
export class Backend implements vscode.Disposable {
  private child?: ChildProcessWithoutNullStreams;
  private seq = 0;
  private queue: Task[] = [];
  private active?: Task;
  private idle?: NodeJS.Timeout;
  readonly runtime: ScientificRuntime;
  readonly output: vscode.OutputChannel;
  constructor(private context: vscode.ExtensionContext) {
    this.runtime = new ScientificRuntime(context);
    this.output = this.runtime.output;
    context.subscriptions.push(
      this.runtime.onChange(() => this.stop('Runtime changed. Refresh the calculation.')),
    );
  }
  private async start(task: Task) {
    if (this.child) return;
    const launch = await this.runtime.resolve();
    if (task !== this.active) return;
    const child = spawn(launch.file, serverArgs(launch, this.context.extensionPath), {
      stdio: 'pipe',
      windowsHide: true,
      env: environment(launch),
      cwd: homedir(),
    });
    this.child = child;
    const reader = readline.createInterface({ input: child.stdout });
    reader.on('line', (line) => {
      if (child !== this.child) return;
      try {
        const msg = JSON.parse(line);
        if (this.active && msg.id === this.active.id)
          this.finish(this.active, msg.error ? Error(msg.error.message) : undefined, msg.result);
      } catch {
        this.output.appendLine('Ignored malformed backend response.');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => this.output.append(d.toString()));
    const fail = (message: string) => {
      if (this.child !== child) return;
      this.shutdown();
      reader.close();
      if (this.active) this.finish(this.active, Error(message));
    };
    child.on('error', (e) =>
      fail('Cannot start scientific backend. Choose Repair installation. ' + e.message),
    );
    child.stdin.on('error', (e) => fail('Scientific connection interrupted. Refresh to retry. ' + e.message));
    child.on('close', (code) =>
      fail('Scientific backend stopped (' + code + '). Refresh to restart or check Physics diagnostics.'),
    );
  }
  private shutdown() {
    clearTimeout(this.idle);
    const c = this.child;
    this.child = undefined;
    if (c && c.exitCode === null) {
      c.kill();
      const timer = setTimeout(() => {
        if (c.exitCode === null) c.kill('SIGKILL');
      }, 4000);
      timer.unref();
      c.once('close', () => clearTimeout(timer));
    }
  }
  private finish(task: Task, error?: Error, data?: any) {
    if (task !== this.active) return;
    clearTimeout(task.timer);
    this.active = undefined;
    if (error) task.reject(error);
    else task.resolve(data);
    void this.next();
  }
  private async next() {
    if (this.active) return;
    clearTimeout(this.idle);
    const task = (this.active = this.queue.shift());
    if (!task) {
      this.idle = setTimeout(() => this.shutdown(), 300000);
      this.idle.unref();
      return;
    }
    try {
      await this.start(task);
      if (task !== this.active) return;
      const msg = JSON.stringify({ id: task.id, method: task.method, params: task.params }) + '\n';
      if (Buffer.byteLength(msg) > 8 * 1024 ** 2)
        throw Error(
          'The interactive request exceeds 8 MiB. Open the file as text or select a smaller structure.',
        );
      task.timer = setTimeout(() => {
        if (this.active !== task) return;
        this.shutdown();
        this.finish(
          task,
          Error(
            'Reading this calculation took over two minutes. Check workspace access or select a smaller calculation folder and retry.',
          ),
        );
      }, 120000);
      this.child!.stdin.write(msg);
    } catch (e) {
      this.finish(task, e as Error);
    }
  }
  request(method: string, params: any = {}, owner?: symbol): Promise<any> {
    if (!vscode.workspace.isTrusted)
      return Promise.reject(Error('Trust this workspace before running the scientific backend.'));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: ++this.seq, method, params, owner, resolve, reject });
      void this.next();
    });
  }
  cancel(owner: symbol) {
    const error = Error('Scientific operation cancelled.');
    this.queue = this.queue.filter((t) => {
      if (t.owner !== owner) return true;
      t.reject(error);
      return false;
    });
    if (this.active?.owner === owner) {
      this.shutdown();
      this.finish(this.active, error);
    }
  }
  stop(reason = 'Scientific operation cancelled.') {
    this.shutdown();
    const pending = this.queue.splice(0);
    if (this.active) pending.push(this.active);
    this.active = undefined;
    for (const t of pending) {
      clearTimeout(t.timer);
      t.reject(Error(reason));
    }
  }
  dispose() {
    this.stop();
    this.runtime.dispose();
  }
}
