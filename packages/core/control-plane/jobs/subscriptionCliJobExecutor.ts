import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { DatabaseSync } from 'node:sqlite';

export { CLI_NODE_SQL } from '../../contracts/cliNodeSchema.js';

/**
 * Locally provisioned mapping to the host account's native ChatGPT session store.
 * The deployment owns workspace trust and OS filesystem/network isolation.
 * Enroll the exact full --version output and binary SHA-256 after vetting the release.
 */
export interface CliProfile {
  workspaceId: string;
  profileId: string;
  root: string;
  executable: string;
  sha256: string;
  version: string;
}

interface CliRun {
  taskId: string;
  executionId: string;
  deviceId: string;
  workspaceId: string;
  profileId: string;
  sessionId: string;
  prompt: string;
  expiresAt: number;
  modelEgress: true;
  signal: AbortSignal;
}

interface CliOutcome {
  status: 'succeeded' | 'failed' | 'unknown';
  evidenceSha256: string;
  reason: string;
  errorText?:string;
}

interface CliProbe {
  supported: boolean;
  reason: string;
}

interface ProcessResult {
  code: number | null;
  reason: string;
  digest: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/i;
const MAX_TIMER_MS = 2_147_483_647;
const CODEX_CONFIG = [
  '--no-daemon',
  '--ask-for-approval', 'never',
  '-c', 'model_provider="openai"',
  '-c', 'forced_login_method="chatgpt"',
  '-c', 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
  '-c', 'features.shell_tool=false',
  '-c', 'features.apps=false',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
  '-c', 'features.hooks=false',
  '-c', 'sandbox_workspace_write.network_access=false',
];
function resumeArgs(root: string): string[] {
  return [
    ...CODEX_CONFIG, 'exec', '--sandbox', 'read-only', '--cd', root, 'resume',
    '--ignore-user-config', '--ignore-rules', '--web-search', 'disabled', '--json',
  ];
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function outcome(status: CliOutcome['status'], reason: string, evidenceSha256 = digest(reason)): CliOutcome {
  return { status, reason, evidenceSha256 };
}

function childEnvironment(): NodeJS.ProcessEnv {
  const home = homedir();
  const env: NodeJS.ProcessEnv = { HOME: home, CODEX_HOME: join(home, '.codex') };
  for (const name of ['USERPROFILE', 'SystemRoot', 'WINDIR', 'SystemDrive', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function stopProcess(pid: number, stopDirect: () => void): void {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\Windows';
    const killer = spawn(join(systemRoot, 'System32', 'taskkill.exe'), ['/pid', String(pid), '/t', '/f'], {
      stdio: 'ignore', shell: false, windowsHide: true,
    });
    killer.on('error', stopDirect);
    killer.on('exit', (code) => {
      if (code !== 0) stopDirect();
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    stopDirect();
  }
}

function startProcess(
  profile: CliProfile, args: readonly string[], input: string, signal: AbortSignal,
  expiresAt: number, now: () => number, outputLimit: number, onOutput: (chunk: Buffer) => void,
): Promise<ProcessResult> {
  return new Promise((resolveResult) => {
    const hash = createHash('sha256');
    if (signal.aborted || now() >= expiresAt) {
      resolveResult({ code: null, reason: signal.aborted ? 'cancelled' : 'deadline', digest: hash.digest('hex') });
      return;
    }
    const child = spawn(profile.executable, args, {
      cwd: profile.root, env: childEnvironment(), shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'],
    });
    let reason = '';
    let consumed = 0;
    let finished = false;
    let timer: NodeJS.Timeout | undefined;
    let cleanup: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(cleanup);
      signal.removeEventListener('abort', abort);
      if (!reason && now() >= expiresAt) reason = 'deadline';
      resolveResult({ code, reason, digest: hash.digest('hex') });
    };
    const interrupt = (cause: string) => {
      if (reason || finished) return;
      reason = cause;
      const stopDirect = () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      };
      if (child.pid !== undefined) stopProcess(child.pid, stopDirect);
      child.stdin.destroy();
      child.stdout.destroy();
      cleanup = setTimeout(() => {
        stopDirect();
        finish(null);
      }, 2_000);
    };
    const abort = () => interrupt('cancelled');
    const checkDeadline = () => {
      const remaining = expiresAt - now();
      if (remaining <= 0) interrupt('deadline');
      else timer = setTimeout(checkDeadline, Math.min(remaining, MAX_TIMER_MS));
    };
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => { reason ||= 'launch_failed'; });
    child.on('close', finish);
    child.stdin.on('error', () => interrupt('stdin_failed'));
    child.stdout.on('data', (chunk: Buffer) => {
      if (finished || reason) return;
      consumed += chunk.length;
      if (consumed > outputLimit) {
        interrupt('output_limit');
        return;
      }
      hash.update(chunk);
      onOutput(chunk);
    });
    child.stdin.end(input);
    checkDeadline();
  });
}

class NativeEvents {
  readonly decoder = new StringDecoder('utf8');
  pending = '';
  thread = false;
  turn = false;
  terminal = '';
  errorText:string|undefined;
  invalid = false;

  constructor(private readonly sessionId: string) {}

  write(chunk: Buffer): void {
    if (this.invalid) return;
    const lines = (this.pending + this.decoder.write(chunk)).split('\n');
    this.pending = lines.pop() ?? '';
    if (this.pending.length > 2 * 1024 * 1024) {
      this.invalid = true;
      this.pending = '';
      return;
    }
    for (const line of lines) this.parse(line);
  }

  end(): void {
    this.parse(this.pending + this.decoder.end());
  }

  private parse(line: string): void {
    if (!line.trim() || this.invalid) return;
    try {
      const event = JSON.parse(line) as Record<string, unknown> | null;
      if (this.terminal || typeof event?.type !== 'string' || line.includes('\uFFFD')) {
        this.invalid = true;
        return;
      }
      switch (event.type) {
        case 'thread.started':
          if (this.thread || this.turn || event.thread_id !== this.sessionId) this.invalid = true;
          this.thread = true;
          break;
        case 'turn.started':
          if (!this.thread || this.turn || this.terminal) this.invalid = true;
          this.turn = true;
          break;
        case 'turn.completed':
        case 'turn.failed':
          if (!this.turn || this.terminal) this.invalid = true;
          this.terminal = event.type;
          if (event.type==='turn.failed' && event.error && typeof event.error==='object' &&
              'message' in event.error && typeof event.error.message==='string' &&
              event.error.message.length<=2048 && event.error.message.trim()) this.errorText=event.error.message;
          break;
        case 'error':
          this.invalid = true;
          break;
      }
    } catch {
      this.invalid = true;
    }
  }
}

export class SubscriptionCliJobExecutor {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly profiles: readonly CliProfile[];

  constructor(options: { db: DatabaseSync; now: () => number; profiles: readonly CliProfile[] }) {
    this.db = options.db;
    this.now = options.now;
    this.profiles = options.profiles.map((profile) => ({ ...profile }));
    const nativeProfiles = new Set(this.profiles.map((profile) => profile.profileId));
    const workspaces = new Set(this.profiles.map((profile) => profile.workspaceId));
    if (nativeProfiles.size > 1 || workspaces.size !== this.profiles.length
      || this.profiles.some((profile) => !profile.profileId || !profile.workspaceId
        || !isAbsolute(profile.root) || !isAbsolute(profile.executable)
        || !SHA256.test(profile.sha256) || !/^codex-cli \S+$/.test(profile.version))) {
      throw new Error('invalid_subscription_cli_configuration');
    }
  }

  async probe(profileId: string, workspaceId: string): Promise<CliProbe> {
    return this.probeProfile(this.findProfile(profileId, workspaceId), new AbortController().signal, this.now() + 10_000);
  }

  async run(request: CliRun): Promise<CliOutcome> {
    if (!request.executionId || !request.taskId || !request.deviceId || !UUID.test(request.sessionId)
      || typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.includes('\0')
      || Buffer.byteLength(request.prompt) > 256 * 1024 || !Number.isSafeInteger(request.expiresAt)
      || request.modelEgress !== true) {
      return outcome('failed', 'invalid_request');
    }
    const fingerprint = digest(JSON.stringify([
      request.taskId, request.deviceId, request.workspaceId, request.profileId,
      request.sessionId, request.prompt, request.expiresAt,
    ]));
    const inserted = this.db.prepare(`
      INSERT INTO subscription_cli_execution (execution_id, request_sha256, status, updated_at)
      VALUES (?, ?, 'running', ?) ON CONFLICT (execution_id) DO NOTHING
    `).run(request.executionId, fingerprint, this.now());
    if (!inserted.changes) {
      const previous = this.db.prepare('SELECT request_sha256 FROM subscription_cli_execution WHERE execution_id = ?')
        .get(request.executionId);
      if (previous?.request_sha256 !== fingerprint) return outcome('failed', 'execution_id_conflict');
      return this.inspect(request.executionId) ?? outcome('unknown', 'execution_in_progress');
    }

    let result: CliOutcome;
    try {
      result = await this.execute(request);
    } catch {
      result = outcome('unknown', 'executor_error');
    }
    const settled = this.db.prepare(`
      UPDATE subscription_cli_execution SET status = ?, evidence_sha256 = ?, reason = ?, updated_at = ?
      WHERE execution_id = ? AND status = 'running'
    `).run(result.status, result.evidenceSha256, result.reason, this.now(), request.executionId);
    return settled.changes ? result : this.inspect(request.executionId) ?? outcome('unknown', 'execution_state_unavailable');
  }

  // Invoke once at startup before accepting new work.
  recover(): void {
    const recovered = outcome('unknown', 'interrupted_by_restart');
    this.db.prepare(`
      UPDATE subscription_cli_execution SET status = ?, evidence_sha256 = ?, reason = ?, updated_at = ?
      WHERE status = 'running'
    `).run(recovered.status, recovered.evidenceSha256, recovered.reason, this.now());
  }

  inspect(executionId: string): CliOutcome | null {
    const row = this.db.prepare(`
      SELECT status, evidence_sha256, reason FROM subscription_cli_execution
      WHERE execution_id = ? AND status <> 'running'
    `).get(executionId);
    return row ? {
      status: row.status as CliOutcome['status'],
      evidenceSha256: String(row.evidence_sha256),
      reason: String(row.reason),
    } : null;
  }

  private findProfile(profileId: string, workspaceId: string): CliProfile | undefined {
    return this.profiles.find((profile) => profile.profileId === profileId && profile.workspaceId === workspaceId);
  }

  private async probeProfile(profile: CliProfile | undefined, signal: AbortSignal, expiresAt: number): Promise<CliProbe> {
    if (!profile) return { supported: false, reason: 'profile_or_workspace_not_allowed' };
    if (signal.aborted || this.now() >= expiresAt) {
      return { supported: false, reason: signal.aborted ? 'cancelled' : 'deadline' };
    }
    if (!(await this.verifyPaths(profile, signal))) return { supported: false, reason: 'local_path_or_hash_mismatch' };
    const read = async (args: string[]) => {
      const chunks: Buffer[] = [];
      const child = await startProcess(profile, args, '', signal, expiresAt, this.now, 128 * 1024,
        (chunk) => chunks.push(chunk));
      return { child, text: Buffer.concat(chunks).toString('utf8').trim() };
    };
    const version = await read(['--version']);
    if (version.child.code !== 0 || version.text !== profile.version) {
      return { supported: false, reason: version.child.reason || 'unsupported_version' };
    }
    const exec = await read(['exec', '--help']);
    const resume = await read([...resumeArgs(profile.root), '--help']);
    if (exec.child.code !== 0 || resume.child.code !== 0
      || !/--sandbox\b/.test(exec.text) || !/\bread-only\b/.test(exec.text)
      || !/--ignore-user-config\b/.test(resume.text) || !/--ignore-rules\b/.test(resume.text)
      || !/--web-search\b/.test(resume.text) || !/\bdisabled\b/.test(resume.text)
      || !/--json\b/.test(resume.text) || !/\bSESSION_ID\b/.test(resume.text)
      || !/\bPROMPT\b/.test(resume.text)) {
      return { supported: false, reason: exec.child.reason || resume.child.reason || 'unsupported_resume_json' };
    }
    return { supported: true, reason: 'native_resume_json_supported' };
  }

  private async verifyPaths(profile: CliProfile, signal: AbortSignal): Promise<boolean> {
    try {
      if (!samePath(realpathSync.native(profile.root), resolve(profile.root)) || !statSync(profile.root).isDirectory()
        || !samePath(realpathSync.native(profile.executable), resolve(profile.executable))
        || !statSync(profile.executable).isFile()
        || basename(profile.executable).toLowerCase() !== (process.platform === 'win32' ? 'codex.exe' : 'codex')) {
        return false;
      }
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(profile.executable, { signal })) hash.update(chunk);
      return hash.digest('hex') === profile.sha256.toLowerCase();
    } catch {
      return false;
    }
  }

  private async execute(request: CliRun): Promise<CliOutcome> {
    const profile = this.findProfile(request.profileId, request.workspaceId);
    const probe = await this.probeProfile(profile, request.signal, Math.min(request.expiresAt, this.now() + 10_000));
    if (!probe.supported || !profile) return outcome('failed', probe.reason);
    if (!(await this.verifyPaths(profile, request.signal))) return outcome('failed', 'local_path_or_hash_mismatch');
    if (request.signal.aborted || this.now() >= request.expiresAt) {
      return outcome('failed', request.signal.aborted ? 'cancelled' : 'deadline');
    }

    const events = new NativeEvents(request.sessionId);
    const child = await startProcess(profile, [
      ...resumeArgs(profile.root), request.sessionId, '-',
    ], request.prompt, request.signal, request.expiresAt, this.now, 16 * 1024 * 1024, (chunk) => events.write(chunk));
    events.end();
    if (child.reason === 'launch_failed') return outcome('failed', child.reason, child.digest);
    if (child.reason) return outcome('unknown', child.reason, child.digest);
    if (!events.invalid && child.code === 0 && events.terminal === 'turn.completed') {
      return outcome('succeeded', 'native_turn_completed', child.digest);
    }
    if (!events.invalid && events.terminal === 'turn.failed') {
      const failed=outcome('failed','native_turn_failed',child.digest)
      return events.errorText ? {...failed,errorText:events.errorText} : failed
    }
    return outcome('unknown', 'native_completion_unverified', child.digest);
  }
}
