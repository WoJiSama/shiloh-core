import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStandaloneWorkDispatcher } from '../../apps/server/bootstrap/standaloneWorkDispatcher.js';
import { CLI_NODE_SQL } from '../../packages/core/contracts/cliNodeSchema.js';
import { SubscriptionCliJobExecutor } from '../../packages/core/control-plane/jobs/subscriptionCliJobExecutor.js';
import { createExecutionStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js';
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js';

let binaryDirectory: string;
let executable: string;
let sha256: string;
const version = 'codex-cli 0.0.0-test.1';
const fixture = resolve('tests/fixtures/r6cli');

before(() => {
  binaryDirectory = realpathSync.native(mkdtempSync(join(tmpdir(), 'shiloh-cli-binary-')));
  executable = join(binaryDirectory, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const source = join(fixture, 'mock.cjs');
  if (process.platform === 'win32') {
    const framework = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
    const compilers = ['Framework64', 'Framework'].map((name) => join(framework, name, 'v4.0.30319/csc.exe'));
    const compiler = compilers.find(existsSync);
    assert.ok(compiler, '.NET Framework C# compiler is required for the Windows process fixture');
    execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + executable, join(fixture, 'CodexMock.cs')]);
  } else {
    writeFileSync(executable, '#!' + process.execPath + '\n' + readFileSync(source, 'utf8'));
    chmodSync(executable, 0o700);
  }
  sha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
});

after(() => {
  if (binaryDirectory) rmSync(binaryDirectory, { recursive: true, force: true });
});

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shiloh-cli-workspace-')));
  const dbPath = join(root, 'ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(CLI_NODE_SQL);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const profile = { profileId: 'native', workspaceId: 'local', root, executable, sha256, version };
  const makeExecutor = (database = db) => new SubscriptionCliJobExecutor({ db: database, now: Date.now, profiles: [profile] });
  const request = {
    taskId: 'task', executionId: randomUUID(), deviceId: 'node',
    workspaceId: profile.workspaceId, profileId: profile.profileId, sessionId: randomUUID(),
    prompt: 'private prompt', modelEgress: true as const, expiresAt: Date.now() + 10_000,
    signal: new AbortController().signal,
  };
  return { db, dbPath, root, profile, executor: makeExecutor(), makeExecutor, request, starts: join(root, 'starts.txt') };
}

async function childPid(starts: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (!existsSync(starts) || !readFileSync(starts, 'utf8').trim()) {
    if (Date.now() >= deadline) assert.fail('mock did not start');
    await delay(25);
  }
  return Number(readFileSync(starts, 'utf8').trim());
}

async function assertExited(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      return;
    }
    await delay(25);
  }
  assert.fail('mock process remains live');
}

test('probes pinned native help, enforces profile/workspace/hash, and rejects missing JSONL capability', async (t) => {
  const { db, root, profile, executor } = setup(t);
  assert.deepEqual(await executor.probe(profile.profileId, profile.workspaceId), {
    supported: true, reason: 'native_resume_json_supported',
  });
  assert.equal((await executor.probe(profile.profileId, 'unknown')).reason, 'profile_or_workspace_not_allowed');
  const mismatched = new SubscriptionCliJobExecutor({
    db, now: Date.now, profiles: [{ ...profile, sha256: '0'.repeat(64) }],
  });
  assert.equal((await mismatched.probe(profile.profileId, profile.workspaceId)).reason, 'local_path_or_hash_mismatch');
  assert.throws(() => new SubscriptionCliJobExecutor({
    db, now: Date.now, profiles: [profile, { ...profile, profileId: 'other', workspaceId: 'other' }],
  }), /invalid_subscription_cli_configuration/);
  writeFileSync(join(root, 'no-json-help'), '');
  assert.equal((await executor.probe(profile.profileId, profile.workspaceId)).reason, 'unsupported_resume_json');
});

test('accepts native completion, durably deduplicates executions, and inspects without writing', async (t) => {
  const { db, executor, starts, request, dbPath, makeExecutor } = setup(t);
  const oldKey = process.env.OPENAI_API_KEY;
  const oldProxy = process.env.HTTPS_PROXY;
  process.env.OPENAI_API_KEY = 'synthetic secret';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
  t.after(() => {
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldKey;
    if (oldProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = oldProxy;
  });
  assert.equal(executor.inspect('absent'), null);
  const completed = await executor.run(request);
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.reason, 'native_turn_completed');
  assert.match(completed.evidenceSha256, /^[0-9a-f]{64}$/);

  db.close();
  assert.doesNotMatch(readFileSync(dbPath).toString('utf8'), /private prompt|private model text|synthetic secret/);
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(makeExecutor(reader).inspect(request.executionId), completed);
  } finally {
    reader.close();
  }
  const writer = new DatabaseSync(dbPath);
  try {
    const reopened = makeExecutor(writer);
    assert.deepEqual(await reopened.run(request), completed);
    assert.equal((await reopened.run({ ...request, prompt: 'changed' })).reason, 'execution_id_conflict');
    assert.equal(readFileSync(starts, 'utf8').trim().split('\n').length, 1);
  } finally {
    writer.close();
  }
});

test('refuses text-only receipts and mismatched native threads, and recognizes native failure', async (t) => {
  const { executor, request } = setup(t);
  for (const prompt of ['fake', 'wrong-thread']) {
    const result = await executor.run({ ...request, executionId: randomUUID(), prompt });
    assert.equal(result.status, 'unknown');
    assert.equal(result.reason, 'native_completion_unverified');
  }
  const failure = await executor.run({ ...request, executionId: randomUUID(), prompt: 'failed' });
  assert.equal(failure.status, 'failed');
  assert.equal(failure.reason, 'native_turn_failed');
});

test('cancellation stops the running process and a concurrent duplicate does not launch', async (t) => {
  const { executor, starts, request } = setup(t);
  const abort = new AbortController();
  const hold = { ...request, prompt: 'hold', signal: abort.signal };
  const running = executor.run(hold);
  try {
    const pid = await childPid(starts);
    assert.equal(executor.inspect(request.executionId), null);
    assert.equal((await executor.run(hold)).reason, 'execution_in_progress');
    abort.abort();
    const stopped = await running;
    assert.equal(stopped.status, 'unknown');
    assert.equal(stopped.reason, 'cancelled');
    await assertExited(pid);
    assert.deepEqual(await executor.run(hold), stopped);
    assert.equal(readFileSync(starts, 'utf8').trim().split('\n').length, 1);
  } finally {
    abort.abort();
    await running;
  }
});

test('deadline stops a live process, and restart reconciles a claimed execution without rerunning it', async (t) => {
  const { db, executor, starts, request, dbPath, makeExecutor } = setup(t);
  const running = executor.run({ ...request, prompt: 'hold', expiresAt: Date.now() + 2_500 });
  const pid = await childPid(starts);
  const stopped = await running;
  assert.equal(stopped.status, 'unknown');
  assert.equal(stopped.reason, 'deadline');
  await assertExited(pid);
  db.prepare("INSERT INTO subscription_cli_execution (execution_id, request_sha256, status, updated_at) VALUES (?, ?, 'running', ?)")
    .run('crashed', 'request-hash', Date.now());
  db.close();
  const restartedDb = new DatabaseSync(dbPath);
  try {
    const restarted = makeExecutor(restartedDb);
    assert.equal(restarted.inspect('crashed'), null);
    restarted.recover();
    assert.equal(restarted.inspect('crashed')?.status, 'unknown');
    assert.equal(restarted.inspect('crashed')?.reason, 'interrupted_by_restart');
    assert.deepEqual(restarted.inspect(request.executionId), stopped);
    assert.equal(readFileSync(starts, 'utf8').trim().split('\n').length, 1);
  } finally {
    restartedDb.close();
  }
});

test('WorkDispatcher discovers and approves a local Codex job and records real subprocess receipts and retry attempts', async (t) => {
  const { db, root, profile, starts, makeExecutor } = setup(t);
  applyUnifiedSqliteMigrations(db);
  const { workspaceId, profileId, ...cli } = profile;
  const key = { workspaceId, profileId, deviceId: 'node', provider: 'codex', sessionId: randomUUID() } as const;
  writeFileSync(join(root, key.sessionId + '.jsonl'), JSON.stringify({ role: 'user', content: 'exported text' }) + '\n');
  const scope = { tenantId: 'tenant', ownerUserId: 'owner' };
  const executions = createExecutionStore(db);
  const dispatcher = createStandaloneWorkDispatcher({
    db, executions, now: Date.now, signal: new AbortController().signal,
    identity: { ...scope, agentId: 'agent', principalId: 'principal', deviceId: key.deviceId },
    allowsText: () => true,
    env: { SHILOH_SESSION_WORKSPACES: JSON.stringify([{ workspaceId, profileId, provider: key.provider, exports: root, cli }]) },
    send: () => assert.fail('a local job must not be sent over the device transport'),
    online: () => true, allowed: () => false,
  });
  const waitFor = async (label: string, predicate: () => boolean) => {
    const expires = Date.now() + 5_000;
    while (!predicate()) {
      if (Date.now() >= expires) assert.fail('timed out waiting for ' + label);
      await delay(20);
    }
  };
  const verifyRun = async (executionId: string, status: 'succeeded' | 'failed', attempt: number) => {
    const lookup = { ...scope, executionId };
    await waitFor(status + ' execution', () => executions.getExecution(lookup)?.status === status);
    const run = executions.getExecution(lookup);
    assert.equal(run?.attempt, attempt);
    const receipts = executions.listReceipts(lookup);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.status, status);
    const native = makeExecutor().inspect(executionId);
    assert.equal(native?.status, status);
    assert.match(native?.evidenceSha256 ?? '', /^[0-9a-f]{64}$/);
    assert.equal(receipts[0]?.evidenceSha256, native?.evidenceSha256);
  };
  try {
    await dispatcher.discover();
    await waitFor('session projection', () => dispatcher.snapshot().sessions.some((session) =>
      session.sessionId === key.sessionId && session.nativeVerified && session.count === 1));
    assert.throws(() => dispatcher.submit({ key, capability: 'cli.resume', prompt: 'private prompt' }));
    dispatcher.changeConsent(key, { content: true, model: true, expiresAt: Date.now() + 60_000 });

    const success = dispatcher.submit({ key, capability: 'cli.resume', prompt: 'private prompt' });
    assert.equal(existsSync(starts), false);
    const completed = dispatcher.approve(success.taskId, success.approvalId);
    assert.throws(() => dispatcher.approve(success.taskId, success.approvalId));
    await verifyRun(completed, 'succeeded', 1);

    const failure = dispatcher.submit({ key, capability: 'cli.resume', prompt: 'failed' });
    const failed = dispatcher.approve(failure.taskId, failure.approvalId);
    await verifyRun(failed, 'failed', 1);
    const retry = dispatcher.retry(failure.taskId);
    assert.notEqual(retry.approvalId, failure.approvalId);
    assert.equal(readFileSync(starts, 'utf8').trim().split('\n').length, 2);
    const retried = dispatcher.approve(failure.taskId, retry.approvalId);
    assert.notEqual(retried, failed);
    await verifyRun(retried, 'failed', 2);
    assert.equal(readFileSync(starts, 'utf8').trim().split('\n').length, 3);
    const projected = dispatcher.snapshot().tasks.find((task) => task.taskId === failure.taskId);
    assert.deepEqual(projected?.runs.map((run) => run.status), ['failed', 'failed']);
    assert.equal(projected?.reason, 'native_turn_failed');
  } finally {
    await dispatcher.close();
  }
});
