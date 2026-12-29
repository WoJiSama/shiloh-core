export interface PlatformCiPolicy {
  repository: string
  workflow: string
  branch: string
  tokenEnv?: string
}

export function validatePlatformCiPolicy(value: unknown): value is PlatformCiPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['repository', 'workflow', 'branch', 'tokenEnv'].includes(key))) return false
  const { repository, workflow, branch, tokenEnv } = value as Partial<PlatformCiPolicy>
  return typeof repository === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/u.test(repository) &&
    typeof workflow === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,90}\.ya?ml$/u.test(workflow) &&
    typeof branch === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,127}$/u.test(branch) &&
    !branch.includes('..') && !branch.includes('//') && !branch.endsWith('/') &&
    (tokenEnv === undefined || typeof tokenEnv === 'string' && /^SHILOH_WORKFLOW_CI_[A-Z0-9_]{1,64}$/u.test(tokenEnv))
}

/** The current run for the exact HEAD must already be terminal. */
export async function readPlatformCiEvidence(policy: PlatformCiPolicy, head: string, options: {
  env: NodeJS.ProcessEnv; signal: AbortSignal; fetch?: typeof fetch
}): Promise<boolean | undefined> {
  if (!validatePlatformCiPolicy(policy) || !/^[a-f0-9]{40}$/u.test(head) || options.signal.aborted) return
  const token = policy.tokenEnv && options.env[policy.tokenEnv]
  if (policy.tokenEnv && (!token || !/^[A-Za-z0-9_.-]{16,512}$/u.test(token))) return
  const url = new URL('https://api.github.com/repos/' + policy.repository + '/actions/workflows/' +
    encodeURIComponent(policy.workflow) + '/runs')
  url.search = new URLSearchParams({ branch: policy.branch, head_sha: head, per_page: '1' }).toString()
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(2500)])
  try {
    const response = await (options.fetch ?? fetch)(url, {
      method: 'GET', redirect: 'error', signal,
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Shiloh-CI-evidence', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    })
    if (!response.ok || response.redirected || (response.url && response.url !== url.href) || !response.body) return
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let bytes = 0
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) break
        bytes += part.value.byteLength
        if (bytes > 128 * 1024) return
        chunks.push(Buffer.from(part.value))
      }
    } finally { void reader.cancel().catch(() => {}) }
    if (signal.aborted) return
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!Array.isArray(data?.workflow_runs) || data.workflow_runs.length !== 1) return
    const run = data.workflow_runs[0]
    const repo = policy.repository.toLowerCase()
    if (!run || run.head_sha !== head || run.head_branch !== policy.branch || run.status !== 'completed' ||
        typeof run.repository?.full_name !== 'string' || run.repository.full_name.toLowerCase() !== repo ||
        typeof run.head_repository?.full_name !== 'string' || run.head_repository.full_name.toLowerCase() !== repo ||
        run.path !== '.github/workflows/' + policy.workflow) return
    if (run.conclusion === 'success') return true
    if (['failure', 'timed_out', 'action_required'].includes(run.conclusion)) return false
  } catch { return undefined }
}
