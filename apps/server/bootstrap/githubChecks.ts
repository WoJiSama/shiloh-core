import {
  validateGateTarget,
  type GateEvidence,
  type GateCheckEvidence,
  type GateRunEvidence,
  type GateTarget,
} from "../../../packages/core/control-plane/automation/verificationGate.js";

const origin = "https://api.github.com";
const actionsAppId = 15368;
const maxResponseBytes = 2 * 1024 * 1024;
const pageSize = 50;
const maxPages = 4;
const timeoutMs = 10_000;

type JsonRecord = Record<string, unknown>;
type CheckState = Pick<GateRunEvidence, "status" | "conclusion">;
type Run = GateRunEvidence & { suiteId: string };
type Job = CheckState & { checkId: string; name: string; steps: unknown };

export interface GitHubFailureSummary {
  runId: string;
  attempt: number;
  jobs: readonly {
    name: string;
    conclusion: string;
    steps: readonly { name: string; conclusion: string }[];
    logExcerpt?: string;
  }[];
}

function expect(condition: unknown): asserts condition {
  if (!condition) throw new Error("GitHub verification evidence unavailable");
}

function record(value: unknown): JsonRecord {
  expect(value && typeof value === "object" && !Array.isArray(value));
  return value as JsonRecord;
}

function positiveInteger(value: unknown): number {
  expect(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}

function identifier(value: unknown): string {
  return String(positiveInteger(value));
}

function name(value: unknown): string {
  expect(typeof value === "string" && value.length > 0 && value.length <= 1024);
  return value;
}

function state(value: JsonRecord): CheckState {
  const { status, conclusion } = value;
  expect(typeof status === "string" && [
    "completed", "in_progress", "pending", "queued", "requested", "waiting",
  ].includes(status));
  if (status === "completed") {
    expect(typeof conclusion === "string" && [
      "action_required", "cancelled", "failure", "neutral", "skipped", "stale", "success",
      "timed_out", "startup_failure",
    ].includes(conclusion));
  } else {
    expect(conclusion === null);
  }
  return { status, conclusion };
}

function checkStateMatches(left: CheckState, right: CheckState): boolean {
  return left.status === right.status && left.conclusion === right.conclusion;
}

async function boundedJson(response: Response): Promise<JsonRecord> {
  expect(response.body);
  const reader = response.body.getReader();
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      expect(size <= maxResponseBytes);
      body += decoder.decode(value, { stream: true });
    }
    return record(JSON.parse(body + decoder.decode()));
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createGitHubChecks(options: { token?: string; fetch?: typeof fetch } = {}) {
  const request = options.fetch ?? globalThis.fetch;
  const token = options.token;

  async function open(target: GateTarget, fullName: string, callerSignal: AbortSignal) {
    expect(token && /^(ghs_|github_pat_)[a-zA-Z0-9_]+$/.test(token) && token.length <= 512 && token === token.trim());
    expect(validateGateTarget(target));
    expect(fullName === fullName.trim() && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(fullName));
    const repositoryName = fullName.split("/")[1];
    expect(repositoryName !== "." && repositoryName !== "..");
    const [, , workflowId, workflowPath] = target.trustedWorkflowIdentity.split(":");
    expect(workflowId && workflowPath);
    const repo = "/repos/" + fullName;
    const branch = target.targetRef.slice("refs/heads/".length);
    const ref = "/git/ref/heads/" + branch.split("/").map(encodeURIComponent).join("/");
    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]);

    async function get(path: string, query?: URLSearchParams) {
      signal.throwIfAborted();
      const url = new URL(origin + repo + path);
      if (query) url.search = query.toString();
      const response = await request(url, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        signal,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer " + token,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      try {
        expect(response.status === 200 && !response.redirected && (!response.url || response.url === url.href));
        expect(/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""));
        const length = response.headers.get("content-length");
        expect(length === null || (/^\d+$/.test(length) && Number(length) <= maxResponseBytes));
        const json = await boundedJson(response);
        signal.throwIfAborted();
        return json;
      } catch (error) {
        void response.body?.cancel().catch(() => undefined);
        throw error;
      }
    }

    async function list(path: string, field: string, filters: Record<string, string> = {}) {
      const entries: JsonRecord[] = [];
      let total = 0;
      for (let page = 1; page <= maxPages; page++) {
        const response = await get(path, new URLSearchParams({
          ...filters, per_page: String(pageSize), page: String(page),
        }));
        const count = response.total_count;
        expect(typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= maxPages * pageSize);
        if (page === 1) total = count;
        expect(total === count);
        const items = response[field];
        expect(Array.isArray(items) && items.length === Math.min(pageSize, total - entries.length));
        entries.push(...items.map(record));
        if (entries.length === total) return entries;
      }
      throw new Error("GitHub verification pagination exceeded limit");
    }

    async function readHead() {
      const response = await get(ref);
      const object = record(response.object);
      expect(response.ref === target.targetRef && object.type === "commit");
      const sha = object.sha;
      expect(typeof sha === "string" && sha.length === 40 && /^[a-f0-9]{40}$/.test(sha) && sha !== "0".repeat(40));
      return sha;
    }

    function confirmRepository(value: unknown) {
      const repo = record(value);
      expect(identifier(repo.id) === target.repositoryId && name(repo.full_name).toLowerCase() === fullName.toLowerCase());
      return name(repo.full_name);
    }

    async function confirmWorkflow() {
      const workflow = await get("/actions/workflows/" + workflowId);
      expect(identifier(workflow.id) === workflowId && workflow.path === workflowPath && workflow.state === "active");
    }

    async function latest() {
      const rows = await list("/actions/workflows/" + workflowId + "/runs", "workflow_runs", {
        branch, head_sha: target.expectedCommitSha,
      });
      let run: Run | undefined;
      const ids = new Set<string>();
      const numbers = new Set<number>();
      for (const row of rows) {
        confirmRepository(row.repository);
        confirmRepository(row.head_repository);
        expect(identifier(row.workflow_id) === workflowId && row.path === workflowPath);
        expect(row.head_branch === branch && row.head_sha === target.expectedCommitSha);
        const runId = identifier(row.id);
        const runNumber = positiveInteger(row.run_number);
        expect(!ids.has(runId) && !numbers.has(runNumber));
        ids.add(runId);
        numbers.add(runNumber);
        const candidate = {
          ...state(row),
          repositoryId: target.repositoryId,
          targetRef: target.targetRef,
          headSha: target.expectedCommitSha,
          workflowIdentity: target.trustedWorkflowIdentity,
          runId,
          runNumber,
          attempt: positiveInteger(row.run_attempt),
          suiteId: identifier(row.check_suite_id),
        };
        if (!run || runNumber > run.runNumber) run = candidate;
      }
      return run;
    }

    const canonicalName = confirmRepository(await get(""));
    const prefix = origin + "/repos/" + canonicalName + "/check-runs/";
    async function jobs(run: Run) {
      const rows = await list("/actions/runs/" + run.runId + "/attempts/" + run.attempt + "/jobs", "jobs");
      const ids = new Set<string>();
      return rows.map((row): Job => {
        expect(identifier(row.run_id) === run.runId && positiveInteger(row.run_attempt) === run.attempt);
        expect(row.head_sha === run.headSha);
        const url = name(row.check_run_url);
        expect(url.startsWith(prefix));
        const checkId = url.slice(prefix.length);
        expect(/^[1-9]\d{0,15}$/.test(checkId) && Number.isSafeInteger(Number(checkId)) && !ids.has(checkId));
        ids.add(checkId);
        return { ...state(row), checkId, name: name(row.name), steps: row.steps };
      });
    }

    async function officialCheck(run: Run, job: Job, capture?: (text: string) => void): Promise<GateCheckEvidence> {
      const check = await get("/check-runs/" + job.checkId);
      const app = record(check.app);
      expect(app.id === actionsAppId && app.slug === "github-actions");
      expect(identifier(check.id) === job.checkId && identifier(record(check.check_suite).id) === run.suiteId);
      expect(check.head_sha === run.headSha && check.name === job.name && checkStateMatches(state(check), job));
      // Only use inline output from the verified check. Never request log URLs or archives.
      if (capture && check.output && typeof check.output === "object" && !Array.isArray(check.output)) {
        const output = record(check.output);
        const text = [output.summary, output.text].filter((part): part is string => typeof part === "string").join("\n");
        if (text) capture(text.length <= 8192 ? text : "[OUTPUT EXCEEDS LIMIT]");
      }
      const { suiteId: _suiteId, runNumber: _runNumber, ...evidence } = run;
      return { ...evidence, checkId: job.checkId, name: job.name, status: job.status, conclusion: job.conclusion };
    }

    async function confirmCurrent(run: Run | undefined) {
      const current = await latest();
      if (run && current) {
        expect(current.runId === run.runId && current.runNumber === run.runNumber &&
          current.attempt === run.attempt && current.suiteId === run.suiteId && checkStateMatches(current, run));
      } else {
        expect(!run && !current);
      }
      expect(await readHead() === target.expectedCommitSha);
    }

    return { readHead, confirmWorkflow, latest, jobs, officialCheck, confirmCurrent };
  }

  return {
    async inspect(target: GateTarget, fullName: string, signal: AbortSignal): Promise<GateEvidence> {
      try {
        const api = await open(target, fullName, signal);
        const observedHead = await api.readHead();
        if (observedHead !== target.expectedCommitSha) {
          return {
            status: "available", repositoryId: target.repositoryId, targetRef: target.targetRef,
            headSha: observedHead, runs: [], checks: [],
          };
        }
        await api.confirmWorkflow();
        const run = await api.latest();
        const checks: GateCheckEvidence[] = [];
        const runs: GateRunEvidence[] = [];
        if (run) {
          const required = new Set(target.requiredChecks);
          for (const job of await api.jobs(run)) {
            if (required.has(job.name)) checks.push(await api.officialCheck(run, job));
          }
          const { suiteId: _suiteId, ...evidence } = run;
          runs.push(evidence);
        }
        await api.confirmCurrent(run);
        return {
          status: "available", repositoryId: target.repositoryId, targetRef: target.targetRef,
          headSha: target.expectedCommitSha, runs, checks,
        };
      } catch {
        return { status: "unavailable" };
      }
    },

    async readFailureSummary(
      target: GateTarget,
      fullName: string,
      selection: { runId: string; attempt: number },
      signal: AbortSignal,
    ): Promise<GitHubFailureSummary | undefined> {
      try {
        const api = await open(target, fullName, signal);
        expect(await api.readHead() === target.expectedCommitSha);
        await api.confirmWorkflow();
        const run = await api.latest();
        expect(run && run.runId === selection.runId && run.attempt === selection.attempt);
        expect(run.status === "completed" && run.conclusion !== "success");
        const failureConclusions = new Set(["failure", "timed_out", "startup_failure"]);
        const jobs: GitHubFailureSummary["jobs"][number][] = [];
        for (const job of await api.jobs(run)) {
          if (!job.conclusion || !failureConclusions.has(job.conclusion)) continue;
          let logExcerpt: string | undefined;
          await api.officialCheck(run, job, text => { logExcerpt = text });
          expect(Array.isArray(job.steps) && job.steps.length <= 200 && jobs.length < 20);
          const steps: { name: string; conclusion: string }[] = [];
          for (const rawStep of job.steps) {
            const step = record(rawStep);
            const conclusion = step.conclusion;
            if (typeof conclusion === "string" && failureConclusions.has(conclusion)) {
              expect(steps.length < 20);
              steps.push({ name: name(step.name), conclusion });
            }
          }
          jobs.push({ name: job.name, conclusion: job.conclusion, steps, ...(logExcerpt ? { logExcerpt } : {}) });
        }
        await api.confirmCurrent(run);
        return { runId: run.runId, attempt: run.attempt, jobs };
      } catch {
        return undefined;
      }
    },
  };
}
