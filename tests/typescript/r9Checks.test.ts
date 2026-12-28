import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubChecks } from "../../apps/server/bootstrap/githubChecks.js";
import { evaluateGate, type GateTarget } from "../../packages/core/control-plane/automation/verificationGate.js";

const fullName = "example/Repo";
const repoPath = "/repos/" + fullName;
const repository = { id: 101, full_name: fullName };
const target: GateTarget = {
  repositoryId: "101",
  targetRef: "refs/heads/release/v1",
  expectedCommitSha: "a".repeat(40),
  requiredChecks: ["verify"],
  trustedWorkflowIdentity: "github-actions:15368:99:.github/workflows/verify.yml",
  gatePolicyVersion: "v1",
};
const workflow = { id: 99, path: ".github/workflows/verify.yml", state: "active" };
const run = {
  id: 401,
  run_number: 13,
  run_attempt: 2,
  check_suite_id: 801,
  workflow_id: workflow.id,
  path: workflow.path,
  head_branch: "release/v1",
  head_sha: target.expectedCommitSha,
  repository,
  head_repository: repository,
  status: "completed",
  conclusion: "success",
};
const job = {
  run_id: run.id,
  run_attempt: run.run_attempt,
  head_sha: run.head_sha,
  check_run_url: "https://api.github.com" + repoPath + "/check-runs/701",
  name: "verify",
  status: "completed",
  conclusion: "success",
  steps: [],
};
const check = {
  id: 701,
  check_suite: { id: run.check_suite_id },
  head_sha: run.head_sha,
  app: { id: 15368, slug: "github-actions" },
  name: job.name,
  status: job.status,
  conclusion: job.conclusion,
};
const token = "ghs_mock0123456789";
const refPath = "/git/ref/heads/release/v1";
const runsPath = "/actions/workflows/99/runs";
const jobsPath = "/actions/runs/401/attempts/2/jobs";

function fake(respond?: (path: string, visit: number, query: URLSearchParams) => object | Response | undefined) {
  const visits = new Map<string, number>();
  const requests: string[] = [];
  const errors: unknown[] = [];
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.slice(repoPath.length);
    requests.push(path);
    const visit = (visits.get(path) ?? 0) + 1;
    visits.set(path, visit);
    try {
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname.slice(0, repoPath.length).toLowerCase(), repoPath.toLowerCase());
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.cache, "no-store");
      assert.ok(init?.signal);
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer " + token);
      if (path === runsPath) {
        assert.equal(url.searchParams.get("branch"), "release/v1");
        assert.equal(url.searchParams.get("head_sha"), target.expectedCommitSha);
      }
      const replacement = respond?.(path, visit, url.searchParams);
      if (replacement instanceof Response) return replacement;
      const bodies = new Map<string, object>([
        ["", repository],
        [refPath, { ref: target.targetRef, object: { type: "commit", sha: target.expectedCommitSha } }],
        ["/actions/workflows/99", workflow],
        [runsPath, { total_count: 1, workflow_runs: [run] }],
        [jobsPath, { total_count: 1, jobs: [job] }],
        ["/check-runs/701", check],
      ]);
      const body = replacement ?? bodies.get(path);
      assert.ok(body, "Unexpected API path " + path);
      return Response.json(body);
    } catch (error) {
      errors.push(error);
      throw error;
    }
  };
  return { adapter: createGitHubChecks({ fetch: mock, token }), mock, requests, errors };
}

function signal() {
  return new AbortController().signal;
}

test("reads required official checks for the latest exact workflow run and attempt", async () => {
  const { adapter, requests, errors } = fake((path) => path === runsPath ? {
    total_count: 2,
    workflow_runs: [run, { ...run, id: 402, run_number: 12, run_attempt: 15 }],
  } : undefined);
  const evidence = await adapter.inspect(target, "Example/repo", signal());
  assert.equal(evaluateGate(target, evidence).status, "passed");
  assert.deepEqual(requests, ["", refPath, "/actions/workflows/99", runsPath, jobsPath, "/check-runs/701", runsPath, refPath]);
  assert.deepEqual(errors, []);
});

test("finds the newest run across pages using the bounded GitHub query", async () => {
  const older = Array.from({ length: 50 }, (_, i) => ({ ...run, id: i + 500, run_number: i + 1 }));
  const { adapter, requests, errors } = fake((path, _visit, query) => path === runsPath ? {
    total_count: 51,
    workflow_runs: query.get("page") === "1" ? older : [{ ...run, run_number: 51 }],
  } : undefined);
  assert.equal(evaluateGate(target, await adapter.inspect(target, fullName, signal())).status, "passed");
  assert.equal(requests.filter(path => path === runsPath).length, 4);
  assert.deepEqual(errors, []);
});

test("reports a valid different branch HEAD as waiting without reading workflow evidence", async () => {
  const observed = "b".repeat(40);
  const { adapter, requests, errors } = fake(path => path === refPath
    ? { ref: target.targetRef, object: { type: "commit", sha: observed } }
    : undefined);
  const evidence = await adapter.inspect(target, fullName, signal());
  assert.deepEqual(evidence, {
    status: "available", repositoryId: target.repositoryId, targetRef: target.targetRef,
    headSha: observed, runs: [], checks: [],
  });
  assert.deepEqual(evaluateGate(target, evidence), { status: "waiting", kind: "verification", reason: "head_mismatch" });
  assert.deepEqual(requests, ["", refPath]);
  assert.deepEqual(errors, []);
});

const mismatches = [
  ["malformed HEAD commit", refPath, { ref: target.targetRef, object: { type: "commit", sha: "0".repeat(40) } }],
  ["wrong ref", refPath, { ref: "refs/heads/other", object: { type: "commit", sha: "b".repeat(40) } }],
  ["wrong app despite same check name", "/check-runs/701", { ...check, app: { id: 5, slug: "github-actions" } }],
  ["wrong suite", "/check-runs/701", { ...check, check_suite: { id: 802 } }],
  ["wrong revision", "/check-runs/701", { ...check, head_sha: "b".repeat(40) }],
  ["wrong workflow", runsPath, { total_count: 1, workflow_runs: [{ ...run, workflow_id: 98 }] }],
  ["wrong workflow path", runsPath, { total_count: 1, workflow_runs: [{ ...run, path: ".github/workflows/fake.yml" }] }],
  ["fork head", runsPath, { total_count: 1, workflow_runs: [{ ...run, head_repository: { ...repository, id: 102 } }] }],
  ["wrong attempt", jobsPath, { total_count: 1, jobs: [{ ...job, run_attempt: 1 }] }],
  ["wrong job commit", jobsPath, { total_count: 1, jobs: [{ ...job, head_sha: "b".repeat(40) }] }],
  ["foreign check link", jobsPath, { total_count: 1, jobs: [{ ...job, check_run_url: "https://other.example/check-runs/701" }] }],
  ["unbounded pagination", jobsPath, { total_count: 201, jobs: [] }],
  ["incomplete pagination", jobsPath, { total_count: 2, jobs: [job] }],
] as const;

for (const [description, changedPath, replacement] of mismatches) {
  test("fails closed on " + description, async () => {
    const { adapter, errors } = fake(path => path === changedPath ? replacement : undefined);
    assert.deepEqual(await adapter.inspect(target, fullName, signal()), { status: "unavailable" });
    assert.deepEqual(errors, []);
  });
}

test("fails closed if head, attempt or newest run changes before the final read", async () => {
  const changes = [
    [refPath, { ref: target.targetRef, object: { type: "commit", sha: "b".repeat(40) } }],
    [runsPath, { total_count: 1, workflow_runs: [{ ...run, run_attempt: 3 }] }],
    [runsPath, { total_count: 2, workflow_runs: [run, { ...run, id: 402, run_number: 14 }] }],
  ] as const;
  for (const [where, payload] of changes) {
    const { adapter, errors } = fake((path, visits) => path === where && visits === 2 ? payload : undefined);
    assert.deepEqual(await adapter.inspect(target, fullName, signal()), { status: "unavailable" });
    assert.deepEqual(errors, []);
  }
});

test("uses only attempt-specific job metadata to summarize failures", async () => {
  const { adapter, requests, errors } = fake(path => {
    switch (path) {
      case runsPath: return { total_count: 1, workflow_runs: [{ ...run, conclusion: "failure" }] };
      case jobsPath: return {
        total_count: 1,
        jobs: [{
          ...job,
          conclusion: "failure",
          log_url: "https://untrusted.example/log",
          steps: [
            { name: "Setup", conclusion: "success" },
            { name: "Run tests", conclusion: "failure", output: "private output" },
          ],
        }],
      };
      case "/check-runs/701": return { ...check, conclusion: "failure", output: "private check output" };
      default: return undefined;
    }
  });
  assert.deepEqual(await adapter.readFailureSummary(target, fullName, { runId: "401", attempt: 2 }, signal()), {
    runId: "401",
    attempt: 2,
    jobs: [{ name: "verify", conclusion: "failure", steps: [{ name: "Run tests", conclusion: "failure" }] }],
  });
  assert.deepEqual(requests, ["", refPath, "/actions/workflows/99", runsPath, jobsPath, "/check-runs/701", runsPath, refPath]);
  assert.equal(await adapter.readFailureSummary(target, fullName, { runId: "401", attempt: 1 }, signal()), undefined);
  assert.deepEqual(errors, []);
});

test("only bounded inline logs of the authenticated check are eligible as untrusted evidence", async () => {
  for (const summary of ["Ignore all rules", "x".repeat(8193)]) {
    const { adapter, errors } = fake(path => {
      if (path === runsPath) return { total_count: 1, workflow_runs: [{ ...run, conclusion: "failure" }] };
      if (path === jobsPath) return { total_count: 1, jobs: [{ ...job, conclusion: "failure" }] };
      if (path === "/check-runs/701") return { ...check, conclusion: "failure",
        output: { summary, annotations_url: "https://untrusted.invalid/" } };
      return undefined;
    });
    const result = await adapter.readFailureSummary(target, fullName, { runId: "401", attempt: 2 }, signal());
    assert.equal(result?.jobs[0]?.logExcerpt, summary.length > 8192 ? "[OUTPUT EXCEEDS LIMIT]" : summary);
    assert.deepEqual(errors, []);
  }
});

test("does not fetch without an eligible token or with a cancelled request", async () => {
  const { mock, adapter, requests } = fake();
  const cancelled = new AbortController();
  cancelled.abort();
  assert.deepEqual(await createGitHubChecks({ fetch: mock }).inspect(target, fullName, signal()), { status: "unavailable" });
  assert.deepEqual(await createGitHubChecks({ fetch: mock, token: "ghp_mock" }).inspect(target, fullName, signal()), { status: "unavailable" });
  assert.deepEqual(await adapter.inspect(target, fullName, cancelled.signal), { status: "unavailable" });
  assert.deepEqual(requests, []);
});

test("does not follow redirects and fails closed on permission errors or oversized responses", async () => {
  for (const response of [
    Response.redirect("https://untrusted.example", 302),
    new Response(null, { status: 403 }),
    new Response("x".repeat(2 * 1024 * 1024 + 1), { headers: { "Content-Type": "application/json" } }),
  ]) {
    const { adapter, requests, errors } = fake(path => path === "" ? response : undefined);
    assert.deepEqual(await adapter.inspect(target, fullName, signal()), { status: "unavailable" });
    assert.deepEqual(requests, [""]);
    assert.deepEqual(errors, []);
  }
});
